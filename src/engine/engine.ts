// Playback engine — state + rAF loop + commands, DOM/UI-agnostic. This is
// "video semantics over a frame sequence": given the decoded
// frames[] (each with an end-of-frame cumulative `time`) and a `duration`, the
// engine owns a current position and a requestAnimationFrame loop that advances
// it as wall-clock time passes, notifying subscribers so the UI can reflect
// state. The UI never touches rAF.
import type { Engine, EngineState, Frame } from "./types";

/**
 * Clock + frame-scheduler abstraction. Defaults wrap `performance.now()` and
 * `requestAnimationFrame`; tests inject a fake clock to drive the loop
 * deterministically.
 */
export interface EngineClock {
  now(): number;
  schedule(cb: () => void): number;
  cancel(handle: number): void;
}

const defaultClock: EngineClock = {
  now: () => performance.now(),
  schedule: (cb) => requestAnimationFrame(cb),
  cancel: (handle) => cancelAnimationFrame(handle),
};

/**
 * Construct a playback engine over a decoded frame array.
 *
 * Position model: a single continuous `clock` in `[0, duration)` is the source
 * of truth; `index` and `currentTime` are derived from it so they can never
 * drift apart. `frames[i].time` is the end-of-frame cumulative time, so frame
 * `i` is shown while `clock` is in `[frameStart(i), frames[i].time)`.
 *
 * Conventions:
 * - `step` **clamps** at both ends (stepping past the last frame stays on it).
 * - `play()` parked on the end it would move away from restarts from the far
 *   edge (replay) — last→first when going forward, first→last when reversed.
 *   In ping-pong it instead turns to play away from that end, as the bounce
 *   would.
 * - Each pass over the end wraps the clock modulo `duration` and spends one of
 *   the image's declared repeats (`setRepeat`; `Infinity` by default, so it
 *   wraps forever). With none left, reaching the end parks on that frame and
 *   pauses (video-style). `play()` refills the budget when it replays.
 * - `reverse` runs the clock backwards; `pingpong` bounces between the ends
 *   forever (taking precedence over loop/reverse). Both steer the live `dir`.
 */
