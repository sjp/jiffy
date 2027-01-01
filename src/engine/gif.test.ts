// Tests for the GIF container parser and LZW decoder.
//
// Run: `npm test`.
//
// The streams come from ../test/gifEncoder, whose encoder can produce the shapes
// a decoder has to handle: codes growing to 12 bits, a full table cleared or
// kept ("deferred clear"), clear codes anywhere, an early end-of-information,
// odd sub-block sizes and data cut off mid-stream.

import assert from "node:assert/strict";

import { test } from "vitest";

import { frameBytes, gifFile, lzwEncode, rng, subBlocks } from "../test/gifEncoder.ts";
import { GIF } from "../test/gifFixture.ts";
import { decodeGifImage, parseGif, type GifImage } from "./gif.ts";

/** Random palette indices below `colors`. */
const randomPixels = (random: () => number, count: number, colors: number) =>
  Uint8Array.from({ length: count }, () => Math.floor(random() * colors));

/**
 * Pixels LZW compresses into long strings: runs of one index broken up by
 * random ones, so the table fills with ever longer entries.
 */
const runPixels = (random: () => number, count: number, colors: number) => {
  const out = new Uint8Array(count);
  let value = 0;
  for (let i = 0; i < count; i++) {
    if (random() < 0.05) value = Math.floor(random() * colors);
    out[i] = value;
  }
  return out;
};

/** An image descriptor for a `width`×`height` image at 0,0 with no local table. */
const imageAt0 = (width: number, height: number) => [0x2c, 0, 0, 0, 0, width, 0, height, 0, 0];

/** A one-frame GIF of `pixels`, decoded back into its palette indices. */
const roundTrip = (frame: Parameters<typeof frameBytes>[0]) => {
  const bytes = gifFile({ width: frame.width, height: frame.height, frames: [frame] });
  const gif = parseGif(bytes);
  assert.equal(gif.images.length, 1, "one image");
  return decodeGifImage(bytes, gif.images[0]!);
};

// ---- round trips ---------------------------------------------------------

test("pixels survive an lzw round trip at every minimum code size", () => {
  const random = rng(1);
  for (const minCodeSize of [2, 3, 4, 5, 6, 7, 8]) {
    const colors = 1 << minCodeSize;
    // Enough pixels to fill the 4096-entry table more than once, so codes grow
    // all the way to 12 bits and the encoder has to clear.
    for (const pixels of [
      randomPixels(random, 200 * 101, colors),
      runPixels(random, 200 * 101, colors),
    ]) {
      const decoded = roundTrip({ width: 200, height: 101, pixels, minCodeSize });
      assert.deepEqual(decoded, pixels, `round trip at minimum code size ${minCodeSize}`);
    }
  }
});

// The table must actually reach 12-bit codes, and fill, for the cases above to
// mean anything.
test("codes grow to 12 bits and a full table is cleared unless the clear is deferred", () => {
  const random = rng(2);
  for (const deferredClear of [false, true]) {
    const stats = { maxCodeSize: 0, clears: 0 };
    const pixels = randomPixels(random, 200 * 101, 4);
    lzwEncode(pixels, 2, { deferredClear, stats });
    assert.equal(stats.maxCodeSize, 12, "codes grow to 12 bits");
    assert.ok(
      deferredClear ? stats.clears === 1 : stats.clears > 1,
      "a full table is cleared unless the clear is deferred",
    );
  }
});

// A full table kept as it is, rather than cleared: the decoder has to stop
// adding codes and stay at 12 bits until a clear code arrives, if one ever does.
test("a full table kept rather than cleared keeps decoding", () => {
  const random = rng(3);
  for (const pixels of [randomPixels(random, 300 * 200, 256), runPixels(random, 300 * 200, 16)]) {
    const decoded = roundTrip({
      width: 300,
      height: 200,
      pixels,
      lzw: { deferredClear: true },
    });
    assert.deepEqual(decoded, pixels, "deferred clear: a full table keeps decoding");
  }
});

// Clear codes at arbitrary points, including right after another code and in
// a stream that doesn't start with one.
test("clear codes anywhere in the stream decode", () => {
  const random = rng(4);
  const pixels = runPixels(random, 120 * 80, 64);
  for (const clearEvery of [1, 2, 7, 100, 1000]) {
    const decoded = roundTrip({ width: 120, height: 80, pixels, lzw: { clearEvery } });
    assert.deepEqual(decoded, pixels, `a clear code every ${clearEvery} codes`);
  }
  const noLeadingClear = roundTrip({
    width: 120,
    height: 80,
    pixels,
    lzw: { noInitialClear: true },
  });
  assert.deepEqual(noLeadingClear, pixels, "a stream without a leading clear code");
});

