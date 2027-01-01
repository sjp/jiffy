// GIF decode + format dispatch.
//
// Bytes in, frames out — zero playback/DOM awareness. Each raw GIF frame is a
// (possibly partial) patch governed by a disposal method. We do NOT composite
// here: the raw frames are translated into the format-agnostic `FrameStep[]`
// that ./frameSource understands, and it does the single compositing pass,
// keeping a full-canvas bitmap only every KEYFRAME_INTERVAL frames.
//
// The patch we retain is the palette-indexed LZW output rather than an RGBA
// expansion: one byte per pixel plus a 1 KB palette, a quarter of the RGBA
// cost, and it's what the LZW decode produces anyway. Expanding it back to RGBA
// happens per patch draw during playback (see frameSource's drawIndexed).
//
// A GIF too long for that, but not for its compressed bytes, is kept as the file
// it came in, and each patch draw decompresses its frame again. That makes playing
// it slower, so it is only for a GIF that would otherwise be refused.

import { isAnimatedAvif } from "./avifBrand";
import { decodeApng, isAnimatedPng } from "./decodeApng";
import { decodeAvif } from "./decodeAvif";
import { decodeWebP, isAnimatedWebP } from "./decodeWebP";
import {
  createFrameSource,
  nonPatchBytes,
  DISPOSE_BACKGROUND,
  DISPOSE_NONE,
  DISPOSE_PREVIOUS,
  type Dispose,
  type FramePatch,
  type FrameStep,
  type StepShape,
} from "./frameSource";
import { decodeGifImage, parseGif, type GifColorTable, type GifImage } from "./gif";
import {
  assertDecodeBudget,
  MAX_DECODE_BYTES,
  NotAnimatedError,
  normalizeDelay,
  type DecodeResult,
  type Frame,
} from "./types";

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
 * largest index) then points past the end of it. Padding the palette out to the
 * full index space makes that pixel opaque black without a bounds check inside
 * the per-pixel expansion loop.
 */
const PALETTE_ENTRIES = 256;

/**
 * Build the palette the frame source expands a patch through: one RGBA pixel
 * per index, packed into a `Uint32Array` so expanding a pixel is a single 32-bit
 * store. The bytes are written through a byte view of the same buffer, so the
 * packing matches the platform's byte order without having to know it, and the
 * `ImageData` a patch is expanded into reads them back in R, G, B, A order.
 *
 * Every entry is opaque except the frame's transparent index, which is left at
 * 0 — a value no opaque entry can have, as its alpha byte is 0xff. Frames of a
 * GIF that use the same colour table with the same transparent index (nearly
 * always all of them, for the global table) share one palette — a per-frame
 * copy would cost 1 KB × frameCount for nothing. An image with no table at all
 * (neither local nor global) is black.
 */
