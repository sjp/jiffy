// Headless tests for the animated-WebP decoder.
//
// Covers isAnimatedWebP (pure RIFF/VP8X byte scanning, no canvas needed) and the
// decodeWebP bookkeeping — frame count, monotonic cumulative-time array,
// duration, delay normalisation, and the frame source it hands back — against a
// hand-built minimal 2-frame WebP.
//
// Node can't decode a real VP8 bitstream, so the software canvas treats each
// frame blob as an empty image: the container parsing and the frame/timeline
// wiring are covered here, while the compositing those blobs feed is pinned
// against the all-bitmap path in frameSource.test.ts. Real VP8 pixel output
// needs a browser and is verified manually.

import assert from "node:assert/strict";

import { beforeAll, describe, test } from "vitest";

import { copyFrame, installFakeCanvas, pixelAt } from "../test/fakeCanvas.ts";

installFakeCanvas();

const { isAnimatedWebP, decodeWebP } = await import("./decodeWebP.ts");

// ---- byte-builders --------------------------------------------------------

const enc = new TextEncoder();
const cat = (parts: number[][]): Uint8Array => Uint8Array.from(parts.flat());
const u32le = (n: number): number[] => [
  n & 0xff,
  (n >> 8) & 0xff,
  (n >> 16) & 0xff,
  (n >> 24) & 0xff,
];
const u24le = (n: number): number[] => [n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff];
const fourCC = (s: string): number[] => Array.from(enc.encode(s));
/** A RIFF chunk: fourCC + u32 LE size + payload (+ pad to even). */
const chunk = (cc: string, payload: number[]): number[] => {
  const out = [...fourCC(cc), ...u32le(payload.length), ...payload];
  if (payload.length & 1) out.push(0); // even-boundary padding
  return out;
};
const ab = (u: Uint8Array): ArrayBuffer =>
  u.buffer.slice(u.byteOffset, u.byteOffset + u.byteLength) as ArrayBuffer;

// VP8X payload: flags byte (anim = 0x02) + 3 reserved + (w-1) u24 + (h-1) u24.
const vp8x = (w: number, h: number, animFlag: boolean): number[] => [
  animFlag ? 0x02 : 0x00,
  0,
  0,
  0,
  ...u24le(w - 1),
  ...u24le(h - 1),
];
// ANIM payload: background colour (BGRA) + u16 loop count. Opaque white is what
// libwebp writes by default, and must not reach the canvas.
const anim = (): number[] => [0xff, 0xff, 0xff, 0xff, 0, 0];
// A frame's inner data: a single "VP8 " sub-chunk (content irrelevant — the
// decode is shimmed; makeFrameBlob only reads the leading fourCC).
const vp8FrameData = (): number[] => chunk("VP8 ", [0, 0, 0, 0]);
// ANMF payload: x/y/(w-1)/(h-1) u24, duration u24, flags byte, then frame data.
const anmf = (durationMs: number): number[] => [
  ...u24le(0), // x
  ...u24le(0), // y
  ...u24le(3), // width - 1  → 4px
  ...u24le(3), // height - 1 → 4px
  ...u24le(durationMs),
  0x00, // flags: keep canvas, alpha-blend
  ...vp8FrameData(),
];

const buildWebP = (chunks: number[][]): Uint8Array => {
  const body = cat([fourCC("WEBP"), ...chunks]);
  return cat([fourCC("RIFF"), u32le(body.length), [...body]]);
};
// ---- isAnimatedWebP -------------------------------------------------------

test("a buffer too short for the header is not an animated WebP", () => {
  assert.equal(isAnimatedWebP(new ArrayBuffer(0)), false, "empty buffer");
  assert.equal(isAnimatedWebP(new ArrayBuffer(20)), false, "too short (< 21)");
});

test("a container that isn't RIFF is not an animated WebP", () => {
  // Right length but not a RIFF container.
  const notRiff = cat([
    fourCC("XXXX"),
    u32le(0),
    fourCC("WEBP"),
    Array.from({ length: 9 }, () => 0),
  ]);
  assert.equal(isAnimatedWebP(ab(notRiff)), false, "not RIFF");
});

test("a RIFF that isn't WEBP is not an animated WebP", () => {
  // RIFF but not WEBP.
  const notWebp = cat([
    fourCC("RIFF"),
    u32le(0),
    fourCC("XXXX"),
    Array.from({ length: 9 }, () => 0),
  ]);
  assert.equal(isAnimatedWebP(ab(notWebp)), false, "not WEBP");
});

test("a WEBP whose first chunk isn't VP8X is not an animated WebP", () => {
  // RIFF/WEBP but the first chunk isn't VP8X.
  const noVp8x = buildWebP([
    chunk(
      "VP8 ",
      Array.from({ length: 12 }, () => 0),
    ),
  ]);
  assert.equal(isAnimatedWebP(ab(noVp8x)), false, "no VP8X chunk");
});

test("a VP8X without the animation flag is not an animated WebP", () => {
  // VP8X present but the animation flag (bit 1) is clear → a still extended WebP.
  const stillExtended = buildWebP([chunk("VP8X", vp8x(4, 4, false))]);
  assert.equal(isAnimatedWebP(ab(stillExtended)), false, "VP8X without the animation flag");
});

