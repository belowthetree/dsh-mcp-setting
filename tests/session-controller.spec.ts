/**
 * McpSessionController over a fake fetch wire face: the dock store records the
 * Session an inventory belongs to, keeps an accepted inventory through a failed
 * poll, and reports a cold read as an error. The runtime snapshot store is
 * mocked because the published `dsh-client-runtime/client` bundle runs the
 * browser module-loader wrapper.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { McpSessionController } from '../src/client/session-controller.ts'
import type { McpSessionServerView } from '../src/types.ts'

vi.mock('@deepseek-ai/dsh-client-runtime/client', () => {
  const createSnapshotStore = <T,>(initial: T) => {
    let state: T = initial
    const listeners = new Set<() => void>()
    return {
      getSnapshot: () => state,
      subscribe: (listener: () => void) => {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
      update: (mutator: (draft: T) => void) => {
        const draft = structuredClone(state) as T
        mutator(draft)
        state = draft
        for (const listener of listeners) listener()
      },
    }
  }
  return { createSnapshotStore }
})

const server: McpSessionServerView = {
  serverName: 'ue-assets',
  source: 'project',
  transport: 'stdio',
  summary: 'node tools/server.js',
  toolCount: 2,
  mounted: true,
}

/** One inventory response for a Session. */
function inventory(sessionId: string): Record<string, unknown> {
  return { ok: true, sessionId, cwd: 'E:/Project/ue', projectsEnabled: true, servers: [server] }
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
      projectsEnabled: true,
      servers: [server],
      error: null,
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
})
