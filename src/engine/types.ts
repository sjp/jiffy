// Shared engine types — the central engine↔UI contract.

import type { FrameSource } from "./frameSource";

/**
 * The delay, in ms, a browser actually shows a frame that declares a very short
 * one. Both engines apply the same historic GIF workaround to every animated
 * format: Gecko in `FrameTimeout::FromRawMilliseconds`, Blink in
 * `BitmapImage::FrameDurationAtIndex` ("we follow Firefox's behavior and use a
 * duration of 100 ms for any frames that specify a duration of <= 10 ms").
 */
export const SHORT_DELAY_MS = 100;

/** Declared delays at or below this (ms) are shown for SHORT_DELAY_MS instead. */
export const SHORT_DELAY_THRESHOLD_MS = 10;

/**
 * A declared frame delay as the browser would play it. Every decoder runs its
 * per-frame delay through this, so the overlay keeps time with the `<img>` it
 * replaced instead of racing ahead of it.
 *
 * Delays are also frequently *absent*: a GIF image block need not carry a
 * Graphic Control Extension, and WebCodecs reports no duration for some AVIFs.
 * A missing or nonsensical delay is treated as a declared zero — the same
 * SHORT_DELAY_MS the browser uses — rather than propagating `NaN` into the
 * timeline, which would leave the player mounted but unusable.
 */
export const normalizeDelay = (ms: number | undefined): number =>
  ms !== undefined && Number.isFinite(ms) && ms > SHORT_DELAY_THRESHOLD_MS ? ms : SHORT_DELAY_MS;

// The decode memory budget.
//
// Frames are not one full-canvas RGBA bitmap each (see ./frameSource): only
// every KEYFRAME_INTERVAL-th frame keeps a bitmap, and the frames between keep
// their much smaller source patch. So the budget is expressed in bytes and each
// decoder works out its own peak — keyframe bitmaps (4 bytes/px) plus retained
// patches, or whatever transient the decode itself needs, whichever is larger —
// rather than everyone assuming 4 bytes per canvas pixel per frame.
//
// The ceiling has to be a number the machine can actually hold, because going
// over it doesn't degrade: the tab dies, taking the page with it. We are a guest
// in someone else's document, so one image gets a slice of the machine's memory,
// not most of it.

/**
 * Share of the machine's RAM a single decode may hold. The page has its own
 * memory to spend and the other tabs are competing for the rest, so a sixth or
 * so is about as far as one image can reasonably reach.
 */
const DEVICE_MEMORY_SHARE = 0.15;

/**
 * Ceiling used when the machine's RAM is unknown — only Chromium implements
 * `navigator.deviceMemory`. ~1.2 GB is 300 Mpx of RGBA: several times what a
 * real animation retains under the keyframe scheme (a 500-frame 800×600 GIF
 * holds ~300 MB even if every frame patches the whole canvas) while still being
 * survivable on the 4 GB machine that is the pessimistic end of "we can't
 * tell".
 */
export const DEFAULT_MAX_DECODE_BYTES = 1_200_000_000;

/**
 * Floor for the derived ceiling. `deviceMemory` bottoms out at 0.25 GiB, and a
 * share of that would refuse animations that would have played fine; below this
 * point it is better to attempt the decode and let the browser be the judge.
 */
export const MIN_MAX_DECODE_BYTES = 256_000_000;

/**
 * Derive the ceiling from the machine's RAM. `navigator.deviceMemory` reports
 * GiB, rounded down to a power of two and clamped by the spec to 0.25–8, so the
 * result spans MIN_MAX_DECODE_BYTES (≤ 2 GiB of RAM) to the static default
 * (8 GiB). Absent — Firefox, Safari — the static default stands.
 *
 * Separate from the value below so tests can exercise the mapping directly.
 */
export function computeMaxDecodeBytes(deviceMemoryGiB?: number): number {
  if (!deviceMemoryGiB || !Number.isFinite(deviceMemoryGiB)) return DEFAULT_MAX_DECODE_BYTES;
  const share = deviceMemoryGiB * 1024 ** 3 * DEVICE_MEMORY_SHARE;
  return Math.min(Math.max(share, MIN_MAX_DECODE_BYTES), DEFAULT_MAX_DECODE_BYTES);
}

