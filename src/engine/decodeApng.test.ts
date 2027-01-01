// Headless tests for the APNG decoder.
//
// Covers isAnimatedPng (pure byte scanning, no canvas needed) and the
// decodeApng bookkeeping — frame count, monotonic cumulative-time array,
// duration, delay normalisation — using a hand-built minimal 2-frame APNG.
//
// Node can't decode a real PNG bitstream, so the software canvas treats each
// reconstructed frame blob as an empty image: the container parsing and the
// frame/timeline wiring are covered here, while the compositing those blobs feed
// is pinned against the all-bitmap path in frameSource.test.ts. Pixel
// correctness requires a real browser and is verified manually.

import assert from "node:assert/strict";

import { beforeAll, describe, test } from "vitest";

import { copyFrame, installFakeCanvas, pixelAt } from "../test/fakeCanvas.ts";

installFakeCanvas();

const { isAnimatedPng, decodeApng } = await import("./decodeApng.ts");
const { NotAnimatedError } = await import("./types.ts");

// ---- byte-array helpers ---------------------------------------------------

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
// 1×1 RGBA (color type 6), 8-bit, no interlace — covers palette chunks too
const IHDR_1x1 = [
  0x00,
  0x00,
  0x00,
  0x0d, // chunk length = 13
  0x49,
  0x48,
  0x44,
  0x52, // "IHDR"
  0x00,
  0x00,
  0x00,
  0x01,
  0x00,
  0x00,
  0x00,
  0x01, // width=1, height=1
  0x08,
  0x06,
  0x00,
  0x00,
  0x00, // 8-bit RGBA, deflate, no filter, no interlace
  0x00,
  0x00,
  0x00,
  0x00, // CRC (parser does not validate)
];
// acTL with configurable num_frames
const actl = (n: number) => [
  0x00,
  0x00,
  0x00,
  0x08, // length = 8
  0x61,
  0x63,
  0x54,
  0x4c, // "acTL"
  (n >> 24) & 0xff,
  (n >> 16) & 0xff,
  (n >> 8) & 0xff,
  n & 0xff, // num_frames
  0x00,
  0x00,
  0x00,
  0x00, // num_plays = 0
  0x00,
  0x00,
  0x00,
  0x00, // CRC (fake)
];
const IDAT_1 = [
  0x00,
  0x00,
  0x00,
  0x01, // length = 1
  0x49,
  0x44,
  0x41,
  0x54, // "IDAT"
  0x00, // 1 byte of fake pixel data
  0x00,
  0x00,
  0x00,
  0x00, // CRC (fake)
];

test("isAnimatedPng reads the signature and acTL", () => {
  // Too short
  assert.equal(isAnimatedPng(new ArrayBuffer(0)), false, "empty buffer");
  assert.equal(isAnimatedPng(new Uint8Array([0x89]).buffer), false, "too short");

  // Non-PNG signature
  assert.equal(isAnimatedPng(new Uint8Array(16).buffer), false, "non-PNG");
  const gifBytes = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0, 0]);
  assert.equal(isAnimatedPng(gifBytes.buffer), false, "GIF mistaken for PNG");

  // Static PNG: has IDAT before acTL → false
  const staticPng = new Uint8Array([...PNG_SIG, ...IHDR_1x1, ...IDAT_1]);
  assert.equal(isAnimatedPng(staticPng.buffer), false, "static PNG (IDAT before acTL)");

  // APNG with num_frames=1 → false (single frame, nothing to control)
  const apng1 = new Uint8Array([...PNG_SIG, ...IHDR_1x1, ...actl(1)]);
  assert.equal(isAnimatedPng(apng1.buffer), false, "APNG num_frames=1");

  // APNG with num_frames=2 → true
  const apng2 = new Uint8Array([...PNG_SIG, ...IHDR_1x1, ...actl(2)]);
  assert.equal(isAnimatedPng(apng2.buffer), true, "APNG num_frames=2");
});

// ---- the decodeApng fixture -----------------------------------------------
// Hand-built 2-frame APNG: 2×2 RGBA canvas, first fcTL before IDAT. The frames
// are 1×1 at the origin, so three of the four canvas pixels are never painted —
// which is what makes the "bKGD never reaches the canvas" check below bite.
//   Frame 0: delay_num=5, delay_den=100 → 50ms  (above 10ms, left alone)
//   Frame 1: delay_num=10, delay_den=100 → 100ms (above 10ms, left alone)

