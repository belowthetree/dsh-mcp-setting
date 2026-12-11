/**
 * Per-session mount runtime, exercised against a real cordis Context and the
 * real `@deepseek-ai/dsh-scope` factory: only the mcp-client module and the
 * Agent are stand-ins, so scope creation, plugin mounting, and disposal are
 * the production code paths.
 */
import { Context } from '@deepseek-ai/cordis'
import { scopeOf, scopeTarget } from '@deepseek-ai/dsh-scope'
import type { Agent, SessionStartSource } from '@deepseek-ai/dsh-agent'
import Schema from '@deepseek-ai/schemastery'
import { describe, expect, it } from 'vitest'
import { createWorkspaceRuntime, type McpClientModule, type ProjectMount, type WorkspaceRuntime } from '../src/runtime.ts'
import { emptyRules, withRule, type WorkspaceRulesDocument } from '../src/workspaces.ts'

/** Minimal Agent stand-in: the runtime reads only the Session header. */
interface AgentStub {
  session: { header: { cwd?: string; parentSession?: unknown } }
}

/** Build the Session header shape the runtime inspects. */
function stubAgent(cwd: string, parentSession?: string): AgentStub {
  return {
    session: { header: { cwd, ...parentSession === undefined ? {} : { parentSession } } },
  }
}

/** What one stub mount observed. */
interface MountLog {
  mounted: string[]
  disposed: string[]
  contexts: Context[]
  failing: Set<string>
}

/**
 * A stub mcp-client module: `Config` is a real Schemastery schema (Cordis
 * validates plugin config through the Standard Schema interface), activation
 * is recorded, and disposal runs through the real Cordis effect.
 * @param log - shared observation record.
 * @returns a module namespace shaped like `@deepseek-ai/dsh-mcp-client`.
 */
function stubModule(log: MountLog): McpClientModule {
  const StubConfig = Schema.object({
    transport: Schema.string(),
    serverName: Schema.string(),
    command: Schema.string(),
  })
  return {
    // The real module declares the literal name; the stub plays that role.
    name: 'mcp-client',
    Config: StubConfig as McpClientModule['Config'],
    apply: async (ctx, config) => {
      if (log.failing.has(config.serverName)) throw new Error(`stub start failure: ${config.serverName}`)
      log.mounted.push(config.serverName)
      log.contexts.push(ctx)
      ctx.effect(() => () => { log.disposed.push(config.serverName) })
    },
  }
}

/** One test composition: a real Context, the runtime, and its observable state. */
interface Harness {
  ctx: Context
  runtime: WorkspaceRuntime
  log: MountLog
  warnings: unknown[]
  setRules: (next: WorkspaceRulesDocument) => void
  setConfigs: (next: Record<string, Record<string, unknown>>) => void
}

/**
 * Mount the runtime over a real Context.
 * @param options - optional composition switches.
 * @returns the harness handles.
 */
function harness(options?: { includeSubagents?: boolean; project?: (cwd: string) => Promise<ProjectMount | undefined>; liveAgents?: AgentStub[]; disabled?: (agent: Agent) => Promise<readonly string[]> }): Harness {
  const ctx = new Context()
  const log: MountLog = { mounted: [], disposed: [], contexts: [], failing: new Set() }
  const warnings: unknown[] = []
  let rules = emptyRules()
  let configs = new Map<string, Record<string, unknown>>()
  if (options?.liveAgents !== undefined) {
    // The real registry exposes `list()`; the runtime reads it through the
    // optional service probe, so a structural stub is the whole surface.
    ctx.provide('agents', { list: () => options.liveAgents })
  }
  const runtime = createWorkspaceRuntime(ctx, {
    rules: async () => rules,
    serverConfigs: async ids => new Map(ids.flatMap(id => configs.has(id) ? [[id, configs.get(id) as Record<string, unknown>]] : [])),
    warn: error => { warnings.push(error) },
    loadMcpClient: async () => stubModule(log),
    ...options?.includeSubagents === true ? { includeSubagents: true } : {},
    ...options?.project === undefined ? {} : { projectServers: options.project },
    ...options?.disabled === undefined ? {} : { disabled: options.disabled },
  })
  return {
    ctx,
    runtime,
    log,
    warnings,
    setRules: next => { rules = next },
    setConfigs: next => { configs = new Map(Object.entries(next)) },
  }
}

/** Dispatch the serial `agent/created` event the Agent registry raises. */
function created(ctx: Context, stub: AgentStub, source: SessionStartSource = 'startup'): Promise<unknown> {
  // The real Agent is assignable to AgentStub, so this checked downcast is what
  // the registry itself does when it announces a live Agent.
  const agent = stub as Agent
  return ctx.serial(scopeTarget(agent, undefined), 'agent/created', { agent, source })
}

