// Pixel-equivalence test for the keyframe frame source.
//
// The whole point of ./frameSource is that a frame recomposited from the nearest
// keyframe is indistinguishable from one that was composited straight through.
// `keyframeInterval: 1` makes every frame a keyframe — i.e. exactly the old
// "one full-canvas bitmap per frame" behaviour — so the two paths can be pinned
// to each other: build the same animation both ways and compare every frame,
// pixel for pixel, across the access patterns playback actually produces
// (forward, reverse, ping-pong, scrub).
//
// Run: `npm test`. Uses the software canvas from ../test/fakeCanvas, so the
// compositing really happens; both paths share it, so what's under test is the
// keyframe/replay logic rather than the canvas.

import assert from "node:assert/strict";

import { afterAll, test, vi } from "vitest";

import {
  FakeImageBitmap,
  FakeImageData,
  FakeOffscreenCanvas,
  FakePixelBlob,
  asFakeBitmap,
  copyFrame,
  installFakeCanvas,
  pixelAt,
} from "../test/fakeCanvas.ts";
import { gifFile } from "../test/gifEncoder.ts";
import { decodeGifImage, parseGif } from "./gif.ts";

installFakeCanvas();

const {
  buildFrameSource,
  closeFrameSourceData,
  createFrameSource,
  frameSourceTransferables,
  hydrateFrameSource,
  createBitmapSource,
  keyframeCount,
  nonPatchBytes,
  patchBytes,
  restoreBytes,
  DISPOSE_BACKGROUND,
  DISPOSE_NONE,
  DISPOSE_PREVIOUS,
} = await import("./frameSource.ts");
type Dispose = import("./frameSource.ts").Dispose;
type FramePatch = import("./frameSource.ts").FramePatch;
type FrameStep = import("./frameSource.ts").FrameStep;

// ---- a synthetic animation ------------------------------------------------
// Deterministic pseudo-random steps (a plain LCG — same sequence every run) that
// exercise every branch of the disposal state machine: partial rects, the three
// disposal ops, overwrite blending, and a transparent palette index.

const WIDTH = 9;
const HEIGHT = 7;
const FRAME_COUNT = 25;

let seed = 0x2f6e2b1;
const rand = (n: number): number => {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return seed % n;
};

/** Pack RGBA quads into the per-index `Uint32Array` an indexed patch carries. */
const packPalette = (rgba: number[]): Uint32Array => new Uint32Array(Uint8Array.from(rgba).buffer);

// 4 colours; index 3 is transparent, so patches punch holes as well as paint.
const PALETTE = packPalette([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 0, 0, 0, 0]);

function randomStep(): FrameStep {
  const x = rand(WIDTH);
  const y = rand(HEIGHT);
  const width = 1 + rand(WIDTH - x);
  const height = 1 + rand(HEIGHT - y);
  const pixels = new Uint8Array(width * height);
  for (let i = 0; i < pixels.length; i++) pixels[i] = rand(4);
  // Weighted so plain frames dominate (as in real animations) while both
  // restore ops still appear several times over the sequence.
  const roll = rand(10);
  return {
    patch: {
      kind: "indexed",
      pixels,
      palette: PALETTE,
    },
    x,
    y,
    width,
    height,
    clear: rand(4) === 0,
    dispose: roll < 6 ? DISPOSE_NONE : roll < 8 ? DISPOSE_BACKGROUND : DISPOSE_PREVIOUS,
  };
}

const steps: FrameStep[] = Array.from({ length: FRAME_COUNT }, randomStep);
// Guard the fixture itself: a run where the weighting produced no restore ops
// would pass without testing the interesting paths.
test("the fixture exercises every disposal branch", () => {
  assert.ok(
    steps.some((s) => s.dispose === DISPOSE_PREVIOUS),
    "fixture exercises restore-to-previous",
  );
  assert.ok(
    steps.some((s) => s.dispose === DISPOSE_BACKGROUND),
    "fixture exercises restore-to-background",
  );
  assert.ok(
    steps.some((s) => s.clear),
    "fixture exercises overwrite blending",
  );
});

const build = (keyframeInterval: number) =>
  createFrameSource({
    width: WIDTH,
    height: HEIGHT,
    steps,
    keyframeInterval,
  });

// ---- reference: every frame a keyframe (the old all-bitmap behaviour) -----

const reference = await build(1);
test("the reference reports the canvas size and frame count", () => {
  assert.equal(reference.width, WIDTH, "source reports canvas width");
  assert.equal(reference.height, HEIGHT, "source reports canvas height");
  assert.equal(reference.frameCount, FRAME_COUNT, "source reports frame count");
});

const expected: FakeImageBitmap[] = [];
for (let i = 0; i < FRAME_COUNT; i++) {
  expected.push(await copyFrame(reference, i));
}