// prettier-ignore
const APNG = new Uint8Array([
  // PNG signature
  0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A,
  // IHDR: 2×2, 8-bit RGBA
  0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00, 0x02,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  // bKGD: opaque red (three 16-bit samples) — a suggestion browsers ignore
  0x00, 0x00, 0x00, 0x06, 0x62, 0x4B, 0x47, 0x44,
  0xFF, 0xFF, 0x00, 0x00, 0x00, 0x00,
  0x00, 0x00, 0x00, 0x00,
  // acTL: num_frames=2, num_plays=0
  0x00, 0x00, 0x00, 0x08, 0x61, 0x63, 0x54, 0x4C,
  0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00, 0x00,
  0x00, 0x00, 0x00, 0x00,
  // fcTL: seq=0, 1×1 at (0,0), delay 5/100 s = 50ms, dispose=0, blend=0
  0x00, 0x00, 0x00, 0x1A, 0x66, 0x63, 0x54, 0x4C,
  0x00, 0x00, 0x00, 0x00,                         // seq=0
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, // w=1, h=1
  0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, // x=0, y=0
  0x00, 0x05, 0x00, 0x64,                         // delay_num=5, delay_den=100
  0x00, 0x00,                                     // dispose=0, blend=0
  0x00, 0x00, 0x00, 0x00,
  // IDAT: 1 byte of fake data (frame 0 pixel data; createImageBitmap shimmed)
  0x00, 0x00, 0x00, 0x01, 0x49, 0x44, 0x41, 0x54,
  0x00, 0x00, 0x00, 0x00, 0x00,
  // fcTL: seq=1, 1×1 at (0,0), delay 10/100 s = 100ms, dispose=0, blend=0
  0x00, 0x00, 0x00, 0x1A, 0x66, 0x63, 0x54, 0x4C,
  0x00, 0x00, 0x00, 0x01,                         // seq=1
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  0x00, 0x0A, 0x00, 0x64,                         // delay_num=10, delay_den=100
  0x00, 0x00,
  0x00, 0x00, 0x00, 0x00,
  // fdAT: seq=2, 1 byte of fake data
  0x00, 0x00, 0x00, 0x05, 0x66, 0x64, 0x41, 0x54,
  0x00, 0x00, 0x00, 0x02,                         // seq=2
  0x00, 0x00, 0x00, 0x00, 0x00,
  // IEND
  0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4E, 0x44,
  0x00, 0x00, 0x00, 0x00,
]);

