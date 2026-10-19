/**
 * Composer-dock transport: reads the MCP inventory of one Session through the
 * Host's `/dsh-mcp-setting/api/sessions/:id/mcp` route and mirrors it in a
 * snapshot store the dock pill renders through. The store is shared, so every
 * state carries the Session it was read for and a pill never shows another
 * Session's inventory.
 */

import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { API_PREFIX } from '../types.ts'
import type { McpSessionResponse, McpSessionServerView } from '../types.ts'
import { callApi, messageOf } from './api.ts'

/** Snapshot state mirrored from the Host's per-Session inventory. */
export interface McpSessionState {
  /** `loading` until the first accepted read; `error` after a failed one. */
  status: 'idle' | 'loading' | 'ready' | 'error'
  /** Session the mirrored inventory belongs to; null before any read. */
  sessionId: string | null
  /** Working directory the Host resolved for that Session, when it has one. */
  cwd: string | null
  /** Whether `.dsh/mcp.json` detection is on for that Session. */
  projectsEnabled: boolean
  /** Servers visible to the Session, in Host order. */
  servers: McpSessionServerView[]
  /** Human failure text of the latest read; null while healthy. */
  error: string | null
}

/**
 * Absolute API path of one Session's MCP inventory.
 * @param sessionId - Session to address.
 * @returns the item route.
 */
function sessionRoute(sessionId: string): string {
  return `${API_PREFIX}/sessions/${encodeURIComponent(sessionId)}/mcp`
}

/**
 * Serializes per-Session inventory reads behind one snapshot store. Latest
 * read wins; a read that fails after a Session's inventory was accepted keeps
 * that inventory on screen (the dock pill must not blink out on one failed
 * poll) while a cold read reports `error`.
 */
export class McpSessionController {
  /** uSES-safe state source the dock pill renders through its hooks compartment. */
  readonly store: SnapshotStore<McpSessionState> = createSnapshotStore<McpSessionState>({
    status: 'idle', sessionId: null, cwd: null, projectsEnabled: false, servers: [], error: null,
  })

  private generation = 0

  /**
   * Refresh the inventory of one Session from the Host.
   * @param sessionId - Session to read; the state records which Session the
   * mirrored inventory belongs to.
   * @param silent - keep the accepted inventory and `ready` status on screen
   * instead of flashing a loading state; used by the periodic poll.
   * @returns settlement after the read.
   */
  async load(sessionId: string, silent = false): Promise<void> {
    const generation = ++this.generation
    const current = this.store.getSnapshot()
    const held = current.status === 'ready' && current.sessionId === sessionId
    if (!silent && !held) {
      this.store.update((state) => { state.status = 'loading'; state.error = null })
    }
    try {
      const response = await callApi<McpSessionResponse>(sessionRoute(sessionId))
      if (generation !== this.generation) return
      this.store.update((state) => {
        state.status = 'ready'
        state.sessionId = response.sessionId
        state.cwd = response.cwd
        state.projectsEnabled = response.projectsEnabled
        state.servers = response.servers
        state.error = null
      })
    } catch (error) {
      if (generation !== this.generation) return
      this.store.update((state) => {
        state.status = held ? 'ready' : 'error'
        state.sessionId = sessionId
        state.error = messageOf(error)
      })
    }
  }
}
