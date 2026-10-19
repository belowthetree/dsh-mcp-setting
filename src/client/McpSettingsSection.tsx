import { useEffect, useState, type ReactNode } from 'react'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
// Type-only: pulls the settings SlotMap merge (the settings.section seat).
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import { SERVERS_ROUTE } from '../types.ts'
import type { McpProjectView, McpServerDraft, McpServerMode, McpServerStatus, McpServerView, McpTransport } from '../types.ts'
import type { McpSettingsInjected } from './index.ts'
import css from './McpSettingsSection.module.css'

/** Full settings.section component props: runtime share + injected share + the locale seat. */
export type McpSettingsSectionProps =
  PropsRuntime<'settings.section'> & InjectFace<McpSettingsInjected> & PropsLocale<'mcpsetting'>

/** Blank form values for a new server. */
function blankDraft(): McpServerDraft {
  return {
    serverName: '', transport: 'stdio', command: '', args: '', cwd: '', envJson: '', url: '', headersJson: '',
  }
}

/** Pretty-print a stored JSON object field for the advanced inputs. */
function stringifyObject(value: unknown): string {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? JSON.stringify(value, null, 2)
    : ''
}

/** Prefill the form from a stored row config, tolerating missing fields. */
function draftFromServer(server: McpServerView): McpServerDraft {
  const config = server.config
  const transport: McpTransport = config['transport'] === 'stdio' ? 'stdio' : 'streamable-http'
  const text = (key: string): string => (typeof config[key] === 'string' ? String(config[key]) : '')
  const lines = (key: string): string => Array.isArray(config[key])
    ? config[key].filter(entry => typeof entry === 'string').join('\n')
    : ''
  return {
    serverName: text('serverName'),
    transport,
    command: text('command'),
    args: lines('args'),
    cwd: text('cwd'),
    envJson: stringifyObject(config['env']),
    url: text('url'),
    headersJson: stringifyObject(config['headers']),
  }
}

/** Read one string field of a stored config, tolerating missing fields. */
function configText(config: Record<string, unknown>, key: string): string {
  return typeof config[key] === 'string' ? config[key] : ''
}

/** Split a workspace-pattern textarea value into trimmed, non-empty lines. */
function splitPatterns(text: string): string[] {
  return text.split('\n').map(line => line.trim()).filter(line => line.length > 0)
}

/** Human text of a rejected injected call. */
function rejectionText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Local wall-clock text for a workspace's newest session; null while unknown. */
function lastSeenText(lastSeen: number | null): string | null {
  return lastSeen === null ? null : new Date(lastSeen).toLocaleString()
}

/** One row's in-flight scope edit: the mode its control shows and its pattern text. */
interface ScopeDraft {
  readonly mode: McpServerMode
  readonly patterns: string
}

/** Tri-state scope control: the participation modes, in display order. */
const SCOPE_OPTIONS: readonly { mode: McpServerMode; key: 'mode.global' | 'mode.workspace' | 'mode.disabled' }[] = [
  { mode: 'global', key: 'mode.global' },
  { mode: 'workspace', key: 'mode.workspace' },
  { mode: 'disabled', key: 'mode.disabled' },
]

/** Endpoint summary line of one server, for the list. */
function endpointSummary(server: McpServerView): string {
  const config = server.config
  if (config['transport'] === 'stdio') {
    const command = configText(config, 'command')
    const args = Array.isArray(config['args']) ? config['args'].filter(entry => typeof entry === 'string') : []
    return [command, ...args].join(' ')
  }
  return configText(config, 'url')
}

/** Status-badge copy key for one state; connected carries its tool count. */
function statusCopy(status: McpServerStatus): {
  key: 'status.connected' | 'status.connected.plain' | 'status.disconnected' | 'status.workspace'
    | 'status.failed' | 'status.pending' | 'status.unloaded' | 'row.disabled'
  count?: number
} {
  switch (status.state) {
    case 'connected':
      return status.toolCount > 0
        ? { key: 'status.connected', count: status.toolCount }
        : { key: 'status.connected.plain' }
    case 'disconnected': return { key: 'status.disconnected' }
    case 'failed': return { key: 'status.failed' }
    case 'loading': return { key: 'status.pending' }
    case 'unloaded': return { key: 'status.unloaded' }
    case 'workspace': return { key: 'status.workspace' }
    case 'disabled': return { key: 'row.disabled' }
  }
}