test("an all-keyframe source answers synchronously", () => {
  // The reference holds every frame, so nothing is ever recomposited: each request
  // is answered synchronously.
  assert.ok(
    !(reference.withBitmap(7, () => true) instanceof Promise),
    "an all-keyframe source answers synchronously",
  );
});

/** Assert frame `i` of `actual` matches the reference, pixel for pixel. */
function assertFrameMatches(actual: unknown, i: number, label: string): void {
  const got = actual as FakeImageBitmap;
  const want = expected[i]!;
  assert.equal(got.width, want.width, `${label}: frame ${i} width`);
  assert.equal(got.height, want.height, `${label}: frame ${i} height`);
  for (let y = 0; y < HEIGHT; y++) {
    for (let x = 0; x < WIDTH; x++) {
      assert.deepEqual(
        pixelAt(got, x, y),
        pixelAt(want, x, y),
        `${label}: frame ${i} pixel (${x},${y})`,
      );
    }
  }
}

/** Bring an index past either end back into range. */
const wrap = (i: number): number => (i + FRAME_COUNT) % FRAME_COUNT;

test("the keyframe path matches the reference over every access pattern", async () => {
  for (const interval of [2, 4, 8, 16, 64]) {
    const source = await build(interval);
    assert.equal(source.frameCount, FRAME_COUNT, `interval ${interval}: frame count`);

    const forward = Array.from({ length: FRAME_COUNT }, (_, i) => i);
    const reverse = forward.toReversed();
    // Ping-pong turns around at both ends; scrub jumps around at random.
    const pingpong = [...forward, ...reverse, ...forward];
    const scrub = Array.from({ length: 60 }, () => rand(FRAME_COUNT));
    // A frame asked for twice in a row must come back identical (cache hit).
    const repeats = forward.flatMap((i) => [i, i]);
    // Looping in reverse, a seek in the middle of it, and stepping back and
    // forth: what the frames kept while going backwards have to survive.
    const reverseLoops = [...reverse, ...reverse, ...reverse.slice(0, 9), 20, 19, 18, 3, 2, 1];
    const reverseSkips = [...reverse, ...reverse].filter((_, n) => n % 3 === 0);
    const wobble = forward.flatMap((i) => [i, i - 1, i - 2, i - 3, i - 1, i + 2].map(wrap));

    const orders: Array<[string, number[]]> = [
      ["forward", forward],
      ["reverse", reverse],
      ["pingpong", pingpong],
      ["scrub", scrub],
      ["repeats", repeats],
      ["reverse loops", reverseLoops],
      ["reverse with skips", reverseSkips],
      ["wobble", wobble],
    ];
    for (const [name, order] of orders) {
      for (const i of order) {
        assertFrameMatches(await copyFrame(source, i), i, `interval ${interval} ${name}`);
      }
    }
    // The overlay's way in, which may lend the work canvas itself: the same
    // pixels, over the same patterns, on a source of its own so the cache and the
    // canvas start from scratch.
    const painted = await build(interval);
    const copyImage = async (i: number) =>
      painted.withImage(i, (image) => new FakeImageBitmap(image as unknown as FakeImageBitmap));
    for (const [name, order] of orders) {
      for (const i of order) {
        assertFrameMatches(await copyImage(i), i, `interval ${interval} ${name} (withImage)`);
      }
    }
    // Asked for all at once, as when a frame is exported while others are on
    // their way to the player, each caller still gets its own frame.
    const burst = reverse.map((i) => Promise.all([copyImage(i), copyFrame(painted, i)]));
    for (const [n, pair] of (await Promise.all(burst)).entries()) {
      for (const frame of pair)
        assertFrameMatches(frame, reverse[n]!, `interval ${interval} burst`);
    }
    painted.close();

    // Out-of-range indices clamp rather than throwing or returning undefined.
    assertFrameMatches(await copyFrame(source, -5), 0, `interval ${interval} clamp-low`);
    assertFrameMatches(
      await copyFrame(source, FRAME_COUNT + 5),
      FRAME_COUNT - 1,
      `interval ${interval} clamp-high`,
    );

    source.close();
  }
});

/** Count the bitmaps `run` has copied from a canvas and the patches it has drawn. */
async function countWork(run: () => Promise<void>): Promise<{ copies: number; patches: number }> {
  const work = { copies: 0, patches: 0 };
  const proto = Object.getPrototypeOf(new FakeOffscreenCanvas(1, 1).getContext()) as {
    drawImage: (...args: unknown[]) => void;
  };
  const realDraw = proto.drawImage;
  const realCreate = globalThis.createImageBitmap;
  // A patch is staged on a canvas; a keyframe is restored from a bitmap.
  proto.drawImage = function (this: unknown, ...args: unknown[]) {
    if (args[0] instanceof FakeOffscreenCanvas) work.patches++;
    realDraw.apply(this, args);
  };
  globalThis.createImageBitmap = ((...args: Parameters<typeof realCreate>) => {
    work.copies++;
    return realCreate(...args);
  }) as typeof realCreate;
  try {
    await run();
  } finally {
    proto.drawImage = realDraw;
    globalThis.createImageBitmap = realCreate;
  }
  return work;
}

