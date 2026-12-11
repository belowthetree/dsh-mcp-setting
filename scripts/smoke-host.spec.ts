/**
 * Host-half smoke for the DSH 0.2.0-rc.2 surface, run through the smoke vitest
 * config (`scripts/smoke.vitest.config.ts`). Unlike `tests/`, this suite
 * imports `src/index.ts` — the real plugin body — against a stubbed plugin
 * context, then drives its `/dsh-mcp-setting/api/*` route handler end to end
 * over a temporary harness home. It exercises the 0.2.0-rc.2 seams the plugin
 * depends on: `ctx.webServer.register({ kind: 'prefix', ... })`, `ctx.effect`,
 * `ctx.logger`, `resolveDshHome`, and the YAML files on disk.
 */
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

/** The prefix route the plugin registers, captured from its ctx.effect call. */
interface CapturedRoute {
  kind: string
  path: string
  handler: (req: unknown, res: unknown) => Promise<void>
}

/** One decoded API reply. */
interface Reply {
  status: number
  body: Record<string, unknown>
}

/** Captured route state; assigned by the stubbed web server service. */
const state: {
  route?: CapturedRoute
  disposals: number
  listeners: Map<string, Array<(...args: never[]) => unknown>>
  /** Optional services the Host probes structurally (`ctx.get`). */
  services: Record<string, unknown>
} = { disposals: 0, listeners: new Map(), services: {} }

let home: string

/**
 * Build the request/response pair the route handler expects: a loopback Host
 * header, an async-iterable JSON body, and a response that records the write.
 * @param method - HTTP method.
 * @param path - request path, including the API prefix.
 * @param payload - JSON body for methods that carry one.
 * @returns the fake request, its response, and a promise of the decoded reply.
 */
function call(method: string, path: string, payload?: unknown): { req: unknown; res: unknown; reply: Promise<Reply> } {
  const text = payload === undefined ? '' : JSON.stringify(payload)
  const req = {
    method,
    url: path,
    headers: { host: '127.0.0.1:19387', 'content-type': 'application/json' },
    async *[Symbol.asyncIterator]() {
      if (text.length > 0) yield Buffer.from(text, 'utf8')
    },
  }
  let settle: (reply: Reply) => void = () => {}
  const reply = new Promise<Reply>((resolve) => { settle = resolve })
  const res = {
    status: 0,
    writeHead(status: number) {
      this.status = status
      return this
    },
    end(chunk: string) {
      settle({ status: this.status, body: JSON.parse(chunk) as Record<string, unknown> })
    },
  }
  return { req, res, reply }
}

/**
 * Run one API call through the registered route handler.
 * @param method - HTTP method.
 * @param path - request path, including the API prefix.
 * @param payload - JSON body for methods that carry one.
 * @returns the decoded reply.
 */
async function api(method: string, path: string, payload?: unknown): Promise<Reply> {
  const route = state.route
  if (route === undefined) throw new Error('plugin did not register a route')
  const { req, res, reply } = call(method, path, payload)
  await route.handler(req, res)
  return reply
}

/** The servers array of an ok list reply. */
function servers(reply: Reply): Array<Record<string, unknown>> {
  return reply.body['servers'] as Array<Record<string, unknown>>
}

