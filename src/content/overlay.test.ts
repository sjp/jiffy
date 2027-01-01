// Headless tests for the overlay's frame drawing.
//
// The overlay no longer holds frames — it asks the frame source for the current
// one by index, and most frames aren't resident, so the answer can be a promise
// (see engine/frameSource). That makes drawing order something the overlay has
// to manage: a frame that arrives after a newer one was requested must be
// dropped, and nothing may paint after teardown. Those are what this covers;
// positioning is geometry the jsdom canvas can't meaningfully exercise, and
// imageStyle.test.ts has what the canvas takes from the image's CSS.
import "../test/setup-dom.ts";
import assert from "node:assert/strict";

import { describe, test } from "vitest";

import type { FrameSource } from "../engine/frameSource.ts";
import type { Engine, EngineState } from "../engine/types.ts";

// ---- stubs ----------------------------------------------------------------
// jsdom has no 2D context and no ResizeObserver; record what the overlay draws.

const drawn: unknown[] = [];
const ctx = {
  clearRect: () => {},
  drawImage: (bitmap: unknown) => drawn.push(bitmap),
};
(HTMLCanvasElement.prototype as unknown as { getContext: () => unknown }).getContext = () => ctx;
(globalThis as Record<string, unknown>).ResizeObserver = class {
  observe() {}
  disconnect() {}
};

// Animation frames under our control, so the tracker's coalesced reposition can
// be pumped by hand (the overlay re-reads the img's opacity in there).
const frameQueue: Array<() => void> = [];
(globalThis as Record<string, unknown>).requestAnimationFrame = (cb: () => void): number => {
  frameQueue.push(cb);
  return frameQueue.length;
};
function flushFrame(): void {
  for (const cb of frameQueue.splice(0, frameQueue.length)) cb();
}

// Visibility reports under our control too: each observer is kept, so a test
// can say when its img scrolls out of or back into view.
interface FakeObserver {
  report: (isIntersecting: boolean) => void;
  observed: Element[];
  disconnected: boolean;
}
const observers: FakeObserver[] = [];
(globalThis as Record<string, unknown>).IntersectionObserver = class {
  private record: FakeObserver;
  constructor(callback: (entries: Array<{ isIntersecting: boolean }>) => void) {
    this.record = {
      report: (isIntersecting) => {
        if (!this.record.disconnected) callback([{ isIntersecting }]);
      },
      observed: [],
      disconnected: false,
    };
    observers.push(this.record);
  }
  observe(el: Element) {
    this.record.observed.push(el);
  }
  disconnect() {
    this.record.disconnected = true;
  }
};

const { createOverlay } = await import("./overlay.ts");

/** An engine that only does what the overlay uses: report an index and notify. */
function fakeEngine(): Engine & { emit: (index: number) => void } {
  const subscribers = new Set<(s: EngineState) => void>();
  let index = 0;
  const state = { index: 0 } as EngineState;
  return {
    state,
    subscribe(fn: (s: EngineState) => void) {
      subscribers.add(fn);
      return () => subscribers.delete(fn);
    },
    emit(next: number) {
      index = next;
      state.index = next;
      for (const fn of subscribers) fn({ index } as EngineState);
    },
  } as unknown as Engine & { emit: (index: number) => void };
}