/** Dispatch the `agent/disposed` event the Agent registry emits. */
function disposed(ctx: Context, stub: AgentStub): void {
  const agent = stub as Agent
  ctx.emit(scopeTarget(agent, undefined), 'agent/disposed', { agent })
}

/** One stored stdio config for a stub server. */
function config(serverName: string): Record<string, unknown> {
  return { transport: 'stdio', serverName, command: 'node' }
}

describe('workspace runtime', () => {
  it('mounts a matching server into the Session scope only', async () => {
    const h = harness()
    h.setRules(withRule(emptyRules(), 'ue-mcp', ['E:/Project/ue']))
    h.setConfigs({ 'ue-mcp': config('ue') })
    const agent = stubAgent('E:/Project/ue/Source')

    await created(h.ctx, agent)

    expect(h.log.mounted).toEqual(['ue'])
    expect(h.runtime.sessionsUsing('ue-mcp')).toBe(1)
    // The mcp-client's registrations are agent-local: its context carries the
    // Agent as its scope tag, which is what makes the tools session-only.
    expect(scopeOf(h.log.contexts[0] as Context)).toBe(agent as Agent)
  })

  it('mounts nothing outside every pattern', async () => {
    const h = harness()
    h.setRules(withRule(emptyRules(), 'ue-mcp', ['E:/Project/ue']))
    h.setConfigs({ 'ue-mcp': config('ue') })

    await created(h.ctx, stubAgent('E:/Other/project'))

    expect(h.log.mounted).toEqual([])
    expect(h.runtime.sessionsUsing('ue-mcp')).toBe(0)
  })

  it('skips rules whose row config is absent', async () => {
    const h = harness()
    h.setRules(withRule(withRule(emptyRules(), 'gone', ['E:/Project/ue']), 'kept', ['E:/Project/ue']))
    h.setConfigs({ kept: config('kept') })

    await created(h.ctx, stubAgent('E:/Project/ue'))

    expect(h.log.mounted).toEqual(['kept'])
    expect(h.runtime.sessionsUsing('gone')).toBe(0)
  })

  it('leaves subagent Sessions alone unless configured otherwise', async () => {
    const root = harness()
    root.setRules(withRule(emptyRules(), 'ue-mcp', ['E:/Project/ue']))
    root.setConfigs({ 'ue-mcp': config('ue') })
    await created(root.ctx, stubAgent('E:/Project/ue', 'parent-session'))
    expect(root.log.mounted).toEqual([])

    const nested = harness({ includeSubagents: true })
    nested.setRules(withRule(emptyRules(), 'ue-mcp', ['E:/Project/ue']))
    nested.setConfigs({ 'ue-mcp': config('ue') })
    await created(nested.ctx, stubAgent('E:/Project/ue', 'parent-session'))
    expect(nested.log.mounted).toEqual(['ue'])
  })

  it('mounts nothing when the Session has no working directory', async () => {
    const h = harness()
    h.setRules(withRule(emptyRules(), 'ue-mcp', ['E:/Project/ue']))
    h.setConfigs({ 'ue-mcp': config('ue') })

    await created(h.ctx, stubAgent(''))

    expect(h.log.mounted).toEqual([])
  })

  it('keeps the Session alive when one server fails to start', async () => {
    const h = harness()
    h.setRules(withRule(withRule(emptyRules(), 'broken', ['E:/Project/ue']), 'healthy', ['E:/Project/ue']))
    h.setConfigs({ broken: config('broken'), healthy: config('healthy') })
    h.log.failing.add('broken')

    await expect(created(h.ctx, stubAgent('E:/Project/ue'))).resolves.toBeUndefined()

    expect(h.log.mounted).toEqual(['healthy'])
    expect(h.warnings).toHaveLength(1)
    expect(h.runtime.sessionsUsing('healthy')).toBe(1)
    expect(h.runtime.sessionsUsing('broken')).toBe(0)
  })

  it('reports a rules read failure without failing creation', async () => {
    const ctx = new Context()
    const warnings: unknown[] = []
    createWorkspaceRuntime(ctx, {
      rules: async () => { throw new Error('rules unreadable') },
      serverConfigs: async () => new Map(),
      warn: error => { warnings.push(error) },
      loadMcpClient: async () => stubModule({ mounted: [], disposed: [], contexts: [], failing: new Set() }),
    })

    await expect(created(ctx, stubAgent('E:/Project/ue'))).resolves.toBeUndefined()
    expect(warnings).toHaveLength(1)
  })

  it('releases the mounts when the Session is disposed', async () => {
    const h = harness()
    h.setRules(withRule(emptyRules(), 'ue-mcp', ['E:/Project/ue']))
    h.setConfigs({ 'ue-mcp': config('ue') })
    const agent = stubAgent('E:/Project/ue')
    await created(h.ctx, agent)

    disposed(h.ctx, agent)

    await expect.poll(() => h.runtime.sessionsUsing('ue-mcp')).toBe(0)
    expect(h.log.disposed).toEqual(['ue'])
  })

  it('releases every mount when the plugin unloads', async () => {
    const h = harness()
    h.setRules(withRule(emptyRules(), 'ue-mcp', ['E:/Project/ue']))
    h.setConfigs({ 'ue-mcp': config('ue') })
    await created(h.ctx, stubAgent('E:/Project/ue'))

    await h.runtime.dispose()

    expect(h.runtime.sessionsUsing('ue-mcp')).toBe(0)
    expect(h.log.disposed).toEqual(['ue'])
  })
})

