/**
 * Per-conversation MCP switches.
 *
 * A conversation's effective selection (its own override, else its workspace's
 * default, else "everything on") is applied to every live Agent of the
 * conversation tree:
 *
 * - servers the harness loads process-wide are hidden through the Agent
 *   scope's `tools.restrict()`, which keeps schema presentation, lookup, and
 *   execution aligned — the model neither sees nor can call their tools;
 * - servers this plugin mounted into the Session's own scope (workspace rules
 *   and `.dsh/mcp.json` entries) are unmounted, which stops that server for
 *   this conversation alone.
 *
 * The registry changes under the Agent (a server connects, reconnects, or loads
 * tools on demand), so the manager re-applies on `tools/change`, coalesced, and
 * only touches a restriction whose tool set actually changed. Nothing here
 * throws into an Agent lifecycle event or a `tools/change` listener.
 *
 * @module dsh-mcp-setting/toggles
 */

import type { Agent } from '@deepseek-ai/dsh-agent'

/** Tool-name prefix one server's tools carry. */
export function toolPrefix(serverName: string): string {
  return `mcp__${serverName}__`
}

/**
 * The server name one MCP tool name belongs to.
 * @param toolName - a registered tool name.
 * @returns the server name, or undefined when the name is not an MCP tool. A
 * server name that itself contains `__` cannot be told apart from the tool
 * name by the tool name alone; callers that know the server names match by
 * {@link toolPrefix} instead.
 */
export function serverNameOfTool(toolName: string): string | undefined {
  if (!toolName.startsWith('mcp__')) return undefined
  const rest = toolName.slice('mcp__'.length)
  const cut = rest.indexOf('__')
  if (cut <= 0 || cut + 2 >= rest.length) return undefined
  return rest.slice(0, cut)
}

/** The scoped tool registry one Agent's context exposes. */
interface ScopedTools {
  restrict?: (filter: { allow?: readonly string[]; deny?: readonly string[] }) => () => void
}

/** Servers this plugin mounts into a Session's own scope. */
export interface ToggleMounts {
  /** Server names planned for one Agent, mounted or held back. */
  planned: (agent: Agent) => readonly string[]
  /** Server names currently mounted for one Agent. */
  mounted: (agent: Agent) => readonly string[]
  /** Mount or unmount one planned server; resolves to the reached state. */
  set: (agent: Agent, serverName: string, mounted: boolean) => Promise<boolean>
}

/** Host reads, writes, and diagnostics the manager depends on. */
export interface ToggleManagerOptions {
  /** Server names one conversation switched off, read from the store. */
  effective: (rootSessionId: string) => Promise<readonly string[]>
  /** The conversation root of one Agent. */
  rootOf: (agent: Agent) => string
  /** Every tool name registered process-wide (the unscoped registry view). */
  globalTools: () => readonly string[]
  /** Every tool name one Agent sees, scope-local tools included. */
  agentTools: (agent: Agent) => readonly string[]
  /** The plugin's own per-Session mounts. */
  mounts: ToggleMounts
  /** Failure sink; the manager never throws into its callers. */
  warn: (error: unknown) => void
  /** Coalescing delay of registry-change re-applies, in milliseconds. */
  debounceMs?: number
}

/** The live switch manager, owned by the plugin fiber that created it. */
export interface ToggleManager {
  /** Track one newly created Agent and apply its conversation's selection. */
  attach(agent: Agent): Promise<void>
  /** Track every already-live Agent (plugin load or reload). */
  attachAll(agents: readonly Agent[]): Promise<void>
  /** Release one Agent's restrictions. */
  detach(agent: Agent): void
  /** Re-apply every tracked conversation after a selection change. */
  refresh(): Promise<void>
  /** Ask for a coalesced re-apply (a registry change). */
  schedule(): void
  /** Release every restriction and stop reacting to changes. */
  dispose(): void
}

/** One restriction currently applied to an Agent for one server. */
interface AppliedRestriction {
  /** Denied tool names, sorted. */
  names: readonly string[]
  /** Lifts the restriction. */
  dispose: () => void
}

/** What the manager tracks for one Agent. */
interface AgentState {
  /** Conversation whose selection applies. */
  rootId: string
  /** Applied restrictions by server name. */
  restrictions: Map<string, AppliedRestriction>
}

/**
 * Create the per-conversation switch manager. The caller wires the Agent
 * lifecycle and `tools/change` events to {@link ToggleManager.attach},
 * {@link ToggleManager.detach}, and {@link ToggleManager.schedule}.
 * @param options - Host reads, writes, and diagnostics.
 * @returns the manager handle the plugin disposes on unload.
 */
