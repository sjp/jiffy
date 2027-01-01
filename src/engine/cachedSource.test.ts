// Lending rules of the shared cached source.
//
// The cache is tiny and closes whatever it evicts, so the one thing a caller is
// promised is that the bitmap it's lent is open for the duration of `borrow`, even
// when a burst of renders evicts that frame straight after. These cases pin
// that down, with a cache of one so every new frame evicts the last.
//
// Run: `npm test`. Uses the software canvas from ../test/fakeCanvas.

import assert from "node:assert/strict";

import { test } from "vitest";

import {
  FakeImageBitmap,
  FakeOffscreenCanvas,
  asFakeBitmap,
  installFakeCanvas,
} from "../test/fakeCanvas.ts";

installFakeCanvas();

const { createCachedSource } = await import("./cachedSource.ts");

/** Count `createImageBitmap` calls until `restore()`. */
function countBitmaps(): { count: number; restore: () => void } {
  const real = globalThis.createImageBitmap;
  const counter = {
    count: 0,
    restore: () => {
      globalThis.createImageBitmap = real;
    },
  };
  globalThis.createImageBitmap = ((...args: Parameters<typeof real>) => {
    counter.count++;
    return real(...args);
  }) as typeof real;
  return counter;
}

/**
 * A 1x1 source whose frame `i` is filled with the value `i + 1`; producing a
 * frame throws while `fails` says so.
 */
function build(fails?: () => boolean) {
  const canvas = new FakeOffscreenCanvas(1, 1);
  const produced: number[] = [];
  const source = createCachedSource({
    width: 1,
    height: 1,
    frameCount: 4,
    canvas: canvas as unknown as OffscreenCanvas,
    produce: async (i) => {
      if (fails?.()) throw new Error("decode failed");
      produced.push(i);
      canvas.data.fill(i + 1);
    },
    cacheSize: 1,
  });
  return { source, produced };
}

/** What `borrow` saw: the frame's pixel value and whether the bitmap was open. */
interface Seen {
  bitmap: ReturnType<typeof asFakeBitmap>;
  value: number;
  open: boolean;
}
const look = (bitmap: ImageBitmap): Seen => {
  const fake = asFakeBitmap(bitmap);
  return { bitmap: fake, value: fake.data[0]!, open: !fake.closed };
};

test("a burst of renders evicts each frame, but never while it's lent", async () => {
  const { source } = build();
  // Fired together, so every render after the first evicts the one before it.
  const pending = [0, 1, 2, 3].map((i) => source.withBitmap(i, look));
  assert.ok(
    pending.every((p) => p instanceof Promise),
    "frames that have to be produced are lent asynchronously",
  );
  const seen = await Promise.all(pending);
  seen.forEach((s, i) => {
    assert.equal(s.value, i + 1, `frame ${i} was lent its own pixels`);
    assert.ok(s.open, `frame ${i} was open while lent`);
  });
  // And the eviction really did happen afterwards: only the newest is resident.
  assert.deepEqual(
    seen.map((s) => s.bitmap.closed),
    [true, true, true, false],
    "the cache of one closed every frame but the last once it was returned",
  );
  source.close();
});

test("a cache hit is lent synchronously", async () => {
  const { source, produced } = build();
  await source.withBitmap(2, () => {});
  const hit = source.withBitmap(2, look);
  assert.ok(!(hit instanceof Promise), "a cached frame is lent synchronously");
  assert.ok(hit.open && hit.value === 3, "the hit is the cached frame");
  assert.deepEqual(produced, [2], "a hit isn't produced again");

  // Asking for another frame from inside `borrow` only queues it; the frame on
  // loan stays open until `borrow` returns.
  let nested: Promise<Seen> | undefined;
  const outer = source.withBitmap(2, (bitmap) => {
    nested = source.withBitmap(0, look) as Promise<Seen>;
    return look(bitmap);
  }) as Seen;
  assert.ok(outer.open, "a nested request doesn't evict the frame on loan");
  assert.ok((await nested!).open, "the nested frame is lent once produced");
  assert.ok(outer.bitmap.closed, "and the earlier frame is evicted only after that");
  source.close();
});

test("nothing is lent once the source can't produce the frame", async () => {
  let fail = true;
  const { source } = build(() => fail);
  let called = 0;
  await assert.rejects(
    async () =>
      source.withBitmap(1, () => {
        called++;
      }),
    /decode failed/,
    "a failed render rejects",
  );
  assert.equal(called, 0, "borrow isn't called for a frame that couldn't be produced");

  // The queue survives the failure.
  fail = false;
  assert.ok((await source.withBitmap(1, look)).open, "a later render still lends a frame");

  source.close();
  await assert.rejects(
    async () =>
      source.withBitmap(2, () => {
        called++;
      }),
    /closed/,
    "a closed source rejects",
  );
  assert.equal(called, 0, "and lends nothing");
});

