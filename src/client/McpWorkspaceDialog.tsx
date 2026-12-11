/**
 * Frame-wide overlay entry: one workspace's default MCP selection, opened from
 * the workspace row's menu. Each switch writes through the injected workspace
 * controller; the dialog itself only renders the mirrored state.
 */

import { useEffect, useRef } from 'react'
import type { InjectFace, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { McpSessionServerSource } from '../types.ts'
import type { McpWorkspaceDialogInjected } from './index.ts'
import { McpIcon } from './McpIcon.tsx'
import { Switch } from './Switch.tsx'
import css from './McpWorkspaceDialog.module.css'

/** Full shell.overlay props: injected share + the locale seat. */
export type McpWorkspaceDialogProps = InjectFace<McpWorkspaceDialogInjected> & PropsLocale<'mcpsetting'>

/** Source-badge copy key of one server. */
const SOURCE_KEYS: Record<
  Exclude<McpSessionServerSource, 'other'>,
  'dock.source.global' | 'dock.source.workspace' | 'dock.source.project' | 'dock.source.manager'
> = {
  global: 'dock.source.global',
  workspace: 'dock.source.workspace',
  project: 'dock.source.project',
  manager: 'dock.source.manager',
}

/** Selector of the keyboard-focusable elements inside the dialog. */
const FOCUSABLE = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

/**
 * The workspace MCP dialog. It renders nothing while closed; while open it
 * takes focus, keeps Tab inside itself, closes on Escape or a backdrop press,
 * and returns focus to the element that had it when that element still exists.
 */
export function McpWorkspaceDialog({ useMcpWorkspace, close, toggle, t }: McpWorkspaceDialogProps) {
  const state = useMcpWorkspace(value => value)
  const dialogRef = useRef<HTMLDivElement | null>(null)
  const returnFocusRef = useRef<HTMLElement | null>(null)

  const returnFocus = (): void => {
    const previous = returnFocusRef.current
    if (previous !== null && previous.isConnected) previous.focus()
  }

  const dismiss = (): void => {
    close()
    returnFocus()
  }

  useEffect(() => {
    if (!state.open) return
    returnFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    dialogRef.current?.focus()
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        close()
        returnFocus()
        return
      }
      if (event.key !== 'Tab') return
      const root = dialogRef.current
      if (root === null) return
      const focusable = [...root.querySelectorAll<HTMLElement>(FOCUSABLE)]
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      const active = document.activeElement
      if (first === undefined || last === undefined) {
        event.preventDefault()
        root.focus()
        return
      }
      if (event.shiftKey && (active === first || active === root)) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && active === last) {
        event.preventDefault()
        first.focus()
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => { window.removeEventListener('keydown', onKeyDown, true) }
  }, [state.open, close])

  if (!state.open || state.target === null) return null
  const unreadable = state.status === 'error' && state.servers.length === 0

  return (
    <div
      className={css.backdrop}
      onPointerDown={(event) => { if (event.target === event.currentTarget) dismiss() }}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={t('workspace.dialog.title')}
        className={css.dialog}
      >
        <div className={css.header}>
          <div className={css.headings}>
            <h2 className={css.title}>
              <McpIcon />
              {t('workspace.dialog.title')}
            </h2>
            <p className={css.subtitle}>{state.target.displayTitle}</p>
          </div>
          <button type="button" className={css.close} aria-label={t('workspace.dialog.close')} onClick={dismiss}>
            <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" aria-hidden="true">
              <path d="M4 4l8 8M12 4l-8 8" />
            </svg>
          </button>
        </div>
        <p className={css.desc}>{t('workspace.dialog.desc')}</p>
        {state.status === 'ready'
          ? <p className={css.state}>{t(state.configured ? 'workspace.dialog.state.configured' : 'workspace.dialog.state.default')}</p>
          : null}
        {state.error !== null ? <p className={css.error} role="status">{`${t('dock.error')}${state.error}`}</p> : null}
        <div className={css.body}>
          {state.status === 'loading'
            ? <p className={css.empty}>{t('workspace.dialog.loading')}</p>
            : unreadable
              ? null
              : state.servers.length === 0
                ? <p className={css.empty}>{t('workspace.dialog.empty')}</p>
                : (
                  <ul className={css.rows}>
                    {state.servers.map(server => {
                      const busy = state.busy === server.serverName
                      return (
                        <li key={server.serverName} className={css.row} data-enabled={server.enabled}>
                          <div className={css.rowHead}>
                            <span className={css.rowName}>{server.serverName}</span>
                            <span className={css.rowSource}>{t(SOURCE_KEYS[server.source])}</span>
                            <Switch
                              checked={server.enabled}
                              disabled={busy}
                              label={t('workspace.switch.label', { name: server.serverName })}
                              onChange={(next) => { void toggle(server.serverName, next) }}
                            />
                          </div>
                          <div className={css.rowMeta}>
                            <span>
                              {busy
                                ? t('dock.state.busy')
                                : server.enabled
                                  ? t(server.toolCount > 0 ? 'dock.state.connected' : 'dock.state.idle', server.toolCount > 0 ? { count: server.toolCount } : undefined)
                                  : t('dock.state.off')}
                            </span>
                            {server.transport !== null ? <span className={css.rowTransport}>{server.transport}</span> : null}
                          </div>
                          {server.summary !== '' ? <code className={css.rowSummary}>{server.summary}</code> : null}
                        </li>
                      )
                    })}
                  </ul>
                )}
        </div>
        <div className={css.footer}>
          {state.path !== null ? <p className={css.path}>{state.path}</p> : <span />}
          <button type="button" className={css.done} onClick={dismiss}>{t('workspace.dialog.done')}</button>
        </div>
      </div>
    </div>
  )
}
