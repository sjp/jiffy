// Animated WebP decoder.
//
// Animated WebP uses a RIFF container with ANMF chunks for each frame. Each
// frame's VP8/VP8L bitstream is extracted and wrapped in a minimal standalone
// WebP envelope so createImageBitmap can decode it natively (no WASM needed).
//
// Those per-frame envelopes ARE the retained representation: they're the
// compressed bitstream, typically two orders of magnitude smaller than the
// pixels, so ./frameSource keeps them and re-decodes on demand rather than
// holding a full-canvas bitmap per frame. Compositing (and keyframe capture)
// happens there; this module only parses the container into `FrameStep[]`.
//
// WebP disposal/blending (per WebP Container Specification):
//   ANMF flags byte, bit 0 (Disposal):  0 = leave canvas,  1 = fill rect with bg
//   ANMF flags byte, bit 1 (Blending):  0 = alpha-blend,   1 = overwrite
//
// The ANIM chunk's background colour is deliberately ignored: the container
// spec tells viewers "that have a preferred background against which to present
// the images (web browsers, for example)" to ignore it, and Chromium and Gecko
// both do — they start transparent and dispose to transparent black. Painting it
// would put a box (libwebp defaults to opaque white) behind every transparent
// animation, which is not what the native <img> shows.
//
// A colour profile (the ICCP chunk) belongs to the whole file, so each frame's
// envelope needs its own copy, or its colours would be taken for sRGB. Only where the
// browser applies one to an animation, though: see ./webpProfileProbe.

import {
  createFrameSource,
  nonPatchBytes,
  DISPOSE_BACKGROUND,
  DISPOSE_NONE,
  type FrameStep,
} from "./frameSource";
import { assertDecodeBudget, normalizeDelay, type DecodeResult, type Frame } from "./types";
import { appliesAnimatedWebPProfile } from "./webpProfileProbe";

const DISPOSAL_BACKGROUND = 0x01;
const BLENDING_OVERWRITE = 0x02;

// Flags of a VP8X chunk.
const HAS_ALPHA = 0x10;
const HAS_PROFILE = 0x20;

function readU24LE(buf: ArrayBuffer, byteOffset: number): number {
  const v = new Uint8Array(buf, byteOffset, 3);
  return v[0]! | (v[1]! << 8) | (v[2]! << 16);
}

function readU16LE(buf: ArrayBuffer, byteOffset: number): number {
  return new DataView(buf, byteOffset, 2).getUint16(0, true);
}

function readU32LE(buf: ArrayBuffer, byteOffset: number): number {
  return new DataView(buf, byteOffset, 4).getUint32(0, true);
}

function readCC(buf: ArrayBuffer, byteOffset: number): string {
  const v = new Uint8Array(buf, byteOffset, 4);
  return String.fromCharCode(v[0]!, v[1]!, v[2]!, v[3]!);
}

interface Bitstream {
  width: number;
  height: number;
  /** Whether a VP8L bitstream says it has transparency. VP8 can't; an ALPH chunk has it. */
  alpha: boolean;
}

/**
 * What a frame's own VP8/VP8L bitstream declares, or null if it has none that can
 * be read. `data` is an ANMF's sub-chunks: an optional ALPH, then the bitstream.
 */
function readBitstream(data: ArrayBuffer): Bitstream | null {
  let offset = 0;
  while (offset + 8 <= data.byteLength) {
    const cc = readCC(data, offset);
    const size = readU32LE(data, offset + 4);
    const at = offset + 8;
    if (cc === "VP8L") {
      // A signature byte, then width - 1 and height - 1 in 14 bits each, and a
      // bit for alpha.
      if (at + 5 > data.byteLength) return null;
      const bits = readU32LE(data, at + 1);
      return {
        width: (bits & 0x3fff) + 1,
        height: ((bits >>> 14) & 0x3fff) + 1,
        alpha: ((bits >>> 28) & 1) !== 0,
      };
    }
    if (cc === "VP8 ") {
      // A 3-byte frame tag and a 3-byte start code, then width and height in the
      // low 14 bits of a u16 each; the top two are an upscaling hint.
      if (at + 10 > data.byteLength) return null;
      return {
        width: readU16LE(data, at + 6) & 0x3fff,
        height: readU16LE(data, at + 8) & 0x3fff,
        alpha: false,
      };
    }
    offset = at + size + (size & 1);
  }
  return null;
}

interface RawFrame {
  x: number;
  y: number;
  width: number;
  height: number;
  durationMs: number;
  disposeToBackground: boolean;
  overwrite: boolean;
  /** Whether the frame's VP8L bitstream has transparency (see `Bitstream`). */
  alpha: boolean;
  frameData: ArrayBuffer;
}

