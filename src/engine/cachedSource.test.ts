// Lending rules of the shared cached source.
//
// The cache is tiny and closes whatever it evicts, so the one thing a caller is
// promised is that the bitmap it's lent is open for the duration of `borrow`, even
// when a burst of renders evicts that frame straight after. These cases pin
// that down, with a cache of one so every new frame evicts the last.
//
// Run: `npm test`. Uses the software canvas from ../test/fakeCanvas.

import assert from "node:assert/strict";

import { FakeOffscreenCanvas, asFakeBitmap, installFakeCanvas } from "../test/fakeCanvas.ts";

installFakeCanvas();

const { createCachedSource } = await import("./cachedSource.ts");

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

// ---- a burst of renders evicts each frame, but never while it's lent ------
{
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
}

// ---- a cache hit is lent synchronously ------------------------------------
{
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
}

// ---- nothing is lent once the source can't produce the frame ---------------
{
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
}