test("playing forwards copies no frame, even when it skips some", async () => {
  for (const stride of [1, 2, 5]) {
    const source = await build(16);
    const work = await countWork(async () => {
      for (let i = 0; i < FRAME_COUNT; i += stride) await source.withImage(i, () => {});
    });
    assert.equal(work.copies, 0, `every ${stride} frames`);
    source.close();
  }
});

// Each frame of an interval is a replay from the keyframe, so frame by frame the
// 15 after it would take 120 patches backwards.
test("playing backwards replays an interval in halves, not once per frame", async () => {
  const source = await build(16);
  const show = (order: number[]) =>
    countWork(async () => {
      for (const i of order) await source.withImage(i, () => {});
    });
  const interval = Array.from({ length: 15 }, (_, n) => 15 - n);
  assert.deepEqual(
    await show(interval),
    { copies: 15, patches: 15 + 14 + 13 + 5 },
    "a seek, the two steps that show it's going backwards, and what they left",
  );
  // Round again from the last frame: nothing is copied or replayed twice. Frame
  // 24 is 8 steps from its keyframe, and 15 and 7 start the halves of the first.
  const all = Array.from({ length: FRAME_COUNT }, (_, n) => FRAME_COUNT - 1 - n);
  await show([0]);
  assert.deepEqual(await show(all), { copies: 23, patches: 8 + 15 + 7 }, "looping in reverse");
  source.close();
});

test("a seek or a single step back copies only the frame asked for", async () => {
  const source = await build(16);
  const show = (i: number) => countWork(async () => source.withImage(i, () => {}));
  assert.deepEqual(await show(15), { copies: 1, patches: 15 }, "a seek");
  assert.deepEqual(await show(14), { copies: 1, patches: 14 }, "one step back");
  assert.deepEqual(await show(24), { copies: 0, patches: 8 }, "a scrub forwards");
  assert.deepEqual(await show(10), { copies: 1, patches: 10 }, "a seek back");
  assert.deepEqual(await show(9), { copies: 1, patches: 9 }, "one step back from there");
  assert.deepEqual(await show(12), { copies: 0, patches: 3 }, "and forwards again");
  source.close();
});

test("keyframes really are the only bitmaps retained", async () => {
  const counted = await build(8);
  // Every bitmap the source ever lent, kept past the loan (which real callers must
  // not do) only so we can check what close() releases.
  const produced: FakeImageBitmap[] = [];
  for (let i = 0; i < FRAME_COUNT; i++) produced.push(await counted.withBitmap(i, asFakeBitmap));

  const keyframes = produced.filter((_, i) => i % 8 === 0);
  assert.equal(keyframes.length, keyframeCount(FRAME_COUNT, 8), "one keyframe per interval");
  assert.ok(
    keyframes.every((b) => !b.closed),
    "keyframes survive playback",
  );

  counted.close();
  assert.ok(
    keyframes.every((b) => b.closed),
    "close() releases every keyframe bitmap",
  );
  // Recomposited frames are cached, so the most recent ones are still live at
  // close() time and must be released too.
  assert.ok(
    produced[FRAME_COUNT - 1]!.closed,
    "close() releases cached recomposited frames as well",
  );
  // A closed source has nothing left to hand out.
  await assert.rejects(
    async () => counted.withBitmap(3, () => {}),
    /closed/,
    "a closed source refuses to recomposite",
  );
});

const solid = (r: number, g: number, b: number, a: number, w: number, h: number) => {
  const data = new Uint8ClampedArray(w * h * 4);
  for (let o = 0; o < data.length; o += 4) {
    data[o] = r;
    data[o + 1] = g;
    data[o + 2] = b;
    data[o + 3] = a;
  }
  return new FakePixelBlob(w, h, data) as unknown as Blob;
};