describe('workspace configuration files', () => {
  /** One trusted workspace declaration served by the project seam. */
  function project(dir: string, servers: Array<[string, string]>): (cwd: string) => Promise<ProjectMount | undefined> {
    return async (cwd: string) => cwd.startsWith(dir)
      ? { dir, servers: servers.map(([serverName, command]) => ({ serverName, config: { transport: 'stdio', serverName, command } })) }
      : undefined
  }

  it('mounts a trusted workspace declaration beside the matching rules', async () => {
    const h = harness({ project: project('E:/Project/ue', [['ue-assets', 'node']]) })
    h.setRules(withRule(emptyRules(), 'ue-mcp', ['E:/Project/ue']))
    h.setConfigs({ 'ue-mcp': config('ue') })

    await created(h.ctx, stubAgent('E:/Project/ue/Source'))

    expect(h.log.mounted).toEqual(['ue', 'ue-assets'])
    expect(h.runtime.sessionsUsing('ue-mcp')).toBe(1)
  })

  it('mounts a workspace declaration when no rule matches', async () => {
    const h = harness({ project: project('E:/Project/ue', [['ue-assets', 'node']]) })

    await created(h.ctx, stubAgent('E:/Project/ue'))

    expect(h.log.mounted).toEqual(['ue-assets'])
  })

  it('skips a declaration whose serverName a rule already claimed', async () => {
    const h = harness({ project: project('E:/Project/ue', [['ue', 'node']]) })
    h.setRules(withRule(emptyRules(), 'ue-mcp', ['E:/Project/ue']))
    h.setConfigs({ 'ue-mcp': config('ue') })

    await created(h.ctx, stubAgent('E:/Project/ue'))

    expect(h.log.mounted).toEqual(['ue'])
    expect(h.warnings).toHaveLength(1)
    expect(String(h.warnings[0])).toContain('已被')
  })

  it('reports the server names one Session mounts', async () => {
    const h = harness({ project: project('E:/Project/ue', [['ue-assets', 'node']]) })
    h.setRules(withRule(emptyRules(), 'ue-mcp', ['E:/Project/ue']))
    h.setConfigs({ 'ue-mcp': config('ue') })
    const agent = stubAgent('E:/Project/ue')

    expect(h.runtime.mountedServers(agent as Agent)).toEqual([])
    await created(h.ctx, agent)

    expect(h.runtime.mountedServers(agent as Agent)).toEqual(['ue', 'ue-assets'])
  })

  it('reports a workspace declaration whose serverName a rule already claimed', async () => {
    const h = harness({ project: project('E:/Project/ue', [['ue', 'node']]) })
    h.setRules(withRule(emptyRules(), 'ue-mcp', ['E:/Project/ue']))
    h.setConfigs({ 'ue-mcp': config('ue') })
    const agent = stubAgent('E:/Project/ue')

    await created(h.ctx, agent)

    expect(h.runtime.mountedServers(agent as Agent)).toEqual(['ue'])
  })

  it('contains a workspace-config read failure and still mounts the rules', async () => {
    const h = harness({ project: async () => { throw new Error('project unreadable') } })
    h.setRules(withRule(emptyRules(), 'ue-mcp', ['E:/Project/ue']))
    h.setConfigs({ 'ue-mcp': config('ue') })

    await expect(created(h.ctx, stubAgent('E:/Project/ue'))).resolves.toBeUndefined()

    expect(h.log.mounted).toEqual(['ue'])
    expect(h.warnings).toHaveLength(1)
  })

  it('mounts for Agents that already exist when the runtime loads', async () => {
    const agent = stubAgent('E:/Project/ue/Source')
    const h = harness({ liveAgents: [agent] })
    h.setRules(withRule(emptyRules(), 'ue-mcp', ['E:/Project/ue']))
    h.setConfigs({ 'ue-mcp': config('ue') })

    await expect(h.runtime.reconcile()).resolves.toBe(1)

    expect(h.log.mounted).toEqual(['ue'])
    expect(h.runtime.mountedServers(agent as Agent)).toEqual(['ue'])
  })

  it('reconcile leaves an Agent that already mounted alone', async () => {
    const agent = stubAgent('E:/Project/ue')
    const h = harness({ liveAgents: [agent] })
    h.setRules(withRule(emptyRules(), 'ue-mcp', ['E:/Project/ue']))
    h.setConfigs({ 'ue-mcp': config('ue') })
    await created(h.ctx, agent)

    await expect(h.runtime.reconcile()).resolves.toBe(0)

    expect(h.log.mounted).toEqual(['ue'])
  })

  it('reconcile is a no-op without an Agent registry', async () => {
    const h = harness()
    h.setRules(withRule(emptyRules(), 'ue-mcp', ['E:/Project/ue']))
    h.setConfigs({ 'ue-mcp': config('ue') })

    await expect(h.runtime.reconcile()).resolves.toBe(0)

    expect(h.log.mounted).toEqual([])
  })
})

