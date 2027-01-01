// Headless tests for the GIF decode + frame-source handoff.
//
// Run: `npm test`.
//
// Node has no canvas APIs, so we install the software canvas from
// ../test/fakeCanvas — enough of OffscreenCanvas / createImageBitmap / ImageData
// to composite for real. That means this test covers both the *bookkeeping*
// (frame count, monotonic cumulative-time array, duration, delay normalisation)
// and the actual pixels the frame source produces for a real GIF decoded by
// ./gif. The disposal state machine itself is pinned against the all-bitmap
// path in frameSource.test.ts.

import assert from "node:assert/strict";

import { test } from "vitest";

import { copyFrame, installFakeCanvas, pixelAt } from "../test/fakeCanvas.ts";
import { gifFile, rng, type TestFrame } from "../test/gifEncoder.ts";
import { GIF, gifBytes } from "../test/gifFixture.ts";
import { parseGif } from "./gif.ts";
import {
  assertDecodeBudget,
  computeMaxDecodeBytes,
  DecodeBudgetError,
  DEFAULT_MAX_DECODE_BYTES,
  MAX_DECODE_BYTES,
  MIN_MAX_DECODE_BYTES,
  SHORT_DELAY_MS,
  normalizeDelay,
  playbackOverheadBytes,
} from "./types.ts";

installFakeCanvas();

const { compressedGifPeakBytes, decode, decodeGif, gifPeakBytes } = await import("./decode.ts");
const { NotAnimatedError } = await import("./types.ts");
const { DISPOSE_BACKGROUND, DISPOSE_NONE, DISPOSE_PREVIOUS } = await import("./frameSource.ts");
type StepShape = import("./frameSource.ts").StepShape;

const black: [number, number, number, number] = [0, 0, 0, 255];
const white: [number, number, number, number] = [255, 255, 255, 255];

// The fixture (see ../test/gifFixture) is 2×1, black/white, swapped between two
// frames, each with a 10-centisecond delay and no loop extension.
test("the fixture decodes to two frames with the right timing and pixels", async () => {
  const { frames, source, duration, repeat } = await decode(gifBytes());

  assert.equal(frames.length, 2, "frame count");
  assert.equal(source.frameCount, 2, "frame source frame count");
  assert.equal(source.width, 2, "frame source width");
  assert.equal(source.height, 1, "frame source height");

  // No NETSCAPE2.0 application extension → the GIF plays through once.
  assert.equal(repeat, 0, "GIF without a loop extension does not repeat");

  // 10 cs is 100 ms, which is above the short-delay rule.
  assert.equal(frames[0]!.delay, 100, "frame 0 delay (ms)");
  assert.equal(frames[1]!.delay, 100, "frame 1 delay (ms)");

  // End-of-frame cumulative convention: monotonically increasing.
  assert.equal(frames[0]!.time, 100, "frame 0 cumulative time");
  assert.equal(frames[1]!.time, 200, "frame 1 cumulative time");
  assert.ok(frames[1]!.time > frames[0]!.time, "time array is monotonic");

  // duration == final cumulative time.
  assert.equal(duration, 200, "duration");

  // Pixels: the GIF is 2×1 black/white, swapped between the two frames. Frame 0
  // is a keyframe (index 0 always is) and comes back directly; frame 1 has to be
  // recomposited from it — the two paths must agree with the source bytes.
  const frame0 = await copyFrame(source, 0);
  assert.deepEqual(pixelAt(frame0, 0, 0), black, "frame 0 left pixel is black");
  assert.deepEqual(pixelAt(frame0, 1, 0), white, "frame 0 right pixel is white");

  const frame1 = await copyFrame(source, 1);
  assert.deepEqual(pixelAt(frame1, 0, 0), white, "frame 1 left pixel is white");
  assert.deepEqual(pixelAt(frame1, 1, 0), black, "frame 1 right pixel is black");

  // Seeking back to a keyframe must not disturb the recomposited frame.
  const frame0Again = await copyFrame(source, 0);
  assert.deepEqual(pixelAt(frame0Again, 0, 0), black, "frame 0 still correct after a seek");

  source.close();
});