/** The two fixture rows as the composed loader reports them (both activated). */
function loaderEntries(): unknown[] {
  return [
    {
      options: {
        id: 'mcp-existing',
        name: '@deepseek-ai/dsh-mcp-client',
        config: { serverName: 'existing', transport: 'stdio', command: 'npx', args: ['-y', 'existing-mcp'] },
      },
      fiber: {},
    },
    {
      options: {
        id: 'mcp-profile',
        name: '@deepseek-ai/dsh-mcp-client',
        config: { serverName: 'profileone', transport: 'streamable-http', url: 'http://127.0.0.1:9998/mcp' },
      },
      fiber: {},
    },
  ]
}

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), 'dsh-mcp-setting-smoke-'))
  await mkdir(join(home, 'profiles', 'web'), { recursive: true })
  await writeFile(join(home, 'cordis.patch.yml'), [
    '# home layer',
    '- insert:',
    "    - id: mcp-existing",
    "      name: '@deepseek-ai/dsh-mcp-client'",
    '      config:',
    '        serverName: existing',
    '        transport: stdio',
    '        command: npx',
    '        args:',
    '          - -y',
    '          - existing-mcp',
    '',
  ].join('\n'), 'utf8')
  await writeFile(join(home, 'profiles', 'web', 'cordis.patch.yml'), [
    '- insert:',
    "    - id: mcp-profile",
    "      name: '@deepseek-ai/dsh-mcp-client'",
    '      config:',
    '        serverName: profileone',
    '        transport: streamable-http',
    '        url: http://127.0.0.1:9999/mcp',
    '',
  ].join('\n'), 'utf8')

  // One workspace with a usable `.dsh/mcp.json` and one with a broken file.
  await mkdir(join(home, 'project', '.dsh'), { recursive: true })
  await writeFile(join(home, 'project', '.dsh', 'mcp.json'), JSON.stringify({
    mcpServers: {
      'ue-assets': { command: 'node', args: ['tools/server.js'], cwd: 'tools' },
      'ue-remote': { type: 'http', url: 'http://127.0.0.1:8/mcp' },
      broken: { type: 'sse', url: 'http://127.0.0.1:8/sse' },
    },
  }, null, 2), 'utf8')
  await mkdir(join(home, 'broken', '.dsh'), { recursive: true })
  await writeFile(join(home, 'broken', '.dsh', 'mcp.json'), '{ not json', 'utf8')

  const { apply } = await import('../src/index.ts')
  const ctx = {
    logger: { warn: () => {} },
    get: (key: string) => state.services[key],
    on(name: string, listener: (...args: never[]) => unknown) {
      const list = state.listeners.get(name) ?? []
      list.push(listener)
      state.listeners.set(name, list)
      return () => {}
    },
    effect(fn: () => unknown) {
      const dispose = fn()
      return () => {
        state.disposals += 1
        if (typeof dispose === 'function') (dispose as () => void)()
      }
    },
    webServer: {
      register(route: CapturedRoute) {
        state.route = route
        return () => { state.disposals += 1 }
      },
    },
  }
  apply(ctx as never, { dshHome: home })
})

afterAll(async () => { await rm(home, { recursive: true, force: true }) })