/**
 * This machine's ceiling, resolved once at load: the amount of RAM doesn't
 * change and every decode consults it.
 */
export const MAX_DECODE_BYTES = computeMaxDecodeBytes(
  typeof navigator === "undefined" ? undefined : navigator.deviceMemory,
);

/**
 * Bytes as a rough human size, for the message a user sees when their image is
 * refused. Deliberately coarse (one decimal, powers of 1000): the input is an
 * estimate, so precision would be a lie.
 */
export function formatBytes(bytes: number): string {
  const mb = bytes / 1e6;
  return mb >= 1000 ? `${(mb / 1000).toFixed(1)} GB` : `${Math.round(mb)} MB`;
}

/**
 * Thrown when the bytes aren't an animated image we can control — none of the
 * format sniffers match (a static PNG/WebP/AVIF, a non-image error page, …). The
 * content script distinguishes this from genuine fetch/decode failures so it can
 * tell the user "Not an animated image" rather than a generic error.
 */
export class NotAnimatedError extends Error {
  constructor(message = "not an animated image") {
    super(message);
    this.name = "NotAnimatedError";
  }
}

/** Thrown when a decode's retained bytes would exceed MAX_DECODE_BYTES. */
export class DecodeBudgetError extends Error {
  /** What the decode would have held, when the caller measured it. */
  readonly bytes: number | undefined;

  constructor(bytes?: number, limit = MAX_DECODE_BYTES) {
    super(
      bytes === undefined
        ? "image too large to play"
        : `image too large to play (~${formatBytes(bytes)}, budget ~${formatBytes(limit)})`,
    );
    this.name = "DecodeBudgetError";
    this.bytes = bytes;
  }
}

/**
 * Thrown when the bytes are an animated image Jiffy recognises but this browser
 * has no way to decode: animated AVIF where WebCodecs `ImageDecoder` is absent.
 * Every browser version the manifests allow should have it (MDN's compatibility
 * data lists Firefox 133, desktop and Android, and Chrome 94), so this is for a
 * build that ships without it or has it turned off.
 *
 * Distinct from a decode that failed. Nothing is wrong with the image and
 * retrying won't help, so the user is told which format it is rather than being
 * shown the generic "Couldn't load this image" — which reads as a bug in Jiffy
 * for a file the browser itself is happy to animate in the page.
 */
export class UnsupportedFormatError extends Error {
  /** The format, named the way the user should see it ("Animated AVIF"). */
  readonly format: string;

  constructor(format: string, message = `${format} isn't supported in this browser`) {
    super(message);
    this.name = "UnsupportedFormatError";
    this.format = format;
  }
}

/** Bytes one full-canvas RGBA bitmap costs. */
export const bitmapBytes = (width: number, height: number): number => width * height * 4;

/**
 * Frames a source keeps resident once produced (see ./cachedSource). Small
 * enough that memory stays bounded on a long animation, big enough that
 * stepping back and forth over a few frames — the common scrubbing gesture —
 * doesn't produce them again.
 */
export const CACHE_SIZE = 8;

/**
 * Bytes a player holds for a `width`×`height` animation whatever its frames
 * are: the playback cache's CACHE_SIZE bitmaps, plus three full-size canvases —
 * the work canvas frames are produced on, the staging canvas a patch is
 * expanded through (as large as the canvas for a full-frame patch) and the
 * overlay canvas the player draws to. For a large canvas with few frames this
 * outweighs everything the frames themselves retain, so every format counts it.
 */
export const playbackOverheadBytes = (width: number, height: number): number =>
  bitmapBytes(width, height) * (CACHE_SIZE + 3);

/**
 * Reject a decode that would retain more than the budget allows, before any
 * compositing work happens. `bytes` is what the player will hold for the
 * animation: what the finished `FrameSource` keeps (keyframe bitmaps plus
 * retained patches, or a decoder's frame cache) and `playbackOverheadBytes` on
 * top. `limit` exists so tests can pin behaviour without depending on the host
 * machine's RAM.
 */
