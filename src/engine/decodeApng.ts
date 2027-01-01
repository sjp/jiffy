// Animated PNG (APNG) decoder — same engine shape as GIF/WebP.
//
// APNG extends PNG with three extra chunk types:
//   acTL  Animation Control: num_frames, num_plays
//   fcTL  Frame Control:     position, size, delay, disposal, blend
//   fdAT  Frame Data:        compressed pixels (like IDAT but with a 4-byte seq prefix)
//
// Strategy mirrors decodeWebP: parse chunks once and reconstruct each frame as
// a standalone PNG blob. Those blobs are what we retain — the compressed
// sub-image, far smaller than its pixels — and ./frameSource composites them,
// keeping a full-canvas bitmap only every KEYFRAME_INTERVAL frames and decoding
// the rest on demand. CRC-32 is required here (unlike WebP RIFF) because the
// browser PNG decoder validates chunk checksums.
//
// APNG disposal ops (per APNG spec §4.3):
//   0 NONE        leave the canvas unchanged after this frame
//   1 BACKGROUND  clear frame region to transparent black after this frame
//   2 PREVIOUS    restore frame region to state before this frame was drawn
//
// APNG blend ops:
//   0 SOURCE  all components (incl. alpha) overwrite — clear-then-draw
//   1 OVER    alpha-blend onto canvas (drawImage default / source-over)
//
// The bKGD chunk is deliberately ignored: PNG defines it as a suggestion for
// viewers with no background of their own, and browsers have one — they let the
// page show through transparent pixels rather than painting bKGD. So the canvas
// starts, and disposes to, transparent black.
//
// The colour-management chunks are the opposite case: they change what the
// pixels *mean*, the browser applies them when it renders the original, and a
// frame blob without them decodes to visibly different colours. So they are
// carried into every frame — see COLOUR_CHUNKS.

import {
  createFrameSource,
  nonPatchBytes,
  patchBytes,
  DISPOSE_BACKGROUND,
  DISPOSE_NONE,
  DISPOSE_PREVIOUS,
  type Dispose,
  type FrameStep,
} from "./frameSource";
import {
  assertDecodeBudget,
  NotAnimatedError,
  normalizeDelay,
  type DecodeResult,
  type Frame,
} from "./types";

const PNG_SIG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * Chunks that tell the PNG decoder how to interpret the pixels: gamma, the
 * chromaticities, an embedded ICC profile, the sRGB rendering intent, the
 * significant bits, and (PNG Third Edition) the coding-independent code points
 * an HDR image is tagged with.
 *
 * Every frame blob is a PNG in its own right, so anything the parent image said
 * about its colour has to be said again in each one, or the browser decodes the
 * frame as untagged and renders it in slightly the wrong colours. They are
 * copied out whole — length, type, payload and the original CRC — and
 * re-emitted in the order they appeared, which is where the spec wants them:
 * after IHDR, before PLTE and IDAT.
 *
 * bKGD, tEXt, pHYs and friends are left behind: they say nothing about how the
 * pixels decode, and an iCCP profile is already repeated in every frame, so
 * there is no room for the ones that don't earn it.
 */
const COLOUR_CHUNKS = new Set(["gAMA", "cHRM", "iCCP", "sRGB", "sBIT", "cICP"]);

const DISPOSE_OP_BACKGROUND = 1;
const DISPOSE_OP_PREVIOUS = 2;
const BLEND_OP_SOURCE = 0;

// ---- CRC-32 (ISO 3309 polynomial) -----------------------------------------
// Required for writing valid IDAT chunks in reconstructed per-frame PNGs.

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// Build a PNG chunk: [length BE][type][data][crc(type+data) BE]
function makeChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  // CRC covers type bytes (out[4..8]) + data bytes (out[8..8+len])
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)), false);
  return out;
}

// ---- PNG chunk parsing helpers -------------------------------------------

function readU32BE(buf: ArrayBuffer, byteOffset: number): number {
  return new DataView(buf, byteOffset, 4).getUint32(0, false);
}

