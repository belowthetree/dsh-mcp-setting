/**
 * Workspace-scope vocabulary for dsh-mcp-setting: path-pattern normalization
 * and matching, the rules-document contract, and the mode derivation shared by
 * the Host routes and the per-session runtime. Pure functions over plain data —
 * no Node, cordis, or filesystem imports, so tests exercise them directly.
 *
 * A pattern is matched against a Session's working directory. `*` matches
 * within one path segment, `**` spans segments (`**​/` also matches zero
 * segments), `?` matches one character, and a pattern that names a directory
 * also covers everything below it. Windows matching is case-insensitive.
 */

import type { McpServerMode, McpWorkspaceRule } from './types.ts'

/** Rules-document version written by this plugin. Version 1 (rules only) is still accepted. */
export const WORKSPACE_RULES_VERSION = 2
/** File name of the rules document inside the harness home. */
export const WORKSPACE_RULES_FILENAME = 'dsh-mcp-setting.workspaces.json'
/** Maximum patterns stored for one server. */
export const MAX_PATTERNS = 64
/** Maximum length of one pattern. */
export const MAX_PATTERN_LENGTH = 512

/** One workspace record: the trust decision for its `.dsh/mcp.json`. */
export interface WorkspaceProjectRecord {
  /** Whether the workspace's declared servers may mount into its sessions. */
  trusted: boolean
  /** Epoch ms of the newest session seen in this workspace; 0 when unknown. */
  lastSeen: number
}

/** The workspace rules document stored on disk. */
export interface WorkspaceRulesDocument {
  /** Format version; versions 1 and 2 are accepted, writes emit {@link WORKSPACE_RULES_VERSION}. */
  version: number
  /** One rule per mcp-client row id; a row without an entry is global. */
  servers: Record<string, McpWorkspaceRule>
  /** One record per discovered workspace directory. */
  projects: Record<string, WorkspaceProjectRecord>
}

/** An empty document, used when the rules file does not exist yet. */
export function emptyRules(): WorkspaceRulesDocument {
  return { version: WORKSPACE_RULES_VERSION, servers: {}, projects: {} }
}

/** Whether a parsed JSON value is a plain object. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Normalize one path for comparison: backslashes become forward slashes and
 * trailing separators are dropped, so `E:\Project\` and `E:/Project` agree.
 * @param path - raw path from the patterns file or a Session.
 * @returns the normalized path.
 */
export function normalizePath(path: string): string {
  return path.trim().replace(/\\/g, '/').replace(/\/+$/, '')
}

/**
 * Validate and normalize a pattern list.
 * @param input - raw patterns from the request body or the rules file.
 * @returns the normalized patterns (trailing separators dropped, duplicates
 * removed, order preserved).
 * @throws Error with a user-facing message when a pattern is empty, is not a
 * string, exceeds {@link MAX_PATTERN_LENGTH}, or the list exceeds
 * {@link MAX_PATTERNS}.
 */
export function normalizePatterns(input: readonly unknown[]): string[] {
  if (input.length > MAX_PATTERNS) {
    throw new Error(`工作区路径最多 ${MAX_PATTERNS} 条`)
  }
  const out: string[] = []
  for (const entry of input) {
    if (typeof entry !== 'string') throw new Error('工作区路径必须是字符串')
    const pattern = normalizePath(entry)
    if (pattern.length === 0) throw new Error('工作区路径不能为空')
    if (pattern.length > MAX_PATTERN_LENGTH) {
      throw new Error(`工作区路径不能超过 ${MAX_PATTERN_LENGTH} 个字符`)
    }
    if (!out.includes(pattern)) out.push(pattern)
  }
  return out
}

/**
 * Compile one normalized pattern into an anchored regular expression. The
 * trailing optional group gives a directory pattern subtree semantics.
 * @param pattern - normalized pattern.
 * @param caseInsensitive - lower-case folding for Windows path comparison.
 * @returns the matcher.
 */