/** A source whose async frames resolve only when the test says so. */
function deferredSource(residentIndexes: number[]): FrameSource & {
  settle: (index: number) => void;
} {
  const pending = new Map<number, () => void>();
  const lend = <R>(index: number, borrow: (bitmap: ImageBitmap) => R): R | Promise<R> => {
    if (residentIndexes.includes(index))
      return borrow({ resident: index } as unknown as ImageBitmap);
    return new Promise<R>((resolve) => {
      pending.set(index, () => resolve(borrow({ recomposited: index } as unknown as ImageBitmap)));
    });
  };
  return {
    width: 8,
    height: 4,
    frameCount: 10,
    withBitmap: lend,
    withImage: lend,
    isResident: (index) => residentIndexes.includes(index),
    close() {},
    settle(index: number) {
      pending.get(index)?.();
      pending.delete(index);
    },
  };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

const img = document.createElement("img");
document.body.appendChild(img);

const engine = fakeEngine();
const source = deferredSource([0, 4]);
const overlay = createOverlay(img, engine, source);

// Each case builds on the frame the one before it left the engine and overlay on.
describe("frames reach the canvas in order", () => {
  test("the canvas takes its buffer size from the source", () => {
    assert.equal(overlay.canvas.width, 8, "drawing buffer width comes from the source");
    assert.equal(overlay.canvas.height, 4, "drawing buffer height comes from the source");
  });

  // Frame 0 is a keyframe, so the initial paint has already happened by the time
  // createOverlay returns — no waiting for a microtask.
  test("a resident frame paints synchronously", () => {
    assert.deepEqual(drawn, [{ resident: 0 }], "the initial frame paints immediately");
  });

  test("a recomposited frame paints when it arrives", async () => {
    drawn.length = 0;
    engine.emit(1);
    assert.deepEqual(drawn, [], "nothing painted while the frame is still being built");
    source.settle(1);
    await flush();
    assert.deepEqual(drawn, [{ recomposited: 1 }], "the frame paints once it resolves");
  });

  // Scrubbing fast asks for several frames at once; whichever resolves, only the
  // one the engine is actually on may reach the canvas.
  test("a stale frame is dropped", async () => {
    drawn.length = 0;
    engine.emit(2);
    engine.emit(3);
    source.settle(2); // the older request resolves last
    source.settle(3);
    await flush();
    assert.deepEqual(drawn, [{ recomposited: 3 }], "only the newest requested frame paints");
  });

  test("a resident frame requested after a pending one also wins", async () => {
    drawn.length = 0;
    engine.emit(5);
    engine.emit(4); // resident → paints straight away
    assert.deepEqual(drawn, [{ resident: 4 }], "the resident frame paints immediately");
    source.settle(5);
    await flush();
    assert.deepEqual(drawn, [{ resident: 4 }], "the superseded async frame is dropped");
  });

  test("nothing paints after teardown", async () => {
    drawn.length = 0;
    engine.emit(6);
    overlay.destroy();
    source.settle(6);
    await flush();
    assert.deepEqual(drawn, [], "a frame arriving after destroy() is discarded");
    assert.equal(overlay.canvas.isConnected, false, "the canvas is removed on destroy");
  });
});

// A rejected frame (a source closed mid-flight) must not throw into the console.
test("a rejected frame doesn't throw into the console", async () => {
  const rejecting = {
    width: 2,
    height: 2,
    frameCount: 1,
    withImage: () => Promise.reject(new Error("frameSource: closed")),
    close() {},
  } as unknown as FrameSource;
  const engine2 = fakeEngine();
  const overlay2 = createOverlay(img, engine2, rejecting);
  await flush();
  overlay2.destroy();
});

// The canvas covers the img, so the original has to go; doing it with `opacity`
// meant writing to the property lazy-loaders and hover rules animate, and then
// putting a stale value back at teardown.
test("the img is hidden with visibility, not opacity", async () => {
  const styled = document.createElement("img");
  styled.style.setProperty("opacity", "0.25");
  document.body.appendChild(styled);
  const overlay3 = createOverlay(styled, fakeEngine(), deferredSource([0]));

  assert.equal(styled.style.getPropertyValue("visibility"), "hidden", "the img is hidden");
  assert.equal(
    styled.style.getPropertyPriority("visibility"),
    "important",
    "and hidden with !important, so a page rule can't uncover it",
  );
  assert.equal(
    styled.style.getPropertyValue("opacity"),
    "0.25",
    "the page's opacity is left alone",
  );

  // The canvas mirrors the img's opacity, live.
  assert.equal(overlay3.canvas.style.opacity, "0.25", "the canvas takes the img's opacity");
  // Nothing scrolls or resizes here: the style write alone has to be noticed.
  styled.style.setProperty("opacity", "1"); // a lazy-loader finishing its fade
  await new Promise((resolve) => setTimeout(resolve, 0)); // deliver the mutation
  flushFrame();
  assert.equal(overlay3.canvas.style.opacity, "1", "and follows it when the page changes it");

  // Teardown puts the page's own visibility back.
  overlay3.destroy();
  assert.equal(styled.style.getPropertyValue("visibility"), "", "the hide is removed on destroy");
  assert.equal(styled.style.getPropertyValue("opacity"), "1", "the page's own opacity survives");
});

test("the canvas follows a fade of what the image is in", async () => {
  const card = document.createElement("div");
  card.style.opacity = "0.25";
  const inCard = card.appendChild(document.createElement("img"));
  document.body.appendChild(card);
  const inCardOverlay = createOverlay(inCard, fakeEngine(), deferredSource([0]));
  assert.equal(inCardOverlay.canvas.style.opacity, "0.25", "as faded as the card from the start");
  card.style.opacity = "0";
  await new Promise((resolve) => setTimeout(resolve, 0)); // deliver the mutation
  flushFrame();
  assert.equal(inCardOverlay.canvas.style.opacity, "0", "and gone with it");
  inCardOverlay.destroy();
});

test("the host is cut where a box around the image cuts it, and follows that", async () => {
  const pane = document.createElement("div");
  pane.style.overflow = "hidden";
  const inPane = pane.appendChild(document.createElement("img"));
  document.body.appendChild(pane);
  const place = (el: Element, left: number, top: number, width: number, height: number): void => {
    el.getBoundingClientRect = () => ({ left, top, width, height }) as DOMRect;
  };
  place(pane, 10, 10, 100, 100);
  place(inPane, 30, 0, 200, 200);
  const cut = createOverlay(inPane, fakeEngine(), deferredSource([0]));
  const host = document.documentElement.lastElementChild as HTMLElement;
  assert.equal(host.style.clipPath, "inset(10px 120px 90px -20px)", "measured from the host");
  place(inPane, 30, -500, 200, 200);
  window.dispatchEvent(new window.Event("scroll"));
  flushFrame();
  // All below the host, where only a very large shadow could still be seen.
  assert.equal(host.style.clipPath, "inset(510px 120px -410px -20px)", "out of sight");
  pane.style.overflow = "visible";
  await new Promise((resolve) => setTimeout(resolve, 0)); // deliver the mutation
  flushFrame();
  assert.equal(host.style.clipPath, "none");
  cut.destroy();
  pane.remove();
});

test("an inline visibility the page set itself is restored, priority included", () => {
  const hidden = document.createElement("img");
  hidden.style.setProperty("visibility", "collapse", "important");
  document.body.appendChild(hidden);
  const overlay4 = createOverlay(hidden, fakeEngine(), deferredSource([0]));
  assert.equal(hidden.style.getPropertyValue("visibility"), "hidden", "ours applies while up");
  overlay4.destroy();
  assert.equal(hidden.style.getPropertyValue("visibility"), "collapse", "the page's value returns");
  assert.equal(
    hidden.style.getPropertyPriority("visibility"),
    "important",
    "with the priority it had",
  );
});

// The engine keeps advancing while the image is scrolled away, but no frame is
// fetched or painted until it can be seen again, and then only the current one.
test("an off-screen player doesn't draw", () => {
  const far = document.createElement("img");
  document.body.appendChild(far);
  const farEngine = fakeEngine();
  const farSource = deferredSource([0, 1, 2, 3]);
  let requested = 0;
  const withImage = farSource.withImage.bind(farSource);
  farSource.withImage = ((
    index: number,
    paint: (image: ImageBitmap | OffscreenCanvas) => unknown,
  ) => {
    requested++;
    return withImage(index, paint);
  }) as FrameSource["withImage"];

  drawn.length = 0;
  const overlay5 = createOverlay(far, farEngine, farSource);
  const observer = observers[observers.length - 1]!;
  assert.deepEqual(observer.observed, [far], "the img itself is watched");
  assert.deepEqual(drawn, [{ resident: 0 }], "drawn on mount, before any visibility report");

  observer.report(true); // the observer's first report: in view
  assert.deepEqual(drawn, [{ resident: 0 }], "an in-view report alone doesn't redraw");

  observer.report(false); // scrolled away
  drawn.length = 0;
  requested = 0;
  farEngine.emit(1);
  farEngine.emit(2);
  assert.equal(requested, 0, "no frame is asked for while off-screen");
  assert.deepEqual(drawn, [], "and nothing is painted");

  observer.report(true); // scrolled back
  assert.deepEqual(drawn, [{ resident: 2 }], "coming back paints the frame the engine is on");
  assert.equal(requested, 1, "and only that one");

  farEngine.emit(3);
  assert.deepEqual(drawn, [{ resident: 2 }, { resident: 3 }], "then drawing carries on");

  overlay5.destroy();
  assert.equal(observer.disconnected, true, "the observer is let go on destroy");
});