function readChunkType(buf: ArrayBuffer, byteOffset: number): string {
  const v = new Uint8Array(buf, byteOffset, 4);
  return String.fromCharCode(v[0]!, v[1]!, v[2]!, v[3]!);
}

interface FcTLInfo {
  width: number;
  height: number;
  x: number;
  y: number;
  delayMs: number;
  disposeOp: number;
  blendOp: number;
  payloads: Uint8Array[]; // accumulated (fdAT seq-num stripped) or IDAT payloads
}

function parseApng(buf: ArrayBuffer): {
  canvasWidth: number;
  canvasHeight: number;
  ihdrData: Uint8Array; // 13-byte IHDR payload for reuse in frame blobs
  colourChunks: Uint8Array[]; // whole chunks, in file order (see COLOUR_CHUNKS)
  plte: Uint8Array | null;
  trns: Uint8Array | null;
  numPlays: number;
  frames: FcTLInfo[];
} {
  if (buf.byteLength < 8) throw new Error("decodeApng: buffer too short");
  const sigView = new Uint8Array(buf, 0, 8);
  for (let i = 0; i < 8; i++) {
    if (sigView[i] !== PNG_SIG[i]) throw new Error("decodeApng: not a PNG file");
  }

  let canvasWidth = 0;
  let canvasHeight = 0;
  let ihdrData: Uint8Array | null = null;
  const colourChunks: Uint8Array[] = [];
  let plte: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  // acTL num_plays: 0 = infinite, N = play N times. Default to infinite.
  let numPlays = 0;
  const frames: FcTLInfo[] = [];
  let pendingFcTL: FcTLInfo | null = null;
  // True once we've seen a fcTL before the first IDAT — means IDAT is frame 0.
  let fcTLBeforeIdat = false;
  let idatSeen = false;
  // True once an fcTL has placed a frame partly or wholly outside the canvas.
  let misfit = false;

  // A frame is only kept once it has pixel data: an fcTL with nothing after it
  // would become a PNG with an empty IDAT, which no browser can decode.
  const finishFrame = (): void => {
    if (pendingFcTL && pendingFcTL.payloads.length > 0) frames.push(pendingFcTL);
    pendingFcTL = null;
  };

  let offset = 8;
  while (offset + 8 <= buf.byteLength) {
    const chunkStart = offset;
    const dataLen = readU32BE(buf, offset);
    const type = readChunkType(buf, offset + 4);
    const dataOff = offset + 8;
    // A chunk whose payload runs past the end means the file was cut short.
    // Browsers play the frames before the cut, so stop here and keep them. (A
    // missing CRC alone doesn't matter: it isn't checked.)
    if (dataOff + dataLen > buf.byteLength) break;
    // Skip the 4-byte CRC — we don't validate on parse (same as GIF/WebP decoders).
    offset += 12 + dataLen;

    if (type === "IHDR") {
      if (dataLen < 13) continue; // malformed; reported below as a missing IHDR
      canvasWidth = readU32BE(buf, dataOff);
      canvasHeight = readU32BE(buf, dataOff + 4);
      ihdrData = new Uint8Array(buf, dataOff, dataLen).slice();
    } else if (type === "PLTE") {
      plte = new Uint8Array(buf, dataOff, dataLen).slice();
    } else if (type === "tRNS") {
      trns = new Uint8Array(buf, dataOff, dataLen).slice();
    } else if (COLOUR_CHUNKS.has(type)) {
      // Kept byte for byte, CRC included, so nothing has to be rebuilt. Only
      // the CRC can still be missing here; a chunk without it is dropped.
      if (offset <= buf.byteLength) {
        colourChunks.push(new Uint8Array(buf, chunkStart, 12 + dataLen).slice());
      }
    } else if (type === "acTL") {
      // num_frames is informational (we rely on fcTL/fdAT structure); num_plays
      // (offset +4 in the chunk data) is the loop count, 0 = infinite.
      if (dataLen >= 8) numPlays = readU32BE(buf, dataOff + 4);
    } else if (type === "fcTL") {
      finishFrame();
      // An fcTL too short to hold its 26 bytes can't place or time a frame, so
      // that frame (and the fdAT chunks that follow it) is skipped.
      if (dataLen < 26) continue;
      const dv = new DataView(buf, dataOff, dataLen);
      const delayNum = dv.getUint16(20, false);
      const delayDen = dv.getUint16(22, false);
      const width = dv.getUint32(4, false);
      const height = dv.getUint32(8, false);
      const x = dv.getUint32(12, false);
      const y = dv.getUint32(16, false);
      // PNG forbids a frame that reaches past the canvas, and Chromium ends the
      // animation at one: the frames before it play, whatever comes after. Ending
      // it here also means a few bytes of file can't have `createImageBitmap`
      // decode a frame of any size they like, which the budget wouldn't know of.
      if (x + width > canvasWidth || y + height > canvasHeight) {
        misfit = true;
        break;
      }
      if (!idatSeen) fcTLBeforeIdat = true;
      pendingFcTL = {
        width,
        height,
        x,
        y,
        delayMs: Math.round((delayNum / (delayDen || 100)) * 1000),
        disposeOp: dv.getUint8(24),
        blendOp: dv.getUint8(25),
        payloads: [],
      };
    } else if (type === "IDAT") {
      idatSeen = true;
      // If a fcTL preceded the first IDAT, these bytes are frame 0's pixel data.
      // Otherwise this IDAT is the default/fallback image for non-APNG viewers.
      if (fcTLBeforeIdat && pendingFcTL) {
        pendingFcTL.payloads.push(new Uint8Array(buf, dataOff, dataLen).slice());
      }
    } else if (type === "fdAT") {
      // First 4 bytes are the sequence number — strip them.
      if (pendingFcTL && dataLen > 4) {
        pendingFcTL.payloads.push(new Uint8Array(buf, dataOff + 4, dataLen - 4).slice());
      }
    } else if (type === "IEND") {
      break;
    }
  }
  // Whether the loop reached IEND or a truncated file ran out first, the last
  // frame is still pending. (One that stopped at a misfit has none.)
  finishFrame();

  if (!ihdrData) throw new Error("decodeApng: missing IHDR chunk");
  if (!canvasWidth || !canvasHeight) throw new Error("decodeApng: zero canvas dimensions");
  if (frames.length === 0) throw new Error("decodeApng: no animation frames found");
  // With a single frame ahead of the misfit, the page shows a still picture.
  if (misfit && frames.length === 1) throw new NotAnimatedError();

  return {
    canvasWidth,
    canvasHeight,
    ihdrData,
    colourChunks,
    plte,
    trns,
    numPlays,
    frames,
  };
}

