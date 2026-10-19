/**
 * Settings-page transport for the MCP server editor: reads the server list
 * and applies user edits through the Host's `/dsh-mcp-setting/api` routes,
 * mirroring results in a snapshot store the section renders through. Every
 * mutation reloads the list so the page always reflects the committed file
 * state.
 */

import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { API_PREFIX, SERVERS_ROUTE } from '../types.ts'
import type {
  McpProjectTrustRequest,
  McpProjectView,
  McpRestartResponse,
  McpScopeRequest,
  McpServerDraft,
  McpServerMode,
  McpServerView,
} from '../types.ts'
import { callApi, messageOf } from './api.ts'

/** Snapshot state mirrored from the Host's server list. */
export interface McpSettingsState {
  /** `loading` until the first accepted list; `error` after a failed load. */
  status: 'idle' | 'loading' | 'ready' | 'error'
  /** Absolute path of the home patch new servers are added to. */
  homeFile: string | null
  /** Absolute path of the workspace-rule file the page edits. */
  workspaceFile: string | null
  /** Whether `.dsh/mcp.json` detection is enabled by the running plugin config. */
  projectsEnabled: boolean
  /** Discovered workspace configuration files, in Host order. */
  projects: McpProjectView[]
  /** Every managed server row, in file order. */
  servers: McpServerView[]
  /** Human failure text of the latest load or mutation; null while healthy. */
  error: string | null
}

/**
 * Serializes the Host list and mutation calls behind one snapshot store.
 * Latest load wins; a refused mutation reloads the list so the form
 * re-renders from the fresh state.
 */
export class McpSettingsController {
  /** uSES-safe state source the section renders through its hooks compartment. */
  readonly store: SnapshotStore<McpSettingsState> = createSnapshotStore<McpSettingsState>({
    status: 'idle',
    homeFile: null,
    workspaceFile: null,
    projectsEnabled: false,
    projects: [],
    servers: [],
    error: null,
  })

  private generation = 0

  /**
   * Refresh the snapshot from `GET /servers`; a failure keeps the last good
   * state and surfaces the error.
   * @param silent - keep the current `ready` status instead of flipping to
   * `loading` (used by periodic status polls so the page does not flash).
   * @returns settlement after the read.
   */
  async load(silent = false): Promise<void> {
    const generation = ++this.generation
    if (!silent || this.store.getSnapshot().status !== 'ready') {
      this.store.update((state) => { state.status = 'loading'; state.error = null })
    }
    try {
      const response = await callApi(SERVERS_ROUTE)
      if (generation !== this.generation) return
      this.store.update((state) => {
        state.status = 'ready'
        state.homeFile = response.homeFile
        state.workspaceFile = response.workspaceFile
        state.projectsEnabled = response.projectsEnabled
        state.projects = response.projects
        state.servers = response.servers
        state.error = null
      })
    } catch (error) {
      if (generation !== this.generation) return
      this.store.update((state) => {
        state.status = 'error'
        state.error = messageOf(error)
      })
    }
  }

  /**
   * Apply one mutation and reload; a refusal returns its message.
   * @param request - the fetch request (method, path, optional JSON body).
   * @returns null on success; the Host's failure text otherwise.
   */
  private async mutate(request: { path: string; method: 'POST' | 'PUT' | 'DELETE'; body?: string }): Promise<string | null> {
    try {
      const init: RequestInit = {
        method: request.method,
        headers: { 'content-type': 'application/json', accept: 'application/json' },
      }
      if (request.body !== undefined) init.body = request.body
      await callApi(request.path, init)
    } catch (error) {
      await this.load()
      return messageOf(error)
    }
    await this.load()
    return null
  }

  /**
   * Add one new server to the home patch.
   * @param id - new loader row id.
   * @param draft - validated form values.
   * @returns null on success; the Host's failure text otherwise.
   */
  add(id: string, draft: McpServerDraft): Promise<string | null> {
    return this.mutate({ path: SERVERS_ROUTE, method: 'POST', body: JSON.stringify({ id, ...draft }) })
  }

  /**
   * Update one server in place (id is immutable).
   * @param id - loader row id of the server to update.
   * @param draft - validated form values.
   * @returns null on success; the Host's failure text otherwise.
   */
  update(id: string, draft: McpServerDraft): Promise<string | null> {
    return this.mutate({ path: `${SERVERS_ROUTE}/${encodeURIComponent(id)}`, method: 'PUT', body: JSON.stringify(draft) })
  }

  /**
   * Remove one server from whichever patch file it lives in.
   * @param id - loader row id of the server to remove.
   * @returns null on success; the Host's failure text otherwise.
   */
  remove(id: string): Promise<string | null> {
    return this.mutate({ path: `${SERVERS_ROUTE}/${encodeURIComponent(id)}`, method: 'DELETE' })
  }

  /**
   * Enable or disable one server by writing the row's loader `disabled`
   * flag. The harness's config watcher hot-applies the change; a missing
   * watcher defers it to the next restart. Legacy toggle: the page drives
   * participation through {@link setScope} instead.
   * @param id - loader row id of the server to toggle.
   * @param disabled - whether the server should be disabled.
   * @returns null on success; the Host's failure text otherwise.
   */
  setEnabled(id: string, disabled: boolean): Promise<string | null> {
    return this.mutate({
      path: `${SERVERS_ROUTE}/${encodeURIComponent(id)}/disabled`,
      method: 'PUT',
      body: JSON.stringify({ disabled }),
    })
  }

  /**
   * Set one server's participation mode, replacing its stored workspace rule.
   * The Host refuses a `workspace` mode without at least one pattern.
   * @param id - loader row id of the server to scope.
   * @param mode - `global`, `workspace`, or `disabled`.
   * @param patterns - workspace path patterns; required for `workspace` mode,
   * ignored otherwise.
   * @returns null on success; the Host's failure text otherwise.
   */
  setScope(id: string, mode: McpServerMode, patterns?: string[]): Promise<string | null> {
    const body: McpScopeRequest = patterns === undefined ? { mode } : { mode, patterns }
    return this.mutate({
      path: `${SERVERS_ROUTE}/${encodeURIComponent(id)}/scope`,
      method: 'PUT',
      body: JSON.stringify(body),
    })
  }

  /**
   * Trust or untrust one workspace directory. A workspace's `.dsh/mcp.json`
   * arrives with the repository and names programs to execute, so the Host
   * mounts its entries into that directory's sessions only while trusted.
   * @param dir - absolute directory holding the `.dsh/mcp.json`.
   * @param trusted - next trust state.
   * @returns null on success; the Host's failure text otherwise.
   */
  setProjectTrust(dir: string, trusted: boolean): Promise<string | null> {
    const body: McpProjectTrustRequest = { dir, trusted }
    return this.mutate({ path: `${API_PREFIX}/projects`, method: 'PUT', body: JSON.stringify(body) })
  }

  /**
   * Request a full harness restart. Unlike the list mutations there is no
   * reload afterwards: the Host answers, then shuts the process down.
   * @returns null on success; the Host's failure text otherwise.
   */
  async restart(): Promise<string | null> {
    try {
      await callApi<McpRestartResponse>(`${API_PREFIX}/restart`, { method: 'POST' })
    } catch (error) {
      return messageOf(error)
    }
    return null
  }
}
