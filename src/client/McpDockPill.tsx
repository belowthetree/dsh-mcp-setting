/**
 * Composer-dock entry: the conversation's MCP switches, in the ambient row
 * below the composer card. The pill counts the servers this conversation may
 * use and opens a panel that turns each one on or off; the inventory and the
 * writes go through the injected session controller, never here.
 */

import { useEffect, useRef, useState, type CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
// Type-only: pulls the composer-dock SlotMap merge (the conversation.composer.dock seat).
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
// Type-only: merges the Session standard props (sessionId) into slot components.
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type { McpSessionServerSource, McpSessionServerView } from '../types.ts'
import type { McpDockInjected } from './index.ts'
import { McpIcon } from './McpIcon.tsx'
import { Switch } from './Switch.tsx'
import { useAnchoredPanel } from './useAnchoredPanel.ts'
import css from './McpDockPill.module.css'

/** Full conversation.composer.dock props: runtime share + injected share + the locale seat. */
export type McpDockPillProps =
  PropsRuntime<'conversation.composer.dock'> & InjectFace<McpDockInjected> & PropsLocale<'mcpsetting'>

/** Poll cadence of the inventory while the entry is mounted. */
const POLL_INTERVAL_MS = 5_000

/** Unplaced panel: hidden but laid out so the placement pass measures it. */
const MEASURE_STYLE: CSSProperties = { visibility: 'hidden', left: 0, top: 0 }

/** Source-badge copy key of one server. */
const SOURCE_KEYS: Record<
  McpSessionServerSource,
  'dock.source.global' | 'dock.source.workspace' | 'dock.source.project' | 'dock.source.manager' | 'dock.source.other'
> = {
  global: 'dock.source.global',
  workspace: 'dock.source.workspace',
  project: 'dock.source.project',
  manager: 'dock.source.manager',
  other: 'dock.source.other',
}

/** Per-server state copy: off for the conversation, else the tool count or the mount state. */
function stateCopy(server: McpSessionServerView): {
  key: 'dock.state.off' | 'dock.state.connected' | 'dock.state.mounted' | 'dock.state.idle'
  count?: number
} {
  if (!server.enabled) return { key: 'dock.state.off' }
  if (server.toolCount > 0) return { key: 'dock.state.connected', count: server.toolCount }
  return server.mounted ? { key: 'dock.state.mounted' } : { key: 'dock.state.idle' }
}

/** Last segment of a normalized workspace directory, for the panel subtitle. */
function directoryName(path: string | null): string | null {
  if (path === null || path.length === 0) return null
  const segments = path.split('/').filter(segment => segment.length > 0)
  return segments.length > 0 ? (segments[segments.length - 1] as string) : path
}

/**
 * The MCP dock pill: reads the addressed Session's inventory on mount, polls it
 * while mounted (except while a switch write is in flight), and opens a panel
 * with one switch per server. Renders nothing until a read succeeded or failed
 * for this Session, so a Session without MCP servers leaves the dock untouched.
 */
export function McpDockPill({ sessionId, useMcpSession, load, toggle, reset, t }: McpDockPillProps) {
  const snapshot = useMcpSession(state => state)
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  // The poll callback reads the in-flight marker without re-arming the timer.
  const busyRef = useRef<string | null>(null)
  busyRef.current = snapshot.busy
  const position = useAnchoredPanel(open, rootRef, panelRef, snapshot.servers.length)

  // Read once for the addressed Session, then poll; the dock entry remounts on
  // a Session switch, so this effect re-runs for the new Session.
  useEffect(() => {
    void load(sessionId).catch(() => undefined)
    const timer = window.setInterval(() => {
      if (busyRef.current !== null) return
      void load(sessionId, true).catch(() => undefined)
    }, POLL_INTERVAL_MS)
    return () => window.clearInterval(timer)
  }, [load, sessionId])

  // Outside pointerdown closes; an outside click also closes, because keyboard
  // activation of a sibling chip fires click without pointerdown. Escape
  // closes and returns focus to the trigger.
  useEffect(() => {
    if (!open) return
    const inside = (target: EventTarget | null): boolean => target instanceof Node
      && (rootRef.current?.contains(target) === true || panelRef.current?.contains(target) === true)
    const onPointerDown = (event: PointerEvent): void => { if (!inside(event.target)) setOpen(false) }
    const onClick = (event: MouseEvent): void => { if (!inside(event.target)) setOpen(false) }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      setOpen(false)
      triggerRef.current?.focus()
    }
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('click', onClick, true)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('click', onClick, true)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  // The panel is portaled to the end of the document, so keyboard users would
  // otherwise tab through the whole page to reach its switches.
  useEffect(() => {
    if (open) panelRef.current?.focus()
  }, [open])

  if (snapshot.sessionId !== sessionId) return null
  if (snapshot.status !== 'ready' && snapshot.status !== 'error') return null
  const failed = snapshot.status === 'error'
  const count = snapshot.servers.length
  if (!failed && count === 0) return null
  const enabled = snapshot.servers.filter(server => server.enabled).length
  const label = failed ? t('dock.pill.error') : t('dock.pill', { enabled, count })
  const workspace = directoryName(snapshot.workspacePath)
  const inSubagentView = snapshot.rootSessionId !== null && snapshot.rootSessionId !== sessionId

  return (
    <div ref={rootRef} className={css.anchor} data-composer-stat="mcp">
      <button
        ref={triggerRef}
        type="button"
        className={css.pill}
        data-failed={failed}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={failed ? label : t('dock.pill.aria', { label, enabled, count })}
        title={failed ? undefined : t('dock.pill.aria', { label, enabled, count })}
        onClick={() => { setOpen(!open) }}
      >
        <McpIcon />
        <span className={css.label}>{label}</span>
      </button>
      {open
        ? createPortal(
          <div
            ref={panelRef}
            tabIndex={-1}
            className={css.panel}
            role="dialog"
            aria-label={t('dock.panel.title')}
            style={position ?? MEASURE_STYLE}
          >
            <div className={css.title}>
              <span className={css.titleLabel}>
                <McpIcon />
                {t('dock.panel.title')}
              </span>
              <span className={css.titleValue}>{t(`dock.origin.${snapshot.origin}`)}</span>
            </div>
            {workspace !== null || inSubagentView
              ? (
                <div className={css.subtitle}>
                  {workspace !== null
                    ? <span className={css.workspace} title={snapshot.workspacePath ?? undefined}>{workspace}</span>
                    : null}
                  {inSubagentView ? <span>{t('dock.rootNote')}</span> : null}
                </div>
              )
              : null}
            <div className={css.titleRule} aria-hidden="true" />
            {snapshot.error !== null ? <p className={css.error} role="status">{`${t('dock.error')}${snapshot.error}`}</p> : null}
            {failed ? null : (
              <ul className={css.rows}>
                {snapshot.servers.map(server => {
                  const state = stateCopy(server)
                  const busy = snapshot.busy === server.serverName
                  return (
                    <li key={server.serverName} className={css.row} data-enabled={server.enabled}>
                      <div className={css.rowHead}>
                        <span className={css.rowName}>{server.serverName}</span>
                        <span className={css.rowSource}>{t(SOURCE_KEYS[server.source])}</span>
                        <Switch
                          checked={server.enabled}
                          disabled={!server.controllable || busy}
                          label={t('dock.switch.label', { name: server.serverName })}
                          onChange={(next) => { void toggle(sessionId, server.serverName, next) }}
                        />
                      </div>
                      <div className={css.rowMeta}>
                        <span className={css.rowState}>
                          {busy
                            ? t('dock.state.busy')
                            : t(state.key, state.count !== undefined ? { count: state.count } : undefined)}
                        </span>
                        {server.transport !== null
                          ? <span className={css.rowTransport}>{server.transport}</span>
                          : null}
                      </div>
                      {server.summary !== '' ? <code className={css.rowSummary}>{server.summary}</code> : null}
                      {server.controllable ? null : <p className={css.rowNote}>{t('dock.uncontrollable')}</p>}
                    </li>
                  )
                })}
              </ul>
            )}
            {snapshot.overridden
              ? (
                <div className={css.footer}>
                  <button
                    type="button"
                    className={css.reset}
                    disabled={snapshot.busy !== null}
                    onClick={() => { void reset(sessionId) }}
                  >
                    {t('dock.reset')}
                  </button>
                </div>
              )
              : null}
          </div>,
          document.body,
        )
        : null}
    </div>
  )
}
