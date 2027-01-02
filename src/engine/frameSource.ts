// Frame pixels, addressed by index — the memory-bounded replacement for "one
// full-canvas ImageBitmap per frame".
//
// The old contract kept every frame pre-composited, so seek was O(1) but memory
// was `frames × width × height × 4` bytes: a 500-frame 800×600 GIF pinned ~1 GB.
// This module keeps a full-canvas bitmap only for KEYFRAME_INTERVAL-th frames
// and, for the frames between, only what the decoder already had — the source
// patch (a palette-indexed rectangle for GIF, a compressed sub-image blob for
// WebP/APNG), its rect, and the disposal method. Any frame is then produced by
// restoring the nearest keyframe and replaying at most `KEYFRAME_INTERVAL - 1`
// patch draws.
//
// The other half of the design is that the decoders no longer composite at all:
// they parse their container into a format-agnostic `FrameStep[]` and hand it
// here. GIF/WebP/APNG disposal is the same state machine with different names
// for the same three operations, so it now lives in exactly one place, and the
// "all-bitmap" behaviour is just this same code with `keyframeInterval: 1`
// (which is how the pixel-equivalence test pins the two paths together).
//
// Cost of the trade: sequential playback costs one patch draw per displayed
// frame, instead of zero; the overlay then draws straight from the work canvas.
// Seeks cost up to `KEYFRAME_INTERVAL` patch draws. A small LRU keeps frames
// reached by a seek or going backwards, so going over the same neighbourhood
// again stays cheap. Going backwards would replay the same steps again for each
// frame, so the frames a replay passes are kept in that LRU too: with room for
// half an interval, an interval takes two replays instead of one per frame.
//
// The module is split along the seam between those two costs. `buildFrameSource`
// is the one-off compositing pass — the expensive, blocking part — and returns
// plain transferable data; `hydrateFrameSource` is the playback half that
// replays from it. `createFrameSource` is the two back to back for callers that
// don't care, while the worker decode path runs the build off the main thread
// and hydrates the result on it (see src/content/decodeInWorker.ts).

import { createCachedSource } from "./cachedSource";
import { decodeGifImage, type GifImage } from "./gif";
import { copyCanvas, isXray, openPrivateWindow, type PrivateWindow } from "./pageRealm";
import { bitmapBytes, playbackOverheadBytes, throwIfAborted } from "./types";

/**
 * Frames between keyframes. 16 is the knee of the curve: memory drops ~16× for
 * the frames' bitmaps while a worst-case seek replays only 15 patch draws
 * (sub-millisecond for a typical patch).
 */
export const KEYFRAME_INTERVAL = 16;

/** How to treat this frame's rect once the frame has been shown. */
export const DISPOSE_NONE = 0;
/** Clear the rect (GIF restore-to-background, WebP dispose, APNG BACKGROUND). */
export const DISPOSE_BACKGROUND = 1;
/** Revert the canvas to its state before this frame was drawn. */
export const DISPOSE_PREVIOUS = 2;
export type Dispose = typeof DISPOSE_NONE | typeof DISPOSE_BACKGROUND | typeof DISPOSE_PREVIOUS;

/**
 * A frame's pixels as the container stored them — the compact representation we
 * retain instead of a composited bitmap.
 *
 * - `indexed`: GIF. One byte per pixel into a 256-entry RGBA palette, which
 *   is a quarter of an RGBA patch and exactly what the LZW decode already
 *   produced.
 * - `lzw`: a GIF whose indexed pixels wouldn't fit in memory. The frame stays
 *   compressed in the file, which every step shares, and is decoded again each
 *   time it is drawn: several times slower to draw, for a fraction of the bytes.
 * - `blob`: WebP/APNG. The frame's own compressed sub-image, rewrapped as a
 *   standalone file the browser can decode natively — typically two orders of
 *   magnitude smaller than its pixels.
 */
export type FramePatch =
  | {
      kind: "indexed";
      pixels: Uint8Array;
      /**
       * One RGBA pixel per index, packed in the platform's byte order so it
       * can be stored straight into an `ImageData` through a `Uint32Array`
       * view; `pixels[i]` indexes it. The transparent index (if any) is 0,
       * fully transparent. Covers every index a byte can hold, so an
       * out-of-table index reads opaque black rather than off the end (see
       * decode.ts's PALETTE_ENTRIES).
       */
      palette: Uint32Array;
    }
  | {
      kind: "lzw";
      /** The whole GIF file; the same array in every step. */
      file: Uint8Array;
      /** Where in `file` the frame's data is, and its shape. */
      image: GifImage;
      /** As for `indexed`. */
      palette: Uint32Array;
    }
  | { kind: "blob"; blob: Blob };

