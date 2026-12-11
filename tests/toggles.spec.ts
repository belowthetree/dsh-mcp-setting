/**
 * Per-conversation MCP switches against fake Agents and a fake scoped tool
 * registry: a switched-off process-wide server is hidden through the Agent
 * scope's restriction, a switched-off Session mount is unmounted, a registry
 * change re-applies only what changed, and one failing server never blocks the
 * others.
 */
import { describe, expect, it } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createToggleManager, serverNameOfTool, toolPrefix, type ToggleManager } from '../src/toggles.ts'

/** One restriction the fake registry accepted or lifted. */
interface Applied {
  agent: string
  deny: readonly string[]
}

/** One mount or unmount the fake Session mounts received. */
interface MountCall {
  agent: string
  serverName: string
  mounted: boolean
}

/** A composition the tests drive. */
interface Harness {
  manager: ToggleManager
  applied: Applied[]
  lifted: Applied[]
  mountCalls: MountCall[]
  mounted: Map<string, Set<string>>
  disabled: Set<string>
  globalTools: string[]
  agentTools: string[]
  planned: string[]
  warnings: unknown[]
  agent: (id: string) => Agent
  settled: () => Promise<void>
}

/** Build the manager over fake Agents whose `tools.restrict` records its calls. */
function harness(debounceMs = 1): Harness {
  const applied: Applied[] = []
  const lifted: Applied[] = []
  const mountCalls: MountCall[] = []
  const mounted = new Map<string, Set<string>>()
  const disabled = new Set<string>()
  const globalTools = ['mcp__alpha__one', 'mcp__alpha__two', 'mcp__beta__one', 'read']
  const agentTools = [...globalTools]
  const planned: string[] = []
  const warnings: unknown[] = []

  const agent = (id: string): Agent => ({
    id,
    ctx: {
      tools: {
        restrict: (filter: { deny?: readonly string[] }): (() => void) => {
          const deny = filter.deny ?? []
          // A name the Agent's own scope registered fails the whole call, the
          // way the real registry refuses scope-local names.
          if (deny.some(name => !globalTools.includes(name))) {
            throw new Error('tools.restrict() names unknown inherited tool')
          }
          applied.push({ agent: id, deny })
          return () => { lifted.push({ agent: id, deny }) }
        },
      },
    },
  } as unknown as Agent)

  const manager = createToggleManager({
    effective: async () => [...disabled],
    rootOf: () => 'root',
    globalTools: () => globalTools,
    agentTools: () => agentTools,
    mounts: {
      planned: () => planned,
      mounted: (target: Agent) => [...mounted.get(String(target.id)) ?? []],
      set: async (target: Agent, serverName: string, want: boolean) => {
        const id = String(target.id)
        const current = mounted.get(id) ?? new Set<string>()
        mounted.set(id, current)
        mountCalls.push({ agent: id, serverName, mounted: want })
        if (want) current.add(serverName)
        else current.delete(serverName)
        return true
      },
    },
    warn: (error: unknown) => { warnings.push(error) },
    debounceMs,
  })

  return {
    manager,
    applied,
    lifted,
    mountCalls,
    mounted,
    disabled,
    globalTools,
    agentTools,
    planned,
    warnings,
    agent,
    settled: async (): Promise<void> => {
      await new Promise((resolve) => { setTimeout(resolve, 10) })
      await manager.refresh()
    },
  }
}

describe('tool names', () => {
  it('reads the server name of an MCP tool name', () => {
    expect(toolPrefix('alpha')).toBe('mcp__alpha__')
    expect(serverNameOfTool('mcp__alpha__one')).toBe('alpha')
    expect(serverNameOfTool('mcp__alpha__')).toBeUndefined()
    expect(serverNameOfTool('mcp__alpha')).toBeUndefined()
    expect(serverNameOfTool('read')).toBeUndefined()
  })
})

