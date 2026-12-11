/**
 * Structural types of the Client context-menu service this plugin contributes
 * to. The context-menu package is not a compile dependency (its API is reached
 * through `ctx.contextMenus` at runtime), so only the fields used here are
 * declared; the real service's shapes are assignable to these.
 */

/** The target families this plugin contributes to. */
export interface ContextMenuTargetMapLike {
  /** One Workspace row; `path` and `displayTitle` belong to the clicked row. */
  workspace: { readonly workspaceId: string; readonly path: string; readonly displayTitle: string }
}

/** One menu row. */
export interface MenuActionLike {
  /** Stable action id, unique within the contribution. */
  readonly id: string
  /** Localized display text. */
  readonly label: string
  /** Keyed glyph; the glyph component is registered in `contextMenu.icon`. */
  readonly icon?: { readonly key: string; readonly src?: string }
  readonly danger?: boolean
  readonly separatorBefore?: boolean
  readonly disabled?: boolean
  /** Runs against the captured target. */
  readonly run?: () => void | Promise<void>
}

/** One namespaced contribution to a target family. */
export interface MenuContributionLike<K extends keyof ContextMenuTargetMapLike> {
  /** Contribution id, unique within the target family. */
  readonly id: string
  readonly target: K
  /** Position among the contributions of the family, ascending. */
  readonly order: number
  /** Available actions for one clicked target. */
  resolve(target: ContextMenuTargetMapLike[K]): readonly MenuActionLike[] | Promise<readonly MenuActionLike[]>
}

/** The context-menu capability the plugin uses. */
export interface ContextMenusLike {
  /** Register for later openings; the returned function withdraws it. */
  register<K extends keyof ContextMenuTargetMapLike>(contribution: MenuContributionLike<K>): () => void
}
