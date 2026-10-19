import { describe, expect, it } from 'vitest'
import { parseProjectConfig } from '../src/project-config.ts'

/** One declaration document around a single server body. */
function document(body: Record<string, unknown>): string {
  return JSON.stringify({ mcpServers: { myserver: body } })
}

describe('parseProjectConfig', () => {
  it('builds a stdio config with args, env, and a resolved relative cwd', () => {
    const parsed = parseProjectConfig(document({
      command: 'node',
      args: ['tools/server.js', '--flag'],
      env: { TOKEN: 'x' },
      cwd: 'tools',
      toolCallTimeoutMs: 5000,
      reconnect: { enabled: false },
    }), 'E:/Project/ue')
    expect(parsed.problems).toEqual([])
    expect(parsed.servers).toHaveLength(1)
    expect(parsed.servers[0]?.config).toEqual({
      serverName: 'myserver',
      transport: 'stdio',
      command: 'node',
      args: ['tools/server.js', '--flag'],
      env: { TOKEN: 'x' },
      cwd: 'E:/Project/ue/tools',
      toolCallTimeoutMs: 5000,
      reconnect: { enabled: false },
    })
    expect(parsed.servers[0]?.view).toEqual({
      serverName: 'myserver',
      transport: 'stdio',
      summary: 'node tools/server.js --flag',
      cwd: 'E:/Project/ue/tools',
    })
  })

  it('keeps an absolute cwd and normalizes backslashes', () => {
    const parsed = parseProjectConfig(document({ command: 'node', cwd: 'D:\\work\\srv\\' }), 'E:/Project/ue')
    expect(parsed.servers[0]?.config['cwd']).toBe('D:/work/srv')
    const root = parseProjectConfig(document({ command: 'node', cwd: 'D:\\' }), 'E:/Project/ue')
    expect(root.servers[0]?.config['cwd']).toBe('D:/')
  })

  it('builds an http config from url or an explicit type', () => {
    const byUrl = parseProjectConfig(document({ url: 'http://127.0.0.1:9/mcp', headers: { A: 'b' } }), 'E:/p')
    expect(byUrl.problems).toEqual([])
    expect(byUrl.servers[0]?.config).toEqual({
      serverName: 'myserver',
      transport: 'streamable-http',
      url: 'http://127.0.0.1:9/mcp',
      headers: { A: 'b' },
    })
    expect(byUrl.servers[0]?.view.cwd).toBeNull()
    const byType = parseProjectConfig(document({ type: 'http', url: 'http://127.0.0.1:9/mcp' }), 'E:/p')
    expect(byType.servers[0]?.config['transport']).toBe('streamable-http')
  })

  it('accepts an empty or absent mcpServers object', () => {
    expect(parseProjectConfig('{"mcpServers":{}}', 'E:/p')).toEqual({ servers: [], problems: [] })
    expect(parseProjectConfig('{}', 'E:/p')).toEqual({ servers: [], problems: [] })
  })

  it('reports a malformed document without throwing', () => {
    expect(parseProjectConfig('{', 'E:/p').problems[0]).toContain('不是合法 JSON')
    expect(parseProjectConfig('[]', 'E:/p').problems[0]).toContain('顶层必须是 JSON 对象')
    expect(parseProjectConfig('{"mcpServers":[]}', 'E:/p').problems[0]).toContain('mcpServers 必须是对象')
  })

  it('keeps usable servers beside a rejected declaration', () => {
    const parsed = parseProjectConfig(JSON.stringify({
      mcpServers: {
        good: { command: 'node' },
        bad: { type: 'sse', url: 'http://127.0.0.1:9/sse' },
      },
    }), 'E:/p')
    expect(parsed.servers.map(server => server.serverName)).toEqual(['good'])
    expect(parsed.problems).toHaveLength(1)
    expect(parsed.problems[0]).toContain('不支持传输方式')
  })

  it('rejects invalid declarations with a field-level message', () => {
    const cases: Array<[string, Record<string, unknown>, string]> = [
      ['bad name', { command: 'node' }, '必须匹配'],
      ['srv', { args: ['a'] }, 'command（stdio）或 url'],
      ['srv', { command: 'node', args: 'nope' }, 'args 必须是字符串数组'],
      ['srv', { command: 'node', args: [1] }, 'args[0] 必须是字符串'],
      ['srv', { command: 'node', env: { A: 1 } }, 'env.A 必须是字符串'],
      ['srv', { command: 'node', env: 'nope' }, 'env 必须是对象'],
      ['srv', { command: 'node', cwd: 7 }, 'cwd 必须是非空字符串'],
      ['srv', { url: 'http://x', headers: [] }, 'headers 必须是对象'],
      ['srv', 'nope' as unknown as Record<string, unknown>, '必须是对象'],
    ]
    for (const [name, body, expected] of cases) {
      const parsed = parseProjectConfig(JSON.stringify({ mcpServers: { [name]: body } }), 'E:/p')
      expect(parsed.servers, `${name} ${JSON.stringify(body)}`).toEqual([])
      expect(parsed.problems.join('；'), `${name} ${JSON.stringify(body)}`).toContain(expected)
    }
  })
})
