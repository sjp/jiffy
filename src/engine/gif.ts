// GIF container parsing and LZW decoding.
//
// `parseGif` walks the block structure once and records where everything is,
// copying nothing: each image keeps the byte offset of its colour table and of
// its compressed data, so the file's bytes stay the only copy of either.
// `decodeGifImage` then expands one image's LZW stream straight into a
// `Uint8Array` of palette indices, one byte per pixel, deinterlacing as it
// writes. Decoding a GIF frame by frame therefore costs nothing beyond the
// pixels that are kept, plus the decoder's fixed 12-bit code tables.
//
// Damaged files are read the way browsers read them, as far as they make sense:
// a block cut off by the end of the file ends the walk, the images before it
// are kept, and an image whose data runs out keeps the pixels it decoded.

/** Where a colour table lives in the file: `entries` RGB triples at `offset`. */
export interface GifColorTable {
  offset: number;
  entries: number;
}

/** One image block, located but not yet decompressed. */
export interface GifImage {
  left: number;
  top: number;
  width: number;
  height: number;
  interlaced: boolean;
  /** The local colour table, else the global one; absent when neither exists. */
  colorTable: GifColorTable | undefined;
  /** The LZW minimum code size byte. */
  minCodeSize: number;
  /** Offset of the image's first data sub-block (its length byte). */
  dataOffset: number;
  /**
   * The rest come from the Graphic Control Extension before the image, which is
   * optional: GIF87a has none at all, and GIF89a encoders leave it out of frames
   * needing neither transparency nor a delay. All three are absent then.
   */
  /** Frame delay in ms, as declared (not yet normalised). */
  delay?: number;
  /** The GCE disposal method, 0–7. */
  disposal?: number;
  /** The palette index drawn as transparent. */
  transparentIndex?: number;
}

export interface ParsedGif {
  /** The canvas: the logical screen, enlarged if the first image overruns it. */
  width: number;
  height: number;
  images: GifImage[];
  /**
   * The looping application extension's repeat count: absent extension → 0,
   * count 0 → Infinity, count N → N repeats after the first play.
   */
  repeat: number;
}

const IMAGE_SEPARATOR = 0x2c;
const EXTENSION_INTRODUCER = 0x21;
const LABEL_GRAPHIC_CONTROL = 0xf9;
const LABEL_PLAIN_TEXT = 0x01;
const LABEL_APPLICATION = 0xff;

/** Header (6) + logical screen descriptor (7). */
const HEADER_BYTES = 13;
/** Separator (1) + left, top, width, height (2 each) + packed fields (1). */
const IMAGE_DESCRIPTOR_BYTES = 10;

const readU16 = (b: Uint8Array, at: number): number => b[at]! | (b[at + 1]! << 8);

/** Offset just past the sub-block chain starting at `at`, clamped to the end. */
function skipSubBlocks(b: Uint8Array, at: number): number {
  while (at < b.length) {
    const size = b[at]!;
    at += 1 + size;
    if (size === 0) return at;
  }
  return b.length;
}

/** A packed colour-table flag byte's table, if it says there is one. */
function colorTableAt(packed: number, offset: number): GifColorTable | undefined {
  return packed & 0x80 ? { offset, entries: 2 << (packed & 0x07) } : undefined;
}

/**
 * The repeat count an application extension declares, or undefined when it is
 * not the looping extension. `at` is the offset of its block-size byte.
 *
 * Netscape's `NETSCAPE2.0` is the identifier everything writes; `ANIMEXTS1.0`
 * is the equivalent from Animation Extensions, which browsers accept and some
 * older encoders emit. Its one sub-block is `[1, count-lo, count-hi]`: count 0
 * means forever, count N means N repeats *after* the first play (N + 1 plays in
 * total — the reading both Gecko and Blink implement).
 */
function loopCountAt(b: Uint8Array, at: number): number | undefined {
  const idSize = b[at] ?? 0;
  let id = "";
  for (let i = 1; i <= idSize && at + i < b.length; i++) id += String.fromCharCode(b[at + i]!);
  if (id !== "NETSCAPE2.0" && id !== "ANIMEXTS1.0") return undefined;
  // The first three bytes of the sub-block data, which may span sub-blocks.
  const data: number[] = [];
  for (let p = at + 1 + idSize; p < b.length && data.length < 3;) {
    const size = b[p++]!;
    if (size === 0) break;
    for (let i = 0; i < size && p < b.length && data.length < 3; i++) data.push(b[p + i]!);
    p += size;
  }
  // A truncated or unrecognised sub-block tells us nothing about the count,
  // but the extension's presence still means "repeats" — forever is what every
  // encoder that writes one without a usable count intends.
  if (data.length < 3 || data[0] !== 1) return Infinity;
  const count = data[1]! | (data[2]! << 8);
  return count === 0 ? Infinity : count;
}

