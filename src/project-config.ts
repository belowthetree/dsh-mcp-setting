/**
 * Workspace `.dsh/mcp.json`: the project-local MCP servers one session may
 * mount. The file is shaped like Claude Code's `.mcp.json` — a `mcpServers`
 * object keyed by server name, each entry either a stdio command or an HTTP
 * endpoint — so an existing project file usually works unchanged.
 *
 * Parsing is pure: entries are validated independently and every rejected
 * entry contributes a problem message, so a file with one unsupported entry
 * still yields its usable servers. Filesystem discovery and the trust decision
 * belong to the Host: a file that arrives with a clone must not start programs
 * on its own.
 *
 * @module dsh-mcp-setting/project-config
 */

import { SERVER_NAME_PATTERN } from './patch-editor.ts'
import type { McpProjectEntryView, McpTransport } from './types.ts'

/** Directory holding a workspace's configuration. */
export const PROJECT_CONFIG_DIR = '.dsh'
/** Configuration file name inside {@link PROJECT_CONFIG_DIR}. */
export const PROJECT_CONFIG_FILENAME = 'mcp.json'

/** One validated entry: the mcp-client config plus its review summary. */
export interface ProjectServer {
  /** Declaration key; also the server's tool namespace. */
  serverName: string
  /** Config handed to `@deepseek-ai/dsh-mcp-client`. */
  config: Record<string, unknown>
  /** Review row the settings page shows before the user trusts the workspace. */
  view: McpProjectEntryView
}

/** Result of parsing one workspace configuration file. */
export interface ProjectConfigParse {
  /** Usable entries, in declaration order. */
  servers: ProjectServer[]
  /** One message per rejected declaration (or for the whole document). */
  problems: string[]
}

/** Optional mcp-client fields a declaration may carry through unchanged. */
const PASSTHROUGH_NUMBER_KEYS = ['toolCallTimeoutMs', 'maxInstructionBytes'] as const
/** Optional boolean mcp-client fields a declaration may carry through. */
const PASSTHROUGH_BOOLEAN_KEYS = ['failOnStartupError'] as const

/** Whether a parsed JSON value is a plain object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Read one non-empty string field. */
function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

/**
 * Read a string-valued map (env / headers), rejecting non-string values.
 * @param value - raw field.
 * @param label - field name for failure messages.
 * @returns the map, or undefined when the field is absent.
 * @throws Error when the field is present but not a string map.
 */
function readStringMap(value: unknown, label: string): Record<string, string> | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)) throw new Error(`${label} 必须是对象`)
  const out: Record<string, string> = {}
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry !== 'string') throw new Error(`${label}.${key} 必须是字符串`)
    out[key] = entry
  }
  return out
}

/**
 * Read a string list (args), rejecting non-string members.
 * @param value - raw field.
 * @returns the list, or undefined when absent.
 * @throws Error when the field is present but not a string list.
 */
function readStringList(value: unknown): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) throw new Error('args 必须是字符串数组')
  return value.map((entry, index) => {
    if (typeof entry !== 'string') throw new Error(`args[${index}] 必须是字符串`)
    return entry
  })
}

/**
 * Resolve a declaration's working directory against the workspace.
 * @param value - raw `cwd` field.
 * @param projectDir - absolute workspace directory.
 * @returns the absolute directory, or undefined when absent.
 * @throws Error when the field is present but not a string.
 */
function readCwd(value: unknown, projectDir: string): string | undefined {
  if (value === undefined) return undefined
  const text = readString(value)
  if (text === undefined) throw new Error('cwd 必须是非空字符串')
  const slashed = text.replace(/\\/g, '/')
  const trimmed = slashed.length > 1 ? slashed.replace(/\/+$/, '') : slashed
  if (/^([A-Za-z]:\/|\/)/.test(slashed)) {
    // Keep a bare drive or filesystem root as `D:/` / `/`.
    return /^[A-Za-z]:$/.test(trimmed) ? `${trimmed}/` : trimmed
  }
  const base = projectDir.replace(/\/+$/, '')
  return `${base}/${trimmed.replace(/^\.\//, '').replace(/\/+$/, '')}`
}

/**
 * Build the mcp-client config of one stdio declaration.
 * @param entry - the declaration object.
 * @param projectDir - absolute workspace directory.
 * @returns the config plus its review summary.
 * @throws Error with a field-level message when a required field is missing.
 */