/** One frame's contribution to the canvas — everything needed to replay it. */
export interface FrameStep {
  /** Pixels for the rect below; null for a frame that draws nothing. */
  patch: FramePatch | null;
  x: number;
  y: number;
  width: number;
  height: number;
  /**
   * Clear the rect before drawing, so the patch's transparent pixels *replace*
   * what was underneath instead of blending over it (WebP "overwrite" blending,
   * APNG `BLEND_OP_SOURCE`). GIF always blends.
   */
  clear: boolean;
  /** Applied after this frame has been shown, before the next is drawn. */
  dispose: Dispose;
}

/**
 * Bytes a step's retained patch costs. An `lzw` patch's file is left out: all the
 * steps share it, so adding it up per step would count it once per frame.
 */
export function patchBytes(step: FrameStep): number {
  const p = step.patch;
  if (!p) return 0;
  if (p.kind === "blob") return p.blob.size;
  return p.palette.byteLength + (p.kind === "indexed" ? p.pixels.byteLength : 0);
}

/** Number of full-canvas bitmaps a `frameCount`-frame source will retain. */
export const keyframeCount = (frameCount: number, interval = KEYFRAME_INTERVAL): number =>
  Math.max(1, Math.ceil(frameCount / interval));

/** What the memory estimate needs of a step, which a container gives before any decoding. */
export type StepShape = Pick<FrameStep, "width" | "height" | "dispose">;

/**
 * Bytes the DISPOSE_PREVIOUS snapshots of `steps` cost, each the size of its
 * frame's rect. A keyframe keeps its snapshot for the player's lifetime; any
 * other frame's is taken as it is drawn and dropped by the next one that
 * reverts, so only one of those — at most the largest — is held at a time.
 */
export function restoreBytes(steps: readonly StepShape[], interval = KEYFRAME_INTERVAL): number {
  let kept = 0;
  let transient = 0;
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]!;
    if (step.dispose !== DISPOSE_PREVIOUS) continue;
    const bytes = bitmapBytes(step.width, step.height);
    if (i % interval === 0) kept += bytes;
    else transient = Math.max(transient, bytes);
  }
  return kept + transient;
}

/**
 * Bytes a player of `steps` on a `width`×`height` canvas holds besides the
 * patches themselves: the keyframe bitmaps, the DISPOSE_PREVIOUS snapshots and
 * the playback cache and canvases. A decoder adds its patches' bytes and checks
 * the sum against the decode budget.
 */
export const nonPatchBytes = (width: number, height: number, steps: readonly StepShape[]): number =>
  bitmapBytes(width, height) * keyframeCount(steps.length) +
  restoreBytes(steps) +
  playbackOverheadBytes(width, height);

/**
 * Pixels for an animation, addressed by frame index. The overlay asks for the
 * current frame rather than holding the frames itself, so how those pixels are
 * stored (keyframes + patches, or a live decoder) is the source's business.
 *
 * Frames are lent, never handed out: `withBitmap` calls `borrow` with the frame's
 * bitmap and the bitmap is guaranteed open for that call only. `borrow` must be
 * synchronous — draw from the bitmap, don't keep it past the call, don't close
 * it, and don't close the source from inside it. The source owns every bitmap
 * and may evict one as soon as `borrow` returns; `close()` releases them all.
 */