describe('conversation switches', () => {
  it('hides a switched-off server through the Agent scope restriction', async () => {
    const h = harness()
    h.disabled.add('alpha')

    await h.manager.attach(h.agent('a'))

    expect(h.applied).toEqual([{ agent: 'a', deny: ['mcp__alpha__one', 'mcp__alpha__two'] }])
    expect(h.lifted).toEqual([])
  })

  it('leaves a conversation that switched nothing unrestricted', async () => {
    const h = harness()

    await h.manager.attach(h.agent('a'))

    expect(h.applied).toEqual([])
  })

  it('lifts the restriction when the conversation turns the server back on', async () => {
    const h = harness()
    h.disabled.add('alpha')
    await h.manager.attach(h.agent('a'))

    h.disabled.clear()
    await h.manager.refresh()

    expect(h.lifted).toEqual([{ agent: 'a', deny: ['mcp__alpha__one', 'mcp__alpha__two'] }])
    expect(h.applied).toHaveLength(1)
  })

  it('re-applies only when a registry change alters the denied tools', async () => {
    const h = harness()
    h.disabled.add('alpha')
    await h.manager.attach(h.agent('a'))

    h.manager.schedule()
    await h.settled()
    expect(h.applied).toHaveLength(1)
    expect(h.lifted).toEqual([])

    h.globalTools.push('mcp__alpha__three')
    h.manager.schedule()
    await h.settled()
    expect(h.lifted).toEqual([{ agent: 'a', deny: ['mcp__alpha__one', 'mcp__alpha__two'] }])
    expect(h.applied[1]).toEqual({ agent: 'a', deny: ['mcp__alpha__one', 'mcp__alpha__three', 'mcp__alpha__two'] })
  })

  it('unmounts a switched-off Session mount and mounts it back', async () => {
    const h = harness()
    h.planned.push('proj')
    h.mounted.set('a', new Set(['proj']))
    h.disabled.add('proj')

    await h.manager.attach(h.agent('a'))
    expect(h.mountCalls).toEqual([{ agent: 'a', serverName: 'proj', mounted: false }])

    h.disabled.clear()
    await h.manager.refresh()
    expect(h.mountCalls[1]).toEqual({ agent: 'a', serverName: 'proj', mounted: true })
    // A Session-scope mount is never restricted: it is started and stopped.
    expect(h.applied).toEqual([])
  })

  it('keeps one failing server from blocking the others', async () => {
    const h = harness()
    h.disabled.add('alpha')
    h.disabled.add('gamma')
    h.agentTools.push('mcp__gamma__local')

    await h.manager.attach(h.agent('a'))

    expect(h.applied).toEqual([{ agent: 'a', deny: ['mcp__alpha__one', 'mcp__alpha__two'] }])
    expect(h.warnings).toHaveLength(1)
  })

  it('falls back to the process-wide tools when a scope-local name fails the call', async () => {
    const h = harness()
    h.disabled.add('gamma')
    h.globalTools.push('mcp__gamma__global')
    h.agentTools.push('mcp__gamma__global', 'mcp__gamma__local')

    await h.manager.attach(h.agent('a'))

    expect(h.applied).toEqual([{ agent: 'a', deny: ['mcp__gamma__global'] }])
    expect(h.warnings).toHaveLength(1)
  })

  it('releases one Agent on detach and every Agent on disposal', async () => {
    const h = harness()
    h.disabled.add('alpha')
    const a = h.agent('a')
    const b = h.agent('b')
    await h.manager.attach(a)
    await h.manager.attach(b)

    h.manager.detach(a)
    expect(h.lifted.map(entry => entry.agent)).toEqual(['a'])

    h.manager.dispose()
    expect(h.lifted.map(entry => entry.agent)).toEqual(['a', 'b'])

    // A disposed manager ignores later work.
    await h.manager.attach(h.agent('c'))
    h.manager.schedule()
    await new Promise((resolve) => { setTimeout(resolve, 10) })
    expect(h.applied).toHaveLength(2)
  })
})