/**
 * Walk a GIF's blocks. The caller has already checked the signature. Throws
 * only when the header itself is cut short; anything later that is cut short
 * or unrecognised ends the walk with the images found so far.
 */
export function parseGif(bytes: Uint8Array): ParsedGif {
  if (bytes.length < HEADER_BYTES) throw new Error("GIF header is truncated");
  let width = readU16(bytes, 6);
  let height = readU16(bytes, 8);
  const globalTable = colorTableAt(bytes[10]!, HEADER_BYTES);
  let pos = HEADER_BYTES + (globalTable ? globalTable.entries * 3 : 0);

  const images: GifImage[] = [];
  let repeat: number | undefined;
  // A GCE governs the next graphic rendering block: an image, or plain text.
  let gce: { delay: number; disposal: number; transparentIndex?: number } | undefined;

  while (pos < bytes.length) {
    const introducer = bytes[pos]!;
    if (introducer === IMAGE_SEPARATOR) {
      if (pos + IMAGE_DESCRIPTOR_BYTES > bytes.length) break;
      const packed = bytes[pos + 9]!;
      const localTable = colorTableAt(packed, pos + IMAGE_DESCRIPTOR_BYTES);
      const dataAt = pos + IMAGE_DESCRIPTOR_BYTES + (localTable ? localTable.entries * 3 : 0);
      // The minimum code size byte, and the first sub-block's length after it.
      if (dataAt + 1 >= bytes.length) break;
      images.push({
        left: readU16(bytes, pos + 1),
        top: readU16(bytes, pos + 3),
        width: readU16(bytes, pos + 5),
        height: readU16(bytes, pos + 7),
        interlaced: (packed & 0x40) !== 0,
        colorTable: localTable ?? globalTable,
        minCodeSize: bytes[dataAt]!,
        dataOffset: dataAt + 1,
        ...gce,
      });
      gce = undefined;
      pos = skipSubBlocks(bytes, dataAt + 1);
    } else if (introducer === EXTENSION_INTRODUCER) {
      if (pos + 2 >= bytes.length) break;
      const label = bytes[pos + 1]!;
      const body = pos + 2;
      if (label === LABEL_GRAPHIC_CONTROL) {
        // One 4-byte sub-block: packed fields, delay (cs), transparent index.
        if (bytes[body]! >= 4 && body + 4 < bytes.length) {
          const fields = bytes[body + 1]!;
          gce = {
            delay: readU16(bytes, body + 2) * 10,
            disposal: (fields >> 2) & 0x07,
            ...(fields & 0x01 ? { transparentIndex: bytes[body + 4]! } : {}),
          };
        }
      } else if (label === LABEL_PLAIN_TEXT) {
        gce = undefined;
      } else if (label === LABEL_APPLICATION && repeat === undefined) {
        repeat = loopCountAt(bytes, body);
      }
      // Every extension — known or not — is a chain of sub-blocks, so one it
      // doesn't understand is skipped rather than ending the walk.
      pos = skipSubBlocks(bytes, body);
    } else {
      // The trailer (0x3b), or bytes that aren't a block: either way, done.
      break;
    }
  }

  // Some encoders declare a logical screen smaller than the picture, often 0×0
  // or 1×1. Chromium enlarges it, each dimension on its own, to take in all of
  // the first image, its offset included. A later image never enlarges it: what
  // falls outside is cut off.
  const first = images[0];
  if (first) {
    width = Math.max(width, first.left + first.width);
    height = Math.max(height, first.top + first.height);
  }

  return { width, height, images, repeat: repeat ?? 0 };
}

/** GIF LZW codes are at most 12 bits wide. */
const MAX_CODES = 4096;
/** A larger minimum code size would leave no room in a 12-bit table. */
const MAX_MIN_CODE_SIZE = 11;

// Interlaced images store rows in four passes: every 8th row from 0, every 8th
// from 4, every 4th from 2, then every 2nd from 1.
const INTERLACE_START = [0, 4, 2, 1] as const;
const INTERLACE_STEP = [8, 8, 4, 2] as const;

