/**
 * Wire helper shared by the plugin's client stores: one call site that unwraps
 * the `/dsh-mcp-setting/api` success envelope and turns refusals and transport
 * failures into thrown errors carrying human text.
 */

import type { McpApiResponse, McpServersResponse } from '../types.ts'

/** Human text for a rejected wire call or transport failure. */
export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Call one API endpoint and unwrap the envelope. A non-ok envelope or a
 * transport failure throws with the Host's (or a synthesized) message.
 * @param path - absolute API path.
 * @param init - fetch options (method, body).
 * @returns the ok-branch payload of the expected response shape.
 */
export async function callApi<T extends McpApiResponse = McpServersResponse>(
  path: string,
  init?: RequestInit,
): Promise<Extract<T, { ok: true }>> {
  let response: Response
  try {
    response = await fetch(path, {
      cache: 'no-store',
      headers: { accept: 'application/json' },
      ...init,
    })
  } catch (error) {
    throw new Error(`无法连接 MCP 配置服务：${messageOf(error)}`)
  }
  let body: unknown
  try {
    body = await response.json()
  } catch {
    throw new Error(`MCP 配置服务返回了无法解析的响应（HTTP ${response.status}）`)
  }
  if (typeof body !== 'object' || body === null || typeof (body as McpApiResponse)['ok'] !== 'boolean') {
    throw new Error(`MCP 配置服务返回了无法识别的响应（HTTP ${response.status}）`)
  }
  const envelope = body as McpApiResponse
  if (!envelope.ok) throw new Error(envelope.message)
  return envelope as Extract<T, { ok: true }>
}
