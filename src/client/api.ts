/**
 * Wire helper shared by the plugin's client stores: one call site that unwraps
 * the `/dsh-mcp-setting/api` success envelope and turns refusals and transport
 * failures into thrown errors carrying human text. With a translate function
 * the synthesized and coded failures follow the active locale; the Host's own
 * detail text (Chinese) is kept after the localized lead-in when it adds
 * information.
 */

import type { McpApiResponse, McpServersResponse } from '../types.ts'

/** The translate function the locale runtime binds for this plugin's namespace. */
export type Translate = (key: string, params?: Record<string, unknown>) => string

/** Human text for a rejected wire call or transport failure. */
export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Failure codes whose Host message is a fixed sentence with nothing to add. */
const PLAIN_CODES = new Set(['FORBIDDEN', 'NOT_FOUND', 'METHOD_NOT_ALLOWED', 'BODY_TOO_LARGE', 'INVALID_JSON'])

/** Locale key of one failure code. */
const CODE_KEYS: Record<string, string> = {
  FORBIDDEN: 'api.error.forbidden',
  NOT_FOUND: 'api.error.notFound',
  METHOD_NOT_ALLOWED: 'api.error.method',
  BODY_TOO_LARGE: 'api.error.tooLarge',
  INVALID_JSON: 'api.error.invalidJson',
  INVALID_FIELD: 'api.error.invalidField',
  INVALID_SERVER_NAME: 'api.error.invalidServerName',
  INVALID_DIR: 'api.error.invalidDir',
  INVALID_WORKSPACE_RULES: 'api.error.invalidRules',
  INTERNAL: 'api.error.internal',
}

/**
 * Human text of one failure envelope.
 * @param code - the Host's stable machine code.
 * @param message - the Host's failure text.
 * @param t - translate function; omitted keeps the Host's text.
 * @returns the text to show.
 */
export function failureText(code: string, message: string, t?: Translate): string {
  const key = CODE_KEYS[code]
  if (t === undefined || key === undefined) return message
  const lead = t(key)
  if (PLAIN_CODES.has(code) || lead === message) return lead
  return message.length > 0 ? `${lead}（${message}）` : lead
}

/**
 * Call one API endpoint and unwrap the envelope. A non-ok envelope or a
 * transport failure throws with the Host's (or a synthesized) message.
 * @param path - absolute API path.
 * @param init - fetch options (method, body).
 * @param t - translate function for synthesized and coded failures.
 * @returns the ok-branch payload of the expected response shape.
 */
export async function callApi<T extends McpApiResponse = McpServersResponse>(
  path: string,
  init?: RequestInit,
  t?: Translate,
): Promise<Extract<T, { ok: true }>> {
  let response: Response
  try {
    response = await fetch(path, {
      cache: 'no-store',
      headers: { accept: 'application/json' },
      ...init,
    })
  } catch (error) {
    const detail = messageOf(error)
    throw new Error(t === undefined ? `无法连接 MCP 配置服务：${detail}` : t('api.unreachable', { detail }))
  }
  let body: unknown
  try {
    body = await response.json()
  } catch {
    throw new Error(t === undefined
      ? `MCP 配置服务返回了无法解析的响应（HTTP ${response.status}）`
      : t('api.unparsable', { status: response.status }))
  }
  if (typeof body !== 'object' || body === null || typeof (body as McpApiResponse)['ok'] !== 'boolean') {
    throw new Error(t === undefined
      ? `MCP 配置服务返回了无法识别的响应（HTTP ${response.status}）`
      : t('api.unrecognized', { status: response.status }))
  }
  const envelope = body as McpApiResponse
  if (!envelope.ok) throw new Error(failureText(envelope.code, envelope.message, t))
  return envelope as Extract<T, { ok: true }>
}
