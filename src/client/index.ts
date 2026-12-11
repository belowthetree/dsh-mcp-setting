/**
 * dsh-mcp-setting plugin, browser half: registers the MCP 服务器 page into
 * the settings panel's `settings.section` navigation, the conversation's MCP
 * switches into the composer dock, and one workspace's MCP selection into the
 * workspace row's menu (a frame-wide dialog). All three read and write the
 * Host's `/dsh-mcp-setting/api` routes (plain fetch, same origin); each
 * controller's snapshot store is shared through the inject `hooks` compartment,
 * which the renderer binds to `useMcpServers`, `useMcpSession`, and
 * `useMcpWorkspace`.
 */

import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { Context as ClientContext } from '@deepseek-ai/cordis'
// Type-only: pulls the slots Context merge (ctx.slots) through the renderer
// registry seam.
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
// Type-only: pulls the locale plugin's Context merge (ctx.locale).
import type {} from '@deepseek-ai/dsh-client-locale/client'
// Type-only: pulls the settings SlotMap merge (the settings.section seat).
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
// Type-only: pulls the conversation SlotMap merge (the conversation.composer.dock seat).
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { McpServerDraft, McpServerMode } from '../types.ts'
import type { ContextMenusLike } from './context-menus.ts'
import type { Translate } from './api.ts'
import { McpSettingsController, type McpSettingsState } from './controller.ts'
import { McpDockPill } from './McpDockPill.tsx'
import { McpIcon } from './McpIcon.tsx'
import { McpSettingsSection } from './McpSettingsSection.tsx'
import { McpWorkspaceDialog } from './McpWorkspaceDialog.tsx'
import { McpSessionController, type McpSessionState } from './session-controller.ts'
import { McpWorkspaceController, type McpWorkspaceState } from './workspace-controller.ts'
import { en, zh, type McpSettingsKey } from './locales.ts'

export type { McpSettingsState } from './controller.ts'
export type { McpSessionState } from './session-controller.ts'
export type { McpWorkspaceState } from './workspace-controller.ts'
export type { McpSettingsKey } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** The MCP settings page copy. */
    mcpsetting: McpSettingsKey
  }
}

/** Dictionary namespace owned by this plugin. */
const NS = 'mcpsetting'
/** Key of the plugin's glyph in the context menu's keyed icon slot. */
const ICON_KEY = 'dsh-mcp-setting.mcp'
/** Contribution id of the workspace row action; fixed so a rebuild reuses one row. */
const WORKSPACE_MENU_ID = 'dsh-mcp-setting.workspace'

/** Injected business face of the settings section seat. */
export interface McpSettingsInjected {
  /** Reserved observable compartment; binds to `useMcpServers` on the component. */
  hooks: { mcpServers: SnapshotStore<McpSettingsState> }
  /**
   * Re-read the server list (and their live status) from the Host.
   * @param silent - keep the current list visible instead of flashing a
   * loading state; used by the periodic status poll.
   * @returns settlement after the read.
   */
  reload: (silent?: boolean) => Promise<void>
  /**
   * Add one new server to the home patch.
   * @param id - new loader row id.
   * @param draft - validated form values.
   * @returns null on success; the Host's failure text otherwise.
   */
  add: (id: string, draft: McpServerDraft) => Promise<string | null>
  /**
   * Update one server in place (id is immutable).
   * @param id - loader row id of the server to update.
   * @param draft - validated form values.
   * @returns null on success; the Host's failure text otherwise.
   */
  update: (id: string, draft: McpServerDraft) => Promise<string | null>
  /**
   * Remove one server from whichever patch file it lives in.
   * @param id - loader row id of the server to remove.
   * @returns null on success; the Host's failure text otherwise.
   */
  remove: (id: string) => Promise<string | null>
  /**
   * Enable or disable one server by writing the row's loader `disabled`
   * flag; the harness's config watcher hot-applies the change.
   * @param id - loader row id of the server to toggle.
   * @param disabled - whether the server should be disabled.
   * @returns null on success; the Host's failure text otherwise.
   */
  setEnabled: (id: string, disabled: boolean) => Promise<string | null>
  /**
   * Set one server's participation mode: `global` (loaded once per process),
   * `workspace` (mounted into each session whose working directory matches
   * one of `patterns`), or `disabled`.
   * @param id - loader row id of the server to scope.
   * @param mode - the participation mode to write.
   * @param patterns - workspace path patterns; required for `workspace` mode,
   * ignored otherwise.
   * @returns null on success; the Host's failure text otherwise.
   */
  setScope: (id: string, mode: McpServerMode, patterns?: string[]) => Promise<string | null>
  /**
   * Trust or untrust one workspace directory. A workspace's `.dsh/mcp.json`
   * arrives with the repository and names programs to execute, so its entries
   * mount into that directory's sessions only while trusted.
   * @param dir - absolute directory holding the `.dsh/mcp.json`.
   * @param trusted - next trust state.
   * @returns null on success; the Host's failure text otherwise.
   */
  setProjectTrust: (dir: string, trusted: boolean) => Promise<string | null>
  /**
   * Request a full harness restart (the Host shuts down after answering;
   * the page should poll until the app responds again, then reload).
   * @returns null on success; the Host's failure text otherwise.
   */
  restart: () => Promise<string | null>
}

