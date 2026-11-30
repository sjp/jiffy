// Seek scrubber — a native <input type="range"> driven by TIME, not frame index.
// Driving by time gives smooth seeking across uneven GIF delays;
// `engine.seekToTime` snaps to the correct frame internally, while frame-stepping
// stays exact via the buttons. Pure/presentational: props + callbacks only.
import { useRef } from "preact/hooks";

import { memo } from "./memo";
import { formatTime } from "./time";

export interface ScrubberProps {
  /** Current playback time in ms (the engine's continuous clock). */
  time: number;
  /** Total duration in ms. */
  duration: number;
  /** Seek to an absolute time (ms). */
  onSeek: (time: number) => void;
  /** Drag started — caller pauses the engine so its loop doesn't fight input. */
  onScrubStart?: () => void;
  /** Drag ended — caller resumes if it was playing. */
  onScrubEnd?: () => void;
}

export const Scrubber = memo(function Scrubber({
  time,
  duration,
  onSeek,
  onScrubStart,
  onScrubEnd,
}: ScrubberProps) {
  // A release outside the input doesn't always send it a `pointerup`, which
  // would leave playback paused after the drag. Capturing the pointer routes
  // the release here wherever it lands, and `lostpointercapture` / `change`
  // back that up. Several of them fire for one release, so the flag makes sure
  // the drag ends only once.
  const draggingRef = useRef(false);
  const start = (event: PointerEvent): void => {
    draggingRef.current = true;
    const input = event.currentTarget as HTMLInputElement;
    // Feature-checked: not every DOM (jsdom among them) implements capture,
    // and a pointer that has already gone away makes it throw.
    try {
      input.setPointerCapture?.(event.pointerId);
    } catch {
      // The fallbacks below still end the drag.
    }
    onScrubStart?.();
  };
  const end = (): void => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    onScrubEnd?.();
  };

  return (
    <input
      class="scrubber"
      type="range"
      min={0}
      max={duration}
      step="any"
      value={time}
      aria-label="Seek"
      // The range's own value is milliseconds, which a screen reader would read
      // out digit by digit ("twelve hundred"); say the same thing as the readout.
      aria-valuetext={`${formatTime(time)} of ${formatTime(duration)}`}
      onPointerDown={start}
      onInput={(e) => onSeek(e.currentTarget.valueAsNumber)}
      onPointerUp={end}
      onPointerCancel={end}
      onLostPointerCapture={end}
      onChange={end}
    />
  );
});