// WebP/APNG retain a compressed sub-image rather than indexed pixels; the
// staging step differs but the disposal state machine must not.
test("blob patches take the same path", async () => {
  const blobSteps: FrameStep[] = [
    {
      patch: { kind: "blob", blob: solid(200, 0, 0, 255, 4, 4) },
      x: 0,
      y: 0,
      width: 4,
      height: 4,
      clear: false,
      dispose: DISPOSE_BACKGROUND,
    },
    {
      patch: { kind: "blob", blob: solid(0, 200, 0, 128, 2, 2) },
      x: 1,
      y: 1,
      width: 2,
      height: 2,
      clear: false,
      dispose: DISPOSE_NONE,
    },
    {
      patch: { kind: "blob", blob: solid(0, 0, 200, 255, 2, 2) },
      x: 2,
      y: 2,
      width: 2,
      height: 2,
      clear: true,
      dispose: DISPOSE_PREVIOUS,
    },
    {
      patch: { kind: "blob", blob: solid(200, 200, 0, 255, 3, 1) },
      x: 0,
      y: 3,
      width: 3,
      height: 1,
      clear: false,
      dispose: DISPOSE_NONE,
    },
  ];

  const blobRef = await createFrameSource({
    width: 4,
    height: 4,
    steps: blobSteps,
    keyframeInterval: 1,
  });
  const blobKeyed = await createFrameSource({
    width: 4,
    height: 4,
    steps: blobSteps,
    keyframeInterval: 2,
  });
  for (let i = blobSteps.length - 1; i >= 0; i--) {
    const want = await copyFrame(blobRef, i);
    const got = await copyFrame(blobKeyed, i);
    assert.deepEqual([...got.data], [...want.data], `blob patches: frame ${i}`);
  }
  blobRef.close();
  blobKeyed.close();
});

// Browsers skip a corrupt frame and keep playing the rest, so one undecodable
// blob must cost only its own pixels, not the whole animation.
test("a patch that won't decode draws nothing", async () => {
  const corrupt = new Blob([new Uint8Array([1, 2, 3])], { type: "image/webp" });
  const realDecode = globalThis.createImageBitmap;
  (globalThis as Record<string, unknown>).createImageBitmap = async (source: unknown) => {
    if (source === corrupt) throw new DOMException("The source image could not be decoded.");
    return realDecode(source as ImageBitmapSource);
  };
  const warnings: unknown[][] = [];
  const realWarn = console.warn;
  console.warn = (...args: unknown[]) => warnings.push(args);

  const step = (blob: Blob, x: number): FrameStep => ({
    patch: { kind: "blob", blob },
    x,
    y: 0,
    width: 1,
    height: 1,
    clear: false,
    dispose: DISPOSE_NONE,
  });
  try {
    // Interval 2, so frame 1 isn't a keyframe and is replayed on playback too.
    const withCorrupt = await createFrameSource({
      width: 2,
      height: 1,
      steps: [
        step(solid(255, 0, 0, 255, 1, 1), 0),
        step(corrupt, 1),
        step(solid(0, 0, 255, 255, 1, 1), 1),
      ],
      keyframeInterval: 2,
    });
    assert.equal(withCorrupt.frameCount, 3, "the corrupt frame keeps its place in the timeline");
    const frame1 = await copyFrame(withCorrupt, 1);
    assert.deepEqual(pixelAt(frame1, 0, 0), [255, 0, 0, 255], "frame 1 still shows frame 0");
    assert.deepEqual(pixelAt(frame1, 1, 0), [0, 0, 0, 0], "frame 1 draws nothing of its own");
    const frame2 = await copyFrame(withCorrupt, 2);
    assert.deepEqual(pixelAt(frame2, 1, 0), [0, 0, 255, 255], "the frame after it still draws");
    withCorrupt.close();
  } finally {
    globalThis.createImageBitmap = realDecode;
    console.warn = realWarn;
  }
  assert.ok(warnings.length > 0, "the undecodable frame is reported");
  assert.ok(
    warnings.every((args) => String(args[0]).includes("frame 1")),
    "the report names the frame that failed",
  );
});

test("an already-aborted signal rejects the build", async () => {
  // The build checks the signal once per frame, so an already-aborted signal bails
  // on the first frame — and the keyframes captured so far are closed, not leaked.
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    () =>
      createFrameSource({
        width: WIDTH,
        height: HEIGHT,
        steps,
        keyframeInterval: 4,
        signal: ac.signal,
      }),
    (err: unknown) => err instanceof DOMException && err.name === "AbortError",
    "an aborted signal rejects the build with AbortError",
  );
});

test("aborting mid-build closes the keyframes captured so far", async () => {
  // Abort partway: every keyframe captured before the abort must be released.
  const midway = new AbortController();
  const captured: FakeImageBitmap[] = [];
  const realCreateImageBitmap = globalThis.createImageBitmap;
  (globalThis as Record<string, unknown>).createImageBitmap = async (source: unknown) => {
    const bitmap = asFakeBitmap(await realCreateImageBitmap(source as ImageBitmapSource));
    captured.push(bitmap);
    if (captured.length === 2) midway.abort();
    return bitmap as unknown as ImageBitmap;
  };
  await assert.rejects(
    () =>
      createFrameSource({
        width: WIDTH,
        height: HEIGHT,
        steps,
        keyframeInterval: 4,
        signal: midway.signal,
      }),
    (err: unknown) => err instanceof DOMException && err.name === "AbortError",
    "aborting mid-build rejects",
  );
  globalThis.createImageBitmap = realCreateImageBitmap;
  assert.equal(captured.length, 2, "the build got two keyframes in before aborting");
  assert.ok(
    captured.every((b) => b.closed),
    "a cancelled build closes the keyframes it had captured",
  );
});

