// GIF decode + format dispatch.
//
// Bytes in, frames out — zero playback/DOM awareness. Each raw GIF frame is a
// (possibly partial) patch governed by a disposal method. We do NOT composite
// here: the raw frames are translated into the format-agnostic `FrameStep[]`
// that ./frameSource understands, and it does the single compositing pass,
// keeping a full-canvas bitmap only every KEYFRAME_INTERVAL frames.
//
// The patch we retain is the palette-indexed LZW output rather than an RGBA
// expansion: one byte per pixel plus a ≤768-byte palette, a quarter of the RGBA
// cost, and it's what the LZW decode produces anyway. Expanding it back to RGBA
// happens per patch draw during playback (see frameSource's drawIndexed).

import { decodeApng, isAnimatedPng } from "./decodeApng";
import { decodeAvif, isAnimatedAvif } from "./decodeAvif";
import { decodeWebP, isAnimatedWebP } from "./decodeWebP";
import {
  createFrameSource,
  keyframeCount,
  DISPOSE_BACKGROUND,
  DISPOSE_NONE,
  DISPOSE_PREVIOUS,
  type Dispose,
  type FrameStep,
} from "./frameSource";
import { decodeGifImage, parseGif, type GifColorTable, type GifImage } from "./gif";
import {
  assertDecodeBudget,
  bitmapBytes,
  normalizeDelay,
  type DecodeResult,
  type Frame,
} from "./types";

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

/** True if the bytes start with a GIF signature ("GIF87a" / "GIF89a"). */
function isGif(bytes: ArrayBuffer): boolean {
  if (bytes.byteLength < 6) return false;
  const b = new Uint8Array(bytes, 0, 6);
  return (
    b[0] === 0x47 && // G
    b[1] === 0x49 && // I
    b[2] === 0x46 && // F
    b[3] === 0x38 && // 8
    (b[4] === 0x37 || b[4] === 0x39) && // 7 | 9
    b[5] === 0x61 // a
  );
}

const GIF_DISPOSAL_RESTORE_BACKGROUND = 2;
const GIF_DISPOSAL_RESTORE_PREVIOUS = 3;

// GIF disposal methods (the GCE "disposal method" field):
//   0 unspecified / 1 do-not-dispose → leave the canvas as-is
//   2 restore-to-background          → clear the frame's rect
//   3 restore-to-previous            → revert to the canvas before this frame
// A frame with no GCE declares nothing at all, which is method 0.
const toDispose = (disposalType: number | undefined): Dispose =>
  disposalType === GIF_DISPOSAL_RESTORE_BACKGROUND
    ? DISPOSE_BACKGROUND
    : disposalType === GIF_DISPOSAL_RESTORE_PREVIOUS
      ? DISPOSE_PREVIOUS
      : DISPOSE_NONE;

/**
 * Every index a GIF's one-byte pixels can name. A colour table is allowed to be
 * shorter, and a malformed file (or one whose local table is smaller than its
 * largest index) then points past the end of it. Padding the flattened palette
 * out to the full index space makes that pixel opaque black without a bounds
 * check inside the per-pixel expansion loop. The padding costs at most 768 bytes per table.
 */
const PALETTE_ENTRIES = 256;

/**
 * Copy a colour table out of the file into the packed triples the frame source
 * indexes. Frames of a GIF using the global colour table share one table, so the
 * copy is shared too — a per-frame copy would cost 768 bytes × frameCount for
 * nothing. An image with no table at all (neither local nor global) is black.
 */
function flattenPalette(
  bytes: Uint8Array,
  table: GifColorTable | undefined,
  cache: Map<number, Uint8Array>,
): Uint8Array {
  const key = table?.offset ?? -1;
  const hit = cache.get(key);
  if (hit) return hit;
  const entries = table?.entries ?? 0;
  const flat = new Uint8Array(Math.max(entries, PALETTE_ENTRIES) * 3);
  if (table) flat.set(bytes.subarray(table.offset, table.offset + entries * 3));
  cache.set(key, flat);
  return flat;
}

/** Decompress one GIF image into the frame source's replayable step. */
function toStep(bytes: Uint8Array, image: GifImage, palettes: Map<number, Uint8Array>): FrameStep {
  return {
    patch: {
      kind: "indexed",
      pixels: decodeGifImage(bytes, image),
      palette: flattenPalette(bytes, image.colorTable, palettes),
      transparentIndex: image.transparentIndex ?? -1,
    },
    x: image.left,
    y: image.top,
    width: image.width,
    height: image.height,
    clear: false, // GIF patches always blend over the canvas
    dispose: toDispose(image.disposal),
  };
}

/**
 * Peak bytes decoding a `width`×`height` GIF whose frames patch `patchAreas`
 * pixels each. Each frame's LZW output is written straight into the
 * `Uint8Array` that is kept for it, so the peak is just what is retained — one
 * indexed byte per patch pixel plus a keyframe bitmap every KEYFRAME_INTERVAL —
 * and the largest transient, the decoder's fixed ~12 KB of code tables, is too
 * small to cost.
 */
export function gifPeakBytes(width: number, height: number, patchAreas: readonly number[]): number {
  let patchPixels = 0;
  for (const area of patchAreas) patchPixels += area;
  return patchPixels + bitmapBytes(width, height) * keyframeCount(patchAreas.length);
}

/**
 * Decode GIF bytes into a frame timeline + a frame source, plus total duration.
 *
 * Time convention: `frames[i].time` is the cumulative ms at which frame `i`
 * **ends** (end-of-frame), so `duration` equals the final frame's `time`.
 * The array is monotonically increasing by construction.
 *
 * Uses `OffscreenCanvas` + `createImageBitmap`, so it runs headless (no page
 * DOM) and is unit-testable.
 */
export async function decode(bytes: ArrayBuffer, signal?: AbortSignal): Promise<DecodeResult> {
  if (isAnimatedWebP(bytes)) return decodeWebP(bytes, signal);
  if (isAnimatedPng(bytes)) return decodeApng(bytes, signal);
  if (isAnimatedAvif(bytes)) return decodeAvif(bytes, signal);
  // No animated sniffer matched and it isn't a GIF: a static image (or not an
  // image at all). Throw a typed error rather than letting the GIF parser fail opaquely
  // on non-GIF bytes, so the content script can surface "Not an animated image".
  if (!isGif(bytes)) throw new NotAnimatedError();
  const data = new Uint8Array(bytes);
  const gif = parseGif(data);
  const { width, height } = gif;

  // Budget check BEFORE decompressing. Every figure comes from the frames'
  // *patch* areas, which the image descriptors give for free. Costing every
  // frame at the full logical screen instead over-estimates by orders of
  // magnitude for the common GIF, which is small patches over a static
  // background, and refused images that fit.
  assertDecodeBudget(
    gifPeakBytes(
      width,
      height,
      gif.images.map((image) => image.width * image.height),
    ),
  );

  const palettes = new Map<number, Uint8Array>();
  const steps: FrameStep[] = [];
  const frames: Frame[] = [];
  let elapsed = 0;
  for (const image of gif.images) {
    steps.push(toStep(data, image, palettes));
    // `delay` is absent on frames with no Graphic Control Extension (every
    // GIF87a frame, and GIF89a frames needing neither transparency nor a
    // delay); normalizeDelay resolves that to the browser's 100 ms rather than
    // letting `undefined` turn the whole timeline into NaN.
    const delay = normalizeDelay(image.delay);
    elapsed += delay;
    frames.push({ time: elapsed, delay });
  }

  const source = await createFrameSource({ width, height, steps, signal });
  return { frames, source, duration: elapsed, repeat: gif.repeat };
}