function parseAnimatedWebP(buf: ArrayBuffer): {
  canvasWidth: number;
  canvasHeight: number;
  loopCount: number;
  /** The whole ICCP chunk, header and padding included, if the file has a profile. */
  profile: Uint8Array<ArrayBuffer> | null;
  frames: RawFrame[];
} {
  if (buf.byteLength < 12) throw new Error("decodeWebP: buffer too short");
  if (readCC(buf, 0) !== "RIFF") throw new Error("decodeWebP: not a RIFF file");
  if (readCC(buf, 8) !== "WEBP") throw new Error("decodeWebP: not a WebP file");

  let canvasWidth = 0;
  let canvasHeight = 0;
  // ANIM loop count: 0 = infinite, N = play N times. Default to infinite.
  let loopCount = 0;
  let hasProfile = false;
  let profile: Uint8Array<ArrayBuffer> | null = null;
  const frames: RawFrame[] = [];
  let offset = 12;

  while (offset + 8 <= buf.byteLength) {
    const cc = readCC(buf, offset);
    const chunkSize = readU32LE(buf, offset + 4);
    const data = offset + 8;
    // A chunk whose payload runs past the end means the file was cut short.
    // Browsers play the frames before the cut, so stop here and keep them; a
    // frame sliced short would only be a corrupt image.
    if (data + chunkSize > buf.byteLength) break;

    if (cc === "VP8X") {
      // Canvas dimensions are uint24 LE at offsets +4 and +7 within the payload.
      if (chunkSize >= 10) {
        canvasWidth = readU24LE(buf, data + 4) + 1;
        canvasHeight = readU24LE(buf, data + 7) + 1;
        hasProfile = (new Uint8Array(buf, data, 1)[0]! & HAS_PROFILE) !== 0;
      }
    } else if (cc === "ICCP") {
      // Only counts if the VP8X flag says it is there, and only the first does.
      if (hasProfile && !profile) {
        profile = new Uint8Array(8 + chunkSize + (chunkSize & 1));
        profile.set(new Uint8Array(buf, offset, 8 + chunkSize));
      }
    } else if (cc === "ANIM") {
      // Payload is a BGRA background colour we ignore (see the note above),
      // then the loop count as a u16 LE.
      if (chunkSize >= 6) loopCount = readU16LE(buf, data + 4);
    } else if (cc === "ANMF" && chunkSize >= 16 + 8) {
      // Anything shorter can't hold the 16-byte frame header and at least one
      // sub-chunk header, so there is no frame in it to show.
      const flags = new Uint8Array(buf, data + 15, 1)[0]!;
      const frameData = buf.slice(data + 16, data + chunkSize);
      // The frame header gives a size too, but libwebp, which browsers read WebP
      // with, goes by the bitstream's. So does `createImageBitmap`, so this is
      // also the size that says how much memory decoding the frame takes.
      const { width, height, alpha } = readBitstream(frameData) ?? {
        width: readU24LE(buf, data + 6) + 1,
        height: readU24LE(buf, data + 9) + 1,
        alpha: false,
      };
      const x = readU24LE(buf, data) * 2;
      const y = readU24LE(buf, data + 3) * 2;
      frames.push({
        x,
        y,
        width,
        height,
        durationMs: readU24LE(buf, data + 12),
        disposeToBackground: (flags & DISPOSAL_BACKGROUND) !== 0,
        overwrite: (flags & BLENDING_OVERWRITE) !== 0,
        alpha,
        frameData,
      });
    }

    offset = data + chunkSize + (chunkSize & 1); // pad to even boundary
  }

  if (!canvasWidth || !canvasHeight) throw new Error("decodeWebP: missing VP8X canvas dimensions");
  if (frames.length === 0) throw new Error("decodeWebP: no ANMF frames found");
  // WebP forbids a frame that reaches past the canvas, and libwebp refuses the
  // whole file over one: the page shows a broken image, so there is no animation
  // to match. Playing it would also have `createImageBitmap` decode a frame of any
  // size the file likes, which the budget wouldn't know of.
  if (frames.some((f) => f.x + f.width > canvasWidth || f.y + f.height > canvasHeight)) {
    throw new Error("decodeWebP: a frame doesn't fit the canvas");
  }

  return { canvasWidth, canvasHeight, loopCount, profile, frames };
}

/**
 * A frame's inner VP8/VP8L/ALPH bytes as a standalone WebP file that
 * createImageBitmap can decode natively, in parts to make a Blob of.
 *
 * Simple frames (VP8 or VP8L) only need a RIFF+WEBP header prepended.
 * Frames with an alpha channel (ALPH chunk preceding VP8), and any frame that is
 * given the animation's colour `profile`, also need a synthesized VP8X header that
 * declares those and the frame dimensions.
 */
