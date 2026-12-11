/**
 * Composer-dock transport: reads the MCP inventory of one Session through the
 * Host's `/dsh-mcp-setting/api/sessions/:id/mcp` route, flips its switches, and
 * mirrors the result in a snapshot store the dock pill renders through. The
 * store is shared, so every state carries the Session it was read for and a
 * pill never shows another Session's inventory.
 */

import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { API_PREFIX } from '../types.ts'
import type { McpSessionResponse, McpSessionServerView, McpToggleOrigin } from '../types.ts'
import { callApi, messageOf, type Translate } from './api.ts'

/** Snapshot state mirrored from the Host's per-Session inventory. */
export interface McpSessionState {
  /** `loading` until the first accepted read; `error` after a failed one. */
  status: 'idle' | 'loading' | 'ready' | 'error'
  /** Session the mirrored inventory belongs to; null before any read. */
  sessionId: string | null
  /** Conversation the switches belong to: the root of a subagent tree. */
  rootSessionId: string | null
  /** Working directory the Host resolved for that Session, when it has one. */
  cwd: string | null
  /** Workspace that owns the conversation, when the registry knows one. */
  workspacePath: string | null
  /** Whether the conversation carries its own selection. */
  overridden: boolean
  /** Which level decided the listed switches. */
  origin: McpToggleOrigin
  /** Servers visible to the Session, in Host order. */
  servers: McpSessionServerView[]
  /** Human failure text of the latest read or write; null while healthy. */
  error: string | null
  /** Server whose switch is in flight, `reset` while resetting, else null. */
  busy: string | null
}

/** JSON request headers of a switch write. */
const JSON_HEADERS = { 'content-type': 'application/json', accept: 'application/json' } as const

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
    status: 'idle',
    sessionId: null,
    rootSessionId: null,
    cwd: null,
    workspacePath: null,
    overridden: false,
    origin: 'default',
    servers: [],
    error: null,
    busy: null,
  })

  private generation = 0

  /**
   * @param t - translate function for synthesized and coded failures.
   */
  constructor(private readonly t?: Translate) {}

  /** Mirror one accepted inventory payload. */
  private apply(response: McpSessionResponse): void {
    this.store.update((state) => {
      state.status = 'ready'
      state.sessionId = response.sessionId
      state.rootSessionId = response.rootSessionId
      state.cwd = response.cwd
      state.workspacePath = response.workspacePath
      state.overridden = response.overridden
      state.origin = response.origin
      state.servers = response.servers
      state.error = null
    })
  }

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
      const response = await callApi<McpSessionResponse>(sessionRoute(sessionId), undefined, this.t)
      if (generation !== this.generation) return
      this.apply(response)
    } catch (error) {
      if (generation !== this.generation) return
      this.store.update((state) => {
        state.status = held ? 'ready' : 'error'
        state.sessionId = sessionId
        state.error = messageOf(error)
      })
    }
  }

  /**
   * Send one switch write and mirror the inventory the Host answers with.
   * @param sessionId - Session to address.
   * @param body - the switch request.
   * @param busy - the `busy` marker while the write is in flight.
   * @returns null on success; the failure text otherwise.
   */
  private async write(sessionId: string, body: Record<string, unknown>, busy: string): Promise<string | null> {
    this.store.update((state) => { state.busy = busy })
    try {
      const response = await callApi<McpSessionResponse>(sessionRoute(sessionId), {
        method: 'PUT',
        headers: JSON_HEADERS,
        body: JSON.stringify(body),
      }, this.t)
      this.apply(response)
      return null
    } catch (error) {
      const message = messageOf(error)
      // The refused write changed nothing; resync so the switches show the
      // committed state instead of the state the user asked for, then keep
      // the failure on screen.
      await this.load(sessionId, true)
      this.store.update((state) => { state.error = message })
      return message
    } finally {
      this.store.update((state) => { if (state.busy === busy) state.busy = null })
    }
  }

  /**
   * Turn one server on or off for the conversation.
   * @param sessionId - Session to address.
   * @param serverName - the server to switch.
   * @param enabled - the wanted state.
   * @returns null on success; the failure text otherwise.
   */
  toggle(sessionId: string, serverName: string, enabled: boolean): Promise<string | null> {
    return this.write(sessionId, { serverName, enabled }, serverName)
  }

  /**
   * Drop the conversation's own selection and follow its workspace again.
   * @param sessionId - Session to address.
   * @returns null on success; the failure text otherwise.
   */
  reset(sessionId: string): Promise<string | null> {
    return this.write(sessionId, { reset: true }, 'reset')
  }
}
