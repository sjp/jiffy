// A small GIF writer for tests: an LZW encoder with knobs for the stream shapes
// a decoder has to cope with, and a container builder around it.

export interface LzwOptions {
  /** Emit a clear code after every this many codes, as well as when full. */
  clearEvery?: number;
  /**
   * When the 4096-entry table fills, keep encoding with it as it is instead of
   * sending a clear code (the "deferred clear" the GIF spec allows).
   */
  deferredClear?: boolean;
  /** Leave out the clear code most encoders start the stream with. */
  noInitialClear?: boolean;
  /** Stop after encoding this many pixels, ending with end-of-information. */
  stopAfter?: number;
  /** Leave out the end-of-information code. */
  noEndCode?: boolean;
  /** Filled in by the encoder: the widest code it wrote, and its clear codes. */
  stats?: { maxCodeSize: number; clears: number };
}

const MAX_CODES = 4096;

/** LZW-compress palette indices into a GIF code stream (LSB-first bits). */
export function lzwEncode(
  pixels: ArrayLike<number>,
  minCodeSize: number,
  options: LzwOptions = {},
): Uint8Array {
  const out: number[] = [];
  let acc = 0;
  let accBits = 0;
  const stats = options.stats;
  const emit = (code: number, size: number) => {
    if (stats) {
      stats.maxCodeSize = Math.max(stats.maxCodeSize, size);
      if (code === clear) stats.clears++;
    }
    acc |= code << accBits;
    accBits += size;
    while (accBits >= 8) {
      out.push(acc & 0xff);
      acc >>>= 8;
      accBits -= 8;
    }
  };

  const clear = 1 << minCodeSize;
  const end = clear + 1;
  let codeSize = minCodeSize + 1;
  let next = clear + 2;
  let dict = new Map<number, number>();
  let sinceClear = 0;
  const reset = () => {
    emit(clear, codeSize);
    codeSize = minCodeSize + 1;
    next = clear + 2;
    dict = new Map();
    sinceClear = 0;
  };

  if (!options.noInitialClear) emit(clear, codeSize);
  const count = Math.min(pixels.length, options.stopAfter ?? pixels.length);
  if (count > 0) {
    let prefix = pixels[0]!;
    for (let i = 1; i < count; i++) {
      const p = pixels[i]!;
      const key = prefix * 256 + p;
      const known = dict.get(key);
      if (known !== undefined) {
        prefix = known;
        continue;
      }
      emit(prefix, codeSize);
      sinceClear++;
      if (options.clearEvery !== undefined && sinceClear >= options.clearEvery) {
        reset();
      } else if (next < MAX_CODES) {
        dict.set(key, next++);
        if (next > 1 << codeSize && codeSize < 12) codeSize++;
      } else if (!options.deferredClear) {
        reset();
      }
      prefix = p;
    }
    emit(prefix, codeSize);
  }
  if (!options.noEndCode) emit(end, codeSize);
  if (accBits > 0) out.push(acc & 0xff);
  return Uint8Array.from(out);
}

/** Split data into 0x00-terminated sub-blocks of at most `size` bytes. */
export function subBlocks(data: Uint8Array, size = 255, terminate = true): number[] {
  const out: number[] = [];
  for (let i = 0; i < data.length; i += size) {
    const chunk = data.subarray(i, i + size);
    out.push(chunk.length, ...chunk);
  }
  if (terminate) out.push(0);
  return out;
}

/** Reorder row-order pixels into the four-pass interlaced storage order. */
export function interlace(pixels: ArrayLike<number>, width: number, height: number): number[] {
  const out: number[] = [];
  for (const [start, step] of [
    [0, 8],
    [4, 8],
    [2, 4],
    [1, 2],
  ] as const) {
    for (let row = start; row < height; row += step) {
      for (let x = 0; x < width; x++) out.push(pixels[row * width + x]!);
    }
  }
  return out;
}

export interface TestFrame {
  left?: number;
  top?: number;
  width: number;
  height: number;
  /** Palette indices in row order. */
  pixels: ArrayLike<number>;
  minCodeSize?: number;
  /** A local colour table, as flat RGB bytes (a power-of-two entry count). */
  localTable?: number[];
  interlaced?: boolean;
  /** Delay in centiseconds, disposal method and transparent index, as a GCE. */
  gce?: { delay: number; disposal?: number; transparentIndex?: number };
  lzw?: LzwOptions;
  /** Sub-block size for the compressed data. */
  blockSize?: number;
}

const u16 = (n: number) => [n & 0xff, (n >> 8) & 0xff];

/** log2 of a colour table's entry count, minus one: its packed size field. */
const tableSizeField = (bytes: number) => Math.log2(bytes / 3) - 1;

/** One frame's GCE + image descriptor + local table + compressed data. */
export function frameBytes(frame: TestFrame): number[] {
  const out: number[] = [];
  if (frame.gce) {
    const { delay, disposal = 0, transparentIndex } = frame.gce;
    const packed = (disposal << 2) | (transparentIndex === undefined ? 0 : 1);
    out.push(0x21, 0xf9, 0x04, packed, ...u16(delay), transparentIndex ?? 0, 0x00);
  }
  let packed = frame.interlaced ? 0x40 : 0;
  if (frame.localTable) packed |= 0x80 | tableSizeField(frame.localTable.length);
  out.push(
    0x2c,
    ...u16(frame.left ?? 0),
    ...u16(frame.top ?? 0),
    ...u16(frame.width),
    ...u16(frame.height),
    packed,
  );
  if (frame.localTable) out.push(...frame.localTable);
  const minCodeSize = frame.minCodeSize ?? 8;
  const ordered = frame.interlaced
    ? interlace(frame.pixels, frame.width, frame.height)
    : frame.pixels;
  out.push(minCodeSize, ...subBlocks(lzwEncode(ordered, minCodeSize, frame.lzw), frame.blockSize));
  return out;
}

/** A whole GIF89a file: header, global table, `extra` blocks, frames, trailer. */
export function gifFile(options: {
  width: number;
  height: number;
  /** The global colour table, as flat RGB bytes (a power-of-two entry count). */
  globalTable?: number[];
  frames: TestFrame[];
  /** Raw blocks placed after the global table, before the first frame. */
  before?: number[];
  trailer?: boolean;
}): Uint8Array {
  const { width, height, globalTable } = options;
  const packed = globalTable ? 0x80 | tableSizeField(globalTable.length) : 0;
  const bytes = [
    ...Array.from("GIF89a", (c) => c.charCodeAt(0)),
    ...u16(width),
    ...u16(height),
    packed,
    0,
    0,
    ...(globalTable ?? []),
    ...(options.before ?? []),
    ...options.frames.flatMap(frameBytes),
  ];
  if (options.trailer !== false) bytes.push(0x3b);
  return Uint8Array.from(bytes);
}

/** A seeded PRNG (mulberry32), so a failing case can be replayed. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