// Checked against pixels worked out by hand, not against the all-bitmap path,
// since both paths take their snapshots the same way.
test("restore-to-previous keeps only the frame's own rect", async () => {
  const RED = [255, 0, 0, 255];
  const BLUE = [0, 0, 255, 255];
  const strip = (width: number, rgba: number[]) =>
    new FakePixelBlob(
      width,
      1,
      Uint8ClampedArray.from({ length: width * 4 }, (_, i) => rgba[i % 4]!),
    ) as unknown as Blob;
  const empty: FrameStep = {
    patch: null,
    x: 0,
    y: 0,
    width: 0,
    height: 0,
    clear: false,
    dispose: DISPOSE_PREVIOUS,
  };
  const reverting: FrameStep[] = [
    // A red backdrop.
    {
      patch: { kind: "blob", blob: strip(4, RED) },
      x: 0,
      y: 0,
      width: 4,
      height: 1,
      clear: false,
      dispose: DISPOSE_NONE,
    },
    empty,
    // Blue over the right half, reverted once shown. At interval 2 it's a
    // keyframe, so its stored snapshot is what a replay of frame 3 starts from.
    {
      patch: { kind: "blob", blob: strip(2, BLUE) },
      x: 2,
      y: 0,
      width: 2,
      height: 1,
      clear: true,
      dispose: DISPOSE_PREVIOUS,
    },
    // Nothing of its own, so it shows what the revert left.
    empty,
  ];

  const data = await buildFrameSource({
    width: 4,
    height: 1,
    steps: reverting,
    keyframeInterval: 2,
  });
  const restore = data.keyframes[1]!.restore!;
  assert.deepEqual([restore.width, restore.height], [2, 1], "the snapshot is the frame's rect");
  assert.deepEqual([...restore.pixels], [...RED, ...RED], "holding what was under it");

  // The snapshot crosses to the playback thread as a transferred buffer rather
  // than a copy, and playback rebuilds what it needs from that.
  assert.ok(
    frameSourceTransferables(data).includes(restore.pixels.buffer as ArrayBuffer),
    "the snapshot's pixels are transferred",
  );
  const moved = structuredClone(restore, { transfer: [restore.pixels.buffer as ArrayBuffer] });
  assert.equal(restore.pixels.byteLength, 0, "the sender no longer holds the snapshot");
  const hydrated = hydrateFrameSource({
    ...data,
    keyframes: data.keyframes.map((kf) => (kf.index === 2 ? { ...kf, restore: moved } : kf)),
  });
  const reverted = await copyFrame(hydrated, 3);
  for (let x = 0; x < 4; x++) {
    assert.deepEqual(pixelAt(reverted, x, 0), RED, `a moved snapshot reverts pixel ${x}`);
  }
  // Handed on again, it is still plain data holding the same pixels.
  const again = hydrated.detach!();
  assert.deepEqual(
    [...again.keyframes[1]!.restore!.pixels],
    [...RED, ...RED],
    "a detached source hands its snapshot on",
  );
  closeFrameSourceData(again);

  // Interval 2 replays frame 3 from the stored snapshot; interval 4 replays
  // frames 1-3 from frame 0, taking its snapshots as it goes.
  for (const keyframeInterval of [2, 4]) {
    const replayed = await createFrameSource({
      width: 4,
      height: 1,
      steps: reverting,
      keyframeInterval,
    });
    const frame2 = await copyFrame(replayed, 2);
    assert.deepEqual(pixelAt(frame2, 1, 0), RED, `interval ${keyframeInterval}: left half kept`);
    assert.deepEqual(pixelAt(frame2, 3, 0), BLUE, `interval ${keyframeInterval}: frame 2 draws`);
    const frame3 = await copyFrame(replayed, 3);
    for (let x = 0; x < 4; x++) {
      assert.deepEqual(
        pixelAt(frame3, x, 0),
        RED,
        `interval ${keyframeInterval}: the revert puts pixel ${x} back`,
      );
    }
    replayed.close();
  }
});