function frameFile(
  { frameData, width, height, alpha }: RawFrame,
  profile: Uint8Array<ArrayBuffer> | null,
): Uint8Array<ArrayBuffer>[] {
  const body = [new Uint8Array(frameData)];
  const cc = readCC(frameData, 0);
  const simple = cc === "VP8 " || cc === "VP8L";

  if (!simple || profile) {
    // The VP8X chunk is 18 bytes in all: its header, then a flags byte, 3 reserved
    // ones and the dimensions. The profile goes between it and the frame's chunks.
    const vp8x = new Uint8Array(18);
    vp8x.set([0x56, 0x50, 0x38, 0x58]); // 'VP8X'
    new DataView(vp8x.buffer).setUint32(4, 10, true); // VP8X payload is always 10 bytes
    vp8x[8] = (!simple || alpha ? HAS_ALPHA : 0) | (profile ? HAS_PROFILE : 0);
    const w1 = width - 1;
    const h1 = height - 1;
    vp8x[12] = w1 & 0xff;
    vp8x[13] = (w1 >> 8) & 0xff;
    vp8x[14] = (w1 >> 16) & 0xff;
    vp8x[15] = h1 & 0xff;
    vp8x[16] = (h1 >> 8) & 0xff;
    vp8x[17] = (h1 >> 16) & 0xff;
    if (profile) body.unshift(profile);
    body.unshift(vp8x);
  }

  const hdr = new Uint8Array(12);
  hdr.set([0x52, 0x49, 0x46, 0x46]); // 'RIFF'
  new DataView(hdr.buffer).setUint32(4, 4 + byteLength(body), true);
  hdr.set([0x57, 0x45, 0x42, 0x50], 8); // 'WEBP'
  return [hdr, ...body];
}

const byteLength = (parts: readonly Uint8Array[]): number =>
  parts.reduce((sum, part) => sum + part.byteLength, 0);

/** Decode animated WebP bytes into a frame timeline + a frame source. */
export async function decodeWebP(bytes: ArrayBuffer, signal?: AbortSignal): Promise<DecodeResult> {
  const parsed = parseAnimatedWebP(bytes);
  const { canvasWidth, canvasHeight, loopCount, frames: rawFrames } = parsed;
  const profile = parsed.profile && (await appliesAnimatedWebPProfile()) ? parsed.profile : null;

  const shapes = rawFrames.map((rf): Omit<FrameStep, "patch"> => ({
    x: rf.x,
    y: rf.y,
    width: rf.width,
    height: rf.height,
    // Overwrite blending: clear the rect first so the frame's transparent
    // pixels replace what was underneath (clear + source-over = copy).
    clear: rf.overwrite,
    // Disposal clears the rect to transparent black, as browsers do; the
    // declared background colour is not repainted.
    dispose: rf.disposeToBackground ? DISPOSE_BACKGROUND : DISPOSE_NONE,
  }));

  // Retained cost: the keyframe bitmaps, any revert snapshots, the player's
  // cache and canvases, and every frame's compressed envelope. Checked before any
  // envelope is put together: a blob copies its parts, and a large profile copied
  // into each of thousands of frames would add up to far more than the file.
  const files = rawFrames.map((rf) => frameFile(rf, profile));
  let retained = nonPatchBytes(canvasWidth, canvasHeight, shapes);
  for (const file of files) retained += byteLength(file);
  assertDecodeBudget(retained);

  const steps = files.map((file, i): FrameStep => ({
    ...shapes[i]!,
    patch: { kind: "blob", blob: new Blob(file, { type: "image/webp" }) },
  }));
  const frames: Frame[] = [];
  let elapsed = 0;
  for (const rf of rawFrames) {
    const delay = normalizeDelay(rf.durationMs);
    elapsed += delay;
    frames.push({ time: elapsed, delay });
  }

  const source = await createFrameSource({
    width: canvasWidth,
    height: canvasHeight,
    steps,
    signal,
  });

  // The ANIM chunk's loop count is a number of *plays*, not of repeats (the GIF
  // reading — see gif2webp's `-loop_compatibility`, which converts between the
  // two): 1 plays exactly once, N plays N times, 0 means forever.
  return {
    format: "WebP",
    frames,
    source,
    duration: elapsed,
    repeat: loopCount === 0 ? Infinity : loopCount - 1,
  };
}

/**
 * Return true if bytes is an animated WebP.
 * Checks RIFF+WEBP signature, VP8X fourCC (required for animation), and
 * the animation flag at bit 1 of the VP8X flags byte (file offset 20).
 */
export function isAnimatedWebP(bytes: ArrayBuffer): boolean {
  if (bytes.byteLength < 21) return false;
  const v = new Uint8Array(bytes);
  if (v[0] !== 0x52 || v[1] !== 0x49 || v[2] !== 0x46 || v[3] !== 0x46) return false; // RIFF
  if (v[8] !== 0x57 || v[9] !== 0x45 || v[10] !== 0x42 || v[11] !== 0x50) return false; // WEBP
  if (v[12] !== 0x56 || v[13] !== 0x50 || v[14] !== 0x38 || v[15] !== 0x58) return false; // VP8X
  return (v[20]! & 0x02) !== 0; // animation flag
}