export function createToggleManager(options: ToggleManagerOptions): ToggleManager {
  const states = new Map<Agent, AgentState>()
  const debounceMs = options.debounceMs ?? 40
  let chain: Promise<void> = Promise.resolve()
  let timer: ReturnType<typeof setTimeout> | undefined
  let disposed = false

  /** Run one apply after every earlier apply settled. */
  function enqueue(operation: () => Promise<void>): Promise<void> {
    const run = chain.then(operation)
    chain = run.then(() => undefined, () => undefined)
    return run
  }

  /** Lift one server's restriction, reporting a failing disposer. */
  function lift(state: AgentState, serverName: string): void {
    const applied = state.restrictions.get(serverName)
    if (applied === undefined) return
    state.restrictions.delete(serverName)
    try {
      applied.dispose()
    } catch (error) {
      options.warn(error)
    }
  }

  /** Bring one Agent in line with its conversation's selection. */
  async function applyAgent(agent: Agent, state: AgentState): Promise<void> {
    const disabled = new Set(await options.effective(state.rootId))

    // Servers in the Session's own scope cannot be restricted away; unmount
    // the ones the conversation switched off, mount the ones it switched on.
    const planned = options.mounts.planned(agent)
    if (planned.length > 0) {
      const mounted = new Set(options.mounts.mounted(agent))
      for (const serverName of planned) {
        const want = !disabled.has(serverName)
        if (want === mounted.has(serverName)) continue
        try {
          await options.mounts.set(agent, serverName, want)
        } catch (error) {
          options.warn(error)
        }
      }
    }

    // Everything else is hidden through the Agent scope's restriction. Global
    // names are always restrictable; names the Agent sees but the global view
    // lacks come from another scope and may not be, so they are retried without
    // when a call that names them fails as a whole.
    const owned = new Set(planned)
    const wanted = new Map<string, string[]>()
    const globalNames = new Set(options.globalTools())
    if (disabled.size > 0) {
      let visible: Set<string> | undefined
      for (const serverName of disabled) {
        if (owned.has(serverName)) continue
        const prefix = toolPrefix(serverName)
        const names = new Set<string>()
        for (const name of globalNames) {
          if (name.startsWith(prefix)) names.add(name)
        }
        visible ??= new Set(options.agentTools(agent))
        for (const name of visible) {
          if (name.startsWith(prefix) && !globalNames.has(name)) names.add(name)
        }
        if (names.size > 0) wanted.set(serverName, [...names].sort())
      }
    }

    for (const serverName of [...state.restrictions.keys()]) {
      const next = wanted.get(serverName)
      const applied = state.restrictions.get(serverName)
      if (next !== undefined && applied !== undefined
        && applied.names.length === next.length
        && applied.names.every((name, index) => name === next[index])) {
        wanted.delete(serverName)
        continue
      }
      lift(state, serverName)
    }
    if (wanted.size === 0) return

    const scoped = (agent.ctx as unknown as { tools?: ScopedTools }).tools
    if (scoped?.restrict === undefined) {
      options.warn(new Error('dsh-mcp-setting: 当前会话作用域没有 tools.restrict，无法停用 MCP 工具'))
      return
    }
    for (const [serverName, names] of wanted) {
      const globalOnly = names.filter(name => globalNames.has(name))
      try {
        const dispose = scoped.restrict({ deny: names })
        state.restrictions.set(serverName, { names, dispose })
      } catch (error) {
        // A name the Agent's own scope registered makes the whole call fail.
        // Hide what this scope can hide — the process-wide tools — and report
        // that the scope-local ones stay visible.
        if (globalOnly.length === 0 || globalOnly.length === names.length) {
          options.warn(error)
          continue
        }
        try {
          const dispose = scoped.restrict({ deny: globalOnly })
          state.restrictions.set(serverName, { names: globalOnly, dispose })
        } catch (retryError) {
          options.warn(retryError)
        }
        options.warn(error)
      }
    }
  }

  function attach(agent: Agent): Promise<void> {
    if (disposed) return Promise.resolve()
    const existing = states.get(agent)
    if (existing !== undefined) return enqueue(() => applyAgent(agent, existing))
    const state: AgentState = { rootId: options.rootOf(agent), restrictions: new Map() }
    states.set(agent, state)
    return enqueue(async () => {
      if (states.get(agent) === state) await applyAgent(agent, state)
    })
  }

  function detach(agent: Agent): void {
    const state = states.get(agent)
    if (state === undefined) return
    states.delete(agent)
    for (const serverName of [...state.restrictions.keys()]) lift(state, serverName)
  }

  function refresh(): Promise<void> {
    if (disposed) return Promise.resolve()
    return enqueue(async () => {
      for (const [agent, state] of [...states]) {
        if (states.get(agent) !== state) continue
        try {
          await applyAgent(agent, state)
        } catch (error) {
          options.warn(error)
        }
      }
    })
  }

  function schedule(): void {
    if (disposed) return
    if (timer !== undefined) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = undefined
      void refresh().catch((error: unknown) => { options.warn(error) })
    }, debounceMs)
  }

  return {
    attach,
    async attachAll(agents: readonly Agent[]): Promise<void> {
      for (const agent of agents) await attach(agent)
    },
    detach,
    refresh,
    schedule,
    dispose(): void {
      disposed = true
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      for (const state of states.values()) {
        for (const serverName of [...state.restrictions.keys()]) lift(state, serverName)
      }
      states.clear()
    },
  }
}