// Consecutive indexed patches of one size share the staging buffer instead of
// allocating a new one per frame. Every pixel is rewritten, transparent ones as
// 0, so a transparent pixel shows the canvas underneath rather than whatever the
// previous patch staged there. Checked against colours worked out by hand.
test("a same-size patch reuses the staged pixels, and nothing bleeds through", async () => {
  const ctxProto = Object.getPrototypeOf(new FakeOffscreenCanvas(1, 1).getContext()) as {
    createImageData: (...args: unknown[]) => unknown;
  };
  const realCreate = ctxProto.createImageData;
  let created = 0;
  ctxProto.createImageData = function (this: unknown, ...args: unknown[]) {
    created++;
    return realCreate.apply(this, args);
  };
  const red = [255, 0, 0, 255];
  const green = [0, 255, 0, 255];
  const blue = [0, 0, 255, 255];
  const clear = [0, 0, 0, 0];
  const patch = (width: number, height: number, pixels: number[], x = 0): FrameStep => ({
    patch: { kind: "indexed", pixels: Uint8Array.from(pixels), palette: PALETTE },
    x,
    y: 0,
    width,
    height,
    clear: false,
    dispose: DISPOSE_NONE,
  });
  try {
    const source = await createFrameSource({
      width: 3,
      height: 2,
      keyframeInterval: 1,
      steps: [
        patch(3, 2, [0, 0, 0, 1, 1, 1]),
        patch(3, 2, [3, 2, 3, 3, 3, 0]), // same size: reused, mostly transparent
        patch(1, 1, [2], 2), // a different size
        patch(3, 2, [3, 3, 3, 3, 2, 3]), // back to the first size
      ],
    });
    assert.equal(created, 3, "a same-size patch reuses the staged ImageData");
    const rows = async (i: number) => {
      const frame = await copyFrame(source, i);
      return [0, 1].map((y) => [0, 1, 2].map((x) => pixelAt(frame, x, y)));
    };
    assert.deepEqual(
      await rows(0),
      [
        [red, red, red],
        [green, green, green],
      ],
      "frame 0",
    );
    assert.deepEqual(
      await rows(1),
      [
        [red, blue, red],
        [green, green, red],
      ],
      "frame 1",
    );
    assert.deepEqual(
      await rows(2),
      [
        [red, blue, blue],
        [green, green, red],
      ],
      "frame 2",
    );
    assert.deepEqual(
      await rows(3),
      [
        [red, blue, blue],
        [green, blue, red],
      ],
      "frame 3",
    );
    source.close();
    // And a patch-free start: the transparent entry really is clear.
    const lone = await createFrameSource({ width: 1, height: 1, steps: [patch(1, 1, [3])] });
    assert.deepEqual(pixelAt(await copyFrame(lone, 0), 0, 0), clear, "transparent on blank");
    lone.close();
  } finally {
    ctxProto.createImageData = realCreate;
  }
});

// `willReadFrequently` makes every draw onto the work canvas a software one in
// Chromium; it's worth that only when a DISPOSE_PREVIOUS snapshot reads it back.
test("only an animation that reads pixels back asks for a CPU canvas", async () => {
  const contextOptions: unknown[] = [];
  const proto = FakeOffscreenCanvas.prototype as unknown as {
    getContext: (...args: unknown[]) => unknown;
  };
  const realGetContext = proto.getContext;
  proto.getContext = function (this: unknown, ...args: unknown[]) {
    contextOptions.push(args[1]);
    return realGetContext.apply(this, args);
  };
  const readsFrequently = async (dispose: FrameStep["dispose"]): Promise<boolean> => {
    contextOptions.length = 0;
    const one = await createFrameSource({
      width: 1,
      height: 1,
      steps: [{ patch: null, x: 0, y: 0, width: 1, height: 1, clear: false, dispose }],
    });
    one.close();
    // The build pass and the playback half each have a work canvas.
    assert.equal(contextOptions.length, 2, "one context per work canvas");
    return contextOptions.every(
      (opts) => (opts as { willReadFrequently?: boolean }).willReadFrequently === true,
    );
  };
  try {
    assert.equal(await readsFrequently(DISPOSE_NONE), false, "no snapshot → default canvas");
    assert.equal(await readsFrequently(DISPOSE_BACKGROUND), false, "nor for restore-to-background");
    assert.equal(await readsFrequently(DISPOSE_PREVIOUS), true, "a snapshot → read-optimised");
  } finally {
    proto.getContext = realGetContext;
  }
});

// Frames of different sizes, the larger ones first, so what one leaves in the
// buffer they are decompressed into would show in the next. The last one's data
// stops short, and the pixels it never reaches are 0.
const lzwFile = gifFile({
  width: 6,
  height: 4,
  frames: [
    { width: 6, height: 4, pixels: Array.from({ length: 24 }, (_, i) => i % 3) },
    { left: 1, top: 1, width: 4, height: 3, pixels: Array.from({ length: 12 }, (_, i) => i % 4) },
    { left: 2, width: 2, height: 2, pixels: [1, 3, 3, 2], interlaced: true },
    { width: 5, height: 4, pixels: new Uint8Array(20).fill(1), lzw: { stopAfter: 7 } },
  ],
});
/** `lzwFile`'s frames, kept compressed or decompressed up front. */
const lzwSteps = (compressed: boolean): FrameStep[] =>
  parseGif(lzwFile).images.map((image) => ({
    patch: compressed
      ? { kind: "lzw", file: lzwFile, image, palette: PALETTE }
      : { kind: "indexed", pixels: decodeGifImage(lzwFile, image), palette: PALETTE },
    x: image.left,
    y: image.top,
    width: image.width,
    height: image.height,
    clear: false,
    dispose: DISPOSE_NONE,
  }));