/** Injected business face of the composer-dock entry. */
export interface McpDockInjected {
  /** Reserved observable compartment; binds to `useMcpSession` on the component. */
  hooks: { mcpSession: SnapshotStore<McpSessionState> }
  /**
   * Read (or refresh) one Session's MCP inventory from the Host.
   * @param sessionId - Session to address.
   * @param silent - keep the accepted inventory on screen instead of flashing
   * a loading state; used by the periodic poll.
   * @returns settlement after the read.
   */
  load: (sessionId: string, silent?: boolean) => Promise<void>
  /**
   * Turn one server on or off for the conversation.
   * @param sessionId - Session to address.
   * @param serverName - the server to switch.
   * @param enabled - the wanted state.
   * @returns null on success; the Host's failure text otherwise.
   */
  toggle: (sessionId: string, serverName: string, enabled: boolean) => Promise<string | null>
  /**
   * Drop the conversation's own selection and follow its workspace again.
   * @param sessionId - Session to address.
   * @returns null on success; the Host's failure text otherwise.
   */
  reset: (sessionId: string) => Promise<string | null>
}

/** Injected business face of the workspace dialog entry. */
export interface McpWorkspaceDialogInjected {
  /** Reserved observable compartment; binds to `useMcpWorkspace` on the component. */
  hooks: { mcpWorkspace: SnapshotStore<McpWorkspaceState> }
  /** Close the dialog. */
  close: () => void
  /**
   * Turn one server on or off for the workspace's conversations.
   * @param serverName - the server to switch.
   * @param enabled - the wanted state.
   * @returns null on success; the Host's failure text otherwise.
   */
  toggle: (serverName: string, enabled: boolean) => Promise<string | null>
}

/** Required services: the slot registry and the locale runtime. */
export const inject = ['slots', 'locale']

/**
 * The slot registry's dynamic-key face, for the two seats the compiled slot
 * types of this build's client packages do not declare although the running
 * shell does: the context menu's keyed icon slot and the frame-wide overlay.
 */
interface DynamicSlots {
  inject(key: string, callback: () => (() => void) | undefined): () => void
  register(
    options: { name: string; id?: string; key?: string; order?: number; locale?: string; inject?: () => object },
    component: unknown,
  ): () => void
}

