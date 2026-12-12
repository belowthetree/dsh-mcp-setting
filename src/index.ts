/**
 * dsh-mcp-setting host half: a settings-managed editor for the MCP server
 * rows in the harness's cordis patch files. Registers `/dsh-mcp-setting/api/*`
 * routes on the web server so the browser settings page can list, add, update,
 * and delete `@deepseek-ai/dsh-mcp-client` rows in `$DSH_HOME/cordis.patch.yml`
 * (home layer) and every `$DSH_HOME/profiles/<name>/cordis.patch.yml` (profile
 * layers).
 *
 * Besides the process-wide rows, a server can be scoped to workspaces: the row
 * stays `disabled` in its patch file, the patterns live in
 * `<harness home>/dsh-mcp-setting.workspaces.json`, and the runtime mounts the
 * server into each Session whose working directory matches (see
 * {@link createWorkspaceRuntime}).
 *
 * All writes are loopback-only, validate every field against the mcp-client
 * config contract before touching the file, run under a per-process write
 * chain, and keep a `.bak` copy of the previous file content.
 *
 * @module dsh-mcp-setting
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { spawn } from 'node:child_process'
import { copyFile, mkdir, readFile, readdir, realpath, rename, stat, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
// Side-effect type import: declaration-merges `ctx.webServer`.
import type {} from '@deepseek-ai/dsh-host-webserver'
// The `agent/*` events this plugin listens to, plus the Agent type the session
// inventory resolves out of the agent registry.
import type { Agent } from '@deepseek-ai/dsh-agent'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import type { Document } from 'yaml'
import { API_PREFIX, SERVERS_ROUTE } from './types.ts'
import type {
  McpApiResponse,
  McpProjectView,
  McpServerDraft,
  McpServerMode,
  McpServerScope,
  McpServersResponse,
  McpSessionResponse,
  McpSessionServerSource,
  McpSessionServerView,
  McpServerView,
  McpToggleOrigin,
  McpTransport,
  McpWorkspaceResponse,
  McpWorkspaceServerView,
} from './types.ts'
import { createWorkspaceRuntime, workingDirectoryOf, type ProjectMount } from './runtime.ts'
import { createToggleManager, serverNameOfTool, toolPrefix } from './toggles.ts'
import {
  PROJECT_CONFIG_DIR,
  PROJECT_CONFIG_FILENAME,
  parseProjectConfig,
  type ProjectServer,
} from './project-config.ts'
import {
  MCP_CLIENT_ALIAS,
  MCP_CLIENT_NAME,
  SERVER_ID_PATTERN,
  appendMcpEntry,
  listRows,
  locateRow,
  mergeEditedConfig,
  openPatchDocument,
  parseDraftConfig,
  removeRow,
  serializePatch,
  setRowConfig,
  setRowDisabled,
} from './patch-editor.ts'
import { inferServerStatus } from './status.ts'
import {
  SERVER_NAME_PATTERN,
  WORKSPACE_RULES_FILENAME,
  emptyRules,
  matchServerIds,
  modeOf,
  normalizePath,
  normalizePatterns,
  normalizeServerNames,
  parseRulesDocument,
  patternsOf,
  projectRecord,
  serializeRulesDocument,
  sessionMcpOf,
  withProject,
  withRule,
  withSessionMcp,
  withWorkspaceMcp,
  workspaceMcpOf,
  type WorkspaceRulesDocument,
} from './workspaces.ts'

export const name = 'dsh-mcp-setting'
/** The web server carries every API route; nothing else is required. */
export const inject = ['webServer']

/** Plugin config: harness-home override for non-default layouts. */
export interface Config {
  /** Harness home; defaults to `$DSH_HOME` or `~/.dsh`. */
  dshHome?: string
  /** Workspace-rule file; defaults to `<harness home>/dsh-mcp-setting.workspaces.json`. */
  workspaceStore?: string
  /** Mount workspace-scoped servers into subagent Sessions too; default: root Sessions only. */
  workspaceSubagents?: boolean
  /** Detect each Session directory's `.dsh/mcp.json`; default true. */
  workspaceFiles?: boolean
  /** Workspace directories trusted without a stored record; absolute paths. */
  trustedWorkspaces?: string[]
}

export const Config: z<Config> = z.object({
  dshHome: z.string(),
  workspaceStore: z.string(),
  workspaceSubagents: z.boolean(),
  workspaceFiles: z.boolean(),
  trustedWorkspaces: z.array(z.string()),
})

/** Name of the patch file inside the home and inside every profile directory. */
const PATCH_FILENAME = 'cordis.patch.yml'
/** Package name of the MCP manager row whose configured servers the lists include. */
const MCP_MANAGER_NAME = '@deepseek-ai/dsh-mcp-manager'
/** Windows compares paths case-insensitively; every other platform does not. */
const CASE_INSENSITIVE_PATHS = process.platform === 'win32'
/** Request-body size cap: a settings form never approaches 1 MiB. */
const MAX_BODY_BYTES = 1_000_000
/** How long one rules read serves a burst of switch applies. */
const RULES_MEMO_MS = 300

/** One patch file the plugin manages. */
interface PatchTarget {
  /** UI-facing scope label. */
  scope: McpServerScope
  /** Absolute patch file path. */
  file: string
}

/** Failure raised by route handlers; maps to the error envelope. */
class RouteError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message)
    this.name = 'RouteError'
  }
}

/** Whether a request's Host header names the loopback (writes stay local). */
function isLoopbackRequest(req: IncomingMessage): boolean {
  const host = req.headers.host
  if (host === undefined) return false
  try {
    const hostname = new URL(`http://${host}`).hostname
    return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]'
  } catch {
    return false
  }
}

/** Write a JSON envelope, suppressing browser caching. */
function sendJson(res: ServerResponse, status: number, body: McpApiResponse): void {
  res.writeHead(status, {
    'cache-control': 'no-store',
    'content-type': 'application/json; charset=utf-8',
    'x-content-type-options': 'nosniff',
  })
  res.end(JSON.stringify(body))
}

/** Send the shared failure envelope; RouteError keeps its status and code. */
function sendFailure(res: ServerResponse, error: unknown): void {
  if (error instanceof RouteError) {
    sendJson(res, error.status, { ok: false, code: error.code, message: error.message })
    return
  }
  const message = error instanceof Error ? error.message : String(error)
  sendJson(res, 500, { ok: false, code: 'INTERNAL', message })
}

/** Wrap a config-validation throw as a 400 so field errors are client errors. */
function asValidationError(error: unknown): RouteError {
  const message = error instanceof Error ? error.message : String(error)
  return new RouteError(400, 'INVALID_CONFIG', message)
}

/** Grace before the relauncher starts polling for the parent's exit. */
const RELAUNCH_GRACE_MS = 1_000
/** Poll interval the relauncher uses to detect the parent's exit. */
const RELAUNCH_POLL_MS = 250
/** Give up waiting for the parent and start anyway after this long. */
const RELAUNCH_MAX_WAIT_MS = 20_000

/**
 * Arm a detached relauncher that re-runs this process's own command line once
 * the current process has exited (or the wait budget is exhausted), then
 * request a graceful shutdown so the relaunch happens after the tree and the
 * web server are fully released. The relauncher inherits the console, so the
 * relaunched app keeps the same terminal attached on Windows; `unref()` lets
 * the parent exit without waiting for it.
 * @param ctx - plugin context carrying the launcher's bounded exit request.
 */
