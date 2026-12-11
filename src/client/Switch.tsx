/**
 * On/off switch used by the conversation panel and the workspace dialog: a
 * `role="switch"` button whose accessible name identifies what it switches
 * (the state itself is `aria-checked`). The hit area is larger than the track.
 */
import css from './Switch.module.css'

/** Props of {@link Switch}. */
export interface SwitchProps {
  /** Current state. */
  checked: boolean
  /** Blocks interaction (the switch is not applicable, or its write is in flight). */
  disabled?: boolean
  /** Accessible name: what this switch controls, not what pressing it does. */
  label: string
  /** Called with the wanted state. */
  onChange: (next: boolean) => void
}

/** One themed switch. */
export function Switch({ checked, disabled = false, label, onChange }: SwitchProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      className={css.switch}
      disabled={disabled}
      onClick={() => { onChange(!checked) }}
    >
      <span className={css.thumb} aria-hidden="true" />
    </button>
  )
}