// Sub-blocks of any size: codes straddle every kind of boundary.
test("codes straddling sub-blocks of any size decode", () => {
  const random = rng(5);
  const pixels = randomPixels(random, 50 * 50, 32);
  for (const blockSize of [1, 2, 3, 17, 254, 255]) {
    const decoded = roundTrip({ width: 50, height: 50, pixels, minCodeSize: 5, blockSize });
    assert.deepEqual(decoded, pixels, `sub-blocks of ${blockSize} bytes`);
  }
});

// The rows come in four passes; the output has to be in row order. Heights
// around the pass strides catch rows a pass should or shouldn't have.
test("interlaced rows come out in row order", () => {
  const random = rng(7);
  for (const height of [1, 2, 3, 4, 5, 7, 8, 9, 15, 16, 17, 33]) {
    const pixels = randomPixels(random, 13 * height, 16);
    const decoded = roundTrip({ width: 13, height, pixels, minCodeSize: 4, interlaced: true });
    assert.deepEqual(decoded, pixels, `interlaced, ${height} rows`);
  }
});

// ---- streams that end early ----------------------------------------------
// End-of-information before the last pixel: everything after it stays 0.
test("pixels after an early end code are 0", () => {
  const random = rng(8);
  const pixels = Uint8Array.from(randomPixels(random, 30 * 20, 16), (p) => p | 1);
  const decoded = roundTrip({
    width: 30,
    height: 20,
    pixels,
    minCodeSize: 4,
    lzw: { stopAfter: 250 },
  });
  assert.deepEqual(decoded.subarray(0, 250), pixels.subarray(0, 250), "pixels before the end code");
  assert.ok(
    decoded.subarray(250).every((p) => p === 0),
    "pixels after the end code are 0",
  );
});

// Data cut off by the end of the file, with no end code or terminator: the
// pixels it did reach are kept and the rest are 0.
test("data cut off by the end of the file keeps the pixels it reached", () => {
  const random = rng(9);
  const pixels = Uint8Array.from(randomPixels(random, 40 * 40, 16), (p) => p | 1);
  const whole = gifFile({
    width: 40,
    height: 40,
    frames: [{ width: 40, height: 40, pixels, minCodeSize: 4, blockSize: 50 }],
    trailer: false,
  });
  for (const cut of [10, 51, 52, 300, 600]) {
    const bytes = whole.subarray(0, whole.length - cut);
    const gif = parseGif(bytes);
    assert.equal(gif.images.length, 1, `cut ${cut} bytes short: the image is kept`);
    const decoded = decodeGifImage(bytes, gif.images[0]!);
    let reached = 0;
    while (reached < decoded.length && decoded[reached] === pixels[reached]) reached++;
    assert.ok(reached > 0, `cut ${cut} bytes short: some pixels decoded`);
    assert.ok(reached < pixels.length, `cut ${cut} bytes short: not all pixels decoded`);
    // The last code read may be part real bits, part padding, so the string it
    // names can be anything; beyond that there is only padding.
    assert.ok(
      decoded.subarray(reached + 64).every((p) => p === 0),
      `cut ${cut} bytes short: the pixels past the cut are 0`,
    );
  }
});

// A code naming an entry that doesn't exist yet is corrupt data: the decode
// stops there and the rest of the image stays 0.
test("a code past the table stops the decode", () => {
  // 2-bit pixels: clear = 4, end = 5, first free code 6. Code 7 straight after
  // the first literal is two past anything defined.
  // Codes (3 bits each): clear(4), 1, 7, …
  const codes = [4, 1, 7, 1, 1];
  let acc = 0;
  codes.forEach((code, i) => (acc |= code << (i * 3)));
  const data = Uint8Array.from([acc & 0xff, (acc >> 8) & 0xff]);
  const bytes = Uint8Array.from([
    ...gifFile({ width: 4, height: 1, frames: [] }).subarray(0, -1),
    ...imageAt0(4, 1),
    2, // minimum code size
    ...subBlocks(data),
    0x3b,
  ]);
  const gif = parseGif(bytes);
  assert.deepEqual(
    Array.from(decodeGifImage(bytes, gif.images[0]!)),
    [1, 0, 0, 0],
    "a code past the table stops the decode",
  );
});