function armRelaunch(ctx: Context): void {
  const helper = [
    "const { spawn } = require('node:child_process')",
    'const argv = process.argv.slice(1)',
    'const ppid = process.ppid',
    `const deadline = Date.now() + ${RELAUNCH_MAX_WAIT_MS}`,
    'const gone = () => { try { process.kill(ppid, 0) } catch { return true } return false }',
    'const boot = () => {',
    '  const child = spawn(process.execPath, argv, { stdio: \'inherit\' })',
    "  child.on('exit', (code) => process.exit(typeof code === 'number' ? code : 1))",
    "  child.on('error', (error) => { console.error('dsh-mcp-setting: relaunch failed:', error); process.exit(1) })",
    '}',
    `const wait = () => { if (gone() || Date.now() > deadline) return boot(); setTimeout(wait, ${RELAUNCH_POLL_MS}) }`,
    `setTimeout(wait, ${RELAUNCH_GRACE_MS})`,
  ].join('\n')
  // With `-e`, every argument after the script lands in the helper's argv, so
  // the helper sees the parent's own argv verbatim and relaunches the same
  // invocation (`node <script> ...`, pnpm shims, tsx, ...).
  const relauncher = spawn(process.execPath, ['-e', helper, ...process.argv.slice(1)], {
    detached: true,
    stdio: 'inherit',
    windowsHide: false,
  })
  relauncher.unref()
  const exit = (ctx as unknown as { appExit?: (code: number) => void }).appExit
  setTimeout(() => {
    // The bounded launcher shutdown disposes the tree and exits; a direct
    // fallback for hosts that did not provide `appExit`.
    if (exit !== undefined) exit(0)
    else process.exit(0)
  }, 300)
}

/**
 * Mount the dsh-mcp-setting API. Registers one prefix route and owns every
 * handler; the returned fiber disposer removes the route.
 * @param ctx - Cordis context carrying the web server service.
 * @param config - composition entry; `dshHome` defaults to the harness home.
 */