test("a compressed patch draws what its decompressed pixels do", async () => {
  const sources = await Promise.all(
    [true, false].map((compressed) =>
      createFrameSource({ width: 6, height: 4, steps: lzwSteps(compressed) }),
    ),
  );
  for (const i of [0, 1, 2, 3, 1, 3, 2, 0]) {
    const [actual, wanted] = await Promise.all(sources.map((source) => copyFrame(source, i)));
    assert.deepEqual(actual!.data, wanted!.data, `frame ${i}`);
  }
  for (const source of sources) source.close();
});

test("the file compressed patches share is moved between threads once", () => {
  const file = lzwFile.slice();
  const sharing = lzwSteps(true).map((step) => ({
    ...step,
    patch: { ...step.patch, file, palette: PALETTE.slice() } as FramePatch,
  }));
  const data = { width: 6, height: 4, steps: sharing, keyframeInterval: 16, keyframes: [] };
  const transfer = frameSourceTransferables(data);
  assert.equal(transfer.filter((item) => item === file.buffer).length, 1, "the file, once");
  assert.equal(transfer.length, 1 + sharing.length, "and each palette");

  const moved = structuredClone(data, { transfer });
  assert.equal(file.byteLength, 0, "the file is moved, not copied");
  const files = moved.steps.map((step) => (step.patch as { file: Uint8Array }).file);
  assert.deepEqual(files[0], lzwFile, "it arrives whole");
  assert.ok(
    files.every((other) => other === files[0]),
    "every step still shares it",
  );
});

test("patchBytes and keyframeCount size patches and keyframes", () => {
  assert.equal(
    patchBytes(steps[0]!),
    (steps[0]!.patch as { pixels: Uint8Array }).pixels.byteLength + PALETTE.byteLength,
    "indexed patch bytes = pixels + palette",
  );
  assert.equal(
    patchBytes(lzwSteps(true)[0]!),
    PALETTE.byteLength,
    "a compressed patch leaves out the file, which every step shares",
  );
  assert.equal(patchBytes({ ...steps[0]!, patch: null }), 0, "a patchless step costs nothing");
  assert.equal(keyframeCount(0), 1, "an empty animation still costs one canvas");
  assert.equal(keyframeCount(16), 1, "16 frames at interval 16 → 1 keyframe");
  assert.equal(keyframeCount(17), 2, "17 frames at interval 16 → 2 keyframes");
});

test("restoreBytes and nonPatchBytes count snapshot and canvas memory", () => {
  const shape = (width: number, height: number, dispose: FrameStep["dispose"]) => ({
    width,
    height,
    dispose,
  });
  const shapes = [
    shape(2, 3, DISPOSE_PREVIOUS), // keyframe at interval 2: kept
    shape(5, 5, DISPOSE_PREVIOUS), // between keyframes: transient
    shape(9, 9, DISPOSE_BACKGROUND), // takes no snapshot
    shape(4, 1, DISPOSE_PREVIOUS), // transient, smaller than frame 1's
    shape(1, 1, DISPOSE_NONE), // a keyframe that doesn't revert keeps nothing
  ];
  assert.equal(
    restoreBytes(shapes, 2),
    (2 * 3 + 5 * 5) * 4,
    "each reverting keyframe's rect, plus the largest other one",
  );
  assert.equal(restoreBytes([shape(9, 9, DISPOSE_NONE)]), 0, "nothing reverts, nothing kept");
  assert.equal(
    nonPatchBytes(10, 10, [shape(10, 10, DISPOSE_PREVIOUS)]),
    10 * 10 * 4 * (1 + 1 + 11),
    "a keyframe, its snapshot, and the player's cache and three canvases",
  );
});

test("createBitmapSource clamps and closes what it holds", () => {
  const bitmaps = [expected[0]!, expected[1]!].map(
    (b) => new FakeImageBitmap(b),
  ) as unknown as ImageBitmap[];
  const plain = createBitmapSource(WIDTH, HEIGHT, bitmaps);
  assert.equal(plain.frameCount, 2, "bitmap source frame count");
  assert.equal(
    plain.withBitmap(9, (b) => b),
    bitmaps[1],
    "bitmap source clamps high",
  );
  assert.equal(
    plain.withBitmap(-1, (b) => b),
    bitmaps[0],
    "bitmap source clamps low",
  );
  plain.close();
  assert.ok(
    (bitmaps as unknown as FakeImageBitmap[]).every((b) => b.closed),
    "bitmap source closes what it holds",
  );
});

afterAll(() => reference.close());