// Wrap a single frame's pixel data in a minimal self-contained PNG suitable
// for createImageBitmap. Uses the frame's own dimensions (from fcTL) so the
// browser decodes just the sub-image; we composite it at (frame.x, frame.y).
function makeFrameBlob(
  frame: FcTLInfo,
  ihdrData: Uint8Array, // parent image's 13-byte IHDR payload
  colourChunks: Uint8Array[], // parent image's colour chunks, verbatim
  plte: Uint8Array | null,
  trns: Uint8Array | null,
): Blob {
  // Replace canvas dimensions with this frame's dimensions; all other IHDR
  // fields (bit depth, color type, compression, filter, interlace) are kept.
  const frameIhdr = ihdrData.slice();
  const dv = new DataView(frameIhdr.buffer, frameIhdr.byteOffset);
  dv.setUint32(0, frame.width, false);
  dv.setUint32(4, frame.height, false);

  // Concatenate all payloads (from one or more fdAT/IDAT chunks) into one IDAT.
  let totalLen = 0;
  for (const p of frame.payloads) totalLen += p.length;
  const idatPayload = new Uint8Array(totalLen);
  let off = 0;
  for (const p of frame.payloads) {
    idatPayload.set(p, off);
    off += p.length;
  }

  const parts = [
    PNG_SIG,
    makeChunk("IHDR", frameIhdr),
    ...colourChunks,
    ...(plte ? [makeChunk("PLTE", plte)] : []),
    ...(trns ? [makeChunk("tRNS", trns)] : []),
    makeChunk("IDAT", idatPayload),
    makeChunk("IEND", new Uint8Array(0)),
  ];
  // TypeScript 6 narrows Uint8Array<ArrayBufferLike> which isn't assignable to
  // BlobPart's ArrayBufferView<ArrayBuffer>; all chunks here use fresh ArrayBuffers.
  return new Blob(parts as unknown as BlobPart[], { type: "image/png" });
}