// Damage can define a code in terms of itself: a clear, then the next free
// code (6) before anything defines it, then a literal, which defines 6 as
// "6 + 1". Expanding 6 again would never end; the decode has to stop instead.
test("a code that names itself stops the decode", () => {
  const codes = [4, 6, 1, 6, 1];
  let acc = 0;
  codes.forEach((code, i) => (acc |= code << (i * 3)));
  const data = Uint8Array.from([acc & 0xff, (acc >> 8) & 0xff]);
  const bytes = Uint8Array.from([
    ...gifFile({ width: 6, height: 1, frames: [] }).subarray(0, -1),
    ...imageAt0(6, 1),
    2, // minimum code size
    ...subBlocks(data),
    0x3b,
  ]);
  const gif = parseGif(bytes);
  assert.deepEqual(
    Array.from(decodeGifImage(bytes, gif.images[0]!)),
    [0, 1, 0, 0, 0, 0],
    "a code that names itself stops the decode",
  );
});

// An empty image decodes to nothing, and an impossible minimum code size to
// a blank one, rather than either throwing.
test("decoding into a used buffer leaves nothing of what it held", () => {
  const short = { width: 4, height: 3, pixels: new Uint8Array(12).fill(1), lzw: { stopAfter: 5 } };
  const bytes = gifFile({ width: 4, height: 3, frames: [short] });
  const image = parseGif(bytes).images[0]!;
  const used = new Uint8Array(20).fill(9);
  const decoded = decodeGifImage(bytes, image, used);
  assert.equal(decoded, used, "the buffer given is the one returned");
  assert.deepEqual(
    decoded.subarray(0, 12),
    decodeGifImage(bytes, image),
    "pixels the data never reaches are 0, as in a new array",
  );
});

test("an empty image and an impossible code size decode without throwing", () => {
  const empty = roundTrip({ width: 0, height: 5, pixels: [] });
  assert.equal(empty.length, 0, "a zero-width image has no pixels");
  const bytes = gifFile({
    width: 3,
    height: 1,
    frames: [{ width: 3, height: 1, pixels: [1, 1, 1], minCodeSize: 8 }],
  });
  const image: GifImage = { ...parseGif(bytes).images[0]!, minCodeSize: 12 };
  assert.deepEqual(Array.from(decodeGifImage(bytes, image)), [0, 0, 0], "code size 12 is blank");
});

// ---- the container -------------------------------------------------------

test("the container yields each image's descriptor, gce and color table", () => {
  const globalTable = [0, 0, 0, 255, 255, 255];
  const localTable = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
  const bytes = gifFile({
    width: 10,
    height: 8,
    globalTable,
    frames: [
      { width: 2, height: 1, pixels: [0, 1], minCodeSize: 2, gce: { delay: 7, disposal: 2 } },
      {
        left: 3,
        top: 4,
        width: 1,
        height: 2,
        pixels: [3, 2],
        minCodeSize: 2,
        localTable,
        interlaced: true,
        gce: { delay: 0, disposal: 3, transparentIndex: 2 },
      },
      { width: 1, height: 1, pixels: [1], minCodeSize: 2 },
    ],
  });
  const gif = parseGif(bytes);
  assert.equal(gif.width, 10, "logical screen width");
  assert.equal(gif.height, 8, "logical screen height");
  assert.equal(gif.repeat, 0, "no loop extension → plays once");
  assert.equal(gif.images.length, 3, "three images");
  const [a, b, c] = gif.images as [GifImage, GifImage, GifImage];

  assert.deepEqual(
    [a.left, a.top, a.width, a.height, a.interlaced],
    [0, 0, 2, 1, false],
    "first image's descriptor",
  );
  assert.deepEqual([a.delay, a.disposal, a.transparentIndex], [70, 2, undefined], "first GCE");
  assert.deepEqual(a.colorTable, { offset: 13, entries: 2 }, "first image uses the global table");

  assert.deepEqual(
    [b.left, b.top, b.width, b.height, b.interlaced],
    [3, 4, 1, 2, true],
    "second image's descriptor",
  );
  assert.deepEqual([b.delay, b.disposal, b.transparentIndex], [0, 3, 2], "second GCE");
  assert.equal(b.colorTable?.entries, 4, "second image has its own table");
  assert.deepEqual(
    Array.from(bytes.subarray(b.colorTable.offset, b.colorTable.offset + 12)),
    localTable,
    "the local table's offset points at it",
  );
  assert.deepEqual(Array.from(decodeGifImage(bytes, b)), [3, 2], "second image's pixels");

  // A GCE governs only the image right after it.
  assert.deepEqual(
    [c.delay, c.disposal, c.transparentIndex],
    [undefined, undefined, undefined],
    "an image without its own GCE inherits nothing",
  );
});