export function apply(ctx: Context, config: Config): void {
  const logger = ctx.logger
  const dshHome = resolveDshHome(config.dshHome)
  const homeTarget: PatchTarget = { scope: 'home', file: join(dshHome, PATCH_FILENAME) }
  /** Workspace-rule file; the plugin is its only writer. */
  const rulesFile = config.workspaceStore ?? join(dshHome, WORKSPACE_RULES_FILENAME)
  /** Workspace `.dsh/mcp.json` detection; a plugin row can turn it off. */
  const projectsEnabled = config.workspaceFiles !== false
  /** Workspaces trusted by plugin config instead of a stored record. */
  const trustedWorkspaces = new Set((config.trustedWorkspaces ?? []).map(entry => normalizePath(entry)))
  /** Serialized write chain: every file mutation waits for the previous one. */
  let writeChain: Promise<void> = Promise.resolve()
  /** Rules snapshot shared by one burst of switch applies; dropped by every write. */
  let rulesMemo: { at: number; rules: Promise<WorkspaceRulesDocument> } | undefined

  /**
   * Run one file mutation after every earlier mutation settled. A failed
   * mutation is reported to its own caller through the returned promise and
   * must not poison the chain: a refused write would otherwise fail every
   * later write until the process restarts.
   * @param operation - the mutation to run.
   * @returns the mutation's own result.
   */
  function enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const run = writeChain.then(operation)
    writeChain = run.then(() => undefined, () => undefined)
    return run
  }

  /** Read one optional service without declaring an injection. */
  const getService = (key: string): unknown => (ctx as unknown as { get?: (name: string) => unknown }).get?.(key)

  /** All managed patch files: the home layer first, then every profile layer. */
  async function listTargets(): Promise<PatchTarget[]> {
    const targets: PatchTarget[] = [homeTarget]
    const profilesDir = join(dshHome, 'profiles')
    let entries: string[]
    try {
      entries = await readdir(profilesDir, { withFileTypes: true })
        .then(items => items.filter(item => item.isDirectory()).map(item => item.name))
    } catch {
      return targets
    }
    for (const profile of entries.sort()) {
      targets.push({ scope: `profile:${profile}`, file: join(profilesDir, profile, PATCH_FILENAME) })
    }
    return targets
  }

  /** Read one patch file's text; undefined when the file does not exist. */
  async function readText(file: string): Promise<string | undefined> {
    try {
      return await readFile(file, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return undefined
      throw error
    }
  }

  /** Parse one target's document, or undefined when the file is absent. */
  async function readTarget(target: PatchTarget): Promise<Document | undefined> {
    const text = await readText(target.file)
    return text === undefined ? undefined : openPatchDocument(text)
  }

  /**
   * Back up one managed file's previous content and replace it atomically: a
   * same-directory temp file, then a rename. The `.bak` is kept for manual
   * recovery; a file that never existed has no backup.
   * @param file - absolute path of the managed file.
   * @param text - next file content.
   */
  async function writeAtomic(file: string, text: string): Promise<void> {
    await mkdir(dirname(file), { recursive: true })
    try {
      await copyFile(file, `${file}.bak`)
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code !== 'ENOENT') throw error
    }
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
    await writeFile(tmp, text, 'utf8')
    await rename(tmp, file)
  }

  /** Read the workspace rules; a missing file means "no rules". */
  async function readRules(): Promise<WorkspaceRulesDocument> {
    return parseRulesDocument(await readText(rulesFile))
  }

  /**
   * Read the workspace rules for read-only callers (the list route and the
   * runtime): a malformed file degrades to no rules instead of failing the
   * request, and the parse error is logged once per distinct message so a
   * page poll cannot flood the log. A scope write still fails loudly.
   */
  let lastRulesError: string | undefined
  async function readRulesOrEmpty(): Promise<WorkspaceRulesDocument> {
    try {
      const rules = await readRules()
      lastRulesError = undefined
      return rules
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (message !== lastRulesError) {
        lastRulesError = message
        logger.warn(error)
      }
      return emptyRules()
    }
  }

  /** Persist the workspace rules with the same backup + atomic-rename contract. */
  async function writeRules(document: WorkspaceRulesDocument): Promise<void> {
    rulesMemo = undefined
    await writeAtomic(rulesFile, serializeRulesDocument(document))
  }

  /**
   * Read the rules for a mutation. A malformed file fails the mutation with an
   * actionable path instead of being silently replaced, so no unrelated rule is
   * lost to a parse error.
   * @returns the parsed document.
   * @throws RouteError with the parse failure and the file to repair.
   */
  async function readRulesForWrite(): Promise<WorkspaceRulesDocument> {
    try {
      return await readRules()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      throw new RouteError(409, 'INVALID_WORKSPACE_RULES', `${message}（请修复或删除 ${rulesFile}）`)
    }
  }

  /**
   * Patch layers a workspace-scoped row may be mounted from, lowest precedence
   * first: the running profile's patch, then the home patch (which outranks
   * every profile layer). A row that only exists in another profile's patch
   * belongs to a composition this process did not load, so it is not mounted.
   */
  async function runtimeTargets(): Promise<PatchTarget[]> {
    const profile = getService('profileContext') as { name?: unknown } | undefined
    const targets: PatchTarget[] = []
    if (typeof profile?.name === 'string' && profile.name.length > 0) {
      targets.push({
        scope: `profile:${profile.name}`,
        file: join(dshHome, 'profiles', profile.name, PATCH_FILENAME),
      })
    } else {
      // No launcher context (embedded host, tests): every profile patch may
      // apply, and the home layer still wins by being read last.
      targets.push(...(await listTargets()).filter(target => target.scope !== 'home'))
    }
    targets.push(homeTarget)
    return targets
  }

  /**
   * Stored configs of the given row ids, read from the layers that apply to
   * this process. Ids absent from every layer are omitted.
   * @param ids - mcp-client row ids requested by the runtime.
   * @returns row id to stored config, later layers winning.
   */
  async function readServerConfigs(ids: readonly string[]): Promise<Map<string, Record<string, unknown>>> {
    const wanted = new Set(ids)
    const configs = new Map<string, Record<string, unknown>>()
    for (const target of await runtimeTargets()) {
      const doc = await readTarget(target)
      if (doc === undefined) continue
      for (const row of listRows(doc, target.file, target.scope)) {
        if (wanted.has(row.id)) configs.set(row.id, row.config)
      }
    }
    return configs
  }

  /** Whether one directory exists as a file. */
  async function isFile(file: string): Promise<boolean> {
    try {
      return (await stat(file)).isFile()
    } catch {
      return false
    }
  }

  /** Real path of a directory, falling back to its literal path. */
  async function realDirectory(dir: string): Promise<string> {
    try {
      return normalizePath(await realpath(resolve(dir)))
    } catch {
      return normalizePath(resolve(dir))
    }
  }

  /** How many parent directories the workspace search walks before giving up. */
  const MAX_PROJECT_WALK = 32

  /**
   * Nearest `.dsh/mcp.json` at or above one Session directory. The nearest file
   * wins, so a nested project overrides its parent workspace.
   * @param cwd - the Session's working directory.
   * @returns the workspace directory (real path) and its configuration file.
   */
  async function findProjectConfig(cwd: string): Promise<{ dir: string; file: string } | undefined> {
    let dir = resolve(cwd)
    for (let depth = 0; depth < MAX_PROJECT_WALK; depth += 1) {
      const file = join(dir, PROJECT_CONFIG_DIR, PROJECT_CONFIG_FILENAME)
      if (await isFile(file)) return { dir: await realDirectory(dir), file }
      const parent = dirname(dir)
      if (parent === dir) return undefined
      dir = parent
    }
    return undefined
  }

  /** Parsed workspace files, keyed by path and revalidated by mtime and size. */
  const projectCache = new Map<string, { mtimeMs: number; size: number; servers: ProjectServer[]; problems: string[] }>()

  /**
   * Read and parse one workspace configuration, reusing the parsed result while
   * the file's modification time and size are unchanged (the settings page
   * polls, and parsing every file on every poll is wasteful).
   * @param file - absolute configuration file path.
   * @param dir - absolute workspace directory; relative `cwd` values resolve against it.
   * @returns the parse result, or undefined when the file is missing or not a regular file.
   */
  async function readProjectFile(file: string, dir: string): Promise<{ servers: ProjectServer[]; problems: string[] } | undefined> {
    let info
    try {
      info = await stat(file)
    } catch {
      projectCache.delete(file)
      return undefined
    }
    if (!info.isFile()) {
      projectCache.delete(file)
      return undefined
    }
    const cached = projectCache.get(file)
    if (cached !== undefined && cached.mtimeMs === info.mtimeMs && cached.size === info.size) return cached
    const parsed = parseProjectConfig(await readFile(file, 'utf8'), normalizePath(dir))
    const entry = { mtimeMs: info.mtimeMs, size: info.size, ...parsed }
    projectCache.set(file, entry)
    return entry
  }

  /** Whether one workspace directory may mount its declared servers. */
  function isTrusted(rules: WorkspaceRulesDocument, dir: string): boolean {
    if (projectRecord(rules, dir)?.trusted === true) return true
    return trustedWorkspaces.has(normalizePath(dir))
  }

  /** How long a recorded "session ran here" fact is reused before rewriting. */
  const SEEN_REFRESH_MS = 60 * 60 * 1000
  /** Workspaces whose untrusted configuration was already reported. */
  const reportedUntrusted = new Set<string>()

  /**
   * Record that a Session ran in one workspace. The write is throttled: an
   * unchanged record younger than {@link SEEN_REFRESH_MS} is left alone, so a
   * busy workspace does not rewrite the store on every Session.
   * @param dir - normalized workspace directory.
   */
  async function recordSeen(dir: string): Promise<void> {
    const now = Date.now()
    await enqueue(async () => {
      const rules = await readRulesForWrite()
      const record = projectRecord(rules, dir)
      if (record !== undefined && now - record.lastSeen < SEEN_REFRESH_MS) return
      await writeRules(withProject(rules, dir, { lastSeen: now }))
    })
  }

  /**
   * Servers the Session directory's workspace declares, when that workspace is
   * trusted. An untrusted workspace is recorded and reported once; nothing from
   * it mounts, because the file arrives with a clone and names programs to run.
   * @param cwd - the Session's working directory.
   * @returns the mount plan, or undefined when no trusted workspace applies.
   */
  async function projectServers(cwd: string): Promise<ProjectMount | undefined> {
    const resolved = await resolveProject(cwd)
    if (resolved === undefined) return undefined
    try {
      await recordSeen(resolved.dir)
    } catch (error) {
      logger.warn(error)
    }
    if (!resolved.trusted) {
      if (!reportedUntrusted.has(resolved.dir)) {
        reportedUntrusted.add(resolved.dir)
        logger.warn(`dsh-mcp-setting: 检测到未信任的工作区配置 ${resolved.file}；在设置 → MCP 服务器中信任该工作区后生效`)
      }
      return undefined
    }
    if (resolved.problems.length > 0) {
      logger.warn(`dsh-mcp-setting: ${resolved.file}：${resolved.problems.join('；')}`)
    }
    return {
      dir: resolved.dir,
      servers: resolved.servers.map(server => ({ serverName: server.serverName, config: server.config })),
    }
  }

  /**
   * Read the workspace configuration that applies to one directory without
   * recording or reporting anything, so read-only callers (the session
   * inventory route) can ask without side effects.
   * @param cwd - the directory to search upward from.
   * @returns the workspace facts, or undefined when none applies.
   */
  async function resolveProject(cwd: string): Promise<{
    dir: string
    file: string
    trusted: boolean
    servers: ProjectServer[]
    problems: string[]
  } | undefined> {
    if (!projectsEnabled) return undefined
    const found = await findProjectConfig(cwd)
    if (found === undefined) return undefined
    const rules = await readRulesOrEmpty()
    const parsed = await readProjectFile(found.file, found.dir)
    return {
      dir: found.dir,
      file: found.file,
      trusted: isTrusted(rules, found.dir),
      servers: parsed?.servers ?? [],
      problems: parsed?.problems ?? [],
    }
  }

  /** MCP rows of the layers a Session can actually see, later layers winning. */
  async function runtimeRows(): Promise<Map<string, McpServerView>> {
    const rows = new Map<string, McpServerView>()
    for (const target of await runtimeTargets()) {
      const doc = await readTarget(target)
      if (doc === undefined) continue
      for (const row of listRows(doc, target.file, target.scope)) rows.set(row.id, row)
    }
    return rows
  }

  /** One stored config's command line (stdio) or URL (http) summary. */
  function configSummary(config: Record<string, unknown>): string {
    const text = (key: string): string => (typeof config[key] === 'string' ? String(config[key]) : '')
    if (config['transport'] === 'streamable-http') return text('url')
    const args = Array.isArray(config['args']) ? config['args'].filter(entry => typeof entry === 'string') : []
    return [text('command'), ...args].join(' ').trim()
  }

  /** One stored config's transport, when this Host can read it. */
  function configTransport(config: Record<string, unknown>): McpTransport | null {
    return config['transport'] === 'stdio' || config['transport'] === 'streamable-http' ? config['transport'] : null
  }

  /** Structural tools surface: the registry's visible definitions and schemas. */
  interface ToolsServiceProbe {
    definitions?: (scope?: unknown) => Array<{ name?: unknown }>
    schemas?: (scope?: unknown) => Array<{ name?: unknown }>
  }

  /** Structural loader-entry surface (the loader service type is not a dependency). */
  interface LoaderEntryProbe {
    /** Loader row id, package name, stored config, and the row's disabled flag. */
    options?: { id?: string; name?: unknown; config?: unknown; disabled?: unknown }
    /** Live plugin fiber; undefined when the row never activated (disabled/failed). */
    fiber?: unknown
  }

  /** Structural loader surface. */
  interface LoaderServiceProbe {
    entries?: () => Iterable<LoaderEntryProbe>
  }

  /** Whether a value is a plain data object. */
  function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
  }

  /** How many of one server's tools a tool-name list holds. */
  function toolCountFor(toolNames: readonly string[], serverName: string): number {
    const prefix = toolPrefix(serverName)
    let count = 0
    for (const name of toolNames) {
      if (name.startsWith(prefix)) count += 1
    }
    return count
  }

  /**
   * Tool names one view of the registry lists. `definitions` is preferred
   * (schemas are deep-cloned copies); a missing or failing registry reads as no
   * tools.
   * @param scope - the viewing Agent; omitted reads the process-wide view.
   * @returns the listed tool names.
   */
  function readToolNames(scope?: unknown): string[] {
    const service = getService('tools') as ToolsServiceProbe | undefined
    try {
      const list = service?.definitions?.(scope) ?? service?.schemas?.(scope) ?? []
      return list.map(entry => entry?.name).filter((name): name is string => typeof name === 'string')
    } catch {
      // A registry that cannot answer leaves the counts at zero.
      return []
    }
  }

  /**
   * Tool names visible to one Agent, so the inventory can report how many of a
   * server's tools this Session actually got.
   * @param agent - the Session's live Agent, when it has one.
   * @returns the Agent-scoped tool names.
   */
  function toolNamesFor(agent: Agent | undefined): string[] {
    return agent === undefined ? [] : readToolNames(agent)
  }

  /** The live Agent of one Session, when the registry has one. */
  function agentOf(sessionId: string): Agent | undefined {
    const agents = getService('agents') as { get?: (id: unknown) => unknown } | undefined
    return agents?.get?.(sessionId) as Agent | undefined
  }

  /** Conversation root of every Agent this process created, by Session id. */
  const sessionRoots = new Map<string, string>()

  /**
   * The conversation an Agent belongs to: itself, or the root of its subagent
   * lineage. Only `origin: 'subagent'` Sessions inherit; a fork or a side
   * conversation records a parent too but is a conversation of its own. The
   * lineage is followed through live parents, so a nested subagent resolves to
   * the same root as its parent.
   * @param agent - the Agent to place.
   * @returns the root Session id.
   */
  function rememberRoot(agent: Agent): string {
    const id = String(agent.id)
    let rootId = id
    let current = agent
    for (let depth = 0; depth < 64; depth += 1) {
      const header = current.session.header
      if (header.origin !== 'subagent' || typeof header.parentSession !== 'string') break
      const parentId = header.parentSession
      const known = sessionRoots.get(parentId)
      rootId = known ?? parentId
      if (known !== undefined) break
      const parent = agentOf(parentId)
      if (parent === undefined) break
      current = parent
    }
    sessionRoots.set(id, rootId)
    return rootId
  }

  /** Structural workspace-registry surface. */
  interface WorkspaceRegistryProbe {
    list?: () => Array<{ path?: unknown; sessionIds?: readonly unknown[] }>
    resolveByPath?: (path: string) => Promise<{ path?: unknown } | undefined>
  }

  /**
   * The workspace that owns one conversation: the registry entry holding the
   * Session, else the entry owning the Session's directory.
   * @param sessionId - the conversation's root Session id.
   * @param cwd - the Session's working directory, when it has one.
   * @returns the normalized workspace directory, or undefined when none owns it.
   */
  async function workspacePathOf(sessionId: string, cwd: string | undefined): Promise<string | undefined> {
    const registry = getService('workspaceRegistry') as WorkspaceRegistryProbe | undefined
    try {
      for (const workspace of registry?.list?.() ?? []) {
        if (typeof workspace?.path !== 'string') continue
        if ((workspace.sessionIds ?? []).some(id => id === sessionId)) return normalizePath(workspace.path)
      }
      if (cwd !== undefined && registry?.resolveByPath !== undefined) {
        const workspace = await registry.resolveByPath(cwd)
        if (typeof workspace?.path === 'string') return normalizePath(workspace.path)
      }
    } catch (error) {
      logger.warn(error)
    }
    return undefined
  }

  /**
   * The server names one conversation must not use, and the level that decided
   * them: its own selection, else its workspace's, else nothing.
   * @param rules - the rules document.
   * @param rootSessionId - the conversation's root Session id.
   * @param workspacePath - the conversation's workspace directory, when known.
   * @returns the disabled server names and the deciding level.
   */
  function effectiveState(
    rules: WorkspaceRulesDocument,
    rootSessionId: string,
    workspacePath: string | undefined,
  ): { disabled: Set<string>; origin: McpToggleOrigin } {
    const session = sessionMcpOf(rules, rootSessionId)
    if (session !== undefined) return { disabled: new Set(session.disabled), origin: 'session' }
    const workspace = workspacePath === undefined ? undefined : workspaceMcpOf(rules, workspacePath)
    if (workspace !== undefined) return { disabled: new Set(workspace.disabled), origin: 'workspace' }
    return { disabled: new Set(), origin: 'default' }
  }

  /** The rules document, re-read at most every {@link RULES_MEMO_MS}. */
  function readRulesBrief(): Promise<WorkspaceRulesDocument> {
    const now = Date.now()
    if (rulesMemo === undefined || now - rulesMemo.at > RULES_MEMO_MS) {
      rulesMemo = { at: now, rules: readRulesOrEmpty() }
    }
    return rulesMemo.rules
  }

  /** The server names one conversation switched off. */
  async function effectiveDisabled(rootSessionId: string): Promise<readonly string[]> {
    const rules = await readRulesBrief()
    const agent = agentOf(rootSessionId)
    const cwd = agent === undefined ? undefined : workingDirectoryOf(ctx, agent)
    return [...effectiveState(rules, rootSessionId, await workspacePathOf(rootSessionId, cwd)).disabled]
  }

  /** One MCP server a Session or workspace lists. */
  interface ServerFacts {
    serverName: string
    source: McpSessionServerSource
    transport: McpTransport | null
    summary: string
    /** Whether a conversation switch can turn this server off. */
    controllable: boolean
  }

  /** Structural MCP-manager surface. */
  interface McpManagerProbe {
    list?: () => Array<{ name?: unknown; configured?: unknown; status?: { state?: unknown; reason?: unknown } }>
  }

  /** The manager's configured entries, read from its loader row for summaries. */
  function managerConfigs(): Map<string, Record<string, unknown>> {
    const configs = new Map<string, Record<string, unknown>>()
    const loader = getService('loader') as LoaderServiceProbe | undefined
    for (const entry of loader?.entries?.() ?? []) {
      if (entry?.options?.name !== MCP_MANAGER_NAME) continue
      const servers = isRecord(entry.options.config) ? entry.options.config['servers'] : undefined
      if (!isRecord(servers)) continue
      for (const [name, config] of Object.entries(servers)) {
        if (isRecord(config)) configs.set(name, config)
      }
    }
    return configs
  }

  /**
   * Every MCP server a directory's conversations can use: the rows the harness
   * loaded process-wide, the MCP manager's servers, the workspace rules that
   * match the directory, its trusted `.dsh/mcp.json`, and any other MCP tool
   * namespace one Agent sees.
   * @param cwd - the directory workspace-scoped servers are resolved for.
   * @param agent - the live Agent whose tool view fills in foreign namespaces.
   * @param planned - server names this plugin's runtime plans for that Agent.
   * @returns one entry per server name, in listing order.
   */
  async function collectServerFacts(
    cwd: string | undefined,
    agent: Agent | undefined,
    planned: readonly string[],
  ): Promise<ServerFacts[]> {
    const claimed = new Set<string>()
    const facts: ServerFacts[] = []
    const add = (fact: ServerFacts): void => {
      if (claimed.has(fact.serverName)) return
      claimed.add(fact.serverName)
      facts.push(fact)
    }

    for (const [id, entry] of liveMcpEntries()) {
      if (entry.options?.disabled === true || entry.fiber === undefined) continue
      const config = isRecord(entry.options?.config) ? entry.options.config : {}
      const declared = config['serverName']
      add({
        serverName: typeof declared === 'string' && declared.length > 0 ? declared : id,
        source: 'global',
        transport: configTransport(config),
        summary: configSummary(config),
        controllable: true,
      })
    }

    const manager = getService('mcpManager') as McpManagerProbe | undefined
    let managed: Array<{ name?: unknown; configured?: unknown; status?: { state?: unknown; reason?: unknown } }> = []
    try {
      managed = manager?.list?.() ?? []
    } catch (error) {
      logger.warn(error)
    }
    const managedConfigs = managerConfigs()
    for (const view of managed) {
      if (typeof view?.name !== 'string' || view.status?.state === 'disabled') continue
      // A removed entry lingers only when its cleanup could not be confirmed;
      // it is no longer a server the user can act on.
      if (view.configured !== true && view.status?.state === 'failed' && view.status.reason === 'cleanup') continue
      const config = managedConfigs.get(view.name) ?? {}
      add({
        serverName: view.name,
        source: 'manager',
        transport: configTransport(config),
        summary: configSummary(config),
        controllable: true,
      })
    }

    if (cwd !== undefined) {
      const rules = await readRulesOrEmpty()
      const matching = matchServerIds(rules, cwd, CASE_INSENSITIVE_PATHS)
      const owned = new Set(planned)
      for (const row of (await runtimeRows()).values()) {
        const patterns = patternsOf(rules, row.id)
        if (modeOf(row.disabled, patterns) !== 'workspace' || !matching.includes(row.id)) continue
        const serverName = typeof row.config['serverName'] === 'string' ? row.config['serverName'] : row.id
        add({
          serverName,
          source: 'workspace',
          transport: configTransport(row.config),
          summary: configSummary(row.config),
          controllable: agent === undefined || owned.has(serverName),
        })
      }
      const project = await resolveProject(cwd)
      if (project?.trusted === true) {
        for (const server of project.servers) {
          add({
            serverName: server.serverName,
            source: 'project',
            transport: configTransport(server.config),
            summary: configSummary(server.config),
            controllable: agent === undefined || owned.has(server.serverName),
          })
        }
      }
    }

    // A namespace no source above explains: tools another plugin or preset
    // registered in a scope this plugin cannot restrict.
    for (const name of toolNamesFor(agent)) {
      if ([...claimed].some(server => name.startsWith(toolPrefix(server)))) continue
      const serverName = serverNameOfTool(name)
      if (serverName === undefined) continue
      add({ serverName, source: 'other', transport: null, summary: '', controllable: false })
    }
    return facts
  }

  /**
   * Every MCP server visible to one Session, with the conversation's switches
   * applied. The composer dock renders this list.
   * @param sessionId - the Session identity the dock asked about.
   * @returns the inventory payload.
   */
  async function sessionInventory(sessionId: string): Promise<McpSessionResponse> {
    const agent = agentOf(sessionId)
    const rootSessionId = agent === undefined ? sessionId : rememberRoot(agent)
    const cwd = agent === undefined ? undefined : workingDirectoryOf(ctx, agent)
    const workspacePath = await workspacePathOf(rootSessionId, cwd)
    const state = effectiveState(await readRulesOrEmpty(), rootSessionId, workspacePath)
    const toolNames = toolNamesFor(agent)
    const mounted = agent === undefined ? [] : runtime.mountedServers(agent)
    const planned = agent === undefined ? [] : runtime.plannedServers(agent)
    const servers: McpSessionServerView[] = (await collectServerFacts(cwd, agent, planned)).map(fact => ({
      ...fact,
      toolCount: toolCountFor(toolNames, fact.serverName),
      mounted: mounted.includes(fact.serverName),
      enabled: !state.disabled.has(fact.serverName),
    }))
    return {
      ok: true,
      sessionId,
      rootSessionId,
      cwd: cwd ?? null,
      projectsEnabled,
      workspacePath: workspacePath ?? null,
      overridden: state.origin === 'session',
      origin: state.origin,
      servers,
    }
  }

  /**
   * Every MCP server one workspace's conversations may use, with the
   * workspace's default selection applied.
   * @param path - the workspace directory (absolute).
   * @returns the workspace payload.
   */
  async function workspaceInventory(path: string): Promise<McpWorkspaceResponse> {
    const dir = await realDirectory(path)
    const record = workspaceMcpOf(await readRulesOrEmpty(), dir)
    const disabled = new Set(record?.disabled ?? [])
    const toolNames = readToolNames()
    const servers: McpWorkspaceServerView[] = []
    for (const fact of await collectServerFacts(dir, undefined, [])) {
      if (fact.source === 'other') continue
      servers.push({
        serverName: fact.serverName,
        source: fact.source,
        transport: fact.transport,
        summary: fact.summary,
        toolCount: toolCountFor(toolNames, fact.serverName),
        enabled: !disabled.has(fact.serverName),
      })
    }
    return { ok: true, path: dir, configured: record !== undefined, servers }
  }

  /** Validate the `serverName` field of a switch request. */
  function requireServerName(body: Record<string, unknown>): string {
    const value = body['serverName']
    if (typeof value !== 'string' || !SERVER_NAME_PATTERN.test(value)) {
      throw new RouteError(400, 'INVALID_SERVER_NAME', 'serverName 不合法')
    }
    return value
  }

  /**
   * Every workspace the plugin has discovered, most recently used first.
   * @returns one view per stored workspace record.
   */
  async function listProjects(): Promise<McpProjectView[]> {
    const rules = await readRulesOrEmpty()
    const views: McpProjectView[] = []
    for (const dir of Object.keys(rules.projects)) {
      const file = join(dir, PROJECT_CONFIG_DIR, PROJECT_CONFIG_FILENAME)
      const parsed = await readProjectFile(file, dir)
      const trusted = isTrusted(rules, dir)
      const lastSeen = projectRecord(rules, dir)?.lastSeen ?? null
      if (parsed === undefined) {
        views.push({ dir, file, trusted, entries: [], error: `未找到 ${PROJECT_CONFIG_DIR}/${PROJECT_CONFIG_FILENAME}`, lastSeen })
        continue
      }
      views.push({
        dir,
        file,
        trusted,
        entries: parsed.servers.map(server => server.view),
        error: parsed.problems.length > 0 ? parsed.problems.join('；') : null,
        lastSeen,
      })
    }
    return views.sort((left, right) => (right.lastSeen ?? 0) - (left.lastSeen ?? 0))
  }

  const runtime = createWorkspaceRuntime(ctx, {
    rules: readRulesOrEmpty,
    serverConfigs: readServerConfigs,
    warn: (error: unknown) => { logger.warn(error) },
    ...config.workspaceSubagents === true ? { includeSubagents: true } : {},
    ...projectsEnabled ? { projectServers } : {},
    disabled: (agent: Agent) => effectiveDisabled(rememberRoot(agent)),
  })
  ctx.effect(() => () => runtime.dispose(), `dsh-mcp-setting: ${rulesFile}`)

  // Per-conversation switches: hide process-wide servers through the Agent
  // scope's tool restriction, and unmount the plugin's own per-Session mounts.
  const toggles = createToggleManager({
    effective: effectiveDisabled,
    rootOf: rememberRoot,
    globalTools: () => readToolNames(),
    agentTools: toolNamesFor,
    mounts: {
      planned: (agent: Agent) => runtime.plannedServers(agent),
      mounted: (agent: Agent) => runtime.mountedServers(agent),
      set: (agent: Agent, serverName: string, mounted: boolean) => runtime.setServerMounted(agent, serverName, mounted),
    },
    warn: (error: unknown) => { logger.warn(error) },
  })
  ctx.effect(() => () => { toggles.dispose() }, 'dsh-mcp-setting: conversation switches')

  // The runtime's own `agent/created` listener is registered first, so a new
  // Agent has its workspace servers mounted (minus the switched-off ones)
  // before the switches hide the process-wide tools.
  ctx.on('agent/created', async ({ agent }): Promise<undefined> => {
    try {
      await toggles.attach(agent)
    } catch (error) {
      logger.warn(error)
    }
    return undefined
  })
  ctx.on('agent/disposed', ({ agent }) => {
    toggles.detach(agent)
    sessionRoots.delete(String(agent.id))
  })
  // `tools/change` is declared by the tool registry package, which is not a
  // dependency here; the listener takes no arguments and never throws.
  const onToolsChange = ctx.on as unknown as (name: string, listener: () => void) => () => void
  ctx.effect(() => onToolsChange('tools/change', () => { toggles.schedule() }), 'dsh-mcp-setting: tools/change')

  // A reload disposes the earlier instance together with its mounts and
  // restrictions while the Sessions stay open; restoring them here keeps those
  // Sessions working instead of leaving them without their workspace servers
  // (or with switched-off tools back in view) until the next Agent starts.
  void (async () => {
    try {
      await runtime.reconcile()
      const agents = (getService('agents') as { list?: () => readonly Agent[] } | undefined)?.list?.() ?? []
      await toggles.attachAll(agents)
    } catch (error) {
      logger.warn(error)
    }
  })()

  /** Every composed mcp-client loader entry by row id. */
  function liveMcpEntries(): Map<string, LoaderEntryProbe> {
    const entries = new Map<string, LoaderEntryProbe>()
    const loader = getService('loader') as LoaderServiceProbe | undefined
    if (loader?.entries !== undefined) {
      for (const entry of loader.entries()) {
        const name = entry?.options?.name
        if (name !== MCP_CLIENT_NAME && name !== MCP_CLIENT_ALIAS) continue
        const id = entry?.options?.id
        if (typeof id === 'string') entries.set(id, entry)
      }
    }
    return entries
  }

  /**
   * Snapshot the live facts the status inference reads: every mounted
   * mcp-client loader entry by row id, and every currently registered tool
   * name. Both services are core harness fixtures; a missing one degrades the
   * per-row status to the file-only view. `ctx.get` (not the property proxy)
   * is used so the probe needs no inject declaration and stays optional.
   */
  function collectLiveState(): { entries: Map<string, LoaderEntryProbe>; tools: Set<string> } {
    return { entries: liveMcpEntries(), tools: new Set(readToolNames()) }
  }

  /** Every MCP row across all targets, in target order, with its derived mode. */
  async function collectServers(): Promise<McpServerView[]> {
    const servers: McpServerView[] = []
    for (const target of await listTargets()) {
      const doc = await readTarget(target)
      if (doc === undefined) continue
      servers.push(...listRows(doc, target.file, target.scope))
    }
    const rules = await readRulesOrEmpty()
    const live = collectLiveState()
    for (const server of servers) {
      const patterns = patternsOf(rules, server.id)
      server.workspacePatterns = patterns
      server.workspaceSessions = runtime.sessionsUsing(server.id)
      server.mode = modeOf(server.disabled, patterns)
      server.status = inferServerStatus(server, live.entries.get(server.id), live.tools)
    }
    return servers
  }

  /** The list payload every endpoint returns after a read or mutation. */
  async function listPayload(): Promise<McpServersResponse> {
    return {
      ok: true,
      homeFile: homeTarget.file,
      workspaceFile: rulesFile,
      projectsEnabled,
      projects: projectsEnabled ? await listProjects() : [],
      servers: await collectServers(),
    }
  }

  /**
   * Locate one row's target and document across every patch file. Reads fresh
   * so an external edit is never overwritten blindly (the write chain still
   * serializes our own mutations).
   * @returns the target, its document, and the row address.
   */
  async function locateServer(id: string): Promise<{ target: PatchTarget; doc: Document; entryIndex: number; rowIndex: number } | undefined> {
    for (const target of await listTargets()) {
      const doc = await readTarget(target)
      if (doc === undefined) continue
      const location = locateRow(doc, id)
      if (location !== undefined) {
        return { target, doc, entryIndex: location.entryIndex, rowIndex: location.rowIndex }
      }
    }
    return undefined
  }

  /**
   * Persist one target through the shared atomic writer. A never-before-existing
   * home patch gets a header line so the file is self-describing.
   */
  async function writeTarget(target: PatchTarget, doc: Document, existed: boolean): Promise<void> {
    const text = serializePatch(doc)
    await writeAtomic(
      target.file,
      existed ? text : `# MCP 服务器配置，由设置界面「MCP 服务器」维护；重启后生效。\n${text}`,
    )
  }

  /**
   * Apply one participation mode to a row: the row's loader flag and its
   * workspace rule, in an order that never leaves a rule beside an enabled row
   * (that would load the server process-wide *and* mount it per Session).
   * @param located - the row's patch target, document, and address.
   * @param id - mcp-client row id.
   * @param mode - the requested mode.
   * @param patterns - normalized patterns; empty unless `mode` is `workspace`.
   */
  async function applyScope(
    located: { target: PatchTarget; doc: Document; entryIndex: number; rowIndex: number },
    id: string,
    mode: McpServerMode,
    patterns: readonly string[],
  ): Promise<void> {
    const address = { entryIndex: located.entryIndex, rowIndex: located.rowIndex }
    if (mode === 'workspace') {
      // Disable first: until the rule lands the row is simply off.
      setRowDisabled(located.doc, address, true)
      await writeTarget(located.target, located.doc, true)
      await writeRules(withRule(await readRulesForWrite(), id, patterns))
      return
    }
    // Leaving workspace mode clears the rule first: until the row flag lands
    // the row is off, never enabled-with-a-rule.
    const rules = await readRulesForWrite()
    if (patternsOf(rules, id).length > 0) await writeRules(withRule(rules, id, []))
    setRowDisabled(located.doc, address, mode === 'disabled')
    await writeTarget(located.target, located.doc, true)
  }

  /**
   * Validate the `patterns` field of a scope request.
   * @param value - raw request field.
   * @returns the normalized patterns.
   * @throws RouteError when the value is not a string array or a pattern is invalid.
   */
  function requirePatterns(value: unknown): string[] {
    if (!Array.isArray(value)) throw new RouteError(400, 'INVALID_FIELD', 'workspace 模式必须提供 patterns 数组')
    try {
      const patterns = normalizePatterns(value)
      if (patterns.length === 0) throw new Error('workspace 模式至少需要一条工作区路径')
      return patterns
    } catch (error) {
      throw asValidationError(error)
    }
  }

  /** Read a JSON request body under the size cap. */
  async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of req) {
      const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
      size += buffer.length
      if (size > MAX_BODY_BYTES) throw new RouteError(413, 'BODY_TOO_LARGE', '请求体过大')
      chunks.push(buffer)
    }
    if (chunks.length === 0) return {}
    try {
      const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        throw new Error('not an object')
      }
      return value as Record<string, unknown>
    } catch {
      throw new RouteError(400, 'INVALID_JSON', '请求体不是合法 JSON 对象')
    }
  }

  /** Validate a draft field present in the request body. */
  function requireString(body: Record<string, unknown>, key: string): string {
    const value = body[key]
    if (typeof value !== 'string') throw new RouteError(400, 'INVALID_FIELD', `缺少字段 ${key}`)
    return value
  }

  /** Build the draft from a request body, defaulting absent optional fields. */
  function draftFromBody(body: Record<string, unknown>): McpServerDraft {
    const transport = body['transport']
    if (transport !== 'stdio' && transport !== 'streamable-http') {
      throw new RouteError(400, 'INVALID_TRANSPORT', 'transport 必须是 stdio 或 streamable-http')
    }
    const text = (value: unknown): string => (typeof value === 'string' ? value : '')
    return {
      serverName: requireString(body, 'serverName'),
      transport,
      command: text(body['command']),
      args: text(body['args']),
      cwd: text(body['cwd']),
      envJson: text(body['envJson']),
      url: text(body['url']),
      headersJson: text(body['headersJson']),
    }
  }

  /** Reject a duplicate serverName; the mcp-client namespace is process-wide. */
  function assertServerNameFree(servers: McpServerView[], serverName: string, exceptId?: string): void {
    const config = (server: McpServerView): Record<string, unknown> => server.config
    for (const server of servers) {
      if (server.id === exceptId) continue
      if (config(server)['serverName'] === serverName) {
        throw new RouteError(409, 'DUPLICATE_SERVER_NAME', `serverName「${serverName}」已被服务器「${server.id}」占用`)
      }
    }
  }

  const handler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
      if (!isLoopbackRequest(req)) {
        sendJson(res, 403, { ok: false, code: 'FORBIDDEN', message: 'MCP 配置接口仅允许本机访问' })
        return
      }
      const pathname = new URL(req.url ?? SERVERS_ROUTE, 'http://localhost').pathname
      if (!pathname.startsWith(API_PREFIX)) {
        sendJson(res, 404, { ok: false, code: 'NOT_FOUND', message: '未知接口' })
        return
      }
      const rest = pathname.slice(API_PREFIX.length)
      const collection = rest === '/servers' || rest === '/servers/'
      const itemMatch = rest.match(/^\/servers\/([A-Za-z0-9_-]+)$/)
      const disabledMatch = rest.match(/^\/servers\/([A-Za-z0-9_-]+)\/disabled$/)
      const scopeMatch = rest.match(/^\/servers\/([A-Za-z0-9_-]+)\/scope$/)
      const projectsCollection = rest === '/projects' || rest === '/projects/'
      const sessionMatch = rest.match(/^\/sessions\/([A-Za-z0-9_-]+)\/mcp$/)
      const workspaceRoute = rest === '/workspaces/mcp'

      if (req.method === 'GET' && collection) {
        sendJson(res, 200, await listPayload())
        return
      }

      if (req.method === 'GET' && sessionMatch !== null) {
        // The composer dock polls this while a Session is open, so it stays a
        // read-only projection of the composition plus the live Agent's scope.
        sendJson(res, 200, await sessionInventory(sessionMatch[1] ?? ''))
        return
      }

      if (req.method === 'PUT' && sessionMatch !== null) {
        // One conversation's switches. A subagent view edits its root
        // conversation, so every Agent of the tree follows the same selection.
        const sessionId = sessionMatch[1] ?? ''
        const body = await readJsonBody(req)
        const agent = agentOf(sessionId)
        const rootSessionId = agent === undefined ? sessionId : rememberRoot(agent)
        if (body['reset'] === true) {
          await enqueue(async () => {
            const rules = await readRulesForWrite()
            if (sessionMcpOf(rules, rootSessionId) === undefined) return
            await writeRules(withSessionMcp(rules, rootSessionId, null, Date.now()))
          })
        } else {
          const serverName = requireServerName(body)
          const enabled = body['enabled']
          if (typeof enabled !== 'boolean') {
            throw new RouteError(400, 'INVALID_FIELD', 'enabled 必须是布尔值')
          }
          const cwd = agent === undefined ? undefined : workingDirectoryOf(ctx, agent)
          const workspacePath = await workspacePathOf(rootSessionId, cwd)
          await enqueue(async () => {
            const rules = await readRulesForWrite()
            // The first switch in a conversation starts from what it currently
            // sees (its workspace's selection, or everything on).
            const disabled = effectiveState(rules, rootSessionId, workspacePath).disabled
            if (enabled) disabled.delete(serverName)
            else disabled.add(serverName)
            await writeRules(withSessionMcp(rules, rootSessionId, normalizeServerNames([...disabled]), Date.now()))
          })
        }
        await toggles.refresh()
        sendJson(res, 200, await sessionInventory(sessionId))
        return
      }

      if (workspaceRoute && req.method === 'GET') {
        const path = new URL(req.url ?? '/', 'http://localhost').searchParams.get('path') ?? ''
        if (path.length === 0 || !isAbsolute(path)) {
          throw new RouteError(400, 'INVALID_DIR', 'path 必须是绝对路径')
        }
        sendJson(res, 200, await workspaceInventory(path))
        return
      }

      if (workspaceRoute && req.method === 'PUT') {
        // One workspace's default selection: conversations without a selection
        // of their own follow it, including the ones already running.
        const body = await readJsonBody(req)
        const path = requireString(body, 'path').trim()
        if (path.length === 0 || !isAbsolute(path)) {
          throw new RouteError(400, 'INVALID_DIR', 'path 必须是绝对路径')
        }
        const serverName = requireServerName(body)
        const enabled = body['enabled']
        if (typeof enabled !== 'boolean') {
          throw new RouteError(400, 'INVALID_FIELD', 'enabled 必须是布尔值')
        }
        const dir = await realDirectory(path)
        await enqueue(async () => {
          const rules = await readRulesForWrite()
          const disabled = new Set(workspaceMcpOf(rules, dir)?.disabled ?? [])
          if (enabled) disabled.delete(serverName)
          else disabled.add(serverName)
          await writeRules(withWorkspaceMcp(rules, dir, normalizeServerNames([...disabled])))
        })
        await toggles.refresh()
        sendJson(res, 200, await workspaceInventory(dir))
        return
      }

      if (req.method === 'PUT' && projectsCollection) {
        const body = await readJsonBody(req)
        const dir = requireString(body, 'dir').trim()
        if (dir.length === 0 || !isAbsolute(dir)) {
          throw new RouteError(400, 'INVALID_DIR', 'dir 必须是绝对路径')
        }
        if (typeof body['trusted'] !== 'boolean') {
          throw new RouteError(400, 'INVALID_FIELD', 'trusted 必须是布尔值')
        }
        const trusted = body['trusted']
        const normalized = await realDirectory(dir)
        if (trusted && !(await isFile(join(normalized, PROJECT_CONFIG_DIR, PROJECT_CONFIG_FILENAME)))) {
          // Trusting a directory without a configuration is allowed (a session
          // may run there later); say so rather than failing the write.
          logger.warn(`dsh-mcp-setting: ${normalized} 下没有 ${PROJECT_CONFIG_DIR}/${PROJECT_CONFIG_FILENAME}，信任记录已保存`)
        }
        await enqueue(async () => {
          const rules = await readRulesForWrite()
          await writeRules(withProject(rules, normalized, { trusted }))
        })
        sendJson(res, 200, await listPayload())
        return
      }

      if (req.method === 'POST' && rest === '/restart') {
        // Relaunch runs in a detached helper that waits for this process to
        // release the ports, so the response can flush before the exit.
        armRelaunch(ctx)
        sendJson(res, 200, { ok: true })
        return
      }

      if (req.method === 'POST' && collection) {
        const body = await readJsonBody(req)
        const id = requireString(body, 'id').trim()
        if (!SERVER_ID_PATTERN.test(id)) {
          throw new RouteError(400, 'INVALID_ID', `id 必须匹配 ${String(SERVER_ID_PATTERN)}（字母/数字/-/_）`)
        }
        const servers = await collectServers()
        if (servers.some(server => server.id === id)) {
          throw new RouteError(409, 'DUPLICATE_ID', `id「${id}」已存在`)
        }
        const draft = draftFromBody(body)
        let config: Record<string, unknown>
        try {
          config = parseDraftConfig(draft)
        } catch (error) {
          throw asValidationError(error)
        }
        assertServerNameFree(servers, config['serverName'] as string)
        const text = await readText(homeTarget.file)
        const existed = text !== undefined
        const doc = openPatchDocument(text ?? '[]')
        appendMcpEntry(doc, id, config)
        await enqueue(() => writeTarget(homeTarget, doc, existed))
        sendJson(res, 200, await listPayload())
        return
      }

      if (scopeMatch !== null && req.method === 'PUT') {
        const id = scopeMatch[1] ?? ''
        const located = await locateServer(id)
        if (located === undefined) {
          sendJson(res, 404, { ok: false, code: 'NOT_FOUND', message: `服务器「${id}」不存在` })
          return
        }
        const body = await readJsonBody(req)
        const mode = body['mode']
        if (mode !== 'global' && mode !== 'workspace' && mode !== 'disabled') {
          throw new RouteError(400, 'INVALID_MODE', 'mode 必须是 global、workspace 或 disabled')
        }
        const patterns = mode === 'workspace' ? requirePatterns(body['patterns']) : []
        await enqueue(() => applyScope(located, id, mode, patterns))
        sendJson(res, 200, await listPayload())
        return
      }

      if (disabledMatch !== null && req.method === 'PUT') {
        const id = disabledMatch[1] ?? ''
        const located = await locateServer(id)
        if (located === undefined) {
          sendJson(res, 404, { ok: false, code: 'NOT_FOUND', message: `服务器「${id}」不存在` })
          return
        }
        const body = await readJsonBody(req)
        if (typeof body['disabled'] !== 'boolean') {
          throw new RouteError(400, 'INVALID_FIELD', 'disabled 必须是布尔值')
        }
        // The legacy switch maps onto the scope model: turning a server off
        // clears its workspace rule, turning it on makes it global again.
        const mode: McpServerMode = body['disabled'] ? 'disabled' : 'global'
        await enqueue(() => applyScope(located, id, mode, []))
        sendJson(res, 200, await listPayload())
        return
      }

      if (itemMatch !== null && (req.method === 'PUT' || req.method === 'DELETE')) {
        const id = itemMatch[1] ?? ''
        const located = await locateServer(id)
        if (located === undefined) {
          sendJson(res, 404, { ok: false, code: 'NOT_FOUND', message: `服务器「${id}」不存在` })
          return
        }
        if (req.method === 'DELETE') {
          const { target, doc } = located
          removeRow(doc, { entryIndex: located.entryIndex, rowIndex: located.rowIndex })
          await enqueue(async () => {
            await writeTarget(target, doc, true)
            // A deleted row leaves no mount behind: drop its rule too. A
            // malformed rules file must not block the delete, and a stale rule
            // without a row is inert.
            try {
              const rules = await readRules()
              if (patternsOf(rules, id).length > 0) await writeRules(withRule(rules, id, []))
            } catch (error) {
              logger.warn(error)
            }
          })
          sendJson(res, 200, await listPayload())
          return
        }
        const body = await readJsonBody(req)
        const draft = draftFromBody(body)
        const servers = await collectServers()
        assertServerNameFree(servers, draft.serverName.trim(), id)
        const stored = servers.find(server => server.id === id)?.config ?? {}
        let config: Record<string, unknown>
        try {
          config = mergeEditedConfig(stored, draft)
        } catch (error) {
          throw asValidationError(error)
        }
        const { target, doc } = located
        setRowConfig(doc, { entryIndex: located.entryIndex, rowIndex: located.rowIndex }, config)
        await enqueue(() => writeTarget(target, doc, true))
        sendJson(res, 200, await listPayload())
        return
      }

      sendJson(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', message: '不支持的请求方法' })
    } catch (error) {
      logger.warn(error)
      sendFailure(res, error)
    }
  }

  ctx.effect(
    () => ctx.webServer.register({ kind: 'prefix', path: API_PREFIX, auth: 'required', handler }),
    `dsh-mcp-setting: ${API_PREFIX}`,
  )
}

/** Re-exported editing vocabulary for tests and tools. */
export { MCP_CLIENT_NAME }