export function createEngine(
  frames: Frame[],
  duration: number,
  clock: EngineClock = defaultClock,
): Engine {
  const frameCount = frames.length;
  // The most wall time a single tick may advance the clock. Browsers pause
  // requestAnimationFrame in background tabs, so the first tick back can see a
  // gap of minutes; advancing by all of it would race through many passes but
  // spend only one repeat, and a long jank frame would skip several frames at
  // once. Capping it lets playback resume where it left off instead. The cap
  // never cuts into a normal tick: it is at least the longest frame delay.
  const maxTickDelta = frames.reduce((max, f) => Math.max(max, f.delay), 250);

  let playing = false;
  let position = 0; // continuous clock, ms, in [0, duration)
  let index = 0;
  let rafHandle: number | null = null;
  let lastTick = 0;
  // How many times playback repeats after the current pass. `Infinity` — the
  // default, preserving the historical always-loop behaviour — never runs out;
  // callers set the image's own declared count via setRepeat, and the Loop
  // toggle overrides it through setLoop. `repeatsLeft` is the live budget,
  // refilled from `repeat` whenever play() restarts from the far edge, so the
  // play button always replays the whole thing.
  let repeat = Infinity;
  let repeatsLeft = Infinity;
  // Playback rate multiplier; the tick advances the clock by `delta * speed`.
  let speed = 1;
  // Direction modifiers. `reverse` plays backwards; `pingpong` bounces between
  // the ends forever. `dir` is the live travel direction the tick actually uses
  // (kept in sync by setReverse/setPingPong, flipped at the ends in ping-pong).
  let reverse = false;
  let pingpong = false;
  let dir: 1 | -1 = 1;

  const subscribers = new Set<(s: EngineState) => void>();

  /** End-exclusive lookup: first frame whose end-time is past `t`, clamped. */
  const indexForTime = (t: number): number => {
    if (frameCount === 0) return 0;
    let lo = 0;
    let hi = frameCount; // search [lo, hi)
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (frames[mid]!.time > t) hi = mid;
      else lo = mid + 1;
    }
    return Math.min(lo, frameCount - 1);
  };

  /** Start time of frame `i` = previous frame's end time (0 for the first). */
  const frameStart = (i: number): number => (i <= 0 ? 0 : frames[i - 1]!.time);

  const snapshot = (): EngineState => ({
    playing,
    index,
    frameCount,
    currentTime: position,
    duration,
    loop: repeat !== 0,
    repeat: repeatsLeft,
    speed,
    reverse,
    pingpong,
  });

  const notify = (): void => {
    const s = snapshot();
    for (const fn of subscribers) fn(s);
  };

  /** rAF body: advance the clock by elapsed wall time, notify on index change. */
  const tick = (): void => {
    if (!playing) return;
    const now = clock.now();
    const delta = Math.min(now - lastTick, maxTickDelta);
    lastTick = now;

    position += delta * speed * dir;
    if (duration > 0 && position >= duration) {
      // Forward end.
      if (pingpong) {
        position = duration; // turn around and keep playing
        dir = -1;
      } else if (repeatsLeft > 0) {
        repeatsLeft -= 1; // Infinity - 1 is still Infinity: loops forever
        position %= duration; // wrap and keep playing
      } else {
        // Out of repeats: park on the last frame and stop, like a video ending.
        // play() restarts from 0, so the play button replays.
        position = duration;
        index = frameCount - 1;
        playing = false;
        stopLoop();
        notify();
        return;
      }
    } else if (duration > 0 && position <= 0) {
      // Backward end (reverse / ping-pong moving down).
      if (pingpong) {
        position = 0; // turn around and keep playing
        dir = 1;
      } else if (repeatsLeft > 0) {
        // Wrap to the end and keep playing backwards.
        repeatsLeft -= 1;
        position %= duration;
        if (position <= 0) position += duration;
      } else {
        // Out of repeats: park on the first frame and stop.
        position = 0;
        index = 0;
        playing = false;
        stopLoop();
        notify();
        return;
      }
    }
    const next = indexForTime(position);
    if (next !== index) {
      index = next;
      notify(); // once per frame advance, not per tick
    }
    rafHandle = clock.schedule(tick);
  };

  const stopLoop = (): void => {
    if (rafHandle !== null) {
      clock.cancel(rafHandle);
      rafHandle = null;
    }
  };

  const play = (): void => {
    if (playing || frameCount === 0) return;
    // Ping-pong never parks, so sitting on an end only means the user paused
    // or seeked there: turn towards the frames that are left, as the tick
    // would on reaching that end. Otherwise restart from the far edge if
    // parked on the end we'd be moving away from (nothing left to play in the
    // current direction).
    if (pingpong) {
      if (index >= frameCount - 1) dir = -1;
      else if (index <= 0) dir = 1;
    } else if (dir > 0 && index >= frameCount - 1) {
      position = 0;
      index = 0;
      repeatsLeft = repeat;
    } else if (dir < 0 && index <= 0) {
      position = duration;
      index = frameCount - 1;
      repeatsLeft = repeat;
    }
    playing = true;
    lastTick = clock.now();
    notify();
    rafHandle = clock.schedule(tick);
  };

  const pause = (): void => {
    if (!playing) return;
    playing = false;
    stopLoop();
    notify();
  };

  const toggle = (): void => {
    if (playing) pause();
    else play();
  };

  const step = (delta: 1 | -1): void => {
    if (frameCount === 0) return;
    if (playing) pause(); // stepping is a paused, exact operation
    const target = Math.min(Math.max(index + delta, 0), frameCount - 1);
    if (target === index) return;
    index = target;
    position = frameStart(index);
    notify();
  };

  const seekToIndex = (i: number): void => {
    if (frameCount === 0) return;
    const target = Math.min(Math.max(Math.trunc(i), 0), frameCount - 1);
    index = target;
    position = frameStart(target);
    // Keep the loop coherent if it's running: it reads `position` next tick.
    lastTick = clock.now();
    notify();
  };

  // The declared count. Setting it refills the live budget: it arrives before
  // playback starts, and re-declaring mid-play means starting the count over.
  const setRepeat = (count: number): void => {
    const next = Number.isNaN(count) ? 0 : Math.max(count, 0);
    if (repeat === next && repeatsLeft === next) return;
    repeat = next;
    repeatsLeft = next;
    notify();
  };

  // The user's override, as the Loop toggle in the settings menu: on means
  // forever regardless of what the image declared, off means play once. The
  // unchanged-guard is what keeps a finite declared count intact — the toggle
  // is seeded from `loop`, so applySettings re-asserting `true` on every
  // unrelated settings change must not overwrite a "play 3 times" with forever.
  const setLoop = (enabled: boolean): void => {
    if (enabled === (repeat !== 0)) return;
    setRepeat(enabled ? Infinity : 0);
  };

  // Rate must be positive; ignore non-positive/NaN so the loop can't stall or
  // run backwards. The change takes effect on the next tick (no clock jump).
  const setSpeed = (rate: number): void => {
    if (!(rate > 0) || speed === rate) return;
    speed = rate;
    notify();
  };

  // Reverse and ping-pong both steer `dir`. The unchanged-guard means each acts
  // only on a real transition, so applySettings calling both every change is
  // order-insensitive. Ping-pong always begins forward.
  const setReverse = (enabled: boolean): void => {
    if (reverse === enabled) return;
    reverse = enabled;
    if (!pingpong) dir = reverse ? -1 : 1;
    notify();
  };

  const setPingPong = (enabled: boolean): void => {
    if (pingpong === enabled) return;
    pingpong = enabled;
    dir = pingpong ? 1 : reverse ? -1 : 1;
    notify();
  };

  const seekToTime = (t: number): void => {
    if (frameCount === 0) return;
    position = Math.min(Math.max(t, 0), duration);
    index = indexForTime(position);
    lastTick = clock.now();
    notify();
  };

  const subscribe = (fn: (s: EngineState) => void): (() => void) => {
    subscribers.add(fn);
    return () => {
      subscribers.delete(fn);
    };
  };

  return {
    get state() {
      return snapshot();
    },
    play,
    pause,
    toggle,
    step,
    seekToTime,
    seekToIndex,
    setLoop,
    setRepeat,
    setSpeed,
    setReverse,
    setPingPong,
    subscribe,
  };
}