// The cases share one decode, and the last one closes its source.
describe("decodeApng with a hand-built 2-frame APNG", () => {
  type Decoded = Awaited<ReturnType<typeof decodeApng>>;
  let frames: Decoded["frames"];
  let source: Decoded["source"];
  let duration: Decoded["duration"];
  let repeat: Decoded["repeat"];
  beforeAll(async () => {
    ({ frames, source, duration, repeat } = await decodeApng(
      APNG.buffer.slice(APNG.byteOffset, APNG.byteOffset + APNG.byteLength),
    ));
  });

  test("the bookkeeping counts and times both frames", async () => {
    assert.equal(frames.length, 2, "frame count");
    assert.equal(source.frameCount, 2, "frame source frame count");
    assert.equal(source.width, 2, "frame source width from IHDR");
    assert.equal(source.height, 2, "frame source height from IHDR");

    // acTL num_plays is 0 (infinite) → repeats forever.
    assert.equal(repeat, Infinity, "num_plays 0 (infinite) → repeats forever");

    assert.equal(frames[0]!.delay, 50, "frame 0 delay (5/100 s → 50ms)");
    assert.equal(frames[1]!.delay, 100, "frame 1 delay (10/100 s → 100ms)");

    // End-of-frame cumulative convention: monotonically increasing.
    assert.equal(frames[0]!.time, 50, "frame 0 cumulative time");
    assert.equal(frames[1]!.time, 150, "frame 1 cumulative time");
    assert.ok(frames[1]!.time > frames[0]!.time, "time array is monotonic");

    assert.equal(duration, 150, "total duration");

    // Frame 0 is always a keyframe, so it comes back without recompositing; frame 1
    // is replayed from it on demand.
    assert.ok(
      !(source.withBitmap(0, () => true) instanceof Promise),
      "frame 0 is a resident keyframe",
    );
    assert.ok(await source.withBitmap(1, () => true), "frame 1 is recomposited on demand");
  });

  // PNG defines bKGD as a suggestion for viewers with no background of their own;
  // browsers have one and let the page show through instead. The shimmed frame
  // blobs decode to nothing, so the canvas must stay transparent black.
  test("the bKGD colour is ignored", async () => {
    for (const index of [0, 1]) {
      const bitmap = await copyFrame(source, index);
      for (let y = 0; y < 2; y++) {
        for (let x = 0; x < 2; x++) {
          assert.deepEqual(
            pixelAt(bitmap, x, y),
            [0, 0, 0, 0],
            `frame ${index} pixel (${x},${y}) is transparent, not the bKGD colour`,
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

// fcTL delays that need the browser's rules.
// Two things only APNG spells this way: delay_den = 0 means 1/100 s (not a
// division by zero), and delay_num = 0 means "as fast as possible", which every
// browser shows for 100 ms like any other sub-10 ms delay.
const withDelay = (num: number, den: number): ArrayBuffer => {
  const bytes = new Uint8Array(APNG);
  // fcTL data is seq(4) w(4) h(4) x(4) y(4) delay_num(2) delay_den(2) …, so the
  // delay sits 24 bytes past the chunk's four type bytes.
  const dv = new DataView(bytes.buffer);
  for (let i = 0; i + 28 <= bytes.length; i++) {
    if (dv.getUint32(i, false) !== 0x6663544c) continue; // "fcTL"
    dv.setUint16(i + 24, num, false);
    dv.setUint16(i + 26, den, false);
  }
  // The CRCs are now wrong, which is fine: like the GIF and WebP decoders, this
  // one doesn't validate them on parse.
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
};

test("fcTL delays follow the browser's rules", async () => {
  const hundredth = await decodeApng(withDelay(1, 0));
  assert.deepEqual(
    hundredth.frames.map((f) => f.delay),
    [100, 100],
    "delay_den 0 means 1/100 s, and 10ms plays at the browser's 100ms",
  );
  hundredth.source.close();

  const asFastAsPossible = await decodeApng(withDelay(0, 100));
  assert.deepEqual(
    asFastAsPossible.frames.map((f) => f.delay),
    [100, 100],
    "delay_num 0 plays at the browser's 100ms, not instantly",
  );
  assert.deepEqual(
    asFastAsPossible.frames.map((f) => f.time),
    [100, 200],
    "cumulative times follow the normalised delays",
  );
  assert.equal(asFastAsPossible.duration, 200, "duration is positive and finite");
  asFastAsPossible.source.close();
});

// Each frame blob is a PNG in its own right, so the chunks that say how its
// pixels decode — gamma, chromaticities, ICC profile, rendering intent — have to
// be repeated in it. Dropping them is what made a tagged APNG render in slightly
// different colours under Jiffy than as the page's own <img>.
test("colour-management chunks travel into every frame", async () => {
  // Whole chunks, as they'd sit in the file (the CRCs are never checked here).
  const chunk = (type: string, data: number[]) => [
    (data.length >> 24) & 0xff,
    (data.length >> 16) & 0xff,
    (data.length >> 8) & 0xff,
    data.length & 0xff,
    ...Array.from(type, (c) => c.charCodeAt(0)),
    ...data,
    0x00,
    0x00,
    0x00,
    0x00, // CRC (fake)
  ];
  // Spliced in right after the parent IHDR (8-byte signature + 25-byte chunk),
  // which is where the spec puts them and where they have to come back out.
  const IHDR_END = 8 + 25;
  const tagged = new Uint8Array([
    ...APNG.subarray(0, IHDR_END),
    ...chunk("gAMA", [0x00, 0x00, 0xb1, 0x8f]), // 1/2.2
    ...chunk(
      "cHRM",
      Array.from({ length: 32 }, () => 0x11),
    ),
    ...chunk("sRGB", [0x00]), // perceptual
    ...chunk("iCCP", [0x70, 0x00, 0x00, 0x78, 0x9c]), // "p\0" + fake deflate
    ...APNG.subarray(IHDR_END),
  ]);

  const decoded = await decodeApng(
    tagged.buffer.slice(tagged.byteOffset, tagged.byteOffset + tagged.byteLength),
  );
  // The steps hold the reconstructed per-frame PNGs; detaching is how they come
  // back out (it's what the worker hands across a thread boundary).
  const detached = decoded.source.detach!();
  assert.equal(detached.steps.length, 2, "both frames were reconstructed");

  for (const [index, step] of detached.steps.entries()) {
    assert.equal(step.patch?.kind, "blob", `frame ${index} is a blob patch`);
    const blob = step.patch.blob;
    const png = String.fromCharCode(...new Uint8Array(await blob.arrayBuffer()));
    const at = (type: string) => png.indexOf(type);

    for (const type of ["gAMA", "cHRM", "sRGB", "iCCP"]) {
      assert.ok(at(type) > 0, `frame ${index} carries ${type}`);
      assert.ok(at(type) < at("IDAT"), `frame ${index}: ${type} precedes IDAT`);
    }
    // Same order as the parent, which is what the chunk-ordering rules ask for.
    assert.ok(at("IHDR") < at("gAMA"), `frame ${index}: IHDR first`);
    assert.ok(at("gAMA") < at("cHRM"), `frame ${index}: gAMA before cHRM`);
    assert.ok(at("cHRM") < at("sRGB"), `frame ${index}: cHRM before sRGB`);
    assert.ok(at("sRGB") < at("iCCP"), `frame ${index}: sRGB before iCCP`);
    // bKGD says nothing about how the pixels decode, so it stays behind.
    assert.equal(at("bKGD"), -1, `frame ${index} drops bKGD`);
  }
});

// Browsers play whatever frames a cut-off or slightly broken APNG still holds,
// so the decoder has to as well, rather than throwing over the damaged tail.
test("truncated and malformed files keep the frames they have", async () => {
  const toBuffer = (bytes: Uint8Array): ArrayBuffer =>
    bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;

  // Where the fixture's frame data ends: frame 0's IDAT payload is 1 byte at
  // offset 117, frame 1's fdAT payload is 5 bytes at offset 168.
  const FRAME_0_END = 118;
  const FRAME_1_END = 173;
  const typeAt = (at: number) => String.fromCharCode(...APNG.subarray(at, at + 4));
  assert.equal(typeAt(FRAME_0_END - 1 - 4), "IDAT", "fixture: frame 0's IDAT where expected");
  assert.equal(typeAt(FRAME_1_END - 5 - 4), "fdAT", "fixture: frame 1's fdAT where expected");

  for (let cut = 0; cut < APNG.length; cut++) {
    const bytes = APNG.subarray(0, cut);
    const wanted = cut >= FRAME_1_END ? 2 : cut >= FRAME_0_END ? 1 : 0;
    if (wanted === 0) {
      // Nothing playable is left, so it fails, but with the decoder's own
      // message rather than a RangeError from reading past the end.
      await assert.rejects(
        () => decodeApng(toBuffer(bytes)),
        /^Error: decodeApng: /,
        `cut at ${cut} bytes fails with a decoder error`,
      );
      continue;
    }
    const cutDecode = await decodeApng(toBuffer(bytes));
    assert.equal(cutDecode.frames.length, wanted, `cut at ${cut} bytes keeps ${wanted} frame(s)`);
    assert.equal(cutDecode.frames[0]!.delay, 50, `cut at ${cut} bytes: frame 0 keeps its delay`);
    cutDecode.source.close();
  }

  // Frame 1's fcTL starts at 122 and frame 1's fdAT at 160.
  const FCTL_1 = 122;
  const FDAT_1 = 160;
  assert.equal(typeAt(FCTL_1 + 4), "fcTL", "fixture: frame 1's fcTL where expected");
  assert.equal(typeAt(FDAT_1 + 4), "fdAT", "fixture: frame 1's fdAT where expected");

  // An fcTL too short to read is skipped along with its frame data.
  const shortHeader = [0x00, 0x00, 0x00, 0x10, ...Array.from("fcTL", (c) => c.charCodeAt(0))];
  const shortFcTL = new Uint8Array([
    ...APNG.subarray(0, FCTL_1),
    ...shortHeader, // a 16-byte fcTL
    ...Array.from({ length: 16 + 4 }, () => 0x00), // payload + CRC
    ...APNG.subarray(FDAT_1),
  ]);
  const short = await decodeApng(toBuffer(shortFcTL));
  assert.equal(short.frames.length, 1, "a too-short fcTL drops only its own frame");
  short.source.close();

  // An fcTL with no frame data after it is dropped instead of becoming a PNG
  // with an empty IDAT, which a browser refuses to decode.
  const IEND_AT = APNG.length - 12;
  const emptyFrame = new Uint8Array([
    ...APNG.subarray(0, IEND_AT),
    ...APNG.subarray(FCTL_1, FDAT_1), // a third fcTL, with no fdAT
    ...APNG.subarray(IEND_AT),
  ]);
  const empty = await decodeApng(toBuffer(emptyFrame));
  assert.equal(empty.frames.length, 2, "an fcTL with no frame data adds no frame");
  empty.source.close();
});

// PNG forbids a frame that reaches past the canvas. Chromium plays the frames
// before the first such frame and nothing from it on, so neither must this.
describe("a frame that doesn't fit the canvas", () => {
  const u32 = (n: number) => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
  const chunk = (type: string, data: number[]) => [
    ...u32(data.length),
    ...Array.from(type, (c) => c.charCodeAt(0)),
    ...data,
    ...u32(0), // CRC (fake)
  ];
  type Rect = [x: number, y: number, width: number, height: number];
  /** A 2×2 APNG of `rects`, frame i shown for (i + 1) × 100ms. */
  const apngOf = (rects: Rect[], { still = false } = {}): ArrayBuffer => {
    const bytes = [
      ...PNG_SIG,
      ...chunk("IHDR", [...u32(2), ...u32(2), 8, 6, 0, 0, 0]),
      ...chunk("acTL", [...u32(rects.length), ...u32(0)]),
      // A picture for viewers that don't animate, which isn't one of the frames.
      ...(still ? chunk("IDAT", [0]) : []),
    ];
    for (const [i, [x, y, width, height]] of rects.entries()) {
      const place = [...u32(width), ...u32(height), ...u32(x), ...u32(y)];
      bytes.push(...chunk("fcTL", [...u32(0), ...place, 0, i + 1, 0, 10, 0, 0]));
      bytes.push(...(i === 0 && !still ? chunk("IDAT", [0]) : chunk("fdAT", [...u32(0), 0])));
    }
    return Uint8Array.from([...bytes, ...chunk("IEND", [])]).buffer;
  };
  const whole: Rect = [0, 0, 2, 2];
  const misfits: [name: string, rect: Rect][] = [
    ["too wide", [0, 0, 3, 2]],
    ["too tall", [0, 0, 2, 3]],
    ["pushed out sideways", [1, 0, 2, 2]],
    ["pushed out downwards", [0, 1, 2, 2]],
    ["claiming a huge size", [0, 0, 60000, 60000]],
    ["with an offset that would wrap round", [0xffffffff, 0, 2, 2]],
  ];

  test.for(misfits)("%s ends the animation before it", async ([, rect]) => {
    const { frames, source, duration } = await decodeApng(apngOf([whole, whole, rect, whole]));
    assert.deepEqual(
      frames.map((f) => f.delay),
      [100, 200],
      "the frames before it play, and none after",
    );
    assert.equal(source.frameCount, 2, "the source has the same frames");
    assert.equal(duration, 300, "the duration is theirs");
    source.close();
  });

  test("a frame that reaches the edges fits", async () => {
    const { frames, source } = await decodeApng(apngOf([whole, [1, 1, 1, 1], whole]));
    assert.equal(frames.length, 3, "every frame is kept");
    source.close();
  });

  test("with one frame left, the image isn't animated", async () => {
    for (const still of [false, true]) {
      await assert.rejects(
        () => decodeApng(apngOf([whole, [1, 1, 2, 2], whole], { still })),
        (err: unknown) => err instanceof NotAnimatedError,
        "the page shows a still picture",
      );
    }
  });

  test("with no frame left, the decode fails", async () => {
    for (const still of [false, true]) {
      await assert.rejects(
        () => decodeApng(apngOf([[0, 0, 3, 3], whole, whole], { still })),
        /^Error: decodeApng: no animation frames/,
        "there is nothing to play",
      );
    }
  });
});

test("a pre-aborted signal cancels the decode", async () => {
  const abortedApng = new AbortController();
  abortedApng.abort();
  await assert.rejects(
    () =>
      decodeApng(
        APNG.buffer.slice(APNG.byteOffset, APNG.byteOffset + APNG.byteLength),
        abortedApng.signal,
      ),
    (err: unknown) => err instanceof DOMException && err.name === "AbortError",
    "an aborted signal rejects the APNG decode with AbortError",
  );
});
