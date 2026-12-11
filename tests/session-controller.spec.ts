/**
 * McpSessionController over a fake fetch wire face: the dock store records the
 * Session an inventory belongs to, keeps an accepted inventory through a failed
 * poll, reports a cold read as an error, and mirrors the inventory a switch
 * write answers with.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { McpSessionController } from '../src/client/session-controller.ts'
import type { McpSessionServerView } from '../src/types.ts'

const server: McpSessionServerView = {
  serverName: 'ue-assets',
  source: 'project',
  transport: 'stdio',
  summary: 'node tools/server.js',
  toolCount: 2,
  mounted: true,
  enabled: true,
  controllable: true,
}

/** One inventory response for a Session, with optional field overrides. */
function inventory(sessionId: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ok: true,
    sessionId,
    rootSessionId: sessionId,
    cwd: 'E:/Project/ue',
    projectsEnabled: true,
    workspacePath: 'E:/Project/ue',
    overridden: false,
    origin: 'default',
    servers: [server],
    ...overrides,
  }
}

/** Fake response matching the wire surface the controller reads. */
function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response
}

describe('McpSessionController', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn())
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('reads one Session inventory into the store', async () => {
    const fetchMock = vi.mocked(fetch)
    fetchMock.mockResolvedValue(jsonResponse(inventory('sess-a')))
    const controller = new McpSessionController()
    await controller.load('sess-a')
    expect(fetchMock).toHaveBeenCalledWith(
      '/dsh-mcp-setting/api/sessions/sess-a/mcp',
      expect.objectContaining({ cache: 'no-store' }),
    )
    expect(controller.store.getSnapshot()).toMatchObject({
      status: 'ready',
      sessionId: 'sess-a',
      cwd: 'E:/Project/ue',
      workspacePath: 'E:/Project/ue',
      overridden: false,
      origin: 'default',
      servers: [server],
      error: null,
      busy: null,
    })
  })

  it('encodes the Session id in the route', async () => {
    const fetchMock = vi.mocked(fetch)
    fetchMock.mockResolvedValue(jsonResponse(inventory('sess/odd id')))
    const controller = new McpSessionController()
    await controller.load('sess/odd id')
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/dsh-mcp-setting/api/sessions/sess%2Fodd%20id/mcp')
  })

  it('reports a cold read failure as an error state', async () => {
    vi.mocked(fetch).mockResolvedValue(jsonResponse({ ok: false, code: 'INTERNAL', message: '磁盘读取失败' }))
    const controller = new McpSessionController()
    await controller.load('sess-a')
    expect(controller.store.getSnapshot()).toMatchObject({
      status: 'error',
      sessionId: 'sess-a',
      error: '磁盘读取失败',
    })
  })

  it('keeps an accepted inventory when a silent poll fails', async () => {
    const fetchMock = vi.mocked(fetch)
    fetchMock
      .mockResolvedValueOnce(jsonResponse(inventory('sess-a')))
      .mockRejectedValueOnce(new TypeError('fetch failed'))
    const controller = new McpSessionController()
    await controller.load('sess-a')
    await controller.load('sess-a', true)
    const state = controller.store.getSnapshot()
    expect(state.status).toBe('ready')
    expect(state.servers).toEqual([server])
    expect(state.error).toContain('无法连接 MCP 配置服务')
  })

  it('ignores a read that a newer generation superseded', async () => {
    const fetchMock = vi.mocked(fetch)
    let release: (response: Response) => void = () => {}
    fetchMock
      .mockImplementationOnce(() => new Promise<Response>((resolve) => { release = resolve }))
      .mockResolvedValueOnce(jsonResponse(inventory('sess-b')))
    const controller = new McpSessionController()
    const first = controller.load('sess-a')
    await controller.load('sess-b')
    release(jsonResponse(inventory('sess-a')))
    await first
    expect(controller.store.getSnapshot().sessionId).toBe('sess-b')
  })

  it('writes one switch and mirrors the inventory the Host answers with', async () => {
    const fetchMock = vi.mocked(fetch)
    const switched = { ...server, enabled: false, toolCount: 0 }
    fetchMock.mockResolvedValue(jsonResponse(inventory('sess-a', {
      overridden: true,
      origin: 'session',
      servers: [switched],
    })))
    const controller = new McpSessionController()

    await expect(controller.toggle('sess-a', 'ue-assets', false)).resolves.toBeNull()

    expect(fetchMock).toHaveBeenCalledWith(
      '/dsh-mcp-setting/api/sessions/sess-a/mcp',
      expect.objectContaining({ method: 'PUT', body: JSON.stringify({ serverName: 'ue-assets', enabled: false }) }),
    )
    expect(controller.store.getSnapshot()).toMatchObject({
      status: 'ready',
      overridden: true,
      origin: 'session',
      servers: [switched],
      error: null,
      busy: null,
    })
  })

  it('resets the conversation to its workspace and clears the busy marker', async () => {
    const fetchMock = vi.mocked(fetch)
    fetchMock.mockResolvedValue(jsonResponse(inventory('sess-a')))
    const controller = new McpSessionController()

    await expect(controller.reset('sess-a')).resolves.toBeNull()

    expect(fetchMock).toHaveBeenCalledWith(
      '/dsh-mcp-setting/api/sessions/sess-a/mcp',
      expect.objectContaining({ method: 'PUT', body: JSON.stringify({ reset: true }) }),
    )
    expect(controller.store.getSnapshot()).toMatchObject({ overridden: false, origin: 'default', busy: null })
  })

  it('reports a refused switch, resyncs, and clears the busy marker', async () => {
    const fetchMock = vi.mocked(fetch)
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ ok: false, code: 'INVALID_SERVER_NAME', message: 'serverName 不合法' }))
      .mockResolvedValueOnce(jsonResponse(inventory('sess-a')))
    const controller = new McpSessionController()

    await expect(controller.toggle('sess-a', 'bad name', false)).resolves.toBe('serverName 不合法')

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock.mock.calls[1]?.[0]).toBe('/dsh-mcp-setting/api/sessions/sess-a/mcp')
    const state = controller.store.getSnapshot()
    expect(state.status).toBe('ready')
    expect(state.servers).toEqual([server])
    // The refusal stays on screen: the switches rolled back, and the panel says why.
    expect(state.error).toBe('serverName 不合法')
    expect(state.busy).toBeNull()
  })

  it('localizes a coded failure and a transport failure', async () => {
    const fetchMock = vi.mocked(fetch)
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ ok: false, code: 'INVALID_SERVER_NAME', message: 'serverName 不合法' }))
      .mockResolvedValueOnce(jsonResponse(inventory('sess-a')))
      .mockRejectedValueOnce(new TypeError('fetch failed'))
    const controller = new McpSessionController((key, params) => (key === 'api.unreachable' ? `unreachable: ${String(params?.['detail'])}` : key))

    await expect(controller.toggle('sess-a', 'bad name', false)).resolves.toBe('api.error.invalidServerName（serverName 不合法）')
    expect(controller.store.getSnapshot().error).toBe('api.error.invalidServerName（serverName 不合法）')

    await controller.load('sess-a', true)
    expect(controller.store.getSnapshot().error).toBe('unreachable: fetch failed')
  })
})
