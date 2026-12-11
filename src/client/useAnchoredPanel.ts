/**
 * Fixed viewport placement for a panel anchored to a trigger: above it when
 * there is room, below it otherwise, always inside a 12px window margin. The
 * panel is measured while it is still hidden, so the first visible frame is
 * already placed, and re-placed whenever the panel itself changes size.
 */
import { useLayoutEffect, useState, type RefObject } from 'react'

/** Viewport coordinates of the panel's top-left corner. */
export interface PanelPosition {
  left: number
  top: number
}

/** Window margin the placement keeps on every side. */
const MARGIN = 12
/** Distance between the trigger and the panel. */
const GAP = 8

/**
 * Place one portaled panel against its trigger and keep it placed while the
 * window resizes or scrolls, or the panel grows or shrinks.
 * @param open - whether the panel is rendered.
 * @param anchorRef - the trigger element.
 * @param panelRef - the panel element.
 * @param contentCount - changes whenever the panel's content may change
 * before the panel is laid out (a new measurement pass runs immediately).
 * @returns the position, or null until the first measurement.
 */
export function useAnchoredPanel(
  open: boolean,
  anchorRef: RefObject<HTMLElement | null>,
  panelRef: RefObject<HTMLElement | null>,
  contentCount: number,
): PanelPosition | null {
  const [position, setPosition] = useState<PanelPosition | null>(null)

  useLayoutEffect(() => {
    if (!open) {
      setPosition(null)
      return
    }
    const place = (): void => {
      const anchor = anchorRef.current
      const panel = panelRef.current
      if (anchor === null || panel === null) return
      const a = anchor.getBoundingClientRect()
      const p = panel.getBoundingClientRect()
      const above = a.top - GAP - p.height
      const below = a.bottom + GAP
      let top = above >= MARGIN ? above : Math.min(below, window.innerHeight - MARGIN - p.height)
      if (top < MARGIN) top = MARGIN
      const left = Math.max(MARGIN, Math.min(a.left, window.innerWidth - MARGIN - p.width))
      setPosition(previous => (previous !== null && previous.left === left && previous.top === top ? previous : { left, top }))
    }
    place()
    // Content that appears after the first pass (a footer, an error line)
    // changes the panel's height; observe the panel so it is re-placed.
    const panel = panelRef.current
    const observer = panel !== null && typeof ResizeObserver === 'function'
      ? new ResizeObserver(() => { place() })
      : undefined
    observer?.observe(panel as Element)
    window.addEventListener('resize', place)
    window.addEventListener('scroll', place, true)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', place, true)
    }
  }, [open, anchorRef, panelRef, contentCount])

  return position
}