/** One user-facing outcome line after a mutation. */
interface Message {
  readonly kind: 'ok' | 'error'
  readonly text: string
}

/** Status-badge style per state (CSS-module class map). */
const statusClass: Record<McpServerStatus['state'], string | undefined> = {
  connected: css.statusConnected,
  disconnected: css.statusDisconnected,
  failed: css.statusFailed,
  loading: css.statusLoading,
  unloaded: css.statusUnloaded,
  workspace: css.statusWorkspace,
  disabled: css.statusDisabled,
}

/**
 * The MCP server settings page: lists every mcp-client row across the home
 * and profile patch files, and adds/edits/deletes rows through the Host's
 * `/dsh-mcp-setting/api` routes. Each row carries a scope control that switches
 * the server between global loading, per-session workspace mounting (with an
 * inline path-pattern editor), and disabled. Below the list, the project
 * section shows the discovered workspace `.dsh/mcp.json` files: a workspace's
 * declarations mount into its sessions only while the directory is trusted.
 * Mutations write the patch file, the workspace-rule file, or the trust store
 * and reload the list.
 */
export function McpSettingsSection({
  useMcpServers, reload, add, update, remove, setScope, setProjectTrust, restart, t,
}: McpSettingsSectionProps) {
  const snapshot = useMcpServers(state => state)
  const [form, setForm] = useState<McpServerDraft>(blankDraft)
  const [newId, setNewId] = useState('')
  const [editingId, setEditingId] = useState<string | null>(null)
  const [confirmingId, setConfirmingId] = useState<string | null>(null)
  const [confirmRestart, setConfirmRestart] = useState(false)
  const [restarting, setRestarting] = useState(false)
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState<Message | null>(null)
  // Pending scope edit by row id. An entry exists from the moment a row's
  // scope control changes until the write settles, so the control shows the
  // user's choice instead of the committed mode while the round-trip runs.
  const [scopeDrafts, setScopeDrafts] = useState<Record<string, ScopeDraft>>({})
  // Directory of the one workspace row whose entry detail is expanded.
  const [expandedProject, setExpandedProject] = useState<string | null>(null)

  // Live connection status: silently re-read the list every 5 seconds while
  // the page is open, so reconnect transitions show up without a manual reload.
  useEffect(() => {
    const timer = window.setInterval(() => {
      void reload(true).catch(() => undefined)
    }, 5_000)
    return () => window.clearInterval(timer)
  }, [reload])

  const setField = (key: keyof McpServerDraft, value: string): void => {
    setForm(current => ({ ...current, [key]: value }))
  }

  const startEdit = (server: McpServerView): void => {
    setEditingId(server.id)
    setForm(draftFromServer(server))
    setMessage(null)
  }

  const cancelEdit = (): void => {
    setEditingId(null)
    setForm(blankDraft())
    setMessage(null)
  }

  const finish = (failure: string | null, okText: string): void => {
    setBusy(false)
    if (failure === null) {
      setMessage({ kind: 'ok', text: okText })
      if (editingId === null) {
        setNewId('')
        setForm(blankDraft())
      } else {
        cancelEdit()
      }
    } else {
      setMessage({ kind: 'error', text: `${t('msg.failed')}${failure}` })
    }
  }

  const runMutation = (
    operation: Promise<string | null>,
    okText: string,
    onSettled?: (failure: string | null) => void,
  ): void => {
    if (busy) return
    setBusy(true)
    setMessage(null)
    void operation.then(
      failure => {
        onSettled?.(failure)
        finish(failure, okText)
      },
      (error: unknown) => {
        onSettled?.(rejectionText(error))
        setBusy(false)
        setMessage({ kind: 'error', text: `${t('msg.failed')}${rejectionText(error)}` })
      },
    )
  }

  const onSubmit = (): void => {
    if (busy) return
    if (editingId !== null) {
      runMutation(update(editingId, form), t('msg.updated'))
    } else {
      const id = newId.trim()
      if (id.length === 0) {
        setMessage({ kind: 'error', text: t('msg.failed') + t('form.id.label') })
        return
      }
      runMutation(add(id, form), t('msg.added'))
    }
  }

  const onDelete = (server: McpServerView): void => {
    if (confirmingId === server.id) {
      setConfirmingId(null)
      runMutation(remove(server.id), t('msg.removed'))
    } else {
      setConfirmingId(server.id)
    }
  }

  const onReload = (): void => {
    if (busy) return
    void reload().catch(() => undefined)
  }

  /** Mode one row's scope control shows: its pending edit while one exists. */
  const shownMode = (server: McpServerView): McpServerMode =>
    scopeDrafts[server.id]?.mode ?? server.mode

  /** Editor text of one row: the pending edit while it exists, else the stored rule. */
  const patternText = (server: McpServerView): string =>
    scopeDrafts[server.id]?.patterns ?? server.workspacePatterns.join('\n')

  /** Record or clear one row's pending scope edit. */
  const setScopeDraft = (id: string, draft: ScopeDraft | null): void => {
    setScopeDrafts(current => {
      const next = { ...current }
      if (draft === null) delete next[id]
      else next[id] = draft
      return next
    })
  }

  /**
   * Switch one row's participation mode. Selecting `workspace` opens the
   * pattern editor and writes nothing: the Host refuses that mode without a
   * non-empty pattern list, so the write happens on save.
   */
  const onScopeChange = (server: McpServerView, mode: McpServerMode): void => {
    if (busy || restarting || mode === shownMode(server)) return
    if (mode === 'workspace') {
      setScopeDraft(server.id, { mode, patterns: patternText(server) })
      setMessage(null)
      return
    }
    setScopeDraft(server.id, { mode, patterns: '' })
    runMutation(setScope(server.id, mode), t(mode === 'global' ? 'msg.enabled' : 'msg.disabled'), () => {
      setScopeDraft(server.id, null)
    })
  }

  /** Write one row's workspace rule; an empty pattern list is refused locally. */
  const onSavePatterns = (server: McpServerView): void => {
    if (busy || restarting) return
    const patterns = splitPatterns(patternText(server))
    if (patterns.length === 0) {
      setMessage({ kind: 'error', text: `${t('msg.failed')}${t('row.patterns.required')}` })
      return
    }
    runMutation(setScope(server.id, 'workspace', patterns), t('msg.scope.workspace'), failure => {
      // A failed write keeps the editor text so the patterns stay fixable.
      if (failure === null) setScopeDraft(server.id, null)
    })
  }

  /**
   * Grant or revoke trust for one workspace directory. A `.dsh/mcp.json`
   * arrives with the repository and names programs to execute, so the Host
   * mounts its entries into that directory's sessions only while trusted.
   */
  const onTrustProject = (project: McpProjectView): void => {
    if (busy || restarting) return
    runMutation(
      setProjectTrust(project.dir, !project.trusted),
      t(project.trusted ? 'msg.projectUntrusted' : 'msg.projectTrusted'),
    )
  }

  /**
   * Restart the harness: the Host shuts down after answering, so poll the
   * servers route until the app responds again, then reload the page. The
   * first click arms the confirm; the second fires.
   */
  const onRestart = (): void => {
    if (busy || restarting) return
    if (!confirmRestart) {
      setConfirmRestart(true)
      setMessage(null)
      return
    }
    setConfirmRestart(false)
    setBusy(true)
    setMessage(null)
    void restart().then(
      failure => {
        if (failure !== null) {
          setBusy(false)
          setMessage({ kind: 'error', text: `${t('restart.failed')}${failure}` })
          return
        }
        setBusy(false)
        setRestarting(true)
        setMessage({ kind: 'ok', text: t('restart.triggered') })
        const startedAt = Date.now()
        const timer = window.setInterval(() => {
          void fetch(SERVERS_ROUTE, { cache: 'no-store' }).then(
            response => {
              if (!response.ok) return
              window.clearInterval(timer)
              window.location.reload()
            },
            () => undefined,
          )
          if (Date.now() - startedAt > 60_000) {
            window.clearInterval(timer)
            setRestarting(false)
            setMessage({ kind: 'error', text: t('restart.timeout') })
          }
        }, 2_000)
      },
      (error: unknown) => {
        setBusy(false)
        setMessage({ kind: 'error', text: `${t('restart.failed')}${rejectionText(error)}` })
      },
    )
  }

  let statusLine: string | null = null
  if (snapshot.status === 'loading') statusLine = t('status.loading')
  else if (snapshot.status === 'error') statusLine = `${t('status.error')} ${snapshot.error ?? ''}`

  /** Status badge for one row; disabled rows keep the disabled badge instead. */
  const renderStatus = (server: McpServerView): ReactNode => {
    if (server.mode === 'disabled') return null
    const copy = statusCopy(server.status)
    return (
      <span
        className={`${css.statusBadge} ${statusClass[server.status.state] ?? ''}`}
        title={server.status.state === 'workspace' ? t('status.workspace.hint') : t('status.hint')}
      >
        <span className={css.statusDot} aria-hidden="true" />
        {t(copy.key, copy.count !== undefined ? { count: copy.count } : undefined)}
      </span>
    )
  }

  const editing = editingId !== null
  const submitLabel = busy
    ? (editing ? t('form.save.busy') : t('form.add.busy'))
    : (editing ? t('form.save.label') : t('form.add.label'))

  return (
    <section className={css.section}>
      <div className={css.headerRow}>
        <h3 className={css.title}>{t('title')}</h3>
        <div className={css.headerActions}>
          <button
            type="button"
            className={confirmRestart ? css.dangerButton : css.dangerLink}
            onClick={onRestart}
            disabled={busy || restarting}
          >
            {restarting ? t('restart.waiting') : (confirmRestart ? t('restart.confirm') : t('restart.label'))}
          </button>
          <button type="button" className={css.linkButton} onClick={onReload} disabled={busy || restarting}>{t('reload.label')}</button>
        </div>
      </div>
      <p className={css.desc}>{t('desc')}</p>
      <p className={css.fileLine}>
        <span className={css.fileLabel}>{t('file.label')}</span>
        <code className={css.filePath}>{snapshot.homeFile ?? '—'}</code>
        <span className={css.restartNote}>{t('applies.restart')}</span>
      </p>
      <p className={css.fileLine}>
        <span className={css.fileLabel}>{t('file.workspace.label')}</span>
        <code className={css.filePath}>{snapshot.workspaceFile ?? '—'}</code>
      </p>

      {statusLine !== null ? <p className={css.messageError}>{statusLine}</p> : null}

      <form className={css.form} onSubmit={event => { event.preventDefault(); onSubmit() }}>
        <h4 className={css.formTitle}>{editing ? `${t('form.edit.title')} ${editingId}` : t('form.add.title')}</h4>

        {!editing
          ? (
            <label className={css.field}>
              <span className={css.fieldLabel}>{t('form.id.label')}</span>
              <input
                className={css.input}
                value={newId}
                onChange={event => { setNewId(event.target.value) }}
                placeholder={t('form.id.placeholder')}
                autoComplete="off"
                spellCheck={false}
                disabled={busy}
              />
              <span className={css.fieldHint}>{t('form.id.hint')}</span>
            </label>
          )
          : null}

        <div className={css.fieldRow}>
          <label className={css.field}>
            <span className={css.fieldLabel}>{t('form.serverName.label')}</span>
            <input
              className={css.input}
              value={form.serverName}
              onChange={event => { setField('serverName', event.target.value) }}
              placeholder={t('form.serverName.placeholder')}
              autoComplete="off"
              spellCheck={false}
              disabled={busy}
            />
          </label>
          <label className={css.field}>
            <span className={css.fieldLabel}>{t('form.transport.label')}</span>
            <select
              className={css.input}
              value={form.transport}
              onChange={event => { setField('transport', event.target.value as McpTransport) }}
              disabled={busy}
            >
              <option value="stdio">{t('transport.stdio')}</option>
              <option value="streamable-http">{t('transport.http')}</option>
            </select>
          </label>
        </div>

        {form.transport === 'stdio'
          ? (
            <>
              <label className={css.field}>
                <span className={css.fieldLabel}>{t('form.command.label')}</span>
                <input
                  className={css.input}
                  value={form.command}
                  onChange={event => { setField('command', event.target.value) }}
                  placeholder={t('form.command.placeholder')}
                  autoComplete="off"
                  spellCheck={false}
                  disabled={busy}
                />
              </label>
              <label className={css.field}>
                <span className={css.fieldLabel}>{t('form.args.label')}</span>
                <textarea
                  className={css.textarea}
                  value={form.args}
                  onChange={event => { setField('args', event.target.value) }}
                  placeholder={t('form.args.placeholder')}
                  rows={3}
                  spellCheck={false}
                  disabled={busy}
                />
              </label>
              <div className={css.fieldRow}>
                <label className={css.field}>
                  <span className={css.fieldLabel}>{t('form.cwd.label')}</span>
                  <input
                    className={css.input}
                    value={form.cwd}
                    onChange={event => { setField('cwd', event.target.value) }}
                    placeholder={t('form.cwd.placeholder')}
                    autoComplete="off"
                    spellCheck={false}
                    disabled={busy}
                  />
                </label>
                <label className={css.field}>
                  <span className={css.fieldLabel}>{t('form.env.label')}</span>
                  <textarea
                    className={css.textarea}
                    value={form.envJson}
                    onChange={event => { setField('envJson', event.target.value) }}
                    placeholder={t('form.env.placeholder')}
                    rows={2}
                    spellCheck={false}
                    disabled={busy}
                  />
                </label>
              </div>
            </>
          )
          : (
            <>
              <label className={css.field}>
                <span className={css.fieldLabel}>{t('form.url.label')}</span>
                <input
                  className={css.input}
                  value={form.url}
                  onChange={event => { setField('url', event.target.value) }}
                  placeholder={t('form.url.placeholder')}
                  autoComplete="off"
                  spellCheck={false}
                  disabled={busy}
                />
              </label>
              <label className={css.field}>
                <span className={css.fieldLabel}>{t('form.headers.label')}</span>
                <textarea
                  className={css.textarea}
                  value={form.headersJson}
                  onChange={event => { setField('headersJson', event.target.value) }}
                  placeholder={t('form.headers.placeholder')}
                  rows={2}
                  spellCheck={false}
                  disabled={busy}
                />
              </label>
            </>
          )
        }

        <div className={css.actions}>
          <button type="submit" className={css.primaryButton} disabled={busy}>{submitLabel}</button>
          {editing
            ? <button type="button" className={css.ghostButton} onClick={cancelEdit} disabled={busy}>{t('form.cancel.label')}</button>
            : null}
        </div>
      </form>

      <h4 className={css.listTitle}>{t('list.title')}</h4>
      {snapshot.servers.length === 0
        ? <p className={css.empty}>{t('list.empty')}</p>
        : (
          <ul className={css.list}>
            {snapshot.servers.map(server => (
              <li key={server.id} className={server.mode === 'disabled' ? css.rowDisabled : css.row}>
                <div className={css.rowMain}>
                  <select
                    className={`${css.input} ${css.scopeSelect}`}
                    value={shownMode(server)}
                    onChange={event => { onScopeChange(server, event.target.value as McpServerMode) }}
                    disabled={busy || restarting}
                    aria-label={`${t('row.mode.label')} ${configText(server.config, 'serverName') || server.id}`}
                  >
                    {SCOPE_OPTIONS.map(option => <option key={option.mode} value={option.mode}>{t(option.key)}</option>)}
                  </select>
                  <span className={css.rowName}>{configText(server.config, 'serverName') || server.id}</span>
                  {server.mode === 'disabled' ? <span className={css.badgeDisabled}>{t('row.disabled')}</span> : null}
                  {server.mode === 'workspace'
                    ? (
                      <span className={css.badgeWorkspace}>
                        {server.workspaceSessions > 0
                          ? t('row.workspace.badgeCount', { count: server.workspaceSessions })
                          : t('row.workspace.badge')}
                      </span>
                    )
                    : null}
                  <code className={css.rowId}>{server.id}</code>
                  <span className={server.scope === 'home' ? css.badgeHome : css.badgeProfile}>
                    {server.scope === 'home' ? t('row.scope.home') : `${t('row.scope.profile')}: ${server.scope.slice('profile:'.length)}`}
                  </span>
                  <span className={css.rowTransport}>{configText(server.config, 'transport')}</span>
                  {renderStatus(server)}
                </div>
                <div className={css.rowSummary}>
                  <code className={css.rowCommand}>{endpointSummary(server)}</code>
                </div>
                <div className={css.rowActions}>
                  <button type="button" className={css.linkButton} onClick={() => { startEdit(server) }} disabled={busy || restarting}>{t('row.edit')}</button>
                  {confirmingId === server.id
                    ? (
                      <>
                        <button type="button" className={css.dangerButton} onClick={() => { onDelete(server) }} disabled={busy || restarting}>{t('row.confirmDelete')}</button>
                        <button type="button" className={css.ghostButton} onClick={() => { setConfirmingId(null) }} disabled={busy || restarting}>{t('row.cancelDelete')}</button>
                      </>
                    )
                    : (
                      <button type="button" className={css.dangerLink} onClick={() => { onDelete(server) }} disabled={busy || restarting}>{t('row.delete')}</button>
                    )}
                </div>
                {shownMode(server) === 'workspace'
                  ? (
                    <div className={css.workspaceEditor}>
                      <label className={css.field}>
                        <span className={css.fieldLabel}>{t('row.patterns.label')}</span>
                        <textarea
                          className={css.textarea}
                          value={patternText(server)}
                          onChange={event => { setScopeDraft(server.id, { mode: 'workspace', patterns: event.target.value }) }}
                          placeholder={t('row.patterns.placeholder')}
                          rows={3}
                          spellCheck={false}
                          disabled={busy || restarting}
                        />
                      </label>
                      <div className={css.workspaceActions}>
                        <button
                          type="button"
                          className={css.primaryButton}
                          onClick={() => { onSavePatterns(server) }}
                          disabled={busy || restarting}
                        >
                          {t('row.patterns.save')}
                        </button>
                        <span className={css.fieldHint}>{t('row.patterns.hint')}</span>
                      </div>
                    </div>
                  )
                  : null}
              </li>
            ))}
          </ul>
        )
      }

      <h4 className={css.listTitle}>{t('projects.title')}</h4>
      <p className={css.desc}>{t('projects.desc')}</p>
      {!snapshot.projectsEnabled
        ? <p className={css.projectHint}>{t('projects.disabled')}</p>
        : snapshot.projects.length === 0
          ? <p className={css.empty}>{t('projects.empty')}</p>
          : (
            <ul className={css.list}>
              {snapshot.projects.map(project => (
                <li key={project.dir} className={css.row}>
                  <div className={css.rowMain}>
                    <span className={project.trusted ? css.badgeTrusted : css.badgeUntrusted}>
                      {project.trusted ? t('projects.badge.trusted') : t('projects.badge.untrusted')}
                    </span>
                    <code className={css.projectDir}>{project.dir}</code>
                    <span className={css.rowTransport}>{t('projects.entries', { count: project.entries.length })}</span>
                    <span className={css.projectSeen}>
                      {`${t('projects.lastSeen')}${lastSeenText(project.lastSeen) ?? t('projects.lastSeen.unknown')}`}
                    </span>
                  </div>
                  {project.error !== null
                    ? <p className={css.messageError}>{`${t('projects.error')}${project.error}`}</p>
                    : null}
                  <div className={css.rowActions}>
                    <button
                      type="button"
                      className={css.linkButton}
                      onClick={() => { setExpandedProject(current => (current === project.dir ? null : project.dir)) }}
                      aria-expanded={expandedProject === project.dir}
                    >
                      {expandedProject === project.dir ? t('projects.collapse') : t('projects.detail')}
                    </button>
                    <button
                      type="button"
                      className={project.trusted ? css.ghostButton : css.primaryButton}
                      onClick={() => { onTrustProject(project) }}
                      disabled={busy || restarting}
                    >
                      {project.trusted ? t('projects.untrust') : t('projects.trust')}
                    </button>
                  </div>
                  {expandedProject === project.dir
                    ? (
                      <div className={css.projectDetail}>
                        <p className={css.fileLine}>
                          <span className={css.fileLabel}>{t('projects.fileLabel')}</span>
                          <code className={css.filePath}>{project.file}</code>
                        </p>
                        {project.entries.length === 0
                          ? <p className={css.empty}>{t('projects.entries.empty')}</p>
                          : (
                            <ul className={css.projectEntries}>
                              {project.entries.map(entry => (
                                <li key={entry.serverName} className={css.projectEntry}>
                                  <span className={css.projectEntryName}>{entry.serverName}</span>
                                  <span className={css.rowTransport}>{entry.transport}</span>
                                  <code className={css.rowCommand}>{entry.summary}</code>
                                  {entry.cwd !== null
                                    ? <code className={css.projectEntryCwd}>{`${t('projects.cwd')}${entry.cwd}`}</code>
                                    : null}
                                </li>
                              ))}
                            </ul>
                          )}
                      </div>
                    )
                    : null}
                </li>
              ))}
            </ul>
          )
      }

      {message !== null
        ? <p className={message.kind === 'ok' ? css.messageOk : css.messageError}>{message.text}</p>
        : null}
    </section>
  )
}