export interface FrameSource {
  /** Full-canvas (native) pixel dimensions — what the overlay sizes itself to. */
  readonly width: number;
  readonly height: number;
  readonly frameCount: number;
  /**
   * Call `borrow` with frame `index` (clamped to the frame range) and return what
   * it returns. When the frame is already resident (a keyframe or a cache hit)
   * `borrow` runs before this returns and its result comes back directly;
   * otherwise the result is a promise that settles once the frame has been
   * produced and `borrow` has run, or rejects if it can't be (the source was
   * closed, the decode failed) without `borrow` being called.
   */
  withBitmap<R>(index: number, borrow: (bitmap: ImageBitmap) => R): R | Promise<R>;
  /**
   * `withBitmap` for a caller that only draws the frame: `paint` may be lent
   * the source's work canvas rather than a bitmap of it, which spares a
   * full-canvas copy and an allocation on every frame of normal playback. The
   * same lending rules apply, and matter more: the canvas shows another frame
   * as soon as the source renders one, so draw from it inside `paint` and keep
   * nothing.
   */
  withImage<R>(index: number, paint: (image: ImageBitmap | OffscreenCanvas) => R): R | Promise<R>;
  /**
   * Whether `withBitmap` and `withImage` would answer for frame `index` (clamped
   * the same way) before they return. Only a look: it doesn't count as a request.
   * It lets a caller that is already waiting for one frame show another that
   * costs nothing, without queueing work when there is work to do.
   */
  isResident(index: number): boolean;
  /**
   * Surrender everything this source holds, leaving it closed and unusable.
   * How the finished frames cross a thread boundary: the worker decode path
   * builds a source, detaches it, and posts the data (see
   * src/content/decodeInWorker.ts). Sources whose pixels can't be moved — a
   * live AVIF decoder, `createBitmapSource` — leave it undefined, which is the
   * signal to decode on this thread instead.
   */
  detach?(): FrameSourceData;
  /** Release every bitmap (and any decoder) this source holds. */
  close(): void;
}

/** Pixels `expandThroughXray` hands over at a time: 256 KB of them. */
const XRAY_CHUNK_PIXELS = 1 << 16;

/**
 * Expand palette indices into canvas pixels that belong to another realm, as they
 * do in a Firefox content script. There every element read or written through the
 * wrapper is a call into the other realm, a few hundred times slower than an array
 * access: a third of a second for one megapixel. So the work is done in arrays of
 * our own, and only whole chunks cross over.
 *
 * `indices` and `palette` may be the page's too, as what a worker posts is. A call
 * such as `set` may read from the page's realm but not write our memory into it,
 * which is what `cloneInto` is for. Neither may be asked for a `subarray`, which
 * would call the page's constructor with the pixels (see ./pageRealm).
 */
function expandThroughXray(indices: Uint8Array, palette: Uint32Array, out: Uint32Array): void {
  const colours = new Uint32Array(palette);
  const from = new Uint8Array(XRAY_CHUNK_PIXELS);
  const to = new Uint32Array(XRAY_CHUNK_PIXELS);
  const { length } = out;
  for (let at = 0; at < length; at += XRAY_CHUNK_PIXELS) {
    const count = Math.min(XRAY_CHUNK_PIXELS, length - at);
    from.set(new Uint8Array(indices.buffer, indices.byteOffset + at, count));
    for (let i = 0; i < count; i++) to[i] = colours[from[i]!]!;
    out.set(cloneInto(count < to.length ? to.slice(0, count) : to, window), at);
  }
}

export interface FrameSourceOptions {
  width: number;
  height: number;
  steps: FrameStep[];
  keyframeInterval?: number;
  signal?: AbortSignal;
}

/**
 * Everything needed to reproduce any frame, as plain data: the composited
 * keyframes plus the steps to replay from them.
 *
 * This is the build pass's output and the playback half's input, which also
 * makes it the unit that crosses a thread boundary. Every field is
 * structured-cloneable and the expensive ones are transferable (see
 * `frameSourceTransferables`), so a worker can run the build pass and hand the
 * result to the page's main thread (see src/content/decodeInWorker.ts).
 */
export interface FrameSourceData {
  width: number;
  height: number;
  steps: FrameStep[];
  keyframeInterval: number;
  /** Retained frames, ascending by index — every `keyframeInterval`-th frame. */
  keyframes: Keyframe[];
}

/**
 * A DISPOSE_PREVIOUS snapshot as plain data. An `ImageData` can only be copied
 * between threads, but the buffer under `pixels` can be transferred, so the
 * snapshot travels in this form and the playback half turns it back into an
 * `ImageData` (see `hydrateFrameSource`).
 */
export interface RestoreSnapshot {
  width: number;
  height: number;
  /** RGBA, `width`×`height`, as `getImageData` returned it. */
  pixels: Uint8ClampedArray;
}

