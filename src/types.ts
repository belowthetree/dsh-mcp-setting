/**
 * Wire vocabulary shared by the dsh-mcp-setting Host and Client halves: the
 * `/dsh-mcp-setting/api` route prefix, the server-row JSON types, and the
 * settings page's edit draft. Pure types and constants only — no Node or DOM
 * imports, so both planes (and tests) can import this module.
 */

/** Route prefix under which every dsh-mcp-setting API endpoint lives. */
export const API_PREFIX = '/dsh-mcp-setting/api'
/** Collection endpoint: GET list / POST add; item endpoints append `/:<id>`. */
export const SERVERS_ROUTE = `${API_PREFIX}/servers`

/** Transport kinds accepted by `@deepseek-ai/dsh-mcp-client`. */
export type McpTransport = 'stdio' | 'streamable-http'

/** Where one server row lives: the home patch or one profile's patch. */
export type McpServerScope = 'home' | `profile:${string}`

/**
 * How one server participates in the composition:
 *
 * - `global`: the row is enabled in its patch file and the harness loads it
 *   once for every session of the running profile.
 * - `workspace`: the row carries a workspace rule. The plugin keeps the row
 *   `disabled` in the patch file so the harness never loads it globally, and
 *   mounts `@deepseek-ai/dsh-mcp-client` into each new session whose working
 *   directory matches one of the rule's patterns. Sessions created before the
 *   rule was written are unaffected (reload the app to re-evaluate them).
 * - `disabled`: the row is disabled and no rule applies.
 */
export type McpServerMode = 'global' | 'workspace' | 'disabled'

/** One server's workspace rule, stored in the plugin's rules file. */
export interface McpWorkspaceRule {
  /**
   * Path patterns matched against a session's working directory, normalized to
   * forward slashes. `*` matches within one path segment, `**` spans segments,
   * `?` matches one character; a pattern that ends at a directory also covers
   * everything below it. Matching is case-insensitive on Windows.
   */
  patterns: string[]
}

/** Body of `PUT /dsh-mcp-setting/api/servers/:id/scope`. */
export interface McpScopeRequest {
  mode: McpServerMode
  /** Required and non-empty when `mode` is `workspace`; ignored otherwise. */
  patterns?: string[]
}

/** One server declared by a workspace `.dsh/mcp.json`. */
export interface McpProjectEntryView {
  /** The declaration's key; also the server's tool namespace. */
  serverName: string
  /** Transport derived from the declaration. */
  transport: McpTransport
  /** Command line (stdio) or URL (http) — what the user reviews before trusting. */
  summary: string
  /** Absolute working directory of a stdio entry, when the declaration sets one. */
  cwd: string | null
}

/**
 * One discovered workspace configuration file. A workspace's `.dsh/mcp.json`
 * is only read, never mounted, until the user trusts that directory: it
 * arrives with a clone and its entries name programs to execute.
 */
export interface McpProjectView {
  /** Directory holding `.dsh/mcp.json` (real path when it resolves). */
  dir: string
  /** Absolute path of the configuration file. */
  file: string
  /** Whether the workspace's declarations may mount into its sessions. */
  trusted: boolean
  /** Declared servers; empty when the file cannot be read or parsed. */
  entries: McpProjectEntryView[]
  /** Parse or validation failure text, or null when the file is usable. */
  error: string | null
  /** Epoch ms of the newest session created in this workspace; null when unknown. */
  lastSeen: number | null
}

/** Body of `PUT /dsh-mcp-setting/api/projects`. */
export interface McpProjectTrustRequest {
  /** Absolute directory holding the `.dsh/mcp.json` to trust or untrust. */
  dir: string
  /** Next trust state. */
  trusted: boolean
}

/** Where one server visible to a Session comes from. */
export type McpSessionServerSource =
  /** An enabled row that the harness loads once per process. */
  | 'global'
  /** A row mounted into this Session because a workspace rule matched. */
  | 'workspace'
  /** A `.dsh/mcp.json` entry of this Session's trusted workspace. */
  | 'project'
  /** A server the MCP manager mounts process-wide. */
  | 'manager'
  /** An MCP tool namespace this plugin does not manage (session-scoped, foreign). */
  | 'other'

/** Which level decided a server's on/off state. */
export type McpToggleOrigin =
  /** The conversation carries its own selection. */
  | 'session'
  /** The conversation follows its workspace's selection. */
  | 'workspace'
  /** Neither level stores a selection: every server is on. */
  | 'default'

/** One MCP server visible to a Session, as the composer dock lists it. */
export interface McpSessionServerView {
  /** Server name; also the tool namespace (`mcp__<serverName>__*`). */
  serverName: string
  /** Which mechanism put the server in this Session. */
  source: McpSessionServerSource
  /** Stored transport, or null when the declaration is not readable here. */
  transport: McpTransport | null
  /** Command line (stdio) or URL (http) summary. */
  summary: string
  /** Tools registered under this Session's `mcp__<serverName>__` namespace. */
  toolCount: number
  /** Whether this Session owns a scoped mount (workspace rule or project file). */
  mounted: boolean
  /** Whether this conversation may use the server right now. */
  enabled: boolean
  /** Whether the conversation switch can turn this server off. */
  controllable: boolean
}

/** GET /dsh-mcp-setting/api/sessions/:id/mcp success payload. */
export interface McpSessionResponse {
  ok: true
  /** Session the inventory was computed for. */
  sessionId: string
  /** Conversation the switches belong to: the root of a subagent tree. */
  rootSessionId: string
  /** The Session's effective working directory, or null when no live agent owns it. */
  cwd: string | null
  /** Whether `.dsh/mcp.json` detection is on; a trusted workspace may add servers. */
  projectsEnabled: boolean
  /** Workspace that owns the conversation, or null when the registry knows none. */
  workspacePath: string | null
  /** Whether the conversation carries its own selection. */
  overridden: boolean
  /** Which level decided the listed switches. */
  origin: McpToggleOrigin
  /** Servers visible to the Session, globals first, then manager, workspace, project. */
  servers: McpSessionServerView[]
}