test("a full animated WebP is an animated WebP", () => {
  // A full animated WebP → true.
  const animated = buildWebP([
    chunk("VP8X", vp8x(4, 4, true)),
    chunk("ANIM", anim()),
    chunk("ANMF", anmf(20)),
    chunk("ANMF", anmf(100)),
  ]);
  assert.equal(isAnimatedWebP(ab(animated)), true, "animated WebP");
});

// Frame 0 declares 10ms, which browsers show for 100ms; frame 1 declares 100ms.
const file = buildWebP([
  chunk("VP8X", vp8x(4, 4, true)),
  chunk("ANIM", anim()),
  chunk("ANMF", anmf(10)),
  chunk("ANMF", anmf(100)),
]);

// Each case reads the one decode made here, and the last closes its source.
describe("decodeWebP reads the frames and timing of a 2-frame WebP", () => {
  type Decoded = Awaited<ReturnType<typeof decodeWebP>>;
  let frames: Decoded["frames"];
  let source: Decoded["source"];
  let duration: Decoded["duration"];
  let repeat: Decoded["repeat"];
  beforeAll(async () => {
    ({ frames, source, duration, repeat } = await decodeWebP(ab(file)));
  });

  test("the frame count and size come from the file", () => {
    assert.equal(frames.length, 2, "frame count");
    assert.equal(source.frameCount, 2, "frame source frame count");
    assert.equal(source.width, 4, "frame source width from VP8X");
    assert.equal(source.height, 4, "frame source height from VP8X");
  });

  test("loop count 0 (infinite) → repeats forever", () => {
    // ANIM loop count is 0 (infinite) → repeats forever.
    assert.equal(repeat, Infinity, "loop count 0 (infinite) → repeats forever");
  });

  test("the ANIM loop count is one more than the repeat count", async () => {
    // The ANIM count is a number of plays, so it is one more than the repeat count:
    // exactly 1 means play once and never repeat.
    const withLoopCount = (count: number) =>
      buildWebP([
        chunk("VP8X", vp8x(4, 4, true)),
        chunk("ANIM", [0xff, 0xff, 0xff, 0xff, count & 0xff, count >> 8]), // BGRA + loop count
        chunk("ANMF", anmf(10)),
        chunk("ANMF", anmf(100)),
      ]);
    const once = await decodeWebP(ab(withLoopCount(1)));
    assert.equal(once.repeat, 0, "loop count 1 → plays once, no repeats");
    once.source.close();

    const thrice = await decodeWebP(ab(withLoopCount(3)));
    assert.equal(thrice.repeat, 2, "loop count 3 → three plays, two repeats");
    thrice.source.close();
  });

  test("a short delay is normalised and a normal one left alone", () => {
    assert.equal(frames[0]!.delay, 100, "frame 0 delay (10ms → the browser's 100ms)");
    assert.equal(frames[1]!.delay, 100, "frame 1 delay (100ms, left alone)");
  });

  test("frame times are cumulative and monotonic", () => {
    // End-of-frame cumulative convention: monotonically increasing.
    assert.equal(frames[0]!.time, 100, "frame 0 cumulative time");
    assert.equal(frames[1]!.time, 200, "frame 1 cumulative time");
    assert.ok(frames[1]!.time > frames[0]!.time, "time array is monotonic");
  });

  test("total duration == final cumulative time", () => {
    assert.equal(duration, 200, "total duration == final cumulative time");
  });

  test("frame 0 is a resident keyframe and frame 1 is recomposited on demand", async () => {
    // Frame 0 is always a keyframe, so it comes back without recompositing; frame 1
    // is replayed from it on demand.
    assert.ok(
      !(source.withBitmap(0, () => true) instanceof Promise),
      "frame 0 is a resident keyframe",
    );
    assert.ok(await source.withBitmap(1, () => true), "frame 1 is recomposited on demand");
  });

  test("the ANIM background colour is ignored", async () => {
    // Browsers ignore it (the container spec tells them to) and show the page
    // through transparent pixels; painting it would put an opaque white box behind
    // every transparent animation. The shimmed frame blobs decode to nothing, so
    // every canvas pixel must still be transparent black.
    for (const index of [0, 1]) {
      const bitmap = await copyFrame(source, index);
      for (let y = 0; y < 4; y++) {
        for (let x = 0; x < 4; x++) {
          assert.deepEqual(
            pixelAt(bitmap, x, y),
            [0, 0, 0, 0],
            `frame ${index} pixel (${x},${y}) is transparent, not the ANIM background`,
          );
        }
      }
    }
  });

  test("a closed source hands out nothing", async () => {
    source.close();
    await assert.rejects(
      async () => source.withBitmap(1, () => {}),
      /closed/,
      "a closed source hands out nothing",
    );
  });
});

test("a WEBP with no frames is rejected", async () => {
  await assert.rejects(
    () => decodeWebP(ab(cat([fourCC("RIFF"), u32le(0), fourCC("WEBP")]))),
    /missing VP8X|no ANMF/,
    "a WEBP with no frames is rejected",
  );
});

