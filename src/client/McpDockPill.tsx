/**
 * Composer-dock entry: an MCP chip in the ambient row below the composer card.
 * The chip counts the MCP servers visible to the current Session and opens a
 * small panel listing them; the inventory is read through the injected session
 * controller, never here.
 */

import { useEffect, useRef, useState, type CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import { Pill, StateDot, useAnchoredPosition, useDismissOnOutsidePointer } from '@deepseek-ai/dsh-client-ui-primitives'
import type { StateDotState } from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
// Type-only: pulls the composer-dock SlotMap merge (the conversation.composer.dock seat).
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
// Type-only: merges the Session standard props (sessionId) into slot components.
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type { McpSessionServerSource, McpSessionServerView } from '../types.ts'
import type { McpDockInjected } from './index.ts'
import css from './McpDockPill.module.css'

/** Full conversation.composer.dock props: runtime share + injected share + the locale seat. */
export type McpDockPillProps =
  PropsRuntime<'conversation.composer.dock'> & InjectFace<McpDockInjected> & PropsLocale<'mcpsetting'>

/** Poll cadence of the inventory while the entry is mounted. */
const POLL_INTERVAL_MS = 5_000

/** Distance between the chip's top edge and the panel's bottom. */
const PANEL_GAP = 8

/** Viewport margin the placement clamp keeps. */
const PANEL_MARGIN = 12

/** Unplaced panel: hidden but laid out so the clamp measures real dimensions. */
const MEASURE_STYLE: CSSProperties = { visibility: 'hidden', left: 0, top: 0 }

/** Source-badge copy key of one server. */
const SOURCE_KEYS: Record<McpSessionServerSource, 'dock.source.global' | 'dock.source.workspace' | 'dock.source.project'> = {
  global: 'dock.source.global',
  workspace: 'dock.source.workspace',
  project: 'dock.source.project',
}

/** Per-server state copy: the tool count when live, else the mount state. */
function stateCopy(server: McpSessionServerView): {
  key: 'dock.state.connected' | 'dock.state.mounted' | 'dock.state.idle'
  dot: StateDotState
  count?: number
} {
  if (server.toolCount > 0) return { key: 'dock.state.connected', dot: 'done', count: server.toolCount }
  return server.mounted
    ? { key: 'dock.state.mounted', dot: 'idle' }
    : { key: 'dock.state.idle', dot: 'warning' }
}

/**
 * The MCP dock chip: reads the addressed Session's inventory on mount, polls it
 * while mounted, and opens a panel with one row per server. Renders nothing
 * until a read succeeded for this Session, so a missing Host route leaves the
 * dock untouched instead of showing a wrong count.
 */
export function McpDockPill({ sessionId, useMcpSession, load, t }: McpDockPillProps) {
  const snapshot = useMcpSession(state => state)
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const panelRef = useRef<HTMLDivElement | null>(null)

  // Read once for the addressed Session, then poll; the dock entry remounts on
  // a Session switch, so this effect re-runs for the new Session.
  useEffect(() => {
    void load(sessionId).catch(() => undefined)
    const timer = window.setInterval(() => {
      void load(sessionId, true).catch(() => undefined)
    }, POLL_INTERVAL_MS)
    return () => window.clearInterval(timer)
  }, [load, sessionId])

  // Placement: the panel is fixed above the chip and clamped inside the
  // viewport, so a chip near the window edge cannot push it off-screen.
  const pos = useAnchoredPosition({
    open,
    anchorRef: rootRef,
    panelRef,
    side: 'top',
    gap: PANEL_GAP,
    margin: PANEL_MARGIN,
  })

  // Outside pointerdown closes through the shared primitive (the panel counts
  // as inside); an outside click also closes, because keyboard activation of a
  // sibling chip fires click without pointerdown. Escape closes.
  useDismissOnOutsidePointer(rootRef, open, setOpen, panelRef)
  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setOpen(false)
    }
    const onClick = (event: MouseEvent): void => {
      if (event.target instanceof Node
        && rootRef.current?.contains(event.target) !== true
        && panelRef.current?.contains(event.target) !== true) {
        setOpen(false)
      }
    }
    document.addEventListener('keydown', onKeyDown)
    document.addEventListener('click', onClick, true)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      document.removeEventListener('click', onClick, true)
    }
  }, [open])

  if (snapshot.status !== 'ready' || snapshot.sessionId !== sessionId) return null
  const count = snapshot.servers.length

  return (
    <div ref={rootRef} className={css.anchor} data-composer-stat="mcp">
      <Pill
        type="button"
        active={open}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={t('dock.pill.aria', { count })}
        onClick={() => { setOpen(!open) }}
      >
        {t('dock.pill', { count })}
      </Pill>
      {open
        ? createPortal(
          <div
            ref={panelRef}
            className={css.panel}
            role="dialog"
            aria-label={t('dock.panel.title')}
            style={pos ?? MEASURE_STYLE}
          >
            <div className={css.title}>
              <span className={css.titleLabel}>{t('dock.panel.title')}</span>
              {snapshot.cwd !== null && <span className={css.titleValue}>{snapshot.cwd}</span>}
            </div>
            <div className={css.titleRule} aria-hidden="true" />
            {snapshot.error !== null ? <p className={css.error}>{`${t('dock.error')}${snapshot.error}`}</p> : null}
            {count === 0
              ? <p className={css.empty}>{t('dock.empty')}</p>
              : (
                <ul className={css.rows}>
                  {snapshot.servers.map(server => {
                    const state = stateCopy(server)
                    return (
                      <li key={server.serverName} className={css.row}>
                        <div className={css.rowHead}>
                          <span className={css.rowName}>{server.serverName}</span>
                          <span className={css.rowSource}>{t(SOURCE_KEYS[server.source])}</span>
                          {server.transport !== null
                            ? <span className={css.rowTransport}>{server.transport}</span>
                            : null}
                          <span className={css.rowState}>
                            <StateDot state={state.dot} />
                            {t(state.key, state.count !== undefined ? { count: state.count } : undefined)}
                          </span>
                        </div>
                        {server.summary !== '' ? <code className={css.rowSummary}>{server.summary}</code> : null}
                      </li>
                    )
                  })}
                </ul>
              )}
          </div>,
          document.body,
        )
        : null}
    </div>
  )
}