/**
 * Decompress one image's pixels into palette indices, `width × height` bytes in
 * row order.
 *
 * Pixels the data never reaches — it ends early, hits an end-of-information
 * code, or names a code that doesn't exist yet — stay 0. A table that fills up
 * keeps decoding with the codes it has until the encoder sends a clear code
 * (the "deferred clear" the GIF spec allows).
 *
 * The pixels go into a new array, or into the start of `into` when given: a
 * buffer with room for them, whose earlier contents don't show through.
 */
export function decodeGifImage(
  bytes: Uint8Array,
  image: GifImage,
  into?: Uint8Array<ArrayBuffer>,
): Uint8Array<ArrayBuffer> {
  const { width, height, minCodeSize, interlaced } = image;
  const pixelCount = width * height;
  const out = into ? into.fill(0, 0, pixelCount) : new Uint8Array(pixelCount);
  if (pixelCount === 0 || minCodeSize > MAX_MIN_CODE_SIZE) return out;

  const prefix = new Uint16Array(MAX_CODES);
  const suffix = new Uint8Array(MAX_CODES);
  // Codes expand to strings last-pixel-first, so they are stacked and popped.
  const stack = new Uint8Array(MAX_CODES + 1);

  const clear = 1 << minCodeSize;
  const endOfInformation = clear + 1;
  for (let code = 0; code < clear; code++) suffix[code] = code;
  let codeSize = minCodeSize + 1;
  let codeMask = (1 << codeSize) - 1;
  let available = clear + 2;
  let oldCode = -1;
  let first = 0;

  // The bit reader, fed one sub-block at a time straight from the file.
  let datum = 0;
  let bits = 0;
  let at = image.dataOffset;
  let blockEnd = at;
  let ended = false;

  // Where the next pixel goes. Rows are written in the order the data holds
  // them, which for an interlaced image is the pass order.
  let written = 0;
  let pos = 0;
  let rowEnd = interlaced ? width : pixelCount;
  let pass = 0;
  let row = 0;

  decoding: while (written < pixelCount) {
    while (bits < codeSize) {
      if (at >= blockEnd) {
        const size = ended || blockEnd >= bytes.length ? 0 : bytes[blockEnd]!;
        if (size === 0) {
          ended = true;
          // Past the end, the stream reads as zero bits, and a code of all
          // zeros is the literal 0 — what the untouched pixels already hold.
          if (datum === 0) break decoding;
        } else {
          at = blockEnd + 1;
          blockEnd = Math.min(at + size, bytes.length);
          continue;
        }
      }
      datum |= (ended || at >= blockEnd ? 0 : bytes[at++]!) << bits;
      bits += 8;
    }

    let code = datum & codeMask;
    datum >>>= codeSize;
    bits -= codeSize;

    if (code === clear) {
      codeSize = minCodeSize + 1;
      codeMask = (1 << codeSize) - 1;
      available = clear + 2;
      oldCode = -1;
      continue;
    }
    if (code > available || code === endOfInformation) break;

    let top = 0;
    if (oldCode === -1) {
      stack[top++] = suffix[code]!;
      oldCode = code;
      first = code;
    } else {
      const inCode = code;
      if (code === available) {
        // The code being defined right now: the previous string plus its own
        // first pixel.
        stack[top++] = first;
        code = oldCode;
      }
      while (code > clear) {
        // Damaged data can define a code as a string ending in itself; no real
        // string is longer than the table, so a chain that is ends the decode.
        if (top === MAX_CODES) break decoding;
        stack[top++] = suffix[code]!;
        code = prefix[code]!;
      }
      first = suffix[code]!;
      stack[top++] = first;
      if (available < MAX_CODES) {
        prefix[available] = oldCode;
        suffix[available] = first;
        available++;
        if ((available & codeMask) === 0 && available < MAX_CODES) {
          codeSize++;
          codeMask += available;
        }
      }
      oldCode = inCode;
    }

    while (top > 0 && written < pixelCount) {
      out[pos++] = stack[--top]!;
      written++;
      if (pos === rowEnd) {
        // Only an interlaced image gets here before its last pixel.
        row += INTERLACE_STEP[pass]!;
        while (row >= height && pass < 3) {
          pass++;
          row = INTERLACE_START[pass]!;
        }
        pos = row * width;
        rowEnd = pos + width;
      }
    }
  }

  return out;
}