test("truncated and malformed files keep the frames they have", async () => {
  // Browsers play whatever frames a cut-off or slightly broken WebP still holds,
  // so the decoder has to as well, rather than throwing over the damaged tail or
  // handing on a frame sliced short.

  // RIFF header 12 bytes, VP8X chunk 18, ANIM chunk 14, then two 36-byte ANMFs.
  const FRAME_0_END = 12 + 18 + 14 + 36;
  const FRAME_1_END = FRAME_0_END + 36;
  assert.equal(file.length, FRAME_1_END, "fixture: frames end where expected");

  for (let cut = 0; cut < file.length; cut++) {
    const bytes = file.subarray(0, cut);
    const wanted = cut >= FRAME_1_END ? 2 : cut >= FRAME_0_END ? 1 : 0;
    if (wanted === 0) {
      // Nothing playable is left, so it fails, but with the decoder's own
      // message rather than a RangeError from reading past the end.
      await assert.rejects(
        () => decodeWebP(ab(bytes)),
        /^Error: decodeWebP: /,
        `cut at ${cut} bytes fails with a decoder error`,
      );
      continue;
    }
    const cutDecode = await decodeWebP(ab(bytes));
    assert.equal(cutDecode.frames.length, wanted, `cut at ${cut} bytes keeps ${wanted} frame(s)`);
    cutDecode.source.close();
  }

  // An ANMF too short to hold a frame is skipped; the frames around it stay.
  const hollow = buildWebP([
    chunk("VP8X", vp8x(4, 4, true)),
    chunk("ANIM", anim()),
    chunk("ANMF", anmf(10)),
    chunk(
      "ANMF",
      Array.from({ length: 16 }, () => 0),
    ),
    chunk("ANMF", anmf(100)),
  ]);
  const skipped = await decodeWebP(ab(hollow));
  assert.equal(skipped.frames.length, 2, "an ANMF with no frame data adds no frame");
  skipped.source.close();
});

// Browsers read WebP with libwebp, which takes a frame's size from its bitstream
// rather than from the frame header, and refuses a file with a frame that
// reaches past the canvas.
describe("a frame's size", () => {
  const u16le = (n: number): number[] => [n & 0xff, n >> 8];
  /** The start of a lossy bitstream: frame tag, start code, width, height. */
  const lossy = (w: number, h: number) =>
    chunk("VP8 ", [0, 0, 0, 0x9d, 0x01, 0x2a, ...u16le(w), ...u16le(h)]);
  /** The start of a lossless one: signature, then both sizes less one in 14 bits. */
  const lossless = (w: number, h: number) =>
    chunk("VP8L", [0x2f, ...u32le((w - 1) | ((h - 1) << 14))]);
  const alpha = (w: number, h: number) => [...chunk("ALPH", [0]), ...lossy(w, h)];
  const frame = (x: number, y: number, w: number, h: number, data: number[]) =>
    chunk("ANMF", [
      ...[x / 2, y / 2, w - 1, h - 1, 100].flatMap(u24le),
      0x00, // flags: keep canvas, alpha-blend
      ...data,
    ]);
  const webpOf = (...frames: number[][]) =>
    ab(buildWebP([chunk("VP8X", vp8x(8, 8, true)), chunk("ANIM", anim()), ...frames]));
  const fits = frame(0, 0, 8, 8, lossy(8, 8));

  test.for([
    ["lossy", lossy],
    ["lossless", lossless],
    ["lossy with alpha", alpha],
  ] as const)("is its bitstream's: %s", async ([, bitstream]) => {
    const { source } = await decodeWebP(webpOf(fits, frame(2, 4, 60, 60, bitstream(6, 3))));
    const step = source.detach!().steps[1]!;
    assert.deepEqual([step.x, step.y, step.width, step.height], [2, 4, 6, 3]);
  });

  test.for([
    ["too wide", frame(0, 0, 9, 8, lossless(9, 8))],
    ["too tall", frame(0, 0, 8, 9, lossy(8, 9))],
    ["pushed out sideways", frame(2, 0, 8, 8, lossy(8, 8))],
    ["pushed out downwards", frame(0, 2, 8, 8, alpha(8, 8))],
    ["with a bitstream far larger than it says", frame(0, 0, 8, 8, lossless(16383, 16383))],
  ] as const)("fails the decode if it doesn't fit the canvas: %s", async ([, misfit]) => {
    for (const bytes of [webpOf(fits, misfit, fits), webpOf(misfit, fits), webpOf(fits, misfit)]) {
      await assert.rejects(() => decodeWebP(bytes), /^Error: decodeWebP: a frame doesn't fit/);
    }
  });
});

test("an aborted signal rejects the WebP decode with AbortError", async () => {
  const abortedWebP = new AbortController();
  abortedWebP.abort();
  await assert.rejects(
    () => decodeWebP(ab(file), abortedWebP.signal),
    (err: unknown) => err instanceof DOMException && err.name === "AbortError",
    "an aborted signal rejects the WebP decode with AbortError",
  );
});
