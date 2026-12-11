/**
 * Workspace-menu transport: reads one workspace's MCP selection through the
 * Host's `/dsh-mcp-setting/api/workspaces/mcp` route, flips its switches, and
 * mirrors the result in a snapshot store the dialog renders through. The store
 * also carries the dialog's open state, so the frame-wide overlay entry shows
 * the dialog only while a workspace asked for it.
 */

import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { API_PREFIX } from '../types.ts'
import type { McpWorkspaceResponse, McpWorkspaceServerView } from '../types.ts'
import { callApi, messageOf, type Translate } from './api.ts'

/** The clicked workspace row a dialog belongs to. */
export interface McpWorkspaceTarget {
  readonly workspaceId: string
  readonly path: string
  readonly displayTitle: string
}

/** Snapshot state of the workspace dialog. */
export interface McpWorkspaceState {
  /** Whether the dialog is on screen. */
  open: boolean
  /** The workspace the dialog edits; null while closed. */
  target: McpWorkspaceTarget | null
  /** `loading` until the first accepted read; `error` after a failed one. */
  status: 'idle' | 'loading' | 'ready' | 'error'
  /** Canonical directory the mirrored selection applies to. */
  path: string | null
  /** Whether the workspace stores a selection of its own. */
  configured: boolean
  /** Servers the workspace's conversations may use, in Host order. */
  servers: McpWorkspaceServerView[]
  /** Human failure text of the latest read or write; null while healthy. */
  error: string | null
  /** Server whose switch is in flight, else null. */
  busy: string | null
}

/** JSON request headers of a switch write. */
const JSON_HEADERS = { 'content-type': 'application/json', accept: 'application/json' } as const

/** Initial snapshot of the workspace dialog store. */
const INITIAL_STATE: McpWorkspaceState = {
  open: false,
  target: null,
  status: 'idle',
  path: null,
  configured: false,
  servers: [],
  error: null,
  busy: null,
}

/**
 * Key of the dialog store shared by every instance of this plugin in one page.
 * The Client can replace this plugin's module on a rebuild, and a workspace row
 * registered by the previous module stays on screen until it is withdrawn; a
 * row must open the dialog the live overlay renders, so the store belongs to
 * the page rather than to one instance.
 */
const SHARED_STORE = Symbol.for('dsh-mcp-setting.workspace.store')

/** Page-scoped key of the dialog store; exported so tests can isolate instances. */
export const WORKSPACE_STORE_KEY = SHARED_STORE

/**
 * Read (or create) this page's workspace dialog store.
 * @returns the store every instance of the workspace controller updates.
 */
function workspaceStore(): SnapshotStore<McpWorkspaceState> {
  const host = globalThis as unknown as Record<symbol, SnapshotStore<McpWorkspaceState> | undefined>
  const existing = host[SHARED_STORE]
  if (existing !== undefined) return existing
  const created = createSnapshotStore<McpWorkspaceState>({ ...INITIAL_STATE })
  host[SHARED_STORE] = created
  return created
}

/**
 * Absolute API path of one workspace's MCP selection.
 * @param path - the workspace directory.
 * @returns the collection route with its `path` query.
 */
function workspaceRoute(path: string): string {
  return `${API_PREFIX}/workspaces/mcp?path=${encodeURIComponent(path)}`
}

/** Serializes the workspace dialog's reads and writes behind one snapshot store. */
export class McpWorkspaceController {
  /** uSES-safe state source the dialog renders through its hooks compartment. */
  readonly store: SnapshotStore<McpWorkspaceState> = workspaceStore()

  private generation = 0

  /**
   * @param t - translate function for synthesized and coded failures.
   */
  constructor(private readonly t?: Translate) {}

  /** Mirror one accepted selection payload. */
  private apply(response: McpWorkspaceResponse): void {
    this.store.update((state) => {
      state.status = 'ready'
      state.path = response.path
      state.configured = response.configured
      state.servers = response.servers
      state.error = null
    })
  }

  /**
   * Read one workspace's selection into the store, unless a newer call
   * superseded this one.
   * @param target - the workspace to read.
   * @param generation - the call's generation.
   */
  private async read(target: McpWorkspaceTarget, generation: number): Promise<void> {
    try {
      const response = await callApi<McpWorkspaceResponse>(workspaceRoute(target.path), undefined, this.t)
      if (generation !== this.generation) return
      this.apply(response)
    } catch (error) {
      if (generation !== this.generation) return
      this.store.update((state) => {
        state.status = state.status === 'ready' ? 'ready' : 'error'
        state.error = messageOf(error)
      })
    }
  }

  /**
   * Open the dialog for one workspace and read its selection.
   * @param target - the clicked workspace row.
   */
  open(target: McpWorkspaceTarget): void {
    const generation = ++this.generation
    this.store.update((state) => {
      state.open = true
      state.target = target
      state.status = 'loading'
      state.path = null
      state.configured = false
      state.servers = []
      state.error = null
      state.busy = null
    })
    void this.read(target, generation)
  }

  /** Close the dialog; a read or write still in flight is ignored. */
  close(): void {
    this.generation += 1
    this.store.update((state) => {
      state.open = false
      state.target = null
      state.busy = null
    })
  }

  /**
   * Turn one server on or off for the workspace's conversations.
   * @param serverName - the server to switch.
   * @param enabled - the wanted state.
   * @returns null on success; the failure text otherwise.
   */
  async toggle(serverName: string, enabled: boolean): Promise<string | null> {
    const target = this.store.getSnapshot().target
    if (target === null) return null
    const generation = this.generation
    this.store.update((state) => { state.busy = serverName })
    try {
      const response = await callApi<McpWorkspaceResponse>(workspaceRoute(target.path), {
        method: 'PUT',
        headers: JSON_HEADERS,
        body: JSON.stringify({ path: target.path, serverName, enabled }),
      }, this.t)
      if (generation === this.generation) this.apply(response)
      return null
    } catch (error) {
      const message = messageOf(error)
      if (generation === this.generation) {
        // The write may or may not have landed; resync to the committed
        // selection, then keep the failure on screen.
        await this.read(target, generation)
        if (generation === this.generation) {
          this.store.update((state) => { state.error = message })
        }
      }
      return message
    } finally {
      this.store.update((state) => { if (state.busy === serverName) state.busy = null })
    }
  }
}