function compilePattern(pattern: string, caseInsensitive: boolean): RegExp {
  // A trailing `/**` means "this directory and everything below it", which the
  // subtree suffix already expresses; drop it so the pattern also matches the
  // directory itself.
  const body = pattern.endsWith('/**') ? pattern.slice(0, -3) : pattern
  let source = ''
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index] as string
    if (char === '*') {
      if (body[index + 1] === '*') {
        index += 1
        // `**/` spans zero or more segments; a bare `**` spans the rest.
        if (body[index + 1] === '/') {
          index += 1
          source += '(?:.*/)?'
        } else {
          source += '.*'
        }
      } else {
        source += '[^/]*'
      }
      continue
    }
    if (char === '?') {
      source += '[^/]'
      continue
    }
    source += char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${source}(?:/.*)?$`, caseInsensitive ? 'i' : '')
}

/**
 * Whether one pattern matches a working directory.
 * @param pattern - normalized pattern.
 * @param cwd - the Session's working directory (normalized here).
 * @param caseInsensitive - whether comparison folds case (Windows).
 * @returns whether the session belongs to the pattern's workspace.
 */
export function matchesWorkspace(pattern: string, cwd: string, caseInsensitive: boolean): boolean {
  const path = normalizePath(cwd)
  return path.length > 0 && compilePattern(pattern, caseInsensitive).test(path)
}

/**
 * Whether one rule matches a working directory.
 * @param rule - stored rule.
 * @param cwd - the Session's working directory.
 * @param caseInsensitive - whether comparison folds case (Windows).
 * @returns whether any pattern matches.
 */
export function ruleMatches(rule: McpWorkspaceRule | undefined, cwd: string, caseInsensitive: boolean): boolean {
  return rule !== undefined && rule.patterns.some(pattern => matchesWorkspace(pattern, cwd, caseInsensitive))
}

/**
 * Every row id whose rule matches a working directory, in document order.
 * @param rules - the rules document.
 * @param cwd - the Session's working directory.
 * @param caseInsensitive - whether comparison folds case (Windows).
 * @returns the matching row ids.
 */
export function matchServerIds(
  rules: WorkspaceRulesDocument,
  cwd: string,
  caseInsensitive: boolean,
): string[] {
  return Object.keys(rules.servers).filter(id => ruleMatches(rules.servers[id], cwd, caseInsensitive))
}

/**
 * Parse the rules document.
 * @param text - file text; undefined or blank means "no rules yet".
 * @returns the parsed document.
 * @throws Error with a user-facing message when the text is not valid JSON or
 * does not match the document contract; the route layer surfaces it and the
 * runtime degrades to no rules.
 */
export function parseRulesDocument(text: string | undefined): WorkspaceRulesDocument {
  if (text === undefined || text.trim().length === 0) return emptyRules()
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(`工作区规则文件不是合法 JSON：${detail}`)
  }
  if (!isRecord(raw)) throw new Error('工作区规则文件必须是 JSON 对象')
  const version = raw['version']
  if (version !== undefined && version !== 1 && version !== WORKSPACE_RULES_VERSION) {
    throw new Error(`工作区规则文件版本不受支持：${String(version)}`)
  }
  const rawServers = raw['servers']
  if (rawServers !== undefined && !isRecord(rawServers)) throw new Error('工作区规则文件的 servers 必须是对象')
  const servers: Record<string, McpWorkspaceRule> = {}
  for (const [id, value] of Object.entries(rawServers ?? {})) {
    if (!isRecord(value)) throw new Error(`工作区规则「${id}」必须是对象`)
    const rawPatterns = value['patterns']
    if (!Array.isArray(rawPatterns)) throw new Error(`工作区规则「${id}」缺少 patterns 数组`)
    const patterns = normalizePatterns(rawPatterns)
    // An entry without patterns carries no rule; drop it so the file stays free
    // of inactive entries the UI would have to explain.
    if (patterns.length > 0) servers[id] = { patterns }
  }
  const rawProjects = raw['projects']
  if (rawProjects !== undefined && !isRecord(rawProjects)) throw new Error('工作区规则文件的 projects 必须是对象')
  const projects: Record<string, WorkspaceProjectRecord> = {}
  for (const [dir, value] of Object.entries(rawProjects ?? {})) {
    if (!isRecord(value)) throw new Error(`工作区记录「${dir}」必须是对象`)
    const lastSeen = value['lastSeen']
    projects[dir] = {
      trusted: value['trusted'] === true,
      lastSeen: typeof lastSeen === 'number' && Number.isFinite(lastSeen) ? lastSeen : 0,
    }
  }
  return { version: WORKSPACE_RULES_VERSION, servers, projects }
}

/**
 * Serialize the rules document for writing.
 * @param document - the document to store.
 * @returns the JSON text with a trailing newline.
 */
export function serializeRulesDocument(document: WorkspaceRulesDocument): string {
  return `${JSON.stringify(
    { version: WORKSPACE_RULES_VERSION, servers: document.servers, projects: document.projects },
    null,
    2,
  )}\n`
}

/**
 * Read one server's stored patterns.
 * @param rules - the rules document.
 * @param id - mcp-client row id.
 * @returns the patterns, or an empty list when the row has no rule.
 */
export function patternsOf(rules: WorkspaceRulesDocument, id: string): string[] {
  return rules.servers[id]?.patterns ?? []
}

/**
 * Derive a row's participation mode.
 * @param disabled - the row's loader `disabled` flag.
 * @param patterns - the row's stored workspace patterns.
 * @returns `workspace` whenever a rule exists (the row stays disabled so the
 * harness never loads it globally), otherwise `disabled` or `global`.
 */
export function modeOf(disabled: boolean, patterns: readonly string[]): McpServerMode {
  if (patterns.length > 0) return 'workspace'
  return disabled ? 'disabled' : 'global'
}

/**
 * Return a copy of the document with one rule set or cleared.
 * @param rules - the current document.
 * @param id - mcp-client row id.
 * @param patterns - normalized patterns; an empty list removes the rule.
 * @returns the next document; the input is not mutated.
 */
export function withRule(
  rules: WorkspaceRulesDocument,
  id: string,
  patterns: readonly string[],
): WorkspaceRulesDocument {
  const servers = { ...rules.servers }
  if (patterns.length === 0) delete servers[id]
  else servers[id] = { patterns: [...patterns] }
  return { version: WORKSPACE_RULES_VERSION, servers, projects: rules.projects }
}

/**
 * Read one workspace's record.
 * @param rules - the rules document.
 * @param dir - normalized workspace directory.
 * @returns the record, or undefined when the workspace is unknown.
 */
export function projectRecord(rules: WorkspaceRulesDocument, dir: string): WorkspaceProjectRecord | undefined {
  return rules.projects[dir]
}

/**
 * Return a copy of the document with one workspace record merged.
 * @param rules - the current document.
 * @param dir - normalized workspace directory.
 * @param patch - fields to merge into the record.
 * @returns the next document; the input is not mutated.
 */
export function withProject(
  rules: WorkspaceRulesDocument,
  dir: string,
  patch: Partial<WorkspaceProjectRecord>,
): WorkspaceRulesDocument {
  const previous = rules.projects[dir] ?? { trusted: false, lastSeen: 0 }
  return {
    version: WORKSPACE_RULES_VERSION,
    servers: rules.servers,
    projects: { ...rules.projects, [dir]: { ...previous, ...patch } },
  }
}