function stdioServer(entry: Record<string, unknown>, projectDir: string): { config: Record<string, unknown>, summary: string, cwd: string | null } {
  const command = readString(entry['command'])
  if (command === undefined) throw new Error('stdio 声明必须填写 command')
  const args = readStringList(entry['args']) ?? []
  const env = readStringMap(entry['env'], 'env') ?? {}
  const cwd = readCwd(entry['cwd'], projectDir) ?? null
  const config: Record<string, unknown> = { transport: 'stdio', command, args, env }
  if (cwd !== null) config['cwd'] = cwd
  for (const key of PASSTHROUGH_NUMBER_KEYS) {
    if (typeof entry[key] === 'number') config[key] = entry[key]
  }
  for (const key of PASSTHROUGH_BOOLEAN_KEYS) {
    if (typeof entry[key] === 'boolean') config[key] = entry[key]
  }
  if (isRecord(entry['reconnect'])) config['reconnect'] = entry['reconnect']
  const summary = [command, ...args].join(' ')
  return { config, summary, cwd }
}

/**
 * Build the mcp-client config of one HTTP declaration.
 * @param entry - the declaration object.
 * @returns the config plus its review summary.
 * @throws Error with a field-level message when required fields are missing.
 */
function httpServer(entry: Record<string, unknown>): { config: Record<string, unknown>, summary: string, cwd: string | null } {
  const url = readString(entry['url'])
  if (url === undefined) throw new Error('http 声明必须填写 url')
  const headers = readStringMap(entry['headers'], 'headers')
  const config: Record<string, unknown> = { transport: 'streamable-http', url, headers: headers ?? {} }
  for (const key of PASSTHROUGH_NUMBER_KEYS) {
    if (typeof entry[key] === 'number') config[key] = entry[key]
  }
  for (const key of PASSTHROUGH_BOOLEAN_KEYS) {
    if (typeof entry[key] === 'boolean') config[key] = entry[key]
  }
  return { config, summary: url, cwd: null }
}

/**
 * Derive one declaration's transport.
 * @param entry - the declaration object.
 * @returns the transport.
 * @throws Error when neither a supported `type` nor a usable endpoint is declared.
 */
function transportOf(entry: Record<string, unknown>): McpTransport {
  const declared = readString(entry['type']) ?? readString(entry['transport'])
  const url = readString(entry['url'])
  const command = readString(entry['command'])
  if (declared !== undefined) {
    if (declared === 'stdio') return 'stdio'
    if (declared === 'http' || declared === 'streamable-http') return 'streamable-http'
    throw new Error(`不支持传输方式「${declared}」（支持 stdio、http、streamable-http）`)
  }
  if (url !== undefined) return 'streamable-http'
  if (command !== undefined) return 'stdio'
  throw new Error('声明必须提供 command（stdio）或 url（http）')
}

/**
 * Parse one workspace configuration document.
 * @param text - raw file text.
 * @param projectDir - absolute workspace directory; relative `cwd` values resolve against it.
 * @returns the usable servers and one message per rejected declaration.
 */
export function parseProjectConfig(text: string, projectDir: string): ProjectConfigParse {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    return { servers: [], problems: [`.dsh/mcp.json 不是合法 JSON：${detail}`] }
  }
  if (!isRecord(raw)) return { servers: [], problems: ['.dsh/mcp.json 顶层必须是 JSON 对象'] }
  const declared = raw['mcpServers']
  if (declared === undefined) return { servers: [], problems: [] }
  if (!isRecord(declared)) return { servers: [], problems: ['mcpServers 必须是对象'] }
  const servers: ProjectServer[] = []
  const problems: string[] = []
  for (const [serverName, value] of Object.entries(declared)) {
    if (!SERVER_NAME_PATTERN.test(serverName)) {
      problems.push(`serverName「${serverName}」必须匹配 ${String(SERVER_NAME_PATTERN)}（字母/数字/-/_，1–32 位）`)
      continue
    }
    if (!isRecord(value)) {
      problems.push(`「${serverName}」必须是对象`)
      continue
    }
    try {
      const transport = transportOf(value)
      const built = transport === 'stdio' ? stdioServer(value, projectDir) : httpServer(value)
      const config: Record<string, unknown> = { serverName, ...built.config }
      servers.push({
        serverName,
        config,
        view: {
          serverName,
          transport,
          summary: built.summary,
          cwd: built.cwd,
        },
      })
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      problems.push(`「${serverName}」${detail}`)
    }
  }
  return { servers, problems }
}
