/**
 * McpWorkspaceController over a fake fetch wire face: opening the dialog reads
 * one workspace's selection, a switch writes it and mirrors the answered
 * selection, a refused switch resyncs and keeps its failure on screen, and a
 * read that lands after the dialog closed is ignored.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { McpWorkspaceController, WORKSPACE_STORE_KEY } from '../src/client/workspace-controller.ts'
import type { McpWorkspaceServerView } from '../src/types.ts'

const server: McpWorkspaceServerView = {
  serverName: 'alpha',
  source: 'global',
  transport: 'stdio',
  summary: 'node server.js',
  toolCount: 3,
  enabled: true,
}

const target = { workspaceId: 'ws-1', path: 'E:/Project/ue', displayTitle: 'ue' }

/** Route of one workspace's selection. */
const ROUTE = '/dsh-mcp-setting/api/workspaces/mcp?path=E%3A%2FProject%2Fue'

/** One selection response, with optional field overrides. */
function selection(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { ok: true, path: 'E:/Project/ue', configured: false, servers: [server], ...overrides }
}

/** Fake response matching the wire surface the controller reads. */
function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response
}

describe('McpWorkspaceController', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn())
    // The dialog store belongs to the page, not to one controller; drop the
    // previous test's store so each case starts from the initial snapshot.
    delete (globalThis as Record<symbol, unknown>)[WORKSPACE_STORE_KEY]
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('opens on one workspace and mirrors its selection', async () => {
    vi.mocked(fetch).mockResolvedValue(jsonResponse(selection()))
    const controller = new McpWorkspaceController()

    controller.open(target)

    expect(controller.store.getSnapshot()).toMatchObject({ open: true, target, status: 'loading' })
    await vi.waitFor(() => { expect(controller.store.getSnapshot().status).toBe('ready') })
    expect(vi.mocked(fetch).mock.calls[0]?.[0]).toBe(ROUTE)
    expect(controller.store.getSnapshot()).toMatchObject({
      path: 'E:/Project/ue',
      configured: false,
      servers: [server],
      error: null,
      busy: null,
    })
  })

  it('closes and ignores a read that lands afterwards', async () => {
    let release: (response: Response) => void = () => {}
    vi.mocked(fetch).mockImplementationOnce(() => new Promise<Response>((resolve) => { release = resolve }))
    const controller = new McpWorkspaceController()

    controller.open(target)
    controller.close()
    release(jsonResponse(selection()))
    await new Promise((resolve) => { setTimeout(resolve, 0) })

    expect(controller.store.getSnapshot()).toMatchObject({ open: false, target: null, status: 'loading' })
  })

  it('writes one switch and mirrors the answered selection', async () => {
    const switched = { ...server, enabled: false }
    vi.mocked(fetch).mockResolvedValue(jsonResponse(selection({ configured: true, servers: [switched] })))
    const controller = new McpWorkspaceController()
    controller.open(target)
    await vi.waitFor(() => { expect(controller.store.getSnapshot().status).toBe('ready') })

    await expect(controller.toggle('alpha', false)).resolves.toBeNull()

    expect(vi.mocked(fetch).mock.calls[1]).toEqual([
      ROUTE,
      expect.objectContaining({
        method: 'PUT',
        body: JSON.stringify({ path: target.path, serverName: 'alpha', enabled: false }),
      }),
    ])
    expect(controller.store.getSnapshot()).toMatchObject({ configured: true, servers: [switched], busy: null })
  })

  it('keeps a refused switch on screen after resyncing', async () => {
    const fetchMock = vi.mocked(fetch)
    fetchMock
      .mockResolvedValueOnce(jsonResponse(selection()))
      .mockResolvedValueOnce(jsonResponse({ ok: false, code: 'INVALID_WORKSPACE_RULES', message: '规则文件损坏' }))
      .mockResolvedValueOnce(jsonResponse(selection()))
    const controller = new McpWorkspaceController()
    controller.open(target)
    await vi.waitFor(() => { expect(controller.store.getSnapshot().status).toBe('ready') })

    await expect(controller.toggle('alpha', false)).resolves.toBe('规则文件损坏')

    const state = controller.store.getSnapshot()
    expect(state.status).toBe('ready')
    expect(state.servers).toEqual([server])
    expect(state.error).toBe('规则文件损坏')
    expect(state.busy).toBeNull()
  })

  it('reports a failed read as an error state', async () => {
    vi.mocked(fetch).mockResolvedValue(jsonResponse({ ok: false, code: 'INTERNAL', message: '磁盘读取失败' }))
    const controller = new McpWorkspaceController()

    controller.open(target)

    await vi.waitFor(() => { expect(controller.store.getSnapshot().status).toBe('error') })
    expect(controller.store.getSnapshot().error).toBe('磁盘读取失败')
  })

  it('ignores a switch without an open workspace', async () => {
    const controller = new McpWorkspaceController()

    await expect(controller.toggle('alpha', false)).resolves.toBeNull()

    expect(fetch).not.toHaveBeenCalled()
  })
})