/** Body of `PUT /dsh-mcp-setting/api/sessions/:id/mcp`. */
export type McpSessionToggleRequest =
  /** Turn one server on or off for the conversation. */
  | { serverName: string; enabled: boolean }
  /** Drop the conversation's own selection and follow its workspace again. */
  | { reset: true }

/** One server a workspace's conversations may use. */
export interface McpWorkspaceServerView {
  /** Server name; also the tool namespace (`mcp__<serverName>__*`). */
  serverName: string
  /** Which mechanism provides the server. */
  source: Exclude<McpSessionServerSource, 'other'>
  /** Stored transport, or null when the declaration is not readable here. */
  transport: McpTransport | null
  /** Command line (stdio) or URL (http) summary. */
  summary: string
  /** Tools currently registered under the server's namespace, process-wide. */
  toolCount: number
  /** Whether the workspace's conversations may use the server by default. */
  enabled: boolean
}

/** GET and PUT /dsh-mcp-setting/api/workspaces/mcp success payload. */
export interface McpWorkspaceResponse {
  ok: true
  /** Canonical workspace directory the selection applies to. */
  path: string
  /** Whether the workspace stores a selection of its own. */
  configured: boolean
  /** Servers the workspace's conversations may use. */
  servers: McpWorkspaceServerView[]
}

/** Body of `PUT /dsh-mcp-setting/api/workspaces/mcp`. */
export interface McpWorkspaceToggleRequest {
  /** Workspace directory (absolute; canonicalized by the Host). */
  path: string
  /** Server to turn on or off for the workspace's conversations. */
  serverName: string
  /** Next state. */
  enabled: boolean
}

/**
 * Live connection state of one MCP server row, inferred by the Host from the
 * loader entry (fiber) and the tool registry. Exactness limits: a row in a
 * non-active profile never mounts (`unloaded`), and a dropped connection keeps
 * its tools registered during the reconnect backoff, so `connected` can lag a
 * real outage by the backoff window.
 */
export type McpServerState =
  /** Row disabled in the patch file (toggle off). */
  | 'disabled'
  /** Workspace-scoped row: the plugin mounts it per matching session. */
  | 'workspace'
  /** No live loader entry yet (just added, config hot-reload pending). */
  | 'loading'
  /** Loader entry exists but its fiber failed to activate. */
  | 'failed'
  /** Row lives in a profile that is not the running profile. */
  | 'unloaded'
  /** Fiber is live and the server's tools are registered. */
  | 'connected'
  /** Fiber is live but no tools are registered (connecting or down). */
  | 'disconnected'

/** Live status of one server row, attached to every list entry. */
export interface McpServerStatus {
  state: McpServerState
  /** Tools currently registered under the server's `mcp__<serverName>__` namespace. */
  toolCount: number
}

/** One managed server row as the settings page lists it. */
export interface McpServerView {
  /** Loader row id (`mcp-<name>`), unique across every scanned patch file. */
  id: string
  /** Plugin package name of the row (always the mcp-client package). */
  name: string
  /**
   * Whether the row is disabled. Plain `disabled: true` rows are disabled; a
   * `!!js` disabled expression (which only the Loader can evaluate) counts as
   * enabled here, and toggling replaces it with a plain boolean.
   */
  disabled: boolean
  /** Live connection status inferred by the Host. */
  status: McpServerStatus
  /** Participation mode derived from the row flag and its workspace rule. */
  mode: McpServerMode
  /** Stored workspace patterns; empty unless `mode` is `workspace`. */
  workspacePatterns: string[]
  /**
   * Live sessions currently mounting this workspace-scoped server. Always 0
   * outside `workspace` mode; a session counts from its creation until disposal.
   */
  workspaceSessions: number
  /** Raw stored row config (JSON-safe; unknown keys preserved on update). */
  config: Record<string, unknown>
  /** Patch file this row lives in. */
  scope: McpServerScope
  /** Absolute path of the patch file this row lives in. */
  file: string
}

/**
 * One user edit from the settings form. Text fields are raw strings the Host
 * validates and normalizes: `args` is newline-separated, `envJson`/`headersJson`
 * are JSON object texts (empty string = empty object).
 */
export interface McpServerDraft {
  serverName: string
  transport: McpTransport
  command: string
  args: string
  cwd: string
  envJson: string
  url: string
  headersJson: string
}

/** GET /servers success payload. */
export interface McpServersResponse {
  ok: true
  /** Absolute path of the home patch new servers are added to. */
  homeFile: string
  /** Absolute path of the workspace-rule file the page edits. */
  workspaceFile: string
  /** Whether `.dsh/mcp.json` detection is enabled by plugin config. */
  projectsEnabled: boolean
  /** Workspaces whose `.dsh/mcp.json` the plugin has discovered. */
  projects: McpProjectView[]
  /** Every MCP server row across the home patch and all profile patches. */
  servers: McpServerView[]
}

/** POST /restart success payload (the Host shuts down right after answering). */
export interface McpRestartResponse {
  ok: true
}

/** Failure envelope shared by every endpoint. */
export interface McpErrorResponse {
  ok: false
  /** Stable machine code, e.g. `DUPLICATE_SERVER_NAME`. */
  code: string
  /** User-facing (Chinese) failure text. */
  message: string
}

/** Union of every API response body. */
export type McpApiResponse =
  | McpServersResponse
  | McpSessionResponse
  | McpWorkspaceResponse
  | McpRestartResponse
  | McpErrorResponse