/**
 * Client plugin body: register the MCP server settings page, the composer
 * dock switches, and the workspace menu action with its dialog.
 * @param ctx - client root context.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-mcp-setting: dictionaries')

  // Registration-time text (the nav label thunk) rides the locale runtime, so
  // the shell re-resolves it whenever the locale revision moves.
  const t = ctx.locale.bind(NS)
  const controller = new McpSettingsController()
  const sessionController = new McpSessionController(t as Translate)
  const workspaceController = new McpWorkspaceController(t as Translate)

  // The page shows a reload button, but the initial read also runs eagerly so
  // opening Settings never waits for a fetch round-trip.
  ctx.effect(() => {
    void controller.load()
    return () => undefined
  }, 'dsh-mcp-setting: initial load')

  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: 'dsh-mcp-setting',
    order: 22,
    label: () => t('nav.label'),
    locale: NS,
    inject: (): McpSettingsInjected => ({
      hooks: { mcpServers: controller.store },
      reload: (silent) => controller.load(silent),
      add: (id, draft) => controller.add(id, draft),
      update: (id, draft) => controller.update(id, draft),
      remove: (id) => controller.remove(id),
      setEnabled: (id, disabled) => controller.setEnabled(id, disabled),
      setScope: (id, mode, patterns) => controller.setScope(id, mode, patterns),
      setProjectTrust: (dir, trusted) => controller.setProjectTrust(dir, trusted),
      restart: () => controller.restart(),
    }),
  }, McpSettingsSection))

  // One ambient pill below the composer card, after ui-chat's activity (0) and
  // usage (1) pills. It polls only while mounted, so an idle shell reads nothing.
  ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
    name: 'conversation.composer.dock',
    id: 'mcp',
    order: 2,
    locale: NS,
    inject: (): McpDockInjected => ({
      hooks: { mcpSession: sessionController.store },
      load: (sessionId, silent) => sessionController.load(sessionId, silent),
      toggle: (sessionId, serverName, enabled) => sessionController.toggle(sessionId, serverName, enabled),
      reset: (sessionId) => sessionController.reset(sessionId),
    }),
  }, McpDockPill))

  // Workspace row menu: one action opening the workspace's MCP dialog. The
  // context-menu service is optional and its package is not a dependency of
  // this plugin, so the contribution waits for the service (and is withdrawn
  // with it) instead of requiring it at activation.
  //
  // The id is fixed rather than per-build: the Client replaces this plugin's
  // module on a rebuild while a row registered by the previous module can still
  // be on screen, and a fresh id would leave two identical rows behind. When
  // the id is already taken the existing row is kept instead of failing, and it
  // still opens the current dialog because every instance shares the dialog
  // store (see `workspaceStore`).
  const injectMenus = (ctx as unknown as {
    inject?: (deps: readonly string[], callback: (scoped: { contextMenus?: ContextMenusLike }) => (() => void) | undefined) => unknown
  }).inject
  ctx.effect(() => {
    injectMenus?.call(ctx, ['contextMenus'], (scoped) => {
      const menus = scoped.contextMenus
      if (menus === undefined) return undefined
      let dispose: (() => void) | undefined
      try {
        dispose = menus.register({
          id: WORKSPACE_MENU_ID,
          target: 'workspace',
          // Between the host's Rename (100) and its Open-in-app (200) rows.
          order: 150,
          resolve: (target) => [{
            id: 'mcp',
            label: t('workspace.menu'),
            icon: { key: ICON_KEY },
            run: () => { workspaceController.open(target) },
          }],
        })
      } catch {
        // A row with this id survived an earlier module instance; it already
        // opens the shared dialog store, so keeping it is the correct outcome.
      }
      return () => { dispose?.() }
    })
    return () => undefined
  }, 'dsh-mcp-setting: workspace menu action')
  const dynamicSlots = ctx.slots as unknown as DynamicSlots
  dynamicSlots.inject('contextMenu.icon', () => dynamicSlots.register({ name: 'contextMenu.icon', key: ICON_KEY }, McpIcon))

  // The dialog lives in the frame-wide layer: it must outlive the row menu
  // the action sat in.
  dynamicSlots.inject('shell.overlay', () => dynamicSlots.register({
    name: 'shell.overlay',
    id: 'dsh-mcp-setting.workspace-mcp',
    order: 40,
    locale: NS,
    inject: (): McpWorkspaceDialogInjected => ({
      hooks: { mcpWorkspace: workspaceController.store },
      close: () => { workspaceController.close() },
      toggle: (serverName, enabled) => workspaceController.toggle(serverName, enabled),
    }),
  }, McpWorkspaceDialog))
}