// ---- Public API -----------------------------------------------------------

/**
 * Return true if bytes is an animated PNG.
 * Scans PNG chunks until it finds acTL (animated) or IDAT/IEND (static).
 * Returns false for single-frame APNGs (nothing to control).
 */
export function isAnimatedPng(bytes: ArrayBuffer): boolean {
  if (bytes.byteLength < 8) return false;
  const sig = new Uint8Array(bytes, 0, 8);
  for (let i = 0; i < 8; i++) if (sig[i] !== PNG_SIG[i]) return false;

  let offset = 8;
  while (offset + 12 <= bytes.byteLength) {
    const dataLen = readU32BE(bytes, offset);
    const type = readChunkType(bytes, offset + 4);
    if (type === "acTL") {
      if (bytes.byteLength < offset + 12) return false;
      return readU32BE(bytes, offset + 8) > 1; // num_frames > 1
    }
    if (type === "IDAT" || type === "IEND") return false;
    offset += 12 + dataLen;
  }
  return false;
}

const toDispose = (disposeOp: number): Dispose =>
  disposeOp === DISPOSE_OP_BACKGROUND
    ? DISPOSE_BACKGROUND
    : disposeOp === DISPOSE_OP_PREVIOUS
      ? DISPOSE_PREVIOUS
      : DISPOSE_NONE;

/** Decode an animated PNG into a frame timeline + a frame source. */
export async function decodeApng(bytes: ArrayBuffer, signal?: AbortSignal): Promise<DecodeResult> {
  const {
    canvasWidth,
    canvasHeight,
    ihdrData,
    colourChunks,
    plte,
    trns,
    numPlays,
    frames: rawFrames,
  } = parseApng(bytes);

  const steps: FrameStep[] = [];
  const frames: Frame[] = [];
  let elapsed = 0;
  for (const rf of rawFrames) {
    steps.push({
      patch: { kind: "blob", blob: makeFrameBlob(rf, ihdrData, colourChunks, plte, trns) },
      x: rf.x,
      y: rf.y,
      width: rf.width,
      height: rf.height,
      // BLEND_OP_SOURCE: clear first so transparent pixels copy, not blend.
      clear: rf.blendOp === BLEND_OP_SOURCE,
      dispose: toDispose(rf.disposeOp),
    });
    // The reconstructed blob holds everything we need; drop the raw payloads so
    // the uncompressed-in-JS copies aren't pinned for the player's lifetime.
    rf.payloads.length = 0;
    const delay = normalizeDelay(rf.delayMs);
    elapsed += delay;
    frames.push({ time: elapsed, delay });
  }

  // Retained cost: the keyframe bitmaps, any revert snapshots, the player's
  // cache and canvases, and every frame's reconstructed PNG.
  let retained = nonPatchBytes(canvasWidth, canvasHeight, steps);
  for (const step of steps) retained += patchBytes(step);
  assertDecodeBudget(retained);

  const source = await createFrameSource({
    width: canvasWidth,
    height: canvasHeight,
    steps,
    signal,
  });

  // acTL's num_plays counts whole plays, not repeats: 1 plays exactly once, N
  // plays N times, 0 means forever.
  return {
    format: "APNG",
    frames,
    source,
    duration: elapsed,
    repeat: numPlays === 0 ? Infinity : numPlays - 1,
  };
}