export function assertDecodeBudget(bytes: number, limit = MAX_DECODE_BYTES): void {
  if (bytes > limit) {
    throw new DecodeBudgetError(bytes, limit);
  }
}

/**
 * A frame's place on the timeline. Pixels live in the `FrameSource` — a frame
 * is addressed by index, and the overlay asks the source for its bitmap — so a
 * `Frame` is pure bookkeeping and costs nothing to hold.
 */
export interface Frame {
  /** Cumulative ms, end-of-frame convention (pick one and keep it). */
  time: number;
  /** Frame delay in ms, as `normalizeDelay` resolved it. */
  delay: number;
}

/**
 * Bail out of an in-progress decode when its `signal` has been aborted (the user
 * cancelled the load, or it was torn down). Called once per frame inside the
 * compositing loop. Throws a standard `AbortError` (matching the fetch
 * convention) which the pipeline treats as a silent cancel, not an error. The
 * caller is responsible for releasing whatever it has built so far.
 */
export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw new DOMException("decode aborted", "AbortError");
  }
}

/** Snapshot of engine state handed to UI subscribers. */
export interface EngineState {
  playing: boolean;
  index: number;
  frameCount: number;
  currentTime: number;
  duration: number;
  /**
   * Whether playback repeats at all — `repeat !== 0`. When false it parks on
   * the last frame at the end.
   */
  loop: boolean;
  /**
   * Repeats left to play after the current pass, as {@link DecodeResult.repeat}
   * counts them: 0 parks at the end, `Infinity` never stops.
   */
  repeat: number;
  /** Playback rate multiplier (1 = normal). Scales how fast the clock advances. */
  speed: number;
  /** Whether playback runs backwards. */
  reverse: boolean;
  /** Whether playback bounces forwards↔backwards forever (overrides loop/reverse). */
  pingpong: boolean;
}

/** Playback engine — owns frames, time and the rAF loop; DOM/UI-agnostic. */
export interface Engine {
  readonly state: EngineState;
  play(): void;
  pause(): void;
  toggle(): void;
  step(delta: 1 | -1): void;
  seekToTime(t: number): void;
  seekToIndex(i: number): void;
  /**
   * Enable/disable looping — the user's override of whatever the image
   * declared. On means forever (`repeat = Infinity`), off means once
   * (`repeat = 0`); see {@link Engine.setRepeat} for the declared count.
   */
  setLoop(enabled: boolean): void;
  /**
   * Set the declared repeat count: 0 plays once, N repeats N times after the
   * first play, `Infinity` loops forever. What the decoders read out of the
   * container; the Loop toggle overrides it.
   */
  setRepeat(count: number): void;
  /** Set the playback rate multiplier (1 = normal). Values must be > 0. */
  setSpeed(rate: number): void;
  /** Play backwards when enabled. */
  setReverse(enabled: boolean): void;
  /** Bounce forwards↔backwards forever when enabled. */
  setPingPong(enabled: boolean): void;
  /** Subscribe to state changes; returns an unsubscribe function. */
  subscribe(fn: (s: EngineState) => void): () => void;
}

/**
 * The container an animation was decoded from, spelled the way the user sees
 * it. Each decoder names its own, so the player can say what it is playing.
 */
export type ImageFormat = "GIF" | "APNG" | "WebP" | "AVIF";

/** Output of the decode + precompute step. */
export interface DecodeResult {
  /** Which decoder produced it. */
  format: ImageFormat;
  /** Timeline only — one entry per frame, in order. */
  frames: Frame[];
  /** Pixels, addressed by frame index. Owned by the caller; `close()` it. */
  source: FrameSource;
  duration: number;
  /**
   * How many times the image declares it repeats *after* its first play: 0
   * plays once, N repeats N times (N + 1 plays), `Infinity` loops forever.
   *
   * One number rather than a boolean because every container carries a count
   * and browsers honour it — a GIF that says "play 3 times" stops after three.
   * The containers spell it two different ways and each decoder converts:
   * GIF's `NETSCAPE2.0` count and WebCodecs' `repetitionCount` are already
   * repeats, while WebP's `ANIM` loop count and APNG's `num_plays` count whole
   * plays, so those are one more than the number here (0 meaning forever in
   * all four).
   */
  repeat: number;
}