// The sizes Chromium gives the same files as their naturalWidth × naturalHeight.
test("the first image enlarges a logical screen it overruns, and no other does", () => {
  const image = (left: number, top: number, width: number, height: number) => ({
    left,
    top,
    width,
    height,
    pixels: new Uint8Array(width * height),
    minCodeSize: 2,
  });
  const sizeOf = (width: number, height: number, ...frames: ReturnType<typeof image>[]) => {
    const gif = parseGif(gifFile({ width, height, frames }));
    return [gif.width, gif.height];
  };
  const small = image(0, 0, 20, 20);

  assert.deepEqual(sizeOf(0, 0, image(0, 0, 40, 40), small), [40, 40], "0×0");
  assert.deepEqual(sizeOf(1, 1, image(0, 0, 40, 40), small), [40, 40], "1×1");
  assert.deepEqual(sizeOf(20, 60, image(0, 0, 40, 40), small), [40, 60], "too narrow only");
  assert.deepEqual(sizeOf(60, 20, image(0, 0, 40, 40), small), [60, 40], "too short only");
  assert.deepEqual(sizeOf(0, 60, image(0, 0, 40, 40), small), [40, 60], "zero width only");
  assert.deepEqual(sizeOf(60, 0, image(0, 0, 40, 40), small), [60, 40], "zero height only");
  assert.deepEqual(sizeOf(20, 20, image(10, 5, 40, 40), small), [50, 45], "larger, with an offset");
  assert.deepEqual(
    sizeOf(45, 45, image(10, 2, 40, 40), small),
    [50, 45],
    "pushed out by its offset",
  );
  assert.deepEqual(sizeOf(20, 20, image(30, 30, 10, 10), small), [40, 40], "wholly outside");

  assert.deepEqual(
    sizeOf(60, 60, image(5, 5, 40, 40), small),
    [60, 60],
    "a screen that fits stays",
  );
  assert.deepEqual(sizeOf(20, 20, small, image(0, 0, 40, 40)), [20, 20], "a later, larger image");
  assert.deepEqual(sizeOf(20, 20, small, image(15, 15, 20, 20)), [20, 20], "a later one's offset");
});

// Extensions are skipped by their sub-block structure, whatever they are, so
// one this parser doesn't know about doesn't hide the frames after it.
test("frames after an unknown extension are kept", () => {
  const frame = { width: 1, height: 1, pixels: [1], minCodeSize: 2 };
  const unknownExtension = [0x21, 0x99, 3, 1, 2, 3, 2, 4, 5, 0];
  const comment = [0x21, 0xfe, 5, ...Array.from("hello", (ch) => ch.charCodeAt(0)), 0];
  const bytes = Uint8Array.from([
    ...gifFile({ width: 1, height: 1, globalTable: [0, 0, 0, 9, 9, 9], frames: [frame] }).subarray(
      0,
      -1,
    ),
    ...unknownExtension,
    ...comment,
    ...frameBytes({ ...frame, gce: { delay: 5 } }),
    0x3b,
  ]);
  const gif = parseGif(bytes);
  assert.equal(gif.images.length, 2, "frames after an unknown extension are kept");
  assert.equal(gif.images[1]!.delay, 50, "and keep their GCE");
});

// A plain-text block is a graphic rendering block too: a GCE before it is its
// own, not the next image's.
test("a plain-text block takes the gce before it", () => {
  const plainText = [0x21, 0x01, 12, ...Array.from({ length: 12 }, () => 0), 2, 65, 66, 0];
  const bytes = Uint8Array.from([
    ...gifFile({ width: 1, height: 1, globalTable: [0, 0, 0, 9, 9, 9], frames: [] }).subarray(
      0,
      -1,
    ),
    0x21,
    0xf9,
    4,
    0,
    50,
    0,
    0,
    0,
    ...plainText,
    ...frameBytes({ width: 1, height: 1, pixels: [1], minCodeSize: 2 }),
    0x3b,
  ]);
  assert.equal(parseGif(bytes).images[0]!.delay, undefined, "the plain text took the GCE");
});