/** A retained, fully composited frame plus what its own disposal needs. */
export interface Keyframe {
  index: number;
  bitmap: ImageBitmap;
  /**
   * Canvas state this keyframe's DISPOSE_PREVIOUS reverts to: just the pixels
   * under the keyframe's own rect, which is all it can change. Only a keyframe
   * needs it stored: mid-run the replay produces its own snapshots, but a
   * replay *starting* just after this frame would otherwise have no way to
   * undo it.
   */
  restore: RestoreSnapshot | null;
}

/**
 * The parts of `data` whose backing memory should MOVE rather than be copied
 * when it's posted between threads: the keyframe bitmaps and the indexed
 * patches' pixel buffers (or the file that compressed ones are decoded from),
 * which together are the hundreds of MB a long animation holds.
 *
 * The DISPOSE_PREVIOUS keyframes' snapshots move too, as plain pixel buffers,
 * so both threads don't hold a copy of each while the message is in flight.
 *
 * De-duplicated because frames of a GIF that share a colour table share one
 * palette array, and compressed ones all share the file, and naming the same
 * buffer twice in a transfer list is a DataCloneError.
 */
export function frameSourceTransferables(data: FrameSourceData): Transferable[] {
  const transfer = new Set<Transferable>();
  for (const kf of data.keyframes) {
    transfer.add(kf.bitmap);
    if (kf.restore) transfer.add(kf.restore.pixels.buffer as ArrayBuffer);
  }
  for (const step of data.steps) {
    const patch = step.patch;
    if (patch && patch.kind !== "blob") {
      transfer.add((patch.kind === "indexed" ? patch.pixels : patch.file).buffer as ArrayBuffer);
      transfer.add(patch.palette.buffer as ArrayBuffer);
    }
  }
  return [...transfer];
}

/** Free the bitmaps in `data` — for a build whose result is being discarded. */
export function closeFrameSourceData(data: FrameSourceData): void {
  for (const kf of data.keyframes) kf.bitmap.close();
  data.keyframes.length = 0;
}

/**
 * The disposal state machine over one work canvas: draw frame `i`, dispose
 * frame `i`, plus the cursor saying which frame the canvas currently shows.
 *
 * Both halves of the module run the same machine — the build pass forwards from
 * a clean canvas, the playback replay forwards from a keyframe — so it lives
 * here once and each half owns its own instance.
 */
interface Compositor {
  readonly canvas: OffscreenCanvas;
  readonly ctx: OffscreenCanvasRenderingContext2D;
  /**
   * Frame the work canvas currently shows. -1 means "unknown" — before a build
   * starts, and after a failed replay — and always forces a keyframe rewind.
   */
  cursor: number;
  /**
   * What the current frame's DISPOSE_PREVIOUS would restore: the canvas under
   * that frame's rect, from just before the frame was drawn.
   */
  restoreSnapshot: ImageData | null;
  /** Blank the canvas and forget where we are. */
  seed(): void;
  /** Draw frame `i`; frame `i-1`'s disposal must already have been applied. */
  drawStep(i: number): Promise<void>;
  /** Apply frame `i`'s disposal, readying the canvas for frame `i+1`. */
  applyDispose(i: number): void;
  /** Let go of what decoding needed. */
  close(): void;
}