// In a Firefox content script a canvas's pixels are the page's, and so is what a
// worker posts. Node has one realm, so the page's arrays are marked as such here
// and only reaching them the slow way, element by element, is refused.
test("pixels of another realm are expanded in chunks, and come out the same", async () => {
  /** `array` as the page's: whole calls work, single elements can't be touched. */
  const foreign = <T extends Uint8Array | Uint32Array | Uint8ClampedArray>(array: T): T =>
    new Proxy(array, {
      get(target, key) {
        if (key === "wrappedJSObject") return target;
        // These make the result with the array's constructor, which is the page's.
        if (key === "subarray" || key === "slice") throw new Error("called the page");
        if (typeof key === "string" && /^\d+$/.test(key)) throw new Error("read one element");
        const value: unknown = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
      has: (target, key) => key === "wrappedJSObject" || key in target,
    });

  // More than one chunk of pixels, and not a whole number of them.
  const [width, height] = [300, 250];
  const indices = [0, 1].map((n) =>
    Uint8Array.from({ length: width * height }, (_, i) => (i * 7 + (i >> 8) + n) & 255),
  );
  const colours = Uint32Array.from({ length: 256 }, (_, i) => (0xff000000 | (i * 0x010203)) >>> 0);
  const stepsOf = (owner: <T extends Uint8Array | Uint32Array>(array: T) => T): FrameStep[] =>
    indices.map((pixels) => ({
      patch: { kind: "indexed", pixels: owner(pixels), palette: colours },
      x: 0,
      y: 0,
      width,
      height,
      clear: false,
      dispose: DISPOSE_NONE,
    }));
  const plain = await createFrameSource({ width, height, steps: stepsOf((a) => a) });

  const g = globalThis as Record<string, unknown>;
  const ctx = new FakeOffscreenCanvas(1, 1).getContext();
  const proto = Object.getPrototypeOf(ctx) as typeof ctx;
  const crossed: number[] = [];
  g.window = globalThis;
  g.cloneInto = (value: Uint32Array) => {
    crossed.push(value.length);
    return value.slice();
  };
  const spy = vi.spyOn(proto, "createImageData").mockImplementation((w, h) => {
    const image = new FakeImageData(w, h);
    Object.defineProperty(image.data, "wrappedJSObject", { value: image.data });
    return image;
  });
  try {
    const source = await createFrameSource({ width, height, steps: stepsOf(foreign) });
    for (const i of [0, 1]) {
      const [got, want] = [await copyFrame(source, i), await copyFrame(plain, i)];
      assert.ok(Buffer.from(got.data).equals(Buffer.from(want.data)), `frame ${i} is the same`);
    }
    assert.equal(
      crossed.reduce((sum, n) => sum + n, 0) % (width * height),
      0,
      "every pixel crosses over, once per draw",
    );
    assert.ok(Math.max(...crossed) < width * height, "in chunks");
    source.close();
  } finally {
    spy.mockRestore();
    delete g.cloneInto;
    delete g.window;
  }
});

// The page may have replaced the methods of its own arrays, and would be called with
// the pixels if the code went round the wrapper to use them.
test("a snapshot is put back without calling the page's own methods", async () => {
  const own = vi.fn<() => void>();
  const g = globalThis as Record<string, unknown>;
  const cloned = new WeakSet<object>();
  g.window = globalThis;
  g.cloneInto = (value: Uint8ClampedArray) => {
    const clone = value.slice();
    cloned.add(clone);
    return clone;
  };
  const ctx = new FakeOffscreenCanvas(1, 1).getContext();
  const spy = vi
    .spyOn(Object.getPrototypeOf(ctx) as typeof ctx, "createImageData")
    .mockImplementation((w, h) => {
      const image = new FakeImageData(w, h);
      const set = image.data.set.bind(image.data);
      Object.defineProperties(image.data, {
        wrappedJSObject: { value: { set: own } },
        set: {
          value: (from: Uint8ClampedArray, at?: number) => {
            // What Firefox says to an array of ours.
            if (!cloned.has(from)) throw new Error("Permission denied to access object");
            set(from, at);
          },
        },
      });
      return image;
    });
  const red = new Uint8ClampedArray([255, 0, 0, 255]);
  const blue = new Uint8ClampedArray([0, 0, 255, 255]);
  const step = (data: Uint8ClampedArray, x: number, dispose: Dispose): FrameStep => ({
    patch: { kind: "blob", blob: new FakePixelBlob(1, 1, data) as unknown as Blob },
    x,
    y: 0,
    width: 1,
    height: 1,
    clear: false,
    dispose,
  });
  try {
    const source = await createFrameSource({
      width: 2,
      height: 1,
      steps: [step(red, 0, DISPOSE_PREVIOUS), step(blue, 1, DISPOSE_NONE)],
    });
    assert.deepEqual([...(await copyFrame(source, 1)).data], [0, 0, 0, 0, 0, 0, 255, 255]);
    assert.equal(own.mock.calls.length, 0);
    source.close();
  } finally {
    spy.mockRestore();
    delete g.cloneInto;
    delete g.window;
  }
});
