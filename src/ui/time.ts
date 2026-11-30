// Playback-time formatting. Shared because two places render the same clock:
// the readout draws it, and the scrubber speaks it through `aria-valuetext` —
// a screen reader reading raw milliseconds off a range input is unusable.

/** Format milliseconds as `1.2s` under a minute, else `m:ss`. */
export function formatTime(ms: number): string {
  // Round to tenths before picking the format: deciding on the raw value lets
  // 59.95s–59.99s through as sub-minute, where it then rounds up to `60.0s`.
  const tenths = Math.round(ms / 100) / 10;
  if (tenths < 60) return `${tenths.toFixed(1)}s`;
  const minutes = Math.floor(tenths / 60);
  const seconds = Math.floor(tenths % 60);
  return `${minutes}:${seconds.toString().padStart(2, "0")}`;
}