// The looping extension: count 0 is forever, N is N repeats; ANIMEXTS1.0 is
// the same extension, other application extensions are not, and only the first
// looping extension counts.
test("the looping extension sets the repeat count", () => {
  const app = (id: string, data: number[]) => [
    0x21,
    0xff,
    id.length,
    ...Array.from(id, (ch) => ch.charCodeAt(0)),
    ...data,
    0,
  ];
  const frame = { width: 1, height: 1, pixels: [1], minCodeSize: 2 };
  const repeatOf = (before: number[]) =>
    parseGif(gifFile({ width: 1, height: 1, frames: [frame], before })).repeat;
  assert.equal(repeatOf(app("NETSCAPE2.0", [3, 1, 0, 0])), Infinity, "count 0 → forever");
  assert.equal(repeatOf(app("NETSCAPE2.0", [3, 1, 3, 0])), 3, "count 3 → three repeats");
  assert.equal(repeatOf(app("NETSCAPE2.0", [3, 1, 0, 1])), 256, "the count is 16-bit");
  assert.equal(repeatOf(app("ANIMEXTS1.0", [3, 1, 2, 0])), 2, "ANIMEXTS1.0 is the same");
  assert.equal(repeatOf(app("NETSCAPE2.0", [1, 1])), Infinity, "a truncated count → forever");
  assert.equal(repeatOf(app("NETSCAPE2.0", [3, 2, 5, 0])), Infinity, "another sub-block id");
  assert.equal(
    repeatOf([...app("XMP DataXMP", [2, 1, 2]), ...app("NETSCAPE2.0", [3, 1, 4, 0])]),
    4,
    "another application extension first doesn't hide it",
  );
  assert.equal(
    repeatOf([...app("NETSCAPE2.0", [3, 1, 4, 0]), ...app("NETSCAPE2.0", [3, 1, 9, 0])]),
    4,
    "only the first looping extension counts",
  );
});

// A file cut off inside a block keeps the images before it, and an image whose
// descriptor or table is cut short is left out rather than read past the end.
test("a file cut off inside a block keeps the images before it", () => {
  const frame = { width: 2, height: 2, pixels: [1, 0, 0, 1], minCodeSize: 2 };
  const whole = gifFile({
    width: 2,
    height: 2,
    globalTable: [0, 0, 0, 9, 9, 9],
    frames: [frame, { ...frame, localTable: [1, 1, 1, 2, 2, 2] }],
    trailer: false,
  });
  const second = whole.length - frameBytes({ ...frame, localTable: [1, 1, 1, 2, 2, 2] }).length;
  for (let end = second; end < second + 18; end++) {
    const gif = parseGif(whole.subarray(0, end));
    assert.equal(gif.images.length, 1, `cut inside the second image's header at ${end - second}`);
  }
  assert.equal(parseGif(whole.subarray(0, second + 18)).images.length, 2, "data started");
  assert.throws(() => parseGif(whole.subarray(0, 12)), "a truncated header throws");
});

// The shared two-frame fixture cut off at every byte: only a header too short
// to read throws. Past it, an image is kept once its pixel data has started,
// and its pixels are right once the one data byte holding them has arrived.
test("the shared fixture cut off at every byte parses what has arrived", () => {
  const HEADER_END = 13; // "GIF89a" + logical screen descriptor
  const IMAGE_0_DATA = 39; // past GCT, GCE, descriptor, LZW code size and block length
  const IMAGE_0_END = 40; // its one LZW data byte
  const IMAGE_1_DATA = 62;
  const IMAGE_1_END = 63;
  assert.equal(GIF[IMAGE_0_DATA - 12], 0x2c, "fixture: image 0's descriptor where expected");
  assert.equal(GIF[IMAGE_1_DATA - 12], 0x2c, "fixture: image 1's descriptor where expected");

  for (let cut = 0; cut <= GIF.length; cut++) {
    const bytes = GIF.subarray(0, cut);
    if (cut < HEADER_END) {
      assert.throws(() => parseGif(bytes), /truncated/, `cut at ${cut} bytes throws`);
      continue;
    }
    const gif = parseGif(bytes);
    const wanted = cut >= IMAGE_1_DATA ? 2 : cut >= IMAGE_0_DATA ? 1 : 0;
    assert.equal(gif.images.length, wanted, `cut at ${cut} bytes keeps ${wanted} image(s)`);
    const decoded = gif.images.map((image) => [...decodeGifImage(bytes, image)]);
    for (const [i, pixels] of decoded.entries()) {
      assert.equal(pixels.length, 2, `cut at ${cut} bytes: image ${i} has all its pixels`);
      assert.equal(gif.images[i]!.delay, 100, `cut at ${cut} bytes: image ${i} keeps its delay`);
    }
    if (cut >= IMAGE_0_END) assert.deepEqual(decoded[0], [0, 1], `cut at ${cut}: image 0 whole`);
    if (cut >= IMAGE_1_END) assert.deepEqual(decoded[1], [1, 0], `cut at ${cut}: image 1 whole`);
  }
});