// `withImage` is how the overlay draws. A frame played forwards is drawn
// straight from the work canvas, so taking a bitmap of it as well would only
// copy the canvas again; a frame reached any other way is cached, so scrubbing
// back to it is a hit.
test("playing forwards lends the work canvas and caches nothing", async () => {
  const canvas = new FakeOffscreenCanvas(1, 1);
  const keyframe: ImageBitmap = new FakeImageBitmap(canvas);
  const produced: number[] = [];
  const source = createCachedSource({
    width: 1,
    height: 1,
    frameCount: 8,
    canvas: canvas as unknown as OffscreenCanvas,
    produce: async (i) => {
      produced.push(i);
      canvas.data.fill(i + 1);
    },
    resident: (i) => (i === 0 ? keyframe : undefined),
  });
  const snapshots = countBitmaps();
  const value = (image: ImageBitmap | OffscreenCanvas) => ({
    canvas: image === (canvas as unknown),
    value: (image as unknown as FakeOffscreenCanvas).data[0]!,
  });

  assert.deepEqual(source.withImage(0, value), { canvas: false, value: 0 }, "a resident frame");
  for (const i of [1, 2, 3]) {
    assert.deepEqual(
      await source.withImage(i, value),
      { canvas: true, value: i + 1 },
      `frame ${i}, played forwards, is lent from the work canvas`,
    );
  }
  assert.equal(snapshots.count, 0, "and no bitmap is taken of it");

  // A seek back is produced and cached, and lent from the canvas all the same.
  assert.deepEqual(await source.withImage(1, value), { canvas: true, value: 2 }, "a seek");
  assert.equal(snapshots.count, 1, "a frame reached by a seek is cached");
  assert.deepEqual(
    [-1, 0, 1, 2].map((i) => source.isResident(i)),
    [true, true, true, false],
    "the source can say what it has: the keyframe and the cached frame",
  );
  assert.ok(!(source.withImage(1, value) instanceof Promise), "so asking again is a hit");
  // Forwards from the seek is sequential again.
  await source.withImage(2, value);
  assert.equal(snapshots.count, 1, "and playing on from it caches nothing");
  assert.deepEqual(produced, [1, 2, 3, 1, 2], "every miss was produced once");

  snapshots.restore();
  source.close();
  await assert.rejects(async () => source.withImage(4, value), /closed/, "a closed source rejects");
});

// Playback at a high speed, or that can't keep up, skips frames. That is still
// playing forwards, and the wrong moment to start copying every frame.
test("skipping a few frames forwards is still playing", async () => {
  const long = (forwardReach?: number) => {
    const canvas = new FakeOffscreenCanvas(1, 1);
    return createCachedSource({
      width: 1,
      height: 1,
      frameCount: 40,
      canvas: canvas as unknown as OffscreenCanvas,
      produce: async (i) => void canvas.data.fill(i + 1),
      forwardReach,
    });
  };
  const value = (image: ImageBitmap | OffscreenCanvas) =>
    (image as unknown as FakeOffscreenCanvas).data[0]!;
  const snapshots = countBitmaps();

  const source = long(4);
  assert.equal(await source.withImage(3, value), 4);
  assert.equal(snapshots.count, 1, "the first request is a seek, however near the start");
  for (const i of [4, 6, 9, 13]) assert.equal(await source.withImage(i, value), i + 1);
  assert.equal(snapshots.count, 1, "no bitmap is taken of frames within reach");
  assert.ok(!source.isResident(13), "and the source doesn't claim to have them");

  assert.equal(await source.withImage(18, value), 19);
  assert.equal(snapshots.count, 2, "a longer jump is a seek");
  assert.equal(await source.withImage(17, value), 18);
  assert.equal(snapshots.count, 3, "and so is going back");
  assert.equal(await source.withBitmap(19, (bitmap) => asFakeBitmap(bitmap).data[0]), 20);
  assert.equal(snapshots.count, 4, "a caller that needs a bitmap still gets one");
  source.close();

  // Left alone, only the very next frame counts.
  const near = long();
  snapshots.count = 0;
  for (const i of [3, 4, 6]) await near.withImage(i, value);
  assert.equal(snapshots.count, 2, "by default a skipped frame makes it a seek");
  near.close();
  snapshots.restore();
});

/**
 * A 1x1 source of 40 frames that, like a replay, draws every frame from 0 up to
 * the one asked for. `onDraw` runs as each lands on the canvas. `live` holds the
 * bitmaps taken and not closed since; `restore()` puts `createImageBitmap` back.
 */
