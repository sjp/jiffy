// Headless tests for the overlay's frame drawing.
//
// The overlay no longer holds frames — it asks the frame source for the current
// one by index, and most frames aren't resident, so the answer can be a promise
// (see engine/frameSource). That makes drawing order something the overlay has
// to manage: frames that are slow to make must still be shown, but never over a
// newer one, and nothing may paint after teardown. Those are what this covers;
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
function fakeEngine(): Engine & { emit: (index: number, playing?: boolean) => void } {
  const subscribers = new Set<(s: EngineState) => void>();
  let index = 0;
  const state = { index: 0, playing: false } as EngineState;
  return {
    state,
    subscribe(fn: (s: EngineState) => void) {
      subscribers.add(fn);
      return () => subscribers.delete(fn);
    },
    emit(next: number, playing = false) {
      index = next;
      state.index = next;
      state.playing = playing;
      for (const fn of subscribers) fn({ index } as EngineState);
    },
  } as unknown as Engine & { emit: (index: number, playing?: boolean) => void };
}

/** A source whose async frames resolve, or fail, only when the test says so. */
function deferredSource(residentIndexes: number[]): FrameSource & {
  settle: (index: number) => void;
  fail: (index: number) => void;
  /** The frames being made now. */
  running: () => number[];
} {
  const pending = new Map<number, () => void>();
  const failures = new Map<number, () => void>();
  const lend = <R>(index: number, borrow: (bitmap: ImageBitmap) => R): R | Promise<R> => {
    if (residentIndexes.includes(index))
      return borrow({ resident: index } as unknown as ImageBitmap);
    return new Promise<R>((resolve, reject) => {
      failures.set(index, () => reject(new Error("decode failed")));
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
    fail(index: number) {
      failures.get(index)?.();
      pending.delete(index);
    },
    running: () => [...pending.keys()],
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

  // Dragging the scrubber asks for frames faster than they can be made. The ones
  // passed over are never made, and the last always is.
  test("scrubbing shows what it can and ends on the newest frame", async () => {
    drawn.length = 0;
    engine.emit(2);
    engine.emit(7);
    engine.emit(3);
    assert.deepEqual(source.running(), [2], "one frame is made at a time");
    source.settle(2);
    await flush();
    assert.deepEqual(source.running(), [3], "then the newest, not those in between");
    source.settle(3);
    await flush();
    assert.deepEqual(drawn, [{ recomposited: 2 }, { recomposited: 3 }]);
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

// Frames that take longer to make than to show. The engine doesn't wait for them,
// so every one of them is late by the time it is ready.
describe("a source slower than the animation", () => {
  const setUp = (residentIndexes: number[] = [0]) => {
    const slowImg = document.createElement("img");
    document.body.appendChild(slowImg);
    const slowEngine = fakeEngine();
    const slowSource = deferredSource(residentIndexes);
    const slowOverlay = createOverlay(slowImg, slowEngine, slowSource);
    drawn.length = 0;
    return {
      emit: slowEngine.emit,
      slow: slowSource,
      destroy: () => slowOverlay.destroy(),
      observer: observers[observers.length - 1]!,
      settle: async (index: number) => {
        slowSource.settle(index);
        await flush();
      },
    };
  };
  const made = (...indexes: number[]) => indexes.map((index) => ({ recomposited: index }));

  test("keeps painting in order, one request at a time, and settles after a pause", async () => {
    const { emit, slow, destroy, settle } = setUp();
    // Three frames go by for each one made.
    for (let index = 1; index <= 9; index++) {
      emit(index, true);
      assert.equal(slow.running().length, 1, `one request at a time, at frame ${index}`);
      if (index % 3 === 0) await settle(slow.running()[0]!);
    }
    assert.deepEqual(drawn, made(1, 3, 6), "late frames are shown, and in order");
    assert.deepEqual(slow.running(), [9], "the one being made is the newest");
    emit(10, true);
    emit(10, false);
    drawn.length = 0;
    await settle(9);
    assert.deepEqual(drawn, [], "the picture doesn't move to another wrong frame once paused");
    await settle(10);
    assert.deepEqual(drawn, made(10), "it goes straight to the right one");
    assert.deepEqual(slow.running(), [], "and that is the end of the work");
    destroy();
  });

  test("a frame still being made when its own frame is paused on is shown", async () => {
    const { emit, slow, destroy, settle } = setUp();
    emit(1, true);
    emit(1, false);
    assert.deepEqual(slow.running(), [1]);
    await settle(1);
    assert.deepEqual(drawn, made(1));
    assert.deepEqual(slow.running(), [], "it isn't made a second time");
    destroy();
  });

  test("a late frame never replaces a newer one the source already had", async () => {
    const { emit, slow, destroy, settle } = setUp([0, 4]);
    emit(3, true);
    emit(4, true);
    assert.deepEqual(drawn, [{ resident: 4 }], "shown without waiting for the other");
    emit(5, true);
    await settle(3);
    assert.deepEqual(drawn, [{ resident: 4 }], "the older frame is dropped");
    await settle(5);
    assert.deepEqual(drawn, [{ resident: 4 }, ...made(5)]);
    assert.deepEqual(slow.running(), []);
    destroy();
  });

  test("a step there and back leaves the picture alone", async () => {
    const { emit, slow, destroy, settle } = setUp([]);
    await settle(0);
    drawn.length = 0;
    emit(1);
    emit(0);
    await settle(1);
    assert.deepEqual(drawn, [], "frame 0 is still up, so frame 1 doesn't flash");
    assert.deepEqual(slow.running(), [], "and frame 0 needn't be made again");
    destroy();
  });

  test("a frame that fails doesn't hold up the next", async () => {
    const { emit, slow, destroy, settle } = setUp();
    emit(1, true);
    emit(2, true);
    slow.fail(1);
    await flush();
    assert.deepEqual(slow.running(), [2]);
    slow.fail(2);
    await flush();
    assert.deepEqual(slow.running(), [], "a failed frame isn't retried over and over");
    emit(3, true);
    await settle(3);
    assert.deepEqual(drawn, made(3));
    destroy();
  });

  test("a frame from before the image was scrolled away isn't shown on its return", async () => {
    const { emit, slow, destroy, observer, settle } = setUp();
    emit(1, true);
    observer.report(false);
    emit(5, true);
    emit(6, true);
    observer.report(true);
    assert.deepEqual(slow.running(), [1]);
    await settle(1);
    assert.deepEqual(drawn, []);
    await settle(6);
    assert.deepEqual(drawn, made(6));
    destroy();
  });

  test("nothing more is made off screen", async () => {
    const { emit, slow, destroy, observer, settle } = setUp();
    emit(1, true);
    emit(2, true);
    observer.report(false);
    await settle(1);
    assert.deepEqual(slow.running(), []);
    emit(3, true);
    observer.report(true);
    await settle(3);
    assert.deepEqual(drawn.at(-1), { recomposited: 3 });
    destroy();
  });

  test("nothing is made or painted after teardown", async () => {
    const { emit, slow, destroy, settle } = setUp();
    emit(1, true);
    emit(2, true);
    destroy();
    await settle(1);
    assert.deepEqual(drawn, []);
    assert.deepEqual(slow.running(), []);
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

// Firefox measures a clip path from a whole pixel, wherever the element really is.
test.each([
  { browser: "Chromium", own: false, left: 0.4 },
  { browser: "Firefox", own: true, left: 0 },
])("a box between pixels cuts the host on a whole one in $browser", ({ own, left }) => {
  const g = globalThis as { CSS?: unknown };
  const { CSS: before } = g;
  g.CSS = { supports: () => own };
  const pane = document.createElement("div");
  pane.style.overflow = "hidden";
  const inPane = pane.appendChild(document.createElement("img"));
  document.body.appendChild(pane);
  const at = { left: 10.6, top: 20, width: 100, height: 100 } as DOMRect;
  pane.getBoundingClientRect = () => at;
  inPane.getBoundingClientRect = () => at;
  const cut = createOverlay(inPane, fakeEngine(), deferredSource([0]));
  const sides = /^inset\((.*)\)$/.exec(cut.host.style.clipPath)![1]!.split(" ").map(parseFloat);
  // In the viewport, the cut is from 11 to 111 either way.
  assert.ok(Math.abs((sides[3] ?? sides[1] ?? sides[0]!) - left) < 1e-6, cut.host.style.clipPath);
  cut.destroy();
  pane.remove();
  g.CSS = before;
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
// The backdrop inherits the visibility the img is hidden with.
test("the img's backdrop is kept while it is fullscreen by itself", () => {
  const holder = document.createElement("div");
  document.body.appendChild(holder);
  const tree = holder.attachShadow({ mode: "open" });
  const full = document.createElement("img");
  tree.appendChild(full);
  let isFull = false;
  full.matches = ((selector: string) =>
    isFull && selector.includes(":fullscreen")) as typeof full.matches;
  const resize = () => {
    window.dispatchEvent(new window.Event("resize"));
    flushFrame();
  };
  const rules = () => [...tree.querySelectorAll("style")].map((el) => el.textContent).join();

  const player = createOverlay(full, fakeEngine(), deferredSource([0]));
  assert.equal(rules(), "", "nothing is added to the page before");
  isFull = true;
  resize();
  assert.match(rules(), /::backdrop \{ visibility: visible; \}/, "in the image's own tree");
  isFull = false;
  resize();
  assert.equal(rules(), "", "gone on leaving fullscreen");
  isFull = true;
  resize();
  player.destroy();
  assert.equal(rules(), "", "gone with the player");
  holder.remove();
});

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
