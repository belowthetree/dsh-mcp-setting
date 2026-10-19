/**
 * Per-session mounting of workspace-scoped MCP servers.
 *
 * Two sources feed one Session: the workspace rules stored in the plugin's
 * rules file (a row id plus path patterns) and the Session directory's own
 * `.dsh/mcp.json`, which the Host only offers once that workspace is trusted.
 * Neither is loaded process-wide: this runtime listens to the serial
 * `agent/created` event, resolves both sources for the Session's working
 * directory, and mounts the real `@deepseek-ai/dsh-mcp-client` plugin into a
 * scope minted for that Agent (`@deepseek-ai/dsh-scope`), so the servers' tools
 * exist only for that Session and are unloaded with it.
 *
 * Failure containment: a rules read, config read, import, or server start
 * failure is reported through `warn` and never rejects Agent creation. A
 * Session whose servers all fail keeps running without them.
 *
 * @module dsh-mcp-setting/runtime
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Scope } from '@deepseek-ai/dsh-scope'
import type { WorkspaceRulesDocument } from './workspaces.ts'
import { emptyRules, matchServerIds } from './workspaces.ts'

/**
 * The mountable surface of the mcp-client module: the plugin identity and body
 * plus its config schema. Tests substitute a stub over this surface.
 */
export type McpClientModule = Pick<typeof import('@deepseek-ai/dsh-mcp-client'), 'name' | 'apply' | 'Config'>
/** The scope factory (a seam so tests can inject their own). */
export type CreateScope = typeof import('@deepseek-ai/dsh-scope')['createScope']

/** One workspace's trusted servers, resolved for a Session's directory. */
export interface ProjectMount {
  /** Workspace directory the declarations came from (used in diagnostics). */
  dir: string
  /** Validated server configs in declaration order. */
  servers: readonly { serverName: string; config: Record<string, unknown> }[]
}

/** Host-provided reads and diagnostics the runtime depends on. */
export interface WorkspaceRuntimeOptions {
  /** Current rules document; a rejection is reported and treated as no rules. */
  rules: () => Promise<WorkspaceRulesDocument>
  /**
   * Stored mcp-client configs for the given row ids, read from the patch
   * layers that apply to the running profile. Ids absent here are skipped.
   */
  serverConfigs: (ids: readonly string[]) => Promise<ReadonlyMap<string, Record<string, unknown>>>
  /**
   * Servers declared by the working directory's `.dsh/mcp.json`, when that
   * workspace is trusted; undefined mounts none. Omitted in compositions
   * without project detection.
   */
  projectServers?: (cwd: string) => Promise<ProjectMount | undefined>
  /** Failure sink; the runtime never throws out of an Agent lifecycle event. */
  warn: (error: unknown) => void
  /** Mount subagent Sessions too; omitted mounts root Sessions only. */
  includeSubagents?: boolean
  /** Fold case when matching paths; omitted follows the host platform. */
  caseInsensitive?: boolean
  /** Test seam: how the mcp-client module is imported. */
  loadMcpClient?: () => Promise<McpClientModule>
  /** Test seam: how an Agent scope is minted. */
  createScope?: CreateScope
}

/** The mounted runtime, owned by the plugin fiber that created it. */
export interface WorkspaceRuntime {
  /**
   * Live Sessions currently mounting one workspace-scoped server.
   * @param serverId - the mcp-client row id.
   * @returns the session count.
   */
  sessionsUsing(serverId: string): number
  /**
   * Server names this Agent currently mounts in its own scope, from workspace
   * rules and from its workspace's `.dsh/mcp.json`.
   * @param agent - the Session's Agent.
   * @returns the mounted server names, in mount order.
   */
  mountedServers(agent: Agent): readonly string[]
  /**
   * Mount matching servers into Agents that already exist. A reload disposes
   * the earlier instance together with its mounts while the Sessions stay
   * open; this restores them instead of waiting for each Session's next Agent.
   * @returns how many Agents gained a mount.
   */
  reconcile(): Promise<number>
  /** Dispose every Session mount (plugin unload or reload). */
  dispose(): Promise<void>
}

/** One Agent's live mount. */
interface MountRecord {
  scope: Scope
  /** Row ids of the workspace rules this mount serves (the page counts them). */
  ruleIds: string[]
  /** Every server name mounted in the Agent's scope, rules and workspace files. */
  serverNames: string[]
}