// The extension after the GCT carries a 16-bit count: 0 is forever, N is N
// repeats *after* the first play (N + 1 plays, the reading both engines
// implement). `ANIMEXTS1.0` is the same extension under its other identifier.
/** The 2-frame fixture with `id` declaring `count` repeats. */
// prettier-ignore
const loopingGif = (id: string, count: number) => new Uint8Array([
  0x47, 0x49, 0x46, 0x38, 0x39, 0x61,             // "GIF89a"
  0x02, 0x00, 0x01, 0x00, 0x80, 0x00, 0x00,       // LSD: 2×1, global colour table (2)
  0x00, 0x00, 0x00, 0xff, 0xff, 0xff,             // GCT: black, white
  0x21, 0xff, 0x0b,                               // app extension, block size 11
  ...Array.from(id, (c) => c.charCodeAt(0)),         // "NETSCAPE2.0" / "ANIMEXTS1.0"
  0x03, 0x01, count & 0xff, count >> 8, 0x00,     // sub-block: id 1, loop count, terminator
  0x21, 0xf9, 0x04, 0x00, 0x0a, 0x00, 0x00, 0x00, // GCE frame 0: delay=10cs
  0x2c, 0x00, 0x00, 0x00, 0x00, 0x02, 0x00, 0x01, 0x00, 0x00, // image desc 0
  0x02, 0x02, 0x44, 0x0a, 0x00,                   // LZW: pixels [0,1]
  0x21, 0xf9, 0x04, 0x00, 0x0a, 0x00, 0x00, 0x00, // GCE frame 1: delay=10cs
  0x2c, 0x00, 0x00, 0x00, 0x00, 0x02, 0x00, 0x01, 0x00, 0x00, // image desc 1
  0x02, 0x02, 0x0c, 0x0a, 0x00,                   // LZW: pixels [1,0]
  0x3b,                                           // trailer
]);