// gifuct-js decoded GIFs before this module did, and was checked against it
// case for case on the corpus below: well-formed streams, and damaged ones —
// random bytes overwriting the LZW data, or the file cut off inside it. Both
// produced the same frame metadata and indices (save where gifuct ran out of
// memory on a code that names itself). The digest of those results is pinned
// here so a change to what this decoder outputs for any of them shows up.
test("the corpus decodes to the same pixels as the previous decoder", () => {
  const random = rng(10);
  // FNV-1a over every frame's metadata and pixels, across the whole corpus.
  let digest = 0x811c9dc5;
  const mix = (value: number) => {
    digest = Math.imul(digest ^ (value & 0xff), 0x01000193) >>> 0;
    digest = Math.imul(digest ^ ((value >>> 8) & 0xff), 0x01000193) >>> 0;
  };
  let frameCount = 0;
  const record = (bytes: Uint8Array) => {
    const gif = parseGif(bytes);
    mix(gif.images.length);
    for (const image of gif.images) {
      frameCount++;
      for (const field of [image.left, image.top, image.width, image.height, image.interlaced]) {
        mix(Number(field));
      }
      for (const field of [image.delay, image.disposal, image.transparentIndex]) {
        mix(field === undefined ? 0xffff : field);
      }
      for (const pixel of decodeGifImage(bytes, image)) mix(pixel);
    }
  };

  for (let trial = 0; trial < 60; trial++) {
    const minCodeSize = 2 + Math.floor(random() * 7);
    const colors = 1 << minCodeSize;
    const width = 1 + Math.floor(random() * 90);
    const height = 1 + Math.floor(random() * 90);
    const frames = Array.from({ length: 1 + Math.floor(random() * 3) }, () => ({
      left: Math.floor(random() * 5),
      top: Math.floor(random() * 5),
      width,
      height,
      pixels: (random() < 0.5 ? randomPixels : runPixels)(random, width * height, colors),
      minCodeSize,
      interlaced: random() < 0.3,
      blockSize: 1 + Math.floor(random() * 255),
      gce: {
        delay: Math.floor(random() * 20),
        disposal: Math.floor(random() * 4),
        ...(random() < 0.5 ? { transparentIndex: Math.floor(random() * colors) } : {}),
      },
      lzw: {
        deferredClear: random() < 0.3,
        ...(random() < 0.2 ? { clearEvery: 1 + Math.floor(random() * 500) } : {}),
      },
    }));
    const bytes = gifFile({
      width: width + 5,
      height: height + 5,
      globalTable: Array.from({ length: colors * 3 }, () => Math.floor(random() * 256)),
      frames,
    });
    record(bytes);

    // Corrupt the last frame's LZW data — keeping the sub-block length bytes,
    // so the container still parses — or cut the file inside it.
    const lastData = parseGif(bytes).images.at(-1)!.dataOffset;
    const corrupt = bytes.slice();
    for (let i = lastData + 1; i < corrupt.length - 2; i++) {
      if (random() < 0.05 && (i - lastData) % (frames.at(-1)!.blockSize + 1) !== 0) {
        corrupt[i] = Math.floor(random() * 256);
      }
    }
    record(corrupt);
    const cut = lastData + 1 + Math.floor(random() * (bytes.length - lastData - 2));
    record(bytes.subarray(0, cut));
  }
  assert.equal(frameCount, 384, "the corpus is the one that was checked");
  assert.equal(digest.toString(16), "f544f933", "the corpus decodes as it did under gifuct-js");
});
