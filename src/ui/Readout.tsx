// Frame/time readout. Pure presentational: props in, text out — no
// engine access of its own (<Controls> passes the snapshot fields down).
import { useMemo } from "preact/hooks";

import type { ImageFormat } from "../engine/types";
import { memo } from "./memo";
import { formatTime } from "./time";

export interface ReadoutProps {
  /** 0-based current frame index. */
  index: number;
  frameCount: number;
  /** Current time in ms. */
  time: number;
  /** Total duration in ms. */
  duration: number;
  /** The container being played; names it in the tooltip. Omitted, no tooltip. */
  format?: ImageFormat;
}

/**
 * What is playing, in one line: `GIF · 48 frames · 4.2s`. The duration is the
 * readout's own clock format, so the tooltip's total is the very figure printed
 * after the slash beside it; with no duration the readout shows no time, and
 * neither does this.
 */
export function describeAnimation(
  format: ImageFormat,
  frameCount: number,
  duration: number,
): string {
  const frames = `${frameCount} ${frameCount === 1 ? "frame" : "frames"}`;
  return duration > 0 ? `${format} · ${frames} · ${formatTime(duration)}` : `${format} · ${frames}`;
}

// The elapsed time and frame index grow in digit count as playback advances
// (e.g. `9.9s` → `10.0s`). Reserving the widest each will ever get — in `ch`,
// which is exact because `.readout` uses tabular-nums — keeps the readout a
// constant width so the buttons to its right never shift.

/** Max character length of the elapsed-time string over `[0, duration]`. */
function maxTimeChars(durationMs: number): number {
  // Elapsed is never longer than the duration string within the same format…
  let max = formatTime(durationMs).length;
  // …but formatTime flips `X.Xs` → `m:ss` once it rounds to a minute, and the
  // sub-minute peak `59.9s` (5 chars) can be wider than a short `m:ss`
  // duration (e.g. `1:00` for 59.96s, or `1:50`).
  if (formatTime(durationMs).includes(":")) max = Math.max(max, 5);
  return max;
}

export const Readout = memo(function Readout({
  index,
  frameCount,
  time,
  duration,
  format,
}: ReadoutProps) {
  // The readout re-renders every frame, but none of this changes during a
  // player's life, so the string is built once and the attribute and text it
  // feeds are never rewritten.
  const info = useMemo(
    () => format && describeAnimation(format, frameCount, duration),
    [format, frameCount, duration],
  );
  // `title` is the hover tooltip; a screen reader may or may not read a title
  // on a plain span, so the same words are also in the readout as visually
  // hidden text, where reading the readout reaches them.
  return (
    <span class="readout" title={info}>
      <span class="num" style={{ minWidth: `${String(frameCount).length}ch` }}>
        {index + 1}
      </span>{" "}
      / {frameCount}
      {duration > 0 && (
        <span class="time">
          {" · "}
          <span class="num" style={{ minWidth: `${maxTimeChars(duration)}ch` }}>
            {formatTime(time)}
          </span>{" "}
          / {formatTime(duration)}
        </span>
      )}
      {info && <span class="visually-hidden"> {info}</span>}
    </span>
  );
});