/** One server the runtime decided to mount, with its provenance. */
interface PlannedServer {
  serverName: string
  config: Record<string, unknown>
  /** Row id when the server came from a workspace rule. */
  ruleId: string | undefined
}

/** Read a config's declared serverName, when it carries one. */
function serverNameOf(config: Record<string, unknown>): string | undefined {
  const value = config['serverName']
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/** Read one optional service without declaring an injection. */
function getService(ctx: Context, key: string): unknown {
  return (ctx as unknown as { get?: (name: string) => unknown }).get?.(key)
}

/**
 * Resolve one Agent's working directory: the Session projection when the
 * harness provides the working-directory service, else the Session's original
 * project. The projection reflects a directory the Session changed into
 * mid-conversation; the header only ever holds the project it started in.
 * @param ctx - plugin context carrying optional services.
 * @param agent - the Agent whose Session is read.
 * @returns the absolute directory, or undefined when neither source has one.
 */
export function workingDirectoryOf(ctx: Context, agent: Agent): string | undefined {
  const service = getService(ctx, 'workingDirectory') as { get?: (session: unknown) => unknown } | undefined
  const current = service?.get?.(agent.session)
  if (typeof current === 'string' && current.length > 0) return current
  const original = agent.session.header.cwd
  return typeof original === 'string' && original.length > 0 ? original : undefined
}

/**
 * Create the workspace runtime and attach its Agent lifecycle listeners.
 * @param ctx - plugin context; minted scopes are disposed with it.
 * @param options - Host reads, diagnostics, and test seams.
 * @returns the runtime handle the plugin disposes on unload.
 */
export function createWorkspaceRuntime(ctx: Context, options: WorkspaceRuntimeOptions): WorkspaceRuntime {
  const { warn } = options
  const includeSubagents = options.includeSubagents ?? false
  const caseInsensitive = options.caseInsensitive ?? process.platform === 'win32'
  const mounts = new Map<Agent, MountRecord>()
  const usage = new Map<string, number>()
  let clientModule: McpClientModule | undefined
  let scopeFactory: CreateScope | undefined

  /** Import (and cache) the mcp-client module namespace. */
  async function loadClient(): Promise<McpClientModule> {
    clientModule ??= await (options.loadMcpClient ?? (() => import('@deepseek-ai/dsh-mcp-client')))()
    return clientModule
  }

  /** Import (and cache) the scope factory. */
  async function loadCreateScope(): Promise<CreateScope> {
    scopeFactory ??= options.createScope ?? (await import('@deepseek-ai/dsh-scope')).createScope
    return scopeFactory
  }

  /** Count one server up or down for a Session that starts or stops using it. */
  function track(serverId: string, delta: number): void {
    const next = (usage.get(serverId) ?? 0) + delta
    if (next <= 0) usage.delete(serverId)
    else usage.set(serverId, next)
  }

  /** Release one Agent's mounts and its server counts. */
  async function closeAgent(agent: Agent): Promise<void> {
    const record = mounts.get(agent)
    if (record === undefined) return
    mounts.delete(agent)
    for (const serverId of record.ruleIds) track(serverId, -1)
    await record.scope.dispose()
  }

  /**
   * Collect the servers one Session should mount: the workspace rules that
   * match its directory first, then the workspace's own `.dsh/mcp.json`. The
   * two sources are independent — one failing must not hide the other.
   * @param cwd - the Session's working directory.
   * @returns the planned servers, in mount order.
   */
  async function planFor(cwd: string): Promise<PlannedServer[]> {
    let rules: WorkspaceRulesDocument = emptyRules()
    try {
      rules = await options.rules()
    } catch (error) {
      warn(error)
    }
    const matching = matchServerIds(rules, cwd, caseInsensitive)
    let configs: ReadonlyMap<string, Record<string, unknown>> = new Map()
    if (matching.length > 0) {
      try {
        configs = await options.serverConfigs(matching)
      } catch (error) {
        warn(error)
      }
    }
    let project: ProjectMount | undefined
    try {
      project = await options.projectServers?.(cwd)
    } catch (error) {
      warn(error)
    }
    // One Session scope holds one namespace per server name: a row server wins
    // over a workspace declaration, and the loser is reported, never shadowed
    // silently.
    const plan: PlannedServer[] = []
    const claimed = new Map<string, string>()
    for (const id of matching) {
      const config = configs.get(id)
      if (config === undefined) continue
      const serverName = serverNameOf(config) ?? id
      const owner = claimed.get(serverName)
      if (owner !== undefined) {
        warn(new Error(`serverName「${serverName}」已被${owner}占用，规则「${id}」已跳过`))
        continue
      }
      claimed.set(serverName, `规则「${id}」`)
      plan.push({ serverName, config, ruleId: id })
    }
    for (const server of project?.servers ?? []) {
      const owner = claimed.get(server.serverName)
      if (owner !== undefined) {
        warn(new Error(`${project?.dir ?? ''}/.dsh/mcp.json 的 serverName「${server.serverName}」已被${owner}占用，已跳过`))
        continue
      }
      claimed.set(server.serverName, `${project?.dir ?? ''} 的 .dsh/mcp.json`)
      plan.push({ serverName: server.serverName, config: server.config, ruleId: undefined })
    }
    return plan
  }

  /**
   * Mount every server planned for one Agent. Every failure path returns
   * instead of throwing, because the caller runs inside Agent creation.
   * @param agent - the newly created or resumed Agent.
   * @param signal - creation cancellation; an aborted signal mounts nothing.
   */
  async function mountAgent(agent: Agent, signal: AbortSignal | undefined): Promise<void> {
    // Read through a closure so control-flow narrowing of `signal` cannot hide
    // a later abort between the awaited steps.
    const aborted = (): boolean => signal?.aborted === true
    if (mounts.has(agent)) return
    if (!includeSubagents && agent.session.header.parentSession !== undefined) return
    if (aborted()) return
    const cwd = workingDirectoryOf(ctx, agent)
    if (cwd === undefined) return
    const plan = await planFor(cwd)
    if (plan.length === 0 || aborted()) return
    let scope: Scope
    try {
      scope = (await loadCreateScope())(ctx, agent)
    } catch (error) {
      warn(error)
      return
    }
    let module: McpClientModule
    try {
      module = await loadClient()
    } catch (error) {
      warn(error)
      await scope.dispose()
      return
    }
    const mountedRuleIds: string[] = []
    const mountedNames: string[] = []
    let mountedCount = 0
    for (const server of plan) {
      if (aborted()) break
      try {
        await scope.ctx.plugin(module, module.Config(server.config as Parameters<McpClientModule['Config']>[0]))
        mountedCount += 1
        mountedNames.push(server.serverName)
        if (server.ruleId !== undefined) mountedRuleIds.push(server.ruleId)
      } catch (error) {
        // One server that fails to start must not take the Session's other
        // servers (or the Session itself) down with it.
        warn(error)
      }
    }
    if (mountedCount === 0 || aborted()) {
      // Nothing mounted at all, or the creation was cancelled while the last
      // server was starting: release the scope instead of owning a dead one.
      await scope.dispose()
      return
    }
    mounts.set(agent, { scope, ruleIds: mountedRuleIds, serverNames: mountedNames })
    for (const serverId of mountedRuleIds) track(serverId, 1)
  }

  ctx.on('agent/created', async ({ agent, signal }): Promise<undefined> => {
    try {
      await mountAgent(agent, signal)
    } catch (error) {
      warn(error)
    }
    return undefined
  })

  ctx.on('agent/disposed', ({ agent }) => {
    void closeAgent(agent).catch((error: unknown) => { warn(error) })
  })

  /** Structural Agent-registry surface (the registry type is not a dependency). */
  interface AgentRegistryProbe {
    list?: () => readonly Agent[]
  }

  /**
   * Mount for Agents that already exist, for compositions that load this
   * runtime after those Sessions started.
   * @returns how many Agents gained a mount.
   */
  async function reconcile(): Promise<number> {
    const registry = getService(ctx, 'agents') as AgentRegistryProbe | undefined
    const agents = registry?.list?.()
    if (agents === undefined) return 0
    let mounted = 0
    for (const agent of agents) {
      if (mounts.has(agent)) continue
      const size = mounts.size
      try {
        await mountAgent(agent, undefined)
      } catch (error) {
        warn(error)
        continue
      }
      if (mounts.size > size) mounted += 1
    }
    return mounted
  }

  return {
    sessionsUsing: (serverId: string): number => usage.get(serverId) ?? 0,
    mountedServers: (agent: Agent): readonly string[] => mounts.get(agent)?.serverNames ?? [],
    reconcile,
    async dispose(): Promise<void> {
      const records = [...mounts.values()]
      mounts.clear()
      usage.clear()
      for (const record of records) {
        try {
          await record.scope.dispose()
        } catch (error) {
          warn(error)
        }
      }
    },
  }
}