describe('host route layer on DSH 0.2.0-rc.2', () => {
  it('registers one prefix route through ctx.effect + webServer.register', async () => {
    const route = state.route
    expect(route?.kind).toBe('prefix')
    expect(route?.path).toBe('/dsh-mcp-setting/api')
    expect(typeof route?.handler).toBe('function')
    await import('../src/index.ts')
    expect(state.disposals).toBe(0)
  })

  it('lists servers from the home and every profile patch file', async () => {
    const reply = await api('GET', '/dsh-mcp-setting/api/servers')
    expect(reply.status).toBe(200)
    expect(reply.body['ok']).toBe(true)
    expect(reply.body['homeFile']).toBe(join(home, 'cordis.patch.yml'))
    const rows = servers(reply)
    expect(rows.map((row) => row['id'])).toEqual(['mcp-existing', 'mcp-profile'])
    expect(rows.map((row) => row['scope'])).toEqual(['home', 'profile:web'])
    // Both files are absent from any live loader, so status is inferred from
    // the file view alone: home rows are pending, other-profile rows unloaded.
    expect(rows[0]?.['status']).toEqual({ state: 'loading', toolCount: 0 })
    expect(rows[1]?.['status']).toEqual({ state: 'unloaded', toolCount: 0 })
  })

  it('adds a server to the home file with the self-describing header', async () => {
    const reply = await api('POST', '/dsh-mcp-setting/api/servers', {
      id: 'mcp-added',
      serverName: 'added',
      transport: 'stdio',
      command: 'node',
      args: 'server.js --flag',
    })
    expect(reply.status).toBe(200)
    const text = await readFile(join(home, 'cordis.patch.yml'), 'utf8')
    expect(text.startsWith('# home layer')).toBe(true)
    expect(text).toContain('id: mcp-added')
    expect(text).toContain('serverName: added')
    // A .bak keeps the previous content.
    expect(await readFile(join(home, 'cordis.patch.yml.bak'), 'utf8')).not.toContain('mcp-added')
  })

  it('rejects an invalid draft and a duplicate id without writing', async () => {
    const before = await readFile(join(home, 'cordis.patch.yml'), 'utf8')
    const bad = await api('POST', '/dsh-mcp-setting/api/servers', {
      id: 'mcp-bad',
      serverName: 'bad name',
      transport: 'stdio',
      command: '',
    })
    expect(bad.status).toBe(400)
    expect(bad.body['ok']).toBe(false)
    const dup = await api('POST', '/dsh-mcp-setting/api/servers', { id: 'mcp-added', serverName: 'other', transport: 'stdio', command: 'node' })
    expect(dup.status).toBe(409)
    expect(dup.body['code']).toBe('DUPLICATE_ID')
    expect(await readFile(join(home, 'cordis.patch.yml'), 'utf8')).toBe(before)
  })

  it('stores the disabled toggle on the row and restores it', async () => {
    const off = await api('PUT', '/dsh-mcp-setting/api/servers/mcp-added/disabled', { disabled: true })
    expect(off.status).toBe(200)
    expect((servers(off).find((row) => row['id'] === 'mcp-added')?.['status'] as { state: string }).state).toBe('disabled')
    const on = await api('PUT', '/dsh-mcp-setting/api/servers/mcp-added/disabled', { disabled: false })
    expect((servers(on).find((row) => row['id'] === 'mcp-added')?.['status'] as { state: string }).state).toBe('loading')
  })

  it('edits a server in a profile layer without touching the home file', async () => {
    const homeBefore = await readFile(join(home, 'cordis.patch.yml'), 'utf8')
    const reply = await api('PUT', '/dsh-mcp-setting/api/servers/mcp-profile', {
      serverName: 'profileone',
      transport: 'streamable-http',
      url: 'http://127.0.0.1:9998/mcp',
    })
    expect(reply.status).toBe(200)
    const profileText = await readFile(join(home, 'profiles', 'web', 'cordis.patch.yml'), 'utf8')
    expect(profileText).toContain('9998/mcp')
    expect(await readFile(join(home, 'cordis.patch.yml'), 'utf8')).toBe(homeBefore)
  })

  it('deletes a row from its own layer', async () => {
    const reply = await api('DELETE', '/dsh-mcp-setting/api/servers/mcp-added')
    expect(reply.status).toBe(200)
    expect(servers(reply).map((row) => row['id'])).toEqual(['mcp-existing', 'mcp-profile'])
    expect(await readFile(join(home, 'cordis.patch.yml'), 'utf8')).not.toContain('mcp-added')
  })

  it('refuses a non-loopback Host header', async () => {
    const route = state.route as CapturedRoute
    const { req, res, reply } = call('GET', '/dsh-mcp-setting/api/servers')
    ;(req as { headers: Record<string, string> }).headers['host'] = 'example.com'
    await route.handler(req, res)
    expect((await reply).status).toBe(403)
  })

  it('attaches the workspace runtime and the conversation switches to the Agent lifecycle', () => {
    expect([...state.listeners.keys()].sort()).toEqual(['agent/created', 'agent/disposed', 'tools/change'])
  })

  it('scopes a server to workspaces without leaving it enabled in the patch file', async () => {
    const reply = await api('PUT', '/dsh-mcp-setting/api/servers/mcp-existing/scope', {
      mode: 'workspace',
      patterns: ['E:\\Project\\ue\\', 'D:/Other', 'E:/Project/ue'],
    })
    expect(reply.status).toBe(200)
    expect(reply.body['workspaceFile']).toBe(join(home, 'dsh-mcp-setting.workspaces.json'))
    const row = servers(reply).find(entry => entry['id'] === 'mcp-existing')
    expect(row?.['mode']).toBe('workspace')
    expect(row?.['workspacePatterns']).toEqual(['E:/Project/ue', 'D:/Other'])
    expect(row?.['status']).toEqual({ state: 'workspace', toolCount: 0 })
    expect(row?.['workspaceSessions']).toBe(0)
    // The row can no longer load process-wide, and the rule is stored beside it.
    expect(await readFile(join(home, 'cordis.patch.yml'), 'utf8')).toContain('disabled: true')
    const rules = JSON.parse(await readFile(join(home, 'dsh-mcp-setting.workspaces.json'), 'utf8')) as unknown
    expect(rules).toEqual({
      version: 3,
      servers: { 'mcp-existing': { patterns: ['E:/Project/ue', 'D:/Other'] } },
      projects: {},
      workspaces: {},
      sessions: {},
    })
  })

  it('rejects a workspace scope without patterns and an unknown mode', async () => {
    const empty = await api('PUT', '/dsh-mcp-setting/api/servers/mcp-existing/scope', { mode: 'workspace', patterns: [] })
    expect(empty.status).toBe(400)
    expect(empty.body['code']).toBe('INVALID_CONFIG')
    const missing = await api('PUT', '/dsh-mcp-setting/api/servers/mcp-existing/scope', { mode: 'workspace' })
    expect(missing.status).toBe(400)
    expect(missing.body['code']).toBe('INVALID_FIELD')
    const unknown = await api('PUT', '/dsh-mcp-setting/api/servers/mcp-existing/scope', { mode: 'nope' })
    expect(unknown.status).toBe(400)
    expect(unknown.body['code']).toBe('INVALID_MODE')
  })

  it('returns a scoped server to global and clears its rule', async () => {
    const reply = await api('PUT', '/dsh-mcp-setting/api/servers/mcp-existing/scope', { mode: 'global' })
    expect(reply.status).toBe(200)
    const row = servers(reply).find(entry => entry['id'] === 'mcp-existing')
    expect(row?.['mode']).toBe('global')
    expect(row?.['workspacePatterns']).toEqual([])
    expect(await readFile(join(home, 'cordis.patch.yml'), 'utf8')).not.toContain('disabled: true')
    const rules = JSON.parse(await readFile(join(home, 'dsh-mcp-setting.workspaces.json'), 'utf8')) as { servers: unknown }
    expect(rules.servers).toEqual({})
  })

  it('maps the legacy disabled switch onto the scope model', async () => {
    await api('PUT', '/dsh-mcp-setting/api/servers/mcp-existing/scope', { mode: 'workspace', patterns: ['E:/Project/**'] })
    const off = await api('PUT', '/dsh-mcp-setting/api/servers/mcp-existing/disabled', { disabled: true })
    expect(servers(off).find(entry => entry['id'] === 'mcp-existing')?.['mode']).toBe('disabled')
    const cleared = JSON.parse(await readFile(join(home, 'dsh-mcp-setting.workspaces.json'), 'utf8')) as { servers: unknown }
    expect(cleared.servers).toEqual({})
    const on = await api('PUT', '/dsh-mcp-setting/api/servers/mcp-existing/disabled', { disabled: false })
    expect(servers(on).find(entry => entry['id'] === 'mcp-existing')?.['mode']).toBe('global')
  })

  it('drops a deleted server rule', async () => {
    await api('PUT', '/dsh-mcp-setting/api/servers/mcp-profile/scope', { mode: 'workspace', patterns: ['E:/Project/ue'] })
    const reply = await api('DELETE', '/dsh-mcp-setting/api/servers/mcp-profile')
    expect(reply.status).toBe(200)
    const rules = JSON.parse(await readFile(join(home, 'dsh-mcp-setting.workspaces.json'), 'utf8')) as { servers: unknown }
    expect(rules.servers).toEqual({})
    // Restore the fixture row for the remaining cases.
    await writeFile(join(home, 'profiles', 'web', 'cordis.patch.yml'), [
      '- insert:',
      "    - id: mcp-profile",
      "      name: '@deepseek-ai/dsh-mcp-client'",
      '      config:',
      '        serverName: profileone',
      '        transport: streamable-http',
      '        url: http://127.0.0.1:9998/mcp',
      '',
    ].join('\n'), 'utf8')
  })

  it('keeps the list readable when the rules file is malformed and refuses to overwrite it', async () => {
    const rulesFile = join(home, 'dsh-mcp-setting.workspaces.json')
    await writeFile(rulesFile, '{ not json', 'utf8')
    const listed = await api('GET', '/dsh-mcp-setting/api/servers')
    expect(listed.status).toBe(200)
    expect(servers(listed).every(row => row['mode'] === 'global')).toBe(true)
    const refused = await api('PUT', '/dsh-mcp-setting/api/servers/mcp-existing/scope', { mode: 'global' })
    expect(refused.status).toBe(409)
    expect(refused.body['code']).toBe('INVALID_WORKSPACE_RULES')
    expect(String(refused.body['message'])).toContain(rulesFile)
    // The broken file stays untouched for the user to repair.
    expect(await readFile(rulesFile, 'utf8')).toBe('{ not json')
    // Later cases start from a store that does not exist yet.
    await rm(rulesFile, { force: true })
  })

  /** Dispatch the serial `agent/created` event the runtime and the switches listen to. */
  async function sessionCreated(cwd: string, agent: Record<string, unknown> = { session: { header: { cwd } } }): Promise<void> {
    const listeners = state.listeners.get('agent/created') ?? []
    if (listeners.length === 0) throw new Error('plugin did not register the runtime listener')
    for (const listener of listeners) await listener({ agent, source: 'startup' } as never)
  }

  it('discovers a workspace .dsh/mcp.json when a session runs there', async () => {
    await sessionCreated(join(home, 'project'))

    const reply = await api('GET', '/dsh-mcp-setting/api/servers')
    expect(reply.body['projectsEnabled']).toBe(true)
    const projects = reply.body['projects'] as Array<Record<string, unknown>>
    expect(projects).toHaveLength(1)
    const dir = (await realpath(join(home, 'project'))).replace(/\\/g, '/')
    expect(projects[0]?.['dir']).toBe(dir)
    expect(projects[0]?.['trusted']).toBe(false)
    expect(String(projects[0]?.['error'])).toContain('不支持传输方式')
    const entries = projects[0]?.['entries'] as Array<Record<string, unknown>>
    expect(entries.map(entry => entry['serverName'])).toEqual(['ue-assets', 'ue-remote'])
    expect(entries[0]?.['cwd']).toBe(`${dir}/tools`)
    expect(entries[1]?.['transport']).toBe('streamable-http')
    expect(typeof projects[0]?.['lastSeen']).toBe('number')
  })

  it('refuses to trust a relative directory', async () => {
    const reply = await api('PUT', '/dsh-mcp-setting/api/projects', { dir: 'relative/path', trusted: true })
    expect(reply.status).toBe(400)
    expect(reply.body['code']).toBe('INVALID_DIR')
    const wrongType = await api('PUT', '/dsh-mcp-setting/api/projects', { dir: home, trusted: 'yes' })
    expect(wrongType.status).toBe(400)
    expect(wrongType.body['code']).toBe('INVALID_FIELD')
  })

  it('trusts a workspace and persists the decision', async () => {
    const dir = (await realpath(join(home, 'project'))).replace(/\\/g, '/')
    const reply = await api('PUT', '/dsh-mcp-setting/api/projects', { dir, trusted: true })
    expect(reply.status).toBe(200)
    const projects = reply.body['projects'] as Array<Record<string, unknown>>
    expect(projects[0]?.['trusted']).toBe(true)
    const stored = JSON.parse(await readFile(join(home, 'dsh-mcp-setting.workspaces.json'), 'utf8')) as {
      version: number
      projects: Record<string, { trusted: boolean, lastSeen: number }>
    }
    expect(stored.version).toBe(3)
    expect(stored.projects[dir]).toMatchObject({ trusted: true })
  })

  it('contains a trusted mount attempt in a context without scope support', async () => {
    // The stub context cannot mint a cordis scope: the runtime must report the
    // failure and let Session creation finish instead of rejecting it.
    await expect(sessionCreated(join(home, 'project'))).resolves.toBeUndefined()
  })

  it('reports a workspace whose configuration cannot be parsed', async () => {
    await sessionCreated(join(home, 'broken'))

    const reply = await api('GET', '/dsh-mcp-setting/api/servers')
    const projects = reply.body['projects'] as Array<Record<string, unknown>>
    const broken = projects.find(project => String(project['dir']).endsWith('/broken'))
    expect(String(broken?.['error'])).toContain('不是合法 JSON')
    expect(broken?.['entries']).toEqual([])
    expect(broken?.['trusted']).toBe(false)
  })

  it('reports global rows only when no live agent owns the session', async () => {
    state.services = { loader: { entries: loaderEntries } }
    const reply = await api('GET', '/dsh-mcp-setting/api/sessions/sess-idle/mcp')
    expect(reply.status).toBe(200)
    expect(reply.body['sessionId']).toBe('sess-idle')
    expect(reply.body['rootSessionId']).toBe('sess-idle')
    expect(reply.body['cwd']).toBeNull()
    expect(reply.body['projectsEnabled']).toBe(true)
    expect(reply.body['origin']).toBe('default')
    const rows = reply.body['servers'] as Array<Record<string, unknown>>
    expect(rows.every(row => row['source'] === 'global')).toBe(true)
    expect(rows.map(row => row['serverName'])).toEqual(expect.arrayContaining(['existing', 'profileone']))
    expect(rows.every(row => row['enabled'] === true)).toBe(true)
    state.services = {}
  })

  it('reports the session inventory the composer dock renders', async () => {
    const dir = (await realpath(join(home, 'project'))).replace(/\\/g, '/')
    const agent = { id: 'sess-live', session: { header: { cwd: dir } } }
    state.services = {
      agents: { get: (id: unknown) => (id === 'sess-live' ? agent : undefined) },
      workingDirectory: { get: () => dir },
      tools: { schemas: () => [{ name: 'mcp__ue-assets__thumbnail' }, { name: 'tool_fs' }] },
      loader: { entries: loaderEntries },
    }

    const reply = await api('GET', '/dsh-mcp-setting/api/sessions/sess-live/mcp')
    expect(reply.status).toBe(200)
    expect(reply.body['cwd']).toBe(dir)
    const rows = reply.body['servers'] as Array<Record<string, unknown>>
    // The workspace is trusted, so its declaration is visible; `broken` was
    // skipped when the file was parsed, and globals stay visible everywhere.
    expect(rows).toContainEqual(expect.objectContaining({
      serverName: 'ue-assets', source: 'project', transport: 'stdio', toolCount: 1, mounted: false, enabled: true,
    }))
    expect(rows).toContainEqual(expect.objectContaining({
      serverName: 'ue-remote', source: 'project', transport: 'streamable-http', toolCount: 0,
    }))
    expect(rows.some(row => row['serverName'] === 'broken')).toBe(false)
    expect(rows).toContainEqual(expect.objectContaining({ serverName: 'existing', source: 'global' }))
    state.services = {}
  })

  it('switches one server off for a conversation and back to its workspace', async () => {
    const dir = (await realpath(join(home, 'project'))).replace(/\\/g, '/')
    const agent = { id: 'sess-live', session: { header: { cwd: dir } } }
    state.services = {
      agents: { get: (id: unknown) => (id === 'sess-live' ? agent : undefined) },
      workingDirectory: { get: () => dir },
      tools: { schemas: () => [{ name: 'mcp__ue-assets__thumbnail' }, { name: 'mcp__existing__ping' }] },
      loader: { entries: loaderEntries },
    }
    // The Agent went through creation, so the runtime plans its workspace
    // servers (mounting fails in this stub context and is contained).
    await sessionCreated(dir, agent)

    const off = await api('PUT', '/dsh-mcp-setting/api/sessions/sess-live/mcp', { serverName: 'ue-assets', enabled: false })
    expect(off.status).toBe(200)
    expect(off.body['overridden']).toBe(true)
    expect(off.body['origin']).toBe('session')
    const rows = off.body['servers'] as Array<Record<string, unknown>>
    expect(rows.find(row => row['serverName'] === 'ue-assets')).toMatchObject({ enabled: false, controllable: true })
    expect(rows.find(row => row['serverName'] === 'existing')).toMatchObject({ enabled: true })
    const stored = JSON.parse(await readFile(join(home, 'dsh-mcp-setting.workspaces.json'), 'utf8')) as {
      sessions: Record<string, { disabled: string[] }>
    }
    expect(stored.sessions['sess-live']?.disabled).toEqual(['ue-assets'])

    const reset = await api('PUT', '/dsh-mcp-setting/api/sessions/sess-live/mcp', { reset: true })
    expect(reset.status).toBe(200)
    expect(reset.body['overridden']).toBe(false)
    expect(reset.body['origin']).toBe('default')
    state.services = {}
  })

  it('rejects a malformed switch request', async () => {
    const bad = await api('PUT', '/dsh-mcp-setting/api/sessions/sess-live/mcp', { serverName: 'bad name', enabled: false })
    expect(bad.status).toBe(400)
    expect(bad.body['code']).toBe('INVALID_SERVER_NAME')
    const flag = await api('PUT', '/dsh-mcp-setting/api/sessions/sess-live/mcp', { serverName: 'existing', enabled: 'no' })
    expect(flag.status).toBe(400)
    expect(flag.body['code']).toBe('INVALID_FIELD')
  })

  it('stores a workspace default that its conversations follow', async () => {
    const dir = (await realpath(join(home, 'project'))).replace(/\\/g, '/')
    state.services = { loader: { entries: loaderEntries } }
    const listed = await api('GET', `/dsh-mcp-setting/api/workspaces/mcp?path=${encodeURIComponent(dir)}`)
    expect(listed.status).toBe(200)
    expect(listed.body['path']).toBe(dir)
    expect(listed.body['configured']).toBe(false)
    const before = listed.body['servers'] as Array<Record<string, unknown>>
    expect(before.find(row => row['serverName'] === 'existing')).toMatchObject({ enabled: true, source: 'global' })

    const off = await api('PUT', '/dsh-mcp-setting/api/workspaces/mcp', { path: dir, serverName: 'existing', enabled: false })
    expect(off.status).toBe(200)
    expect(off.body['configured']).toBe(true)
    const after = off.body['servers'] as Array<Record<string, unknown>>
    expect(after.find(row => row['serverName'] === 'existing')).toMatchObject({ enabled: false })

    const agent = { id: 'sess-ws', session: { header: { cwd: dir } } }
    state.services = {
      agents: { get: (id: unknown) => (id === 'sess-ws' ? agent : undefined) },
      workingDirectory: { get: () => dir },
      tools: { schemas: () => [] },
      loader: { entries: loaderEntries },
      workspaceRegistry: { list: () => [{ path: dir, sessionIds: ['sess-ws'] }] },
    }
    const session = await api('GET', '/dsh-mcp-setting/api/sessions/sess-ws/mcp')
    expect(session.body['origin']).toBe('workspace')
    expect(session.body['workspacePath']).toBe(dir)
    const rows = session.body['servers'] as Array<Record<string, unknown>>
    expect(rows.find(row => row['serverName'] === 'existing')).toMatchObject({ enabled: false })
    state.services = {}

    const relative = await api('GET', '/dsh-mcp-setting/api/workspaces/mcp?path=relative')
    expect(relative.status).toBe(400)
    expect(relative.body['code']).toBe('INVALID_DIR')
  })

  it('hides workspace-scoped rows from sessions outside their patterns', async () => {
    await api('PUT', '/dsh-mcp-setting/api/servers/mcp-existing/scope', {
      mode: 'workspace', patterns: ['E:/OneProject/**'],
    })
    let cwd = 'E:/Another/project'
    state.services = {
      agents: { get: (id: unknown) => (id === 'sess-other' ? { id, session: { header: { cwd } } } : undefined) },
      workingDirectory: { get: () => cwd },
      tools: { schemas: () => [] },
    }

    const outside = await api('GET', '/dsh-mcp-setting/api/sessions/sess-other/mcp')
    const outsideRows = outside.body['servers'] as Array<Record<string, unknown>>
    expect(outsideRows.some(row => row['serverName'] === 'existing')).toBe(false)

    cwd = 'E:/OneProject/Source'
    const inside = await api('GET', '/dsh-mcp-setting/api/sessions/sess-other/mcp')
    const insideRows = inside.body['servers'] as Array<Record<string, unknown>>
    expect(insideRows).toContainEqual(expect.objectContaining({ serverName: 'existing', source: 'workspace' }))

    state.services = {}
    // Restore the fixture row for the remaining cases.
    await api('PUT', '/dsh-mcp-setting/api/servers/mcp-existing/scope', { mode: 'global' })
  })
})