function createCompositor(width: number, height: number, steps: readonly FrameStep[]): Compositor {
  const canvas = new OffscreenCanvas(width, height);
  // `willReadFrequently` keeps the canvas in CPU memory, which makes reading it
  // back cheap but turns every draw onto it — each patch, each frame — into
  // software rendering in Chromium. Only a DISPOSE_PREVIOUS snapshot reads
  // pixels back, so an animation without one gets the default canvas.
  const readsBack = steps.some((step) => step.dispose === DISPOSE_PREVIOUS);
  const ctx = canvas.getContext("2d", { willReadFrequently: readsBack });
  if (!ctx) throw new Error("frameSource: failed to acquire 2D context");

  // Staging canvas for indexed patches: putImageData writes raw RGBA (clobbering
  // alpha), so the patch is staged at its own size and then drawImage'd, which
  // composites source-over and honours transparency.
  let stage: OffscreenCanvas | null = null;
  let stageCtx: OffscreenCanvasRenderingContext2D | null = null;
  // The staged patch's pixels, kept for the next patch of the same size — the
  // common case, as many GIFs patch the whole canvas every frame — so it isn't
  // reallocated per frame. `stagePixels` is a 32-bit view of the same buffer.
  let stageImage: ImageData | null = null;
  let stagePixels: Uint32Array | null = null;

  // What `lzw` patches are decoded into, kept for the next one and only replaced
  // by a larger one, so playing doesn't leave a frame's worth of garbage each time.
  let decoded: Uint8Array<ArrayBuffer> | null = null;

  /** Decompress an `lzw` patch. The pixels are good until the next call. */
  const decodeLzw = (patch: Extract<FramePatch, { kind: "lzw" }>): Uint8Array => {
    const { file, image } = patch;
    const pixelCount = image.width * image.height;
    if (!decoded || decoded.length < pixelCount) decoded = new Uint8Array(pixelCount);
    return decodeGifImage(file, image, decoded);
  };

  /** Paint a GIF patch through the staging canvas, decompressing it if need be. */
  const drawIndexed = (step: FrameStep, patch: Exclude<FramePatch, { kind: "blob" }>): void => {
    const { width: w, height: h } = step;
    if (w === 0 || h === 0) return; // nothing to stage
    if (!stage || !stageCtx) {
      stage = new OffscreenCanvas(w, h);
      stageCtx = stage.getContext("2d");
      if (!stageCtx) throw new Error("frameSource: failed to acquire patch 2D context");
    } else if (stage.width !== w || stage.height !== h) {
      // Only resize on a change: assigning a dimension reallocates the canvas,
      // and putImageData below replaces every pixel of it regardless.
      stage.width = w;
      stage.height = h;
    }
    if (!stageImage || !stagePixels || stageImage.width !== w || stageImage.height !== h) {
      stageImage = stageCtx.createImageData(w, h);
      // A 32-bit view of the canvas buffer, so expanding a pixel is one store.
      const { data } = stageImage;
      stagePixels = new Uint32Array(data.buffer, data.byteOffset, data.length >> 2);
    }
    // The palette is already packed in the order this view reads it in, and its
    // transparent entry is 0, so every pixel of the patch is written,
    // transparent ones included — nothing of the previous patch survives, and
    // the reused buffer needs no clearing first.
    const out = stagePixels;
    const { palette } = patch;
    const pixels = patch.kind === "indexed" ? patch.pixels : decodeLzw(patch);
    if (isXray(stageImage.data)) expandThroughXray(pixels, palette, out);
    else for (let i = 0; i < out.length; i++) out[i] = palette[pixels[i]!]!;
    stageCtx.putImageData(stageImage, 0, 0);
    ctx.drawImage(stage, step.x, step.y);
  };

  // Where `blob` patches are decoded, from the first one on.
  let decoding: PrivateWindow | null = null;
  let closed = false;

  /** `createImageBitmap`, out of the page's sight. */
  const decodePrivately = async (blob: Blob): Promise<ImageBitmap> => {
    if (!decoding || decoding.gone) {
      const opened = await openPrivateWindow();
      if (closed) {
        opened.close();
        throw new Error("frameSource: closed");
      }
      decoding = opened;
    }
    return decoding.view.createImageBitmap(blob);
  };

  /** Steps whose patch failed to decode, so each is only reported once. */
  const undecodable = new Set<number>();

  /**
   * Decode a blob patch, or return null if the browser can't. A corrupt frame
   * (say, the last one of a file that was cut short) then draws nothing and
   * the frames around it still play, which is what browsers do with one,
   * instead of losing the whole animation to it.
   */
  const decodeBlob = async (i: number, blob: Blob): Promise<ImageBitmap | null> => {
    try {
      return await decodePrivately(blob);
    } catch (err) {
      if (!undecodable.has(i)) {
        undecodable.add(i);
        console.warn(`[jiffy] frame ${i} couldn't be decoded; drawing nothing for it`, err);
      }
      return null;
    }
  };

  const compositor: Compositor = {
    canvas,
    ctx,
    cursor: -1,
    restoreSnapshot: null,

    seed(): void {
      ctx.clearRect(0, 0, width, height);
      compositor.cursor = -1;
      compositor.restoreSnapshot = null;
    },

    async drawStep(i: number): Promise<void> {
      const step = steps[i]!;
      // Snapshot BEFORE this frame's pixels land, so its disposal can undo it.
      // Only the frame's own rect changes between here and that disposal, so
      // that is all that needs keeping — often a small fraction of the canvas.
      // An empty rect changes nothing (and getImageData refuses one).
      if (step.dispose === DISPOSE_PREVIOUS) {
        compositor.restoreSnapshot =
          step.width > 0 && step.height > 0
            ? ctx.getImageData(step.x, step.y, step.width, step.height)
            : null;
      }
      if (step.clear) ctx.clearRect(step.x, step.y, step.width, step.height);
      const patch = step.patch;
      if (patch) {
        if (patch.kind === "blob") {
          const bitmap = await decodeBlob(i, patch.blob);
          if (bitmap) {
            ctx.drawImage(bitmap, step.x, step.y);
            bitmap.close();
          }
        } else {
          drawIndexed(step, patch);
        }
      }
      compositor.cursor = i;
    },

    applyDispose(i: number): void {
      const step = steps[i]!;
      if (step.dispose === DISPOSE_BACKGROUND) {
        ctx.clearRect(step.x, step.y, step.width, step.height);
      } else if (step.dispose === DISPOSE_PREVIOUS && compositor.restoreSnapshot) {
        ctx.putImageData(compositor.restoreSnapshot, step.x, step.y);
      }
    },

    close(): void {
      closed = true;
      decoding?.close();
      decoding = null;
    },
  };

  return compositor;
}