const decodeLooping = async (id: string, count: number) => {
  const bytes = loopingGif(id, count);
  return decode(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
};

test("the looping application extension sets the repeat count", async () => {
  const looping = await decodeLooping("NETSCAPE2.0", 0);
  assert.equal(looping.frames.length, 2, "looping GIF still decodes 2 frames");
  assert.equal(looping.repeat, Infinity, "NETSCAPE2.0 count 0 → loops forever");
  looping.source.close();

  // A finite count is carried through instead of being flattened to "it loops":
  // the browser plays such a GIF count + 1 times and then stops.
  const thrice = await decodeLooping("NETSCAPE2.0", 3);
  assert.equal(thrice.repeat, 3, "NETSCAPE2.0 count 3 → three repeats");
  thrice.source.close();

  const netscapeOnce = await decodeLooping("NETSCAPE2.0", 1);
  assert.equal(netscapeOnce.repeat, 1, "NETSCAPE2.0 count 1 → one repeat, not forever");
  netscapeOnce.source.close();

  const animexts = await decodeLooping("ANIMEXTS1.0", 0);
  assert.equal(animexts.repeat, Infinity, "ANIMEXTS1.0 is the same extension");
  animexts.source.close();
});

// A GIF's colour table may be shorter than the indices its pixels name (a
// malformed file, or a local table smaller than its own maximum). Padding the
// palette to the full 256 entries makes such a pixel opaque black with no
// bounds check in the per-pixel expansion loop.
test("the palette covers every index a pixel byte can name", async () => {
  const decoded = await decode(gifBytes());
  const patch = decoded.source.detach!().steps[0]!.patch;
  assert.equal(patch?.kind, "indexed", "GIF frames are indexed patches");
  const { palette } = patch;
  assert.equal(palette.length, 256, "palette spans every index a byte holds");
  // The fixture declares two colours; everything past them is opaque black.
  const rgba = new Uint8Array(palette.buffer);
  assert.deepEqual(Array.from(rgba.subarray(0, 8)), [...black, ...white], "declared colours");
  assert.deepEqual(
    Array.from(rgba.subarray(8)),
    Array.from({ length: rgba.length - 8 }, (_, i) => (i % 4 === 3 ? 255 : 0)),
    "indices past the declared table are opaque black",
  );
});

// Each frame's palette is built from its own colour table and transparent
// index, and expanded one 32-bit store per pixel. Pin what that produces
// against colours worked out by hand from the file: a transparent index shows
// the frame underneath, a local table overrides the global one, an index past
// a short table is opaque black, and frames sharing a table and transparent
// index share one palette.
test("transparency, local tables and out-of-table indices, pixel by pixel", async () => {
  const red = [255, 0, 0, 255];
  const green = [0, 255, 0, 255];
  const blue = [0, 0, 255, 255];
  const yellow = [255, 255, 0, 255];
  const bytes = gifFile({
    width: 3,
    height: 2,
    globalTable: [255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 0], // red, green, blue, yellow
    frames: [
      { width: 3, height: 2, pixels: [0, 1, 2, 3, 2, 1], gce: { delay: 10 } },
      // Same size, index 1 transparent: only the 0s and 2s paint.
      {
        width: 3,
        height: 2,
        pixels: [1, 1, 0, 2, 1, 1],
        gce: { delay: 10, transparentIndex: 1 },
      },
      // Same table and transparent index as the frame before.
      {
        width: 3,
        height: 2,
        pixels: [1, 3, 1, 1, 1, 1],
        gce: { delay: 10, transparentIndex: 1 },
      },
      // A two-colour local table (white, black) and pixels naming indices 2
      // and 3, past its end.
      {
        left: 1,
        width: 2,
        height: 1,
        pixels: [3, 0],
        localTable: [255, 255, 255, 0, 0, 0],
        minCodeSize: 2,
        gce: { delay: 10 },
      },
    ],
  });
  const decoded = await decode(bytes.buffer.slice(0) as ArrayBuffer);
  const rows = async (i: number) => {
    const frame = await copyFrame(decoded.source, i);
    return [0, 1].map((y) => [0, 1, 2].map((x) => pixelAt(frame, x, y)));
  };
  assert.deepEqual(
    await rows(0),
    [
      [red, green, blue],
      [yellow, blue, green],
    ],
    "frame 0",
  );
  assert.deepEqual(
    await rows(1),
    [
      [red, green, red],
      [blue, blue, green],
    ],
    "frame 1",
  );
  assert.deepEqual(
    await rows(2),
    [
      [red, yellow, red],
      [blue, blue, green],
    ],
    "frame 2",
  );
  assert.deepEqual(
    await rows(3),
    [
      [red, black, white],
      [blue, blue, green],
    ],
    "frame 3: past a short local table is opaque black",
  );
  const steps = decoded.source.detach!().steps;
  const palettes = steps.map((step) => (step.patch as { palette: Uint32Array }).palette);
  assert.notEqual(palettes[0], palettes[1], "a different transparent index, its own palette");
  assert.equal(palettes[1], palettes[2], "same table and transparent index share a palette");
  assert.equal(new Uint8Array(palettes[1]!.buffer)[4 + 3], 0, "the transparent entry is clear");
});

// Both engines show any frame declaring ≤10 ms for 100 ms (the historic GIF
// workaround, applied to every animated format). A missing or nonsensical delay
// lands on the same value rather than escaping as NaN.
test("normalizeDelay applies the browser's short-delay rule", () => {
  for (const [declared, expected] of [
    [0, 100],
    [1, 100],
    [10, 100],
    [11, 11],
    [20, 20],
    [100, 100],
    [1000, 1000],
  ] as const) {
    assert.equal(normalizeDelay(declared), expected, `normalizeDelay(${declared})`);
  }
  for (const missing of [undefined, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(normalizeDelay(missing), SHORT_DELAY_MS, `normalizeDelay(${String(missing)})`);
  }
});

// 1 cs is 10 ms; the browser plays it at 100 ms, so we must too, or the
// overlay races 5× ahead of the <img> it replaced.
test("a GIF whose frames declare 1 centisecond plays at 100ms", async () => {
  const oneCentisecond = new Uint8Array(GIF);
  oneCentisecond[23] = 0x01; // GCE frame 0 delay byte: 10cs → 1cs
  oneCentisecond[46] = 0x01; // GCE frame 1 delay byte: 10cs → 1cs
  const fast = await decode(oneCentisecond.buffer.slice(0));
  assert.deepEqual(
    fast.frames.map((f) => f.delay),
    [100, 100],
    "a 1cs declared delay plays at the browser's 100ms, not a 20ms floor",
  );
  assert.equal(fast.duration, 200, "duration follows the normalised delays");
  fast.source.close();
});

// A GCE is optional: GIF87a has none, and GIF89a encoders omit it on frames
// needing neither transparency nor a delay. The frame then has no `delay`,
// `disposal` or `transparentIndex`, and a missing delay used to make every
// cumulative time NaN — a mounted player stuck on the last frame.
// prettier-ignore
const NO_GCE_GIF = new Uint8Array([
  0x47, 0x49, 0x46, 0x38, 0x39, 0x61,             // "GIF89a"
  0x02, 0x00, 0x01, 0x00, 0x80, 0x00, 0x00,       // LSD: 2×1, global colour table (2)
  0x00, 0x00, 0x00, 0xff, 0xff, 0xff,             // GCT: black, white
  0x2c, 0x00, 0x00, 0x00, 0x00, 0x02, 0x00, 0x01, 0x00, 0x00, // image desc 0 (no GCE)
  0x02, 0x02, 0x44, 0x0a, 0x00,                   // LZW: pixels [0,1]
  0x2c, 0x00, 0x00, 0x00, 0x00, 0x02, 0x00, 0x01, 0x00, 0x00, // image desc 1 (no GCE)
  0x02, 0x02, 0x0c, 0x0a, 0x00,                   // LZW: pixels [1,0]
  0x3b,                                           // trailer
]);

test("a GIF with no Graphic Control Extension still decodes", async () => {
  const noGce = await decode(NO_GCE_GIF.buffer.slice(0));
  assert.equal(noGce.frames.length, 2, "GCE-less GIF decodes both frames");
  assert.deepEqual(
    noGce.frames.map((f) => f.delay),
    [100, 100],
    "an absent delay becomes the browser's 100ms",
  );
  assert.ok(
    noGce.frames.every((f) => Number.isFinite(f.time)),
    "every cumulative time is finite",
  );
  assert.equal(noGce.duration, 200, "duration is positive and finite");

  // The pixels still decode: an absent disposal method is method 0 (leave the
  // canvas alone), and an absent transparent index means no transparency.
  const noGce0 = await copyFrame(noGce.source, 0);
  assert.deepEqual(pixelAt(noGce0, 0, 0), black, "GCE-less frame 0 left pixel is black");
  const noGce1 = await copyFrame(noGce.source, 1);
  assert.deepEqual(pixelAt(noGce1, 0, 0), white, "GCE-less frame 1 left pixel is white");
  noGce.source.close();
});

// Bytes matching no animated sniffer and lacking a GIF signature must throw
// NotAnimatedError (not parseGIF's opaque failure) so the content script can
// say "Not an animated image" rather than a generic error.
test("non-animated bytes throw a typed error", async () => {
  const notAnimated = new Uint8Array([0x89, 0x50, 0x4e, 0x47]); // a PNG signature, no APNG chunks
  await assert.rejects(
    () => decode(notAnimated.buffer.slice(0)),
    (err: unknown) => err instanceof NotAnimatedError,
    "non-animated bytes throw NotAnimatedError",
  );
});

// The compositing loop checks the signal once per frame, so an already-aborted
// signal bails on the first frame with a standard AbortError rather than
// compositing the whole GIF.
test("a pre-aborted signal cancels the decode", async () => {
  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(
    () => decode(gifBytes(), aborted.signal),
    (err: unknown) => err instanceof DOMException && err.name === "AbortError",
    "an aborted signal rejects the decode with AbortError",
  );
});

// `navigator.deviceMemory` is Chromium-only, so the fallback has to be the
// static default; where it is available the ceiling is a share of the reported
// RAM, floored so a small machine can still play an ordinary animation and
// capped so a large one doesn't go back to promising gigabytes.
test("the decode ceiling adapts to the machine", () => {
  assert.equal(
    computeMaxDecodeBytes(undefined),
    DEFAULT_MAX_DECODE_BYTES,
    "no deviceMemory (Firefox) falls back to the static default",
  );
  assert.equal(
    computeMaxDecodeBytes(8),
    DEFAULT_MAX_DECODE_BYTES,
    "the largest deviceMemory the spec reports is capped at the static default",
  );
  assert.equal(
    computeMaxDecodeBytes(4),
    4 * 1024 ** 3 * 0.15,
    "a mid-range machine gets its share of RAM",
  );
  assert.equal(
    computeMaxDecodeBytes(0.25),
    MIN_MAX_DECODE_BYTES,
    "the smallest deviceMemory is floored, not shrunk to nothing",
  );
  const ceilings = [0.25, 0.5, 1, 2, 4, 8].map((gib) => computeMaxDecodeBytes(gib));
  assert.deepEqual(
    ceilings,
    ceilings.toSorted((a, b) => a - b),
    "more RAM never means a smaller ceiling",
  );
  assert.ok(
    MAX_DECODE_BYTES >= MIN_MAX_DECODE_BYTES && MAX_DECODE_BYTES <= DEFAULT_MAX_DECODE_BYTES,
    "the resolved ceiling stays inside the floor/default band",
  );
});

// The budget is the bytes a decode will RETAIN — keyframe bitmaps plus the
// patches between them — rather than 4 bytes per canvas pixel per frame. Tests
// pass an explicit limit so they don't depend on the RAM of the machine running
// them.
const LIMIT = 1_000_000_000;

test("the decode budget rejects an oversized image", () => {
  assert.throws(
    () => assertDecodeBudget(LIMIT + 1, LIMIT),
    (err: unknown) => err instanceof DecodeBudgetError,
    "an over-budget image throws DecodeBudgetError",
  );
  assert.doesNotThrow(() => assertDecodeBudget(LIMIT, LIMIT), "the ceiling itself passes");
});

// The size travels with the error so the toast can say why the image was
// refused, rather than leaving the user to guess how far over it was.
test("the budget error carries the estimated size", () => {
  const budgetErr = (() => {
    try {
      assertDecodeBudget(1_800_000_000, LIMIT);
    } catch (err) {
      return err as DecodeBudgetError;
    }
    return undefined;
  })();
  assert.equal(budgetErr?.bytes, 1_800_000_000, "the error carries the estimated size");
  assert.match(budgetErr.message, /1\.8 GB/, "the message reports the size in human units");
});

// The estimate is built from the frames' own image descriptors, which parseGIF
// hands over without decompressing anything, so an over-budget GIF is refused
// before a single pixel is expanded.
const u16 = (n: number) => [n & 0xff, (n >> 8) & 0xff];
/**
 * A GIF declaring `count` image blocks of `w`×`h` on a `screen`×`screen` logical
 * screen. The LZW payload is the fixture's, which decodes to two pixels, so only
 * a case that is meant to decode needs a descriptor that agrees with it — one
 * that is refused never gets that far.
 */
const gifOf = (screen: number, count: number, w: number, h: number) => {
  const head = new Uint8Array(GIF.slice(0, 19)); // header + LSD + global colour table
  head.set([...u16(screen), ...u16(screen)], 6);
  // prettier-ignore
  const frameBlock = [
    0x21, 0xf9, 0x04, 0x00, 0x0a, 0x00, 0x00, 0x00, // GCE: delay=10cs
    0x2c, 0x00, 0x00, 0x00, 0x00,                   // image descriptor, at 0,0…
    ...u16(w), ...u16(h), 0x00,                     // …sized w×h
    0x02, 0x02, 0x44, 0x0a, 0x00,                   // LZW: pixels [0,1]
  ];
  const bytes = Uint8Array.from([
    ...head,
    ...Array.from({ length: count }, () => frameBlock).flat(),
    0x3b,
  ]);
  return bytes.buffer.slice(0);
};

// 100 full-canvas 4000×4000 patches: 1.6 Gpx, ~1.6 GB of indexed pixels alone.
test("an over-budget GIF is rejected before decompression", async () => {
  await assert.rejects(
    () => decode(gifOf(4000, 100, 4000, 4000)),
    (err: unknown) => err instanceof DecodeBudgetError,
    "an over-budget GIF is rejected before decompression",
  );
});

// Twice the block count over a large canvas, but as the small patches real GIFs
// are made of. Costing each block at the logical screen instead put this at
// 1.6 GB and refused it; the patches actually decompress to 400 bytes.
test("small patches on a large canvas are not refused", async () => {
  const patched = await decode(gifOf(1000, 200, 2, 1));
  assert.equal(patched.frames.length, 200, "small patches on a large canvas are not refused");
});

// Each frame's LZW output is written straight into the buffer kept for it, so
// the peak is what is retained, with no per-pixel transient on top. 300
// full-canvas 1000×1000 frames retain ~0.4 GB of indexed pixels and keyframes;
// costing a decompression transient for every frame at once put them at ~2.7 GB
// and refused a GIF that fits.
test("the peak is what is retained", () => {
  const rects = Array.from({ length: 300 }, (): StepShape => ({
    width: 1000,
    height: 1000,
    dispose: DISPOSE_NONE,
  }));
  const keyframes = Math.ceil(300 / 16);
  assert.equal(
    gifPeakBytes(1000, 1000, rects),
    300 * 1000 * 1000 + keyframes * 4 * 1000 * 1000 + playbackOverheadBytes(1000, 1000),
    "the peak is what is retained, the player's cache and canvases included",
  );
});

// A frame that reverts to the one before keeps a snapshot of its rect when it is
// a keyframe, for the player's lifetime; the GIF's descriptors say which those
// are before anything is decompressed.
test("revert snapshots are costed", () => {
  const rects = Array.from({ length: 32 }, (): StepShape => ({
    width: 100,
    height: 100,
    dispose: DISPOSE_PREVIOUS,
  }));
  const plain = rects.map((rect): StepShape => ({ ...rect, dispose: DISPOSE_NONE }));
  assert.equal(
    gifPeakBytes(1000, 1000, rects) - gifPeakBytes(1000, 1000, plain),
    // Frames 0 and 16 keep theirs; one more is held while a frame is drawn.
    3 * 100 * 100 * 4,
    "revert snapshots are costed",
  );
});

/** What the GIF in `bytes` costs to play, its frames kept decompressed or compressed. */
const peaksOf = (bytes: Uint8Array) => {
  const { width, height, images } = parseGif(bytes);
  const shapes = images.map((image): StepShape => ({
    width: image.width,
    height: image.height,
    dispose:
      image.disposal === 2
        ? DISPOSE_BACKGROUND
        : image.disposal === 3
          ? DISPOSE_PREVIOUS
          : DISPOSE_NONE,
  }));
  return {
    decompressed: gifPeakBytes(width, height, shapes),
    compressed: compressedGifPeakBytes(bytes.byteLength, width, height, shapes),
  };
};

// Compressed, a GIF costs the file, twice while a worker has it, and a buffer for
// one patch, in place of every patch's pixels.
test("a compressed GIF is costed by its file", () => {
  const rects = [30, 20].map((width): StepShape => ({ width, height: 10, dispose: DISPOSE_NONE }));
  assert.equal(
    compressedGifPeakBytes(1234, 30, 10, rects),
    2 * 1234 + 30 * 10 + (gifPeakBytes(30, 10, rects) - 50 * 10),
  );
});

test("a GIF is kept compressed only when it wouldn't fit otherwise", async () => {
  const frames = Array.from({ length: 20 }, (_, i): TestFrame => ({
    width: 40,
    height: 30,
    pixels: new Uint8Array(40 * 30).fill(i % 4),
    minCodeSize: 2,
  }));
  const bytes = gifFile({ width: 40, height: 30, frames });
  const { decompressed, compressed } = peaksOf(bytes);
  assert.ok(compressed < decompressed, "compressing saves something here");

  const kinds = async (limit: number) => {
    const { source } = await decodeGif(bytes.slice().buffer, undefined, limit);
    return new Set(source.detach!().steps.map((step) => step.patch?.kind));
  };
  assert.deepEqual(await kinds(decompressed), new Set(["indexed"]), "one that just fits");
  assert.deepEqual(await kinds(decompressed - 1), new Set(["lzw"]), "one that just doesn't");
  assert.deepEqual(await kinds(compressed), new Set(["lzw"]), "one that only just fits so");
  await assert.rejects(
    () => kinds(compressed - 1),
    (err: unknown) => err instanceof DecodeBudgetError && err.bytes === decompressed,
    "one that fits neither way is refused",
  );
});

// 30 frames of 4000×4000 fit compressed, as they are all but empty, but drawing
// 15 of them for one seek would hold up the page for seconds.
test("a GIF too slow to decompress while it plays is refused", async () => {
  const shapes = Array.from({ length: 30 }, (): StepShape => ({
    width: 4000,
    height: 4000,
    dispose: DISPOSE_NONE,
  }));
  assert.ok(compressedGifPeakBytes(1000, 4000, 4000, shapes) < DEFAULT_MAX_DECODE_BYTES);
  await assert.rejects(
    () => decodeGif(gifOf(4000, 30, 4000, 4000), undefined, DEFAULT_MAX_DECODE_BYTES),
    (err: unknown) => err instanceof DecodeBudgetError,
  );
});

// The same file kept both ways has to play alike: every disposal method,
// transparency, interlacing, local tables and partial frames, and files that are
// damaged or cut short, in every order playback asks for frames.
test("a compressed GIF shows the same pixels as a decompressed one", async () => {
  const random = rng(7);
  const below = (n: number) => Math.floor(random() * n);
  const table = (entries: number) => Array.from({ length: entries * 3 }, () => below(256));
  const WIDTH = 48;
  const HEIGHT = 36;
  const COUNT = 36;

  for (let trial = 0; trial < 12; trial++) {
    const frames = Array.from({ length: COUNT }, (_, i): TestFrame => {
      const whole = i === 0 || random() < 0.6;
      const left = whole ? 0 : below(WIDTH - 1);
      const top = whole ? 0 : below(HEIGHT - 1);
      const width = whole ? WIDTH : 1 + below(WIDTH - left + 4); // some reach past the edge
      const height = whole ? HEIGHT : 1 + below(HEIGHT - top + 4);
      let index = 0;
      const pixels = Uint8Array.from({ length: width * height }, () => {
        if (random() < 0.03) index = below(8);
        return index;
      });
      return {
        left,
        top,
        width,
        height,
        pixels,
        minCodeSize: 3,
        interlaced: random() < 0.3,
        ...(random() < 0.3 ? { localTable: table(8) } : {}),
        gce: {
          delay: 5,
          disposal: below(4),
          ...(random() < 0.6 ? { transparentIndex: below(8) } : {}),
        },
        lzw: random() < 0.1 ? { stopAfter: below(width * height) } : {},
      };
    });
    let bytes = gifFile({ width: WIDTH, height: HEIGHT, globalTable: table(8), frames });
    // Overwrite a few bytes of the second half, or cut the file off inside it.
    const half = bytes.length >> 1;
    if (trial % 3 === 1) {
      for (let i = 0; i < 20; i++) bytes[half + below(half)] = below(256);
    } else if (trial % 3 === 2) {
      bytes = bytes.slice(0, half + below(half));
    }

    const plain = await decodeGif(bytes.slice().buffer, undefined, Infinity);
    const lzw = await decodeGif(bytes.slice().buffer, undefined, peaksOf(bytes).decompressed - 1);
    assert.deepEqual(lzw.frames, plain.frames, `trial ${trial}: timeline`);
    const count = plain.frames.length;
    const order = [
      ...Array.from({ length: count }, (_, i) => i),
      ...Array.from({ length: count }, (_, i) => count - 1 - i),
      ...Array.from({ length: 30 }, () => below(count)),
    ];
    for (const i of order) {
      const [actual, wanted] = [await copyFrame(lzw.source, i), await copyFrame(plain.source, i)];
      assert.deepEqual(actual.data, wanted.data, `trial ${trial}: frame ${i}`);
    }
    assert.equal(lzw.source.detach!().steps[0]!.patch?.kind, "lzw", `trial ${trial}: compressed`);
    plain.source.close();
  }
});

// The player's frame cache and its canvases are full-size whatever the frames
// are, so they are costed for every format: 8 cached frames plus the work,
// staging and overlay canvases.
test("the player's frame cache and canvases are costed for every format", () => {
  assert.equal(playbackOverheadBytes(100, 50), 11 * 100 * 50 * 4, "cache plus three canvases");
});

// A GIF with only a couple of frames on a huge canvas retains almost nothing of
// its own, but the player still holds a full cache of frames that size. Leaving
// that out let a 2-frame 8000×8000 GIF (~0.26 GB of frames, ~3.1 GB to play)
// through a budget it is well over.
test("a large canvas is refused for what playing it costs", async () => {
  await assert.rejects(
    () => decode(gifOf(8000, 2, 2, 1)),
    (err: unknown) => err instanceof DecodeBudgetError,
    "a large canvas is refused for what playing it costs, not just its frames",
  );
});

// A GIF that claims to be 1×1: the first is 3×2 at (1, 1), so the
// canvas is 4×3, and each later one reaches past it. Whatever a frame's disposal,
// only the part of it on the canvas is drawn and undone.
test("a canvas grown to the first frame cuts later frames off at its edges", async () => {
  const solid = (left: number, top: number, width: number, height: number, index: number) => ({
    left,
    top,
    width,
    height,
    pixels: new Uint8Array(width * height).fill(index),
    minCodeSize: 2,
  });
  const PREVIOUS = 3;
  const BACKGROUND = 2;
  const { frames, source } = await decode(
    gifFile({
      width: 1,
      height: 1,
      globalTable: [0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255],
      frames: [
        { ...solid(1, 1, 3, 2, 1), gce: { delay: 10 } },
        { ...solid(3, 2, 5, 5, 2), gce: { delay: 10, disposal: PREVIOUS } }, // partly outside
        { ...solid(9, 9, 5, 5, 2), gce: { delay: 10, disposal: PREVIOUS } }, // wholly outside
        { ...solid(2, 0, 9, 2, 3), gce: { delay: 10, disposal: BACKGROUND } },
        { ...solid(0, 0, 1, 1, 2), gce: { delay: 10 } },
      ],
    }).slice().buffer,
  );
  assert.equal(frames.length, 5, "every frame is kept");
  assert.deepEqual([source.width, source.height], [4, 3], "the canvas holds the first frame");

  const names = new Map([
    ["0,0,0,0", "."],
    ["255,0,0,255", "r"],
    ["0,255,0,255", "g"],
    ["0,0,255,255", "b"],
  ]);
  const picture = async (index: number) => {
    const bitmap = await copyFrame(source, index);
    return [0, 1, 2].map((y) =>
      [0, 1, 2, 3].map((x) => names.get(pixelAt(bitmap, x, y).join()) ?? "?").join(""),
    );
  };
  const wanted = [
    ["....", ".rrr", ".rrr"],
    ["....", ".rrr", ".rrg"],
    ["....", ".rrr", ".rrr"],
    ["..bb", ".rbb", ".rrr"],
    ["g...", ".r..", ".rrr"],
  ];
  // Forwards as it plays, then backwards, which replays from the keyframe.
  for (const index of [0, 1, 2, 3, 4, 3, 2, 1, 0]) {
    assert.deepEqual(await picture(index), wanted[index], `frame ${index}`);
  }
  source.close();
});

// The canvas the first frame asks for is what the budget has to be worked out
// from: a few bytes can ask for 65535×65535, whatever the logical screen says.
test("a canvas grown to the first frame is refused if it is over budget", async () => {
  const claiming = (left: number, top: number, width: number, height: number) => {
    const bytes = gifFile({
      width: 1,
      height: 1,
      frames: [
        { left, top, width: 1, height: 1, pixels: [0], minCodeSize: 2 },
        { width: 1, height: 1, pixels: [0], minCodeSize: 2 },
      ],
    });
    // The first image's size follows the 13-byte header, its separator and offset.
    bytes.set([...u16(width), ...u16(height)], 13 + 5);
    return bytes.slice().buffer;
  };
  const wide = 65535;
  for (const [name, bytes] of [
    ["a huge first frame", claiming(0, 0, wide, wide)],
    ["a tiny first frame, far out", claiming(wide - 1, wide - 1, 1, 1)],
  ] as const) {
    await assert.rejects(
      () => decode(bytes),
      (err: unknown) => err instanceof DecodeBudgetError && (err.bytes ?? 0) > wide * wide * 4 * 11,
      `${name} is refused for the canvas it needs`,
    );
  }
});