function buildReplay(onDraw: (j: number) => void = () => {}) {
  const canvas = new FakeOffscreenCanvas(1, 1);
  const real = globalThis.createImageBitmap;
  const taken: FakeImageBitmap[] = [];
  globalThis.createImageBitmap = async (image: ImageBitmapSource) => {
    const bitmap = await real(image);
    taken.push(asFakeBitmap(bitmap));
    return bitmap;
  };
  const source = createCachedSource({
    width: 1,
    height: 1,
    frameCount: 40,
    canvas: canvas as unknown as OffscreenCanvas,
    produce: async (i, passed) => {
      for (let j = 0; j <= i; j++) {
        canvas.data.fill(j + 1);
        onDraw(j);
        if (j < i) await passed?.(j);
      }
    },
    cacheSize: 4,
  });
  return {
    source,
    live: () => taken.filter((bitmap) => !bitmap.closed),
    resident: () => Array.from({ length: 40 }, (_, i) => i).filter((i) => source.isResident(i)),
    restore: () => {
      globalThis.createImageBitmap = real;
    },
  };
}
const shade = (image: ImageBitmap | OffscreenCanvas): number => {
  const fake = image as unknown as FakeImageBitmap;
  assert.ok(!fake.closed, "what is lent is open");
  return fake.data[0]!;
};

test("going backwards keeps the frames passed on the way, within the cache", async () => {
  let most = 0;
  const { source, live, resident, restore } = buildReplay(() => {
    most = Math.max(most, live().length);
  });
  for (const i of [20, 19]) assert.equal(await source.withImage(i, shade), i + 1);
  assert.deepEqual(resident(), [19, 20], "one step back may be a seek, and keeps nothing more");

  assert.equal(await source.withImage(18, shade), 19);
  assert.deepEqual(resident(), [15, 16, 17, 18], "the second keeps what the cache has room for");
  for (const i of [17, 16, 15]) {
    const lent = source.withImage(i, shade);
    assert.equal(lent, i + 1, `frame ${i} is there already, with its own pixels`);
  }
  // A frame kept before is kept on, not copied again or evicted by the others.
  assert.equal(await source.withBitmap(14, shade), 15);
  assert.deepEqual(resident(), [11, 12, 13, 14]);
  assert.equal(most, 4, "and never more than the cache holds");

  // Turning round or seeking ends it.
  await source.withImage(30, shade);
  await source.withImage(29, shade);
  assert.deepEqual(resident(), [13, 14, 29, 30], "a seek keeps only its own frame");

  source.close();
  assert.equal(live().length, 0, "close releases every frame kept");
  restore();
});

test("a frame kept earlier isn't evicted by the replay that passes it", async () => {
  const { source, resident, restore } = buildReplay();
  for (const i of [7, 20, 11, 10]) await source.withImage(i, shade);
  assert.deepEqual(resident(), [7, 10, 11, 20]);
  await source.withImage(9, shade);
  assert.deepEqual(resident(), [6, 7, 8, 9]);
  source.close();
  restore();
});

test("frames kept so far can be shown while the replay goes on", async () => {
  const shown: number[] = [];
  const { source, restore } = buildReplay((j) => {
    // Frame 17 is being drawn, and 16 has been kept.
    if (j === 17 && source.isResident(16)) shown.push(source.withImage(16, shade) as number);
  });
  for (const i of [20, 19]) await source.withImage(i, shade);
  assert.deepEqual(shown, []);
  assert.equal(await source.withImage(18, shade), 19, "the frame asked for is still the right one");
  assert.deepEqual(shown, [17]);
  source.close();
  restore();
});

test("closing or failing partway through a replay leaves nothing behind", async () => {
  let at: (() => void) | undefined;
  const drawn: number[] = [];
  const { source, live, restore } = buildReplay((j) => {
    drawn.push(j);
    if (j === 17) at?.();
  });
  for (const i of [20, 19]) await source.withImage(i, shade);
  at = () => {
    throw new Error("decode failed");
  };
  await assert.rejects(async () => source.withImage(18, shade), /decode failed/);
  assert.equal(source.withImage(16, shade), 17, "a frame kept before the failure is good");
  at = undefined;
  assert.equal(await source.withImage(14, shade), 15, "and the next replay works");

  for (const i of [30, 20, 19]) await source.withImage(i, shade);
  at = () => source.close();
  drawn.length = 0;
  let painted = false;
  await assert.rejects(
    async () => source.withImage(18, () => void (painted = true)),
    /closed/,
    "a source closed partway rejects",
  );
  assert.ok(!painted, "and lends nothing");
  assert.equal(drawn.at(-1), 17, "the replay stops there");
  assert.equal(live().length, 0, "a copy in progress at the time is released too");
  restore();
});

test("a source that passes no frames copies only what it did before", async () => {
  const { source } = build();
  const snapshots = countBitmaps();
  for (const i of [3, 2, 1, 0]) await source.withImage(i, () => {});
  assert.equal(snapshots.count, 4, "one frame each, whichever way it plays");
  snapshots.restore();
  source.close();
});