function rgbaPalette(
  bytes: Uint8Array,
  table: GifColorTable | undefined,
  transparentIndex: number,
  cache: Map<string, Uint32Array>,
): Uint32Array {
  const key = `${table?.offset ?? -1}:${transparentIndex}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const palette = new Uint32Array(PALETTE_ENTRIES);
  const out = new Uint8Array(palette.buffer);
  const entries = Math.min(table?.entries ?? 0, PALETTE_ENTRIES);
  for (let i = 0, s = table?.offset ?? 0; i < PALETTE_ENTRIES; i++, s += 3) {
    if (i === transparentIndex) continue;
    const o = i * 4;
    if (i < entries) {
      out[o] = bytes[s] ?? 0;
      out[o + 1] = bytes[s + 1] ?? 0;
      out[o + 2] = bytes[s + 2] ?? 0;
    }
    out[o + 3] = 0xff;
  }
  cache.set(key, palette);
  return palette;
}

/**
 * Turn one GIF image into the frame source's replayable step: decompressed, or
 * with `compressed` as a reference to its data in `bytes`.
 */
function toStep(
  bytes: Uint8Array,
  image: GifImage,
  palettes: Map<string, Uint32Array>,
  compressed: boolean,
): FrameStep {
  const palette = rgbaPalette(bytes, image.colorTable, image.transparentIndex ?? -1, palettes);
  const patch: FramePatch = compressed
    ? { kind: "lzw", file: bytes, image, palette }
    : { kind: "indexed", pixels: decodeGifImage(bytes, image), palette };
  return {
    patch,
    x: image.left,
    y: image.top,
    width: image.width,
    height: image.height,
    clear: false, // GIF patches always blend over the canvas
    dispose: toDispose(image.disposal),
  };
}

/**
 * Peak bytes decoding a `width`×`height` GIF whose frames patch the rects
 * `frames` describe. Each frame's LZW output is written straight into the
 * `Uint8Array` that is kept for it, so the peak is just what is retained — one
 * indexed byte per patch pixel, plus what `nonPatchBytes` counts: keyframe
 * bitmaps, revert snapshots and the player's cache and canvases — and the
 * largest transient, the decoder's fixed ~12 KB of code tables, is too small to
 * cost.
 */
export function gifPeakBytes(width: number, height: number, frames: readonly StepShape[]): number {
  let patchPixels = 0;
  for (const frame of frames) patchPixels += frame.width * frame.height;
  return patchPixels + nonPatchBytes(width, height, frames);
}

/**
 * The largest patch, in pixels, that playback may decompress each time it draws
 * it: a 4K frame. Decompressing takes time in proportion, on the page's own
 * thread, and a seek draws up to KEYFRAME_INTERVAL - 1 patches in one go. Beyond
 * this, one seek could freeze the page for seconds.
 */
const MAX_COMPRESSED_PATCH_PIXELS = 3840 * 2160;

/**
 * `gifPeakBytes` for the same GIF kept compressed, from a file of `fileBytes`.
 * The file is counted twice: while a worker decodes, the page still has the copy
 * it sent, in case it has to decode the GIF itself. On top of `nonPatchBytes`
 * there is the buffer patches are decompressed into, as big as the largest.
 */
export function compressedGifPeakBytes(
  fileBytes: number,
  width: number,
  height: number,
  frames: readonly StepShape[],
): number {
  let largest = 0;
  for (const frame of frames) largest = Math.max(largest, frame.width * frame.height);
  return 2 * fileBytes + largest + nonPatchBytes(width, height, frames);
}

/**
 * Whether to keep a GIF's frames compressed: only if they don't fit in `limit`
 * bytes decompressed, do fit compressed, and are quick enough to decompress.
 */
function keepCompressed(
  fileBytes: number,
  width: number,
  height: number,
  frames: readonly StepShape[],
  limit: number,
): boolean {
  return (
    gifPeakBytes(width, height, frames) > limit &&
    compressedGifPeakBytes(fileBytes, width, height, frames) <= limit &&
    frames.every((frame) => frame.width * frame.height <= MAX_COMPRESSED_PATCH_PIXELS)
  );
}

/**
 * Decode an animated image into a frame timeline + a frame source, plus total duration.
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
  return decodeGif(bytes, signal);
}

/**
 * `decode` for bytes known to be a GIF. `limit` is the memory it may take, there
 * so tests don't need a GIF that fills the machine's.
 */
export async function decodeGif(
  bytes: ArrayBuffer,
  signal?: AbortSignal,
  limit = MAX_DECODE_BYTES,
): Promise<DecodeResult> {
  const data = new Uint8Array(bytes);
  const gif = parseGif(data);
  const { width, height } = gif;

  // Budget check BEFORE decompressing. Every figure comes from the frames'
  // *patch* rects and disposals, which the image descriptors and graphic
  // control extensions give for free. Costing every
  // frame at the full logical screen instead over-estimates by orders of
  // magnitude for the common GIF, which is small patches over a static
  // background, and refused images that fit.
  const shapes = gif.images.map((image): StepShape => ({
    width: image.width,
    height: image.height,
    dispose: toDispose(image.disposal),
  }));
  const compressed = keepCompressed(data.byteLength, width, height, shapes, limit);
  if (!compressed) assertDecodeBudget(gifPeakBytes(width, height, shapes), limit);

  const palettes = new Map<string, Uint32Array>();
  const steps: FrameStep[] = [];
  const frames: Frame[] = [];
  let elapsed = 0;
  for (const image of gif.images) {
    steps.push(toStep(data, image, palettes, compressed));
    // `delay` is absent on frames with no Graphic Control Extension (every
    // GIF87a frame, and GIF89a frames needing neither transparency nor a
    // delay); normalizeDelay resolves that to the browser's 100 ms rather than
    // letting `undefined` turn the whole timeline into NaN.
    const delay = normalizeDelay(image.delay);
    elapsed += delay;
    frames.push({ time: elapsed, delay });
  }

  // This draws every frame once, so a compressed one is decompressed here too: how
  // damaged data comes out is settled now, and playback gets the same pixels.
  const source = await createFrameSource({ width, height, steps, signal });
  return { format: "GIF", frames, source, duration: elapsed, repeat: gif.repeat };
}