/** A snapshot as plain data, sharing its pixels rather than copying them. */
const toRestore = (image: ImageData | null): RestoreSnapshot | null =>
  image && { width: image.width, height: image.height, pixels: image.data };

/**
 * A snapshot back as an `ImageData` drawn with `ctx`, which `putImageData`
 * needs. Created by the canvas, as in a Firefox content script `putImageData`
 * only takes pixels of the canvas's realm.
 */
function toImageData(ctx: OffscreenCanvasRenderingContext2D, restore: RestoreSnapshot): ImageData {
  const image = ctx.createImageData(restore.width, restore.height);
  const { pixels } = restore;
  // `set` may not be given an array of another realm than its own.
  image.data.set(isXray(image.data) ? cloneInto(new Uint8ClampedArray(pixels), window) : pixels);
  return image;
}

/**
 * Composite `steps` once from a clean canvas, keeping every
 * `keyframeInterval`-th result. This is the expensive half — the palette
 * expansion or per-frame blob decode for every frame in the animation — and the
 * only part of the pipeline worth moving off the main thread.
 *
 * It's also the only place the disposal state machine runs forwards from
 * nothing, so it doubles as the definition of "correct": with
 * `keyframeInterval: 1` every frame is a keyframe and the result is the old
 * all-bitmap behaviour, byte for byte.
 */
export async function buildFrameSource(opts: FrameSourceOptions): Promise<FrameSourceData> {
  const { width, height, steps, keyframeInterval = KEYFRAME_INTERVAL, signal } = opts;

  const compositor = createCompositor(width, height, steps);
  const keyframes: Keyframe[] = [];
  compositor.seed();
  try {
    for (let i = 0; i < steps.length; i++) {
      throwIfAborted(signal);
      if (i > 0) compositor.applyDispose(i - 1);
      await compositor.drawStep(i);
      if (i % keyframeInterval === 0) {
        keyframes.push({
          index: i,
          bitmap: await copyCanvas(compositor.canvas),
          restore:
            steps[i]!.dispose === DISPOSE_PREVIOUS ? toRestore(compositor.restoreSnapshot) : null,
        });
      }
    }
  } catch (err) {
    // Cancelled or failed mid-build: the caller never sees the data, so free the
    // keyframes here rather than leaking them.
    for (const kf of keyframes) kf.bitmap.close();
    throw err;
  } finally {
    compositor.close();
  }
  return { width, height, steps, keyframeInterval, keyframes };
}

/**
 * The playback half: a source that reproduces any frame from `data`'s keyframes
 * plus its steps. Synchronous, because all the compositing already happened in
 * the build pass — which is what lets that pass run in a worker while playback
 * stays here on the thread that draws.
 *
 * Takes ownership of the keyframe bitmaps; `close()` frees them.
 */