describe('conversation switches', () => {
  it('holds back a server the conversation switched off', async () => {
    const h = harness({ disabled: async () => ['ue'] })
    h.setRules(withRule(emptyRules(), 'ue-mcp', ['E:/Project/ue']))
    h.setConfigs({ 'ue-mcp': config('ue') })
    const agent = stubAgent('E:/Project/ue')

    await created(h.ctx, agent)

    expect(h.log.mounted).toEqual([])
    expect(h.runtime.mountedServers(agent as Agent)).toEqual([])
    expect(h.runtime.plannedServers(agent as Agent)).toEqual(['ue'])
    expect(h.runtime.sessionsUsing('ue-mcp')).toBe(0)
  })

  it('mounts and unmounts one server without touching the others', async () => {
    const h = harness()
    h.setRules(withRule(withRule(emptyRules(), 'a', ['E:/Project/ue']), 'b', ['E:/Project/ue']))
    h.setConfigs({ a: config('a'), b: config('b') })
    const agent = stubAgent('E:/Project/ue')
    await created(h.ctx, agent)
    expect(h.log.mounted).toEqual(['a', 'b'])

    await expect(h.runtime.setServerMounted(agent as Agent, 'a', false)).resolves.toBe(true)
    expect(h.log.disposed).toEqual(['a'])
    expect(h.runtime.mountedServers(agent as Agent)).toEqual(['b'])
    expect(h.runtime.sessionsUsing('a')).toBe(0)
    expect(h.runtime.sessionsUsing('b')).toBe(1)

    await expect(h.runtime.setServerMounted(agent as Agent, 'a', true)).resolves.toBe(true)
    expect(h.log.mounted).toEqual(['a', 'b', 'a'])
    expect(h.runtime.mountedServers(agent as Agent)).toEqual(['b', 'a'])
    expect(h.runtime.sessionsUsing('a')).toBe(1)
  })

  it('releases the scope with the last server and mints a new one for a later mount', async () => {
    const h = harness()
    h.setRules(withRule(emptyRules(), 'a', ['E:/Project/ue']))
    h.setConfigs({ a: config('a') })
    const agent = stubAgent('E:/Project/ue')
    await created(h.ctx, agent)

    await h.runtime.setServerMounted(agent as Agent, 'a', false)
    expect(h.log.disposed).toEqual(['a'])

    await h.runtime.setServerMounted(agent as Agent, 'a', true)
    expect(h.log.mounted).toEqual(['a', 'a'])
    expect(h.log.contexts).toHaveLength(2)
    expect(scopeOf(h.log.contexts[1] as Context)).toBe(agent as Agent)
  })

  it('reports a server it does not plan for the Agent', async () => {
    const h = harness()
    const agent = stubAgent('E:/Project/ue')
    await created(h.ctx, agent)

    await expect(h.runtime.setServerMounted(agent as Agent, 'ghost', true)).resolves.toBe(false)
  })

  it('counts only Agents that gained a mount when reconciling', async () => {
    const held = stubAgent('E:/Project/ue')
    const h = harness({ liveAgents: [held], disabled: async () => ['ue'] })
    h.setRules(withRule(emptyRules(), 'ue-mcp', ['E:/Project/ue']))
    h.setConfigs({ 'ue-mcp': config('ue') })

    await expect(h.runtime.reconcile()).resolves.toBe(0)
    expect(h.runtime.plannedServers(held as Agent)).toEqual(['ue'])
  })
})

describe('real mcp-client contract', () => {
  it('accepts a stored row config and fills the mount defaults', async () => {
    const module = await import('@deepseek-ai/dsh-mcp-client')
    const validated = module.Config({
      transport: 'stdio',
      serverName: 'ue',
      command: 'node',
      args: ['server.js'],
      cwd: 'E:/Project/ue',
    })
    expect(validated).toMatchObject({
      transport: 'stdio',
      serverName: 'ue',
      command: 'node',
      args: ['server.js'],
      cwd: 'E:/Project/ue',
      failOnStartupError: false,
    })
  })
})
