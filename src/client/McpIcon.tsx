/**
 * The plugin's glyph: two stacked server units with status lights. It inherits
 * the surrounding text color, so the host theme styles it in both modes.
 */
export function McpIcon() {
  return (
    <svg
      viewBox="0 0 16 16"
      width="1em"
      height="1em"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.3"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="2.2" y="2.5" width="11.6" height="4.6" rx="1.4" />
      <rect x="2.2" y="8.9" width="11.6" height="4.6" rx="1.4" />
      <circle cx="4.7" cy="4.8" r="0.65" fill="currentColor" stroke="none" />
      <circle cx="4.7" cy="11.2" r="0.65" fill="currentColor" stroke="none" />
      <path d="M7.9 4.8h3.3M7.9 11.2h3.3" />
    </svg>
  )
}