export function hydrateFrameSource(data: FrameSourceData): FrameSource {
  const { width, height, steps, keyframeInterval } = data;
  const compositor = createCompositor(width, height, steps);
  const { ctx } = compositor;

  const keyframes = new Map<number, Keyframe>();
  /** Each reverting keyframe's snapshot, ready for `putImageData`. */
  const restores = new Map<number, ImageData>();
  for (const kf of data.keyframes) {
    if (kf.restore) {
      const image = toImageData(ctx, kf.restore);
      restores.set(kf.index, image);
      // Keep the keyframe pointing at the ImageData's own pixels, so the
      // snapshot is held once and `detach` still hands it over as plain data.
      keyframes.set(kf.index, { ...kf, restore: toRestore(image) });
    } else {
      keyframes.set(kf.index, kf);
    }
  }

  /** Put the work canvas back to the state right after keyframe `key` was drawn. */
  const restoreKeyframe = (key: number): void => {
    const kf = keyframes.get(key)!;
    ctx.clearRect(0, 0, width, height);
    ctx.drawImage(kf.bitmap, 0, 0);
    compositor.cursor = key;
    compositor.restoreSnapshot = restores.get(key) ?? null;
  };

  /**
   * Bring the work canvas to frame `i`, replaying as few steps as possible.
   * `passed` gets to copy each frame drawn on the way.
   */
  const advanceTo = async (i: number, passed?: (j: number) => Promise<void>): Promise<void> => {
    const key = Math.floor(i / keyframeInterval) * keyframeInterval;
    // Playing forwards, the canvas is already on frame i-1 — just step it once.
    // Anything else (a seek, reverse) rewinds to the nearest keyframe first.
    // A cursor of -1 is "unknown", which is always before a keyframe, so it
    // forces the rewind.
    if (compositor.cursor > i || compositor.cursor < key) restoreKeyframe(key);
    try {
      for (let j = compositor.cursor + 1; j <= i; j++) {
        compositor.applyDispose(j - 1);
        await compositor.drawStep(j);
        if (passed && j < i) await passed(j);
      }
    } catch (err) {
      // A half-drawn frame leaves the canvas in a state no cursor describes.
      // Forget where we are so the next request starts from a keyframe again.
      compositor.cursor = -1;
      throw err;
    }
  };

  const base = createCachedSource({
    width,
    height,
    frameCount: steps.length,
    canvas: compositor.canvas,
    produce: advanceTo,
    resident: (i) => keyframes.get(i)?.bitmap,
    onClose: () => {
      for (const kf of keyframes.values()) kf.bitmap.close();
      keyframes.clear();
      restores.clear();
      compositor.close();
    },
    closedMessage: "frameSource: closed",
    // Coming back to a frame skipped within an interval costs one replay at most,
    // less than copying every frame that playback does show.
    forwardReach: keyframeInterval,
  });

  return {
    ...base,
    detach(): FrameSourceData {
      // The keyframes are about to belong to someone else (another thread), so
      // stop being a source: refuse further renders and drop everything that
      // isn't being handed over. The replay cache is discarded rather than
      // moved — it's reproducible from the keyframes.
      const detached = [...keyframes.values()];
      keyframes.clear();
      base.close();
      return { width, height, steps, keyframeInterval, keyframes: detached };
    },
  };
}

/**
 * Composite `steps` and return a source that can reproduce any frame — the
 * build pass and the playback half back to back, on this thread. The
 * single-threaded path every decoder takes; the worker path splits the two (see
 * `buildFrameSource` / `hydrateFrameSource`).
 */
export async function createFrameSource(opts: FrameSourceOptions): Promise<FrameSource> {
  return hydrateFrameSource(await buildFrameSource(opts));
}

/**
 * A source over frames that are already bitmaps and can't be recomposited from
 * patches. Kept for decoders that hand us finished pixels; it has the old
 * memory profile, so only use it when nothing smaller will do.
 */
export function createBitmapSource(
  width: number,
  height: number,
  bitmaps: ImageBitmap[],
): FrameSource {
  const at = (index: number): ImageBitmap =>
    bitmaps[Math.min(Math.max(Math.trunc(index), 0), bitmaps.length - 1)]!;
  return {
    width,
    height,
    frameCount: bitmaps.length,
    withBitmap: <R>(index: number, borrow: (bitmap: ImageBitmap) => R): R => borrow(at(index)),
    // Every frame is already a bitmap, so there's no cheaper thing to lend.
    withImage: <R>(index: number, paint: (image: ImageBitmap | OffscreenCanvas) => R): R =>
      paint(at(index)),
    isResident: () => true,
    close(): void {
      for (const bitmap of bitmaps) bitmap.close();
      bitmaps.length = 0;
    },
  };
}
