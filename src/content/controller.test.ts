// Headless tests for the per-image pipeline: de-duplication, single-frame skip,
// teardown, cancellation and DOM reconciliation. The pipeline collaborators are
// stubbed (real decode/overlay need a canvas), so we exercise the registry /
// teardown orchestration in jsdom. Pick mode and the player loader live in
// ./index and are tested in index.test.ts.
import "../test/setup-dom.ts";
import assert from "node:assert/strict";

import { afterEach, beforeEach, describe, test } from "vitest";

import { DecodeBudgetError, UnsupportedFormatError } from "../engine/types.ts";
import { createController } from "./controller.ts";

/** An image on the page: one that isn't there has nothing to be enhanced. */
const imgWith = (src: string) => {
  const img = document.createElement("img");
  img.src = src;
  document.body.appendChild(img);
  return img;
};
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

// ---- pipeline stubs --------------------------------------------------------
let overlays = 0;
let controls = 0;
let destroyed = 0;
let unmounted = 0;
let frameCount = 3;
let closedSources = 0;
let mountedFormat: unknown;

const deps = {
  fetchBytes: async () => new ArrayBuffer(8),
  decode: async () => ({
    format: "WebP",
    frames: Array.from({ length: frameCount }, (_, i) => ({
      time: 100 * (i + 1),
      delay: 100,
    })),
    source: {
      width: 4,
      height: 4,
      frameCount,
      withBitmap: () => undefined,
      close: () => closedSources++,
    },
    duration: 100 * frameCount,
    repeat: Infinity,
  }),
  createEngine: () => ({
    setLoop: () => {},
    setRepeat: () => {},
    setSpeed: () => {},
    setReverse: () => {},
    setPingPong: () => {},
  }),
  createOverlay: () => {
    overlays++;
    return {
      canvas: document.createElement("canvas"),
      destroy: () => destroyed++,
    };
  },
  mountControls: (...args: unknown[]) => {
    controls++;
    mountedFormat = args[4];
    return () => unmounted++;
  },
} as never;

const ctrl = createController(deps);

// These cases share one controller and the stub counters above; each builds on
// what the one before it left registered.
describe("the shared controller registers, de-duplicates and tears down players", () => {
  const gif = imgWith("http://x/a.gif");

  test("an image is enhanced with an overlay and controls", async () => {
    await ctrl.processImage(gif);
    assert.equal(overlays, 1, "overlay created");
    assert.equal(controls, 1, "controls mounted");
    assert.equal(mountedFormat, "WebP", "the decoded format reaches the controls");
    assert.equal(ctrl.instances.size, 1, "instance registered");
  });

  test("the same element is not processed twice", async () => {
    await ctrl.processImage(gif);
    assert.equal(overlays, 1, "same element not processed twice");
    assert.equal(ctrl.instances.size, 1);
  });

  test("a single-frame image is skipped and its source closed", async () => {
    frameCount = 1;
    closedSources = 0;
    await ctrl.processImage(imgWith("http://x/single.gif"));
    assert.equal(ctrl.instances.size, 1, "single-frame image gets no controls");
    assert.equal(overlays, 1);
    assert.equal(closedSources, 1, "the skipped single-frame image's frame source is closed");
  });

  test("per-element teardown destroys the overlay and closes the source", async () => {
    frameCount = 3;
    closedSources = 0;
    ctrl.teardown(gif);
    assert.equal(destroyed, 1, "overlay destroyed");
    assert.equal(unmounted, 1, "controls unmounted");
    assert.equal(ctrl.instances.size, 0);
    assert.equal(closedSources, 1, "the torn-down instance's frame source is closed");
  });

  test("several instances are enhanced and torn down together", async () => {
    frameCount = 3;
    await ctrl.processImage(imgWith("http://x/1.gif"));
    await ctrl.processImage(imgWith("http://x/2.webp"));
    await ctrl.processImage(imgWith("http://x/3.png"));
    assert.equal(ctrl.instances.size, 3, "multiple images enhanced");

    ctrl.teardownAll();
    assert.equal(ctrl.instances.size, 0, "everything torn down");
  });

  test("reconcile tears down players whose img left the dom", async () => {
    const live = imgWith("http://x/live.gif");
    document.body.appendChild(live);
    await ctrl.processImage(live);
    assert.equal(ctrl.instances.size, 1, "connected image enhanced");

    const destroyedBefore = destroyed;
    live.remove();
    ctrl.reconcile();
    assert.equal(ctrl.instances.size, 0, "reconcile tore down the removed image");
    assert.equal(destroyed, destroyedBefore + 1, "overlay destroyed on reconcile");
  });

  test("the removal watcher auto-attaches while players are live", async () => {
    // No manual observe() call: enhancing an image must lazily start the watcher,
    // and a later removal is reconciled automatically (debounced via microtask).
    const watched = imgWith("http://x/watched.gif");
    document.body.appendChild(watched);
    await ctrl.processImage(watched);
    assert.equal(ctrl.instances.size, 1, "watched image enhanced");

    watched.remove();
    await flush(); // let the watcher's microtask-coalesced reconcile run
    assert.equal(ctrl.instances.size, 0, "watcher tore down the removed image");
  });

  test("the watcher detaches when idle and re-attaches on the next enhance", async () => {
    // The watcher detaches when the registry empties and re-attaches on the next
    // enhance, so the idle→active→idle→active cycle keeps reconciling removals.
    const again = imgWith("http://x/again.gif");
    document.body.appendChild(again);
    await ctrl.processImage(again);
    assert.equal(ctrl.instances.size, 1, "re-enhanced after going idle");

    again.remove();
    await flush();
    assert.equal(ctrl.instances.size, 0, "watcher re-attached and reconciled the removal");
    ctrl.teardownAll();
  });
});

// A teardown() while decode is still running must abort the signal handed to
// decode (so its loop can bail), report no ready/error status, drop any late
// result, and leave no instance behind.
test("cancel aborts an in-flight load", async () => {
  let capturedSignal: AbortSignal | undefined;
  let resolveDecode: (v: unknown) => void = () => {};
  const statuses: string[] = [];
  let closed = 0;
  const cancelDeps = {
    fetchBytes: async () => new ArrayBuffer(8),
    decode: (_bytes: ArrayBuffer, signal?: AbortSignal) => {
      capturedSignal = signal;
      return new Promise((resolve) => {
        resolveDecode = resolve;
      });
    },
    createEngine: () => ({
      setLoop: () => {},
      setRepeat: () => {},
      setSpeed: () => {},
      setReverse: () => {},
      setPingPong: () => {},
    }),
    createOverlay: () => ({
      canvas: document.createElement("canvas"),
      destroy: () => {},
    }),
    mountControls: () => () => {},
  } as never;

  const cancelCtrl = createController(cancelDeps);
  const cancelImg = imgWith("http://x/cancel.gif");
  const done = cancelCtrl.processImage(cancelImg, (s) => statuses.push(s));
  await flush(); // advance into the decode await

  assert.deepEqual(statuses, ["loading"], "loading reported before cancel");
  assert.ok(capturedSignal, "a signal is handed to decode");
  assert.equal(capturedSignal.aborted, false, "signal live before cancel");

  cancelCtrl.teardown(cancelImg);
  assert.equal(capturedSignal.aborted, true, "teardown aborts the in-flight decode signal");

  // A late-resolving decode (e.g. the loop hadn't reached its next abort check)
  // must have its frame source dropped, not mounted.
  resolveDecode({
    frames: [{ time: 1, delay: 1 }],
    source: {
      width: 1,
      height: 1,
      frameCount: 1,
      withBitmap: () => undefined,
      close: () => closed++,
    },
    duration: 1,
    repeat: 0,
  });
  await done;

  assert.equal(
    statuses.includes("ready") || statuses.includes("error"),
    false,
    "a cancelled load reports neither ready nor error",
  );
  assert.equal(cancelCtrl.instances.size, 0, "no instance left after cancel");
  assert.equal(closed, 1, "a late decode result's frame source is closed, not leaked");
});

test("teardownAll aborts in-flight loads", async () => {
  let capturedSignal: AbortSignal | undefined;
  const allDeps = {
    fetchBytes: async () => new ArrayBuffer(8),
    decode: (_bytes: ArrayBuffer, signal?: AbortSignal) => {
      capturedSignal = signal;
      return new Promise(() => {}); // never settles
    },
    createEngine: () => ({
      setLoop: () => {},
      setRepeat: () => {},
      setSpeed: () => {},
      setReverse: () => {},
      setPingPong: () => {},
    }),
    createOverlay: () => ({
      canvas: document.createElement("canvas"),
      destroy: () => {},
    }),
    mountControls: () => () => {},
  } as never;
  const allCtrl = createController(allDeps);
  void allCtrl.processImage(imgWith("http://x/inflight.gif"));
  await flush();
  assert.equal(capturedSignal!.aborted, false, "in-flight signal live");
  allCtrl.teardownAll();
  assert.equal(capturedSignal!.aborted, true, "teardownAll aborts in-flight loads");
});

// A DecodeBudgetError (image exceeds the memory ceiling) is surfaced as a
// distinct status, not a generic error, so the toast can say so — with the size
// the decoder measured, formatted here so the content script needn't import the
// engine to render it.
test('an over-budget decode reports "too-large"', async () => {
  const statuses: string[] = [];
  let reported: string | undefined;
  const budgetDeps = {
    fetchBytes: async () => new ArrayBuffer(8),
    decode: async () => {
      throw new DecodeBudgetError(1_800_000_000, 1_200_000_000);
    },
    createEngine: () => ({
      setLoop: () => {},
      setRepeat: () => {},
      setSpeed: () => {},
      setReverse: () => {},
      setPingPong: () => {},
    }),
    createOverlay: () => ({
      canvas: document.createElement("canvas"),
      destroy: () => {},
    }),
    mountControls: () => () => {},
  } as never;
  const budgetCtrl = createController(budgetDeps);
  await budgetCtrl.processImage(imgWith("http://x/huge.gif"), (s, detail) => {
    statuses.push(s);
    if (detail) reported = detail;
  });
  assert.deepEqual(
    statuses,
    ["loading", "too-large"],
    "an over-budget decode reports loading then too-large",
  );
  assert.equal(reported, "~1.8 GB", "the estimated size travels with the status");
  assert.equal(budgetCtrl.instances.size, 0, "no instance created for an over-budget image");
});

// Animated AVIF where WebCodecs ImageDecoder is missing. The image is fine and
// the browser animates it in the page — only Jiffy can't drive it — so this
// reports as its own outcome, carrying the format name for the toast, rather
// than as the generic error.
test('a format this browser can\'t decode reports "unsupported"', async () => {
  const statuses: string[] = [];
  let reported: string | undefined;
  const unsupportedDeps = {
    fetchBytes: async () => new ArrayBuffer(8),
    decode: async () => {
      throw new UnsupportedFormatError("Animated AVIF");
    },
    createEngine: () => ({
      setLoop: () => {},
      setRepeat: () => {},
      setSpeed: () => {},
      setReverse: () => {},
      setPingPong: () => {},
    }),
    createOverlay: () => ({
      canvas: document.createElement("canvas"),
      destroy: () => {},
    }),
    mountControls: () => () => {},
  } as never;
  const unsupportedCtrl = createController(unsupportedDeps);
  await unsupportedCtrl.processImage(imgWith("http://x/clip.avif"), (s, detail) => {
    statuses.push(s);
    if (detail) reported = detail;
  });
  assert.deepEqual(
    statuses,
    ["loading", "unsupported"],
    "a format with no decoder here reports loading then unsupported",
  );
  assert.equal(reported, "Animated AVIF", "the format name travels with the status");
  assert.equal(unsupportedCtrl.instances.size, 0, "no instance created for an undecodable image");
});

// The stale pipeline's rejection lands after the new pick has registered its own
// AbortController under the same <img>. Keyed by presence it would report the
// stale failure and delete the new pick's entry, which then finds itself
// "torn down" and silently drops its frames — the user picks and gets nothing.
// Keyed by identity, the stale pipeline sees the map is no longer its own and
// stays out of the way.
test("cancel then immediately re-pick the same image", async () => {
  const stale: string[] = [];
  const fresh: string[] = [];
  let failFirstFetch!: (err: unknown) => void;
  let fetches = 0;
  const raceDeps = {
    fetchBytes: (_url: string) => {
      fetches++;
      // The first pick hangs until we fail it by hand; the second resolves at once.
      return fetches === 1
        ? new Promise<ArrayBuffer>((_resolve, reject) => {
            failFirstFetch = reject;
          })
        : Promise.resolve(new ArrayBuffer(8));
    },
    decode: async () => ({
      frames: [
        { time: 100, delay: 100 },
        { time: 200, delay: 100 },
      ],
      source: { width: 4, height: 4, frameCount: 2, withBitmap: () => undefined, close: () => {} },
      duration: 200,
      repeat: Infinity,
    }),
    createEngine: () => ({
      setLoop: () => {},
      setRepeat: () => {},
      setSpeed: () => {},
      setReverse: () => {},
      setPingPong: () => {},
    }),
    createOverlay: () => ({
      canvas: document.createElement("canvas"),
      destroy: () => {},
    }),
    mountControls: () => () => {},
  } as never;

  const raceCtrl = createController(raceDeps);
  const raceImg = imgWith("http://x/race.gif");
  const first = raceCtrl.processImage(raceImg, (s) => stale.push(s));
  await flush(); // first pick is parked in its fetch

  raceCtrl.teardown(raceImg); // user cancels from the toast
  const second = raceCtrl.processImage(raceImg, (s) => fresh.push(s)); // and picks again
  failFirstFetch(new Error("network")); // only now does the first pick unwind
  await Promise.all([first, second]);

  assert.equal(fetches, 2, "the re-pick started its own load");
  assert.deepEqual(stale, ["loading"], "the superseded pipeline reports nothing after its cancel");
  assert.deepEqual(fresh, ["loading", "ready"], "the re-pick runs to ready");
  assert.equal(raceCtrl.instances.size, 1, "the re-pick's instance survives the stale rejection");
});

// The element outlives the picture on carousels, lazy-loaders and SPAs. The
// overlay is tied to the bytes we decoded, so once the <img> has loaded a
// different URL the instance must go rather than paint the old animation over
// the new image (which the overlay's `visibility: hidden` would keep hidden).
test("a change of source tears the overlay down", async () => {
  const swapCtrl = createController(deps);
  const swap = imgWith("http://x/first.gif");
  document.body.appendChild(swap);
  await swapCtrl.processImage(swap);
  assert.equal(swapCtrl.instances.size, 1, "carousel image enhanced");

  // A load that resolves to the same URL (a re-decode, a cache revalidation)
  // leaves the player alone.
  swap.dispatchEvent(new window.Event("load"));
  assert.equal(swapCtrl.instances.size, 1, "a load of the same source keeps the player");

  swap.src = "http://x/second.gif";
  swap.dispatchEvent(new window.Event("load"));
  assert.equal(swapCtrl.instances.size, 0, "the player is torn down when the source changes");

  // A new source that fails to load is still a different picture.
  const failing = imgWith("http://x/third.gif");
  document.body.appendChild(failing);
  await swapCtrl.processImage(failing);
  failing.src = "http://x/gone.gif";
  failing.dispatchEvent(new window.Event("error"));
  assert.equal(swapCtrl.instances.size, 0, "a failed new source also tears the player down");

  // Teardown detaches the listeners, so a later load on a torn-down element
  // reaches no stale handler.
  const detached = imgWith("http://x/detached.gif");
  document.body.appendChild(detached);
  await swapCtrl.processImage(detached);
  const beforeDetach = destroyed;
  swapCtrl.teardown(detached);
  detached.src = "http://x/other.gif";
  detached.dispatchEvent(new window.Event("load"));
  assert.equal(destroyed, beforeDetach + 1, "the source listener is removed on teardown");
  swapCtrl.teardownAll();
  document.body.replaceChildren();
});

// The overlay hides the <img> as soon as it is created. If mounting the controls
// then throws, the overlay must come down again (restoring the image) and the
// frame source must be closed; otherwise the page's image stays hidden under a
// frozen canvas with no ✕, and with nothing registered a re-pick would stack a
// second overlay on top.
test("a throw while mounting undoes the steps that already ran", async () => {
  const statuses: string[] = [];
  let created = 0;
  let destroyedHere = 0;
  let closedHere = 0;
  let failMount = true;
  const mountFailDeps = {
    fetchBytes: async () => new ArrayBuffer(8),
    decode: async () => ({
      frames: [
        { time: 100, delay: 100 },
        { time: 200, delay: 100 },
      ],
      source: {
        width: 4,
        height: 4,
        frameCount: 2,
        withBitmap: () => undefined,
        close: () => closedHere++,
      },
      duration: 200,
      repeat: Infinity,
    }),
    createEngine: () => ({
      setLoop: () => {},
      setRepeat: () => {},
      setSpeed: () => {},
      setReverse: () => {},
      setPingPong: () => {},
    }),
    createOverlay: () => {
      created++;
      return { canvas: document.createElement("canvas"), destroy: () => destroyedHere++ };
    },
    mountControls: () => {
      if (failMount) throw new Error("render failed");
      return () => {};
    },
  } as never;
  const mountCtrl = createController(mountFailDeps);
  const img = imgWith("http://x/mount-fails.gif");
  document.body.appendChild(img);
  await mountCtrl.processImage(img, (s) => statuses.push(s));

  assert.deepEqual(statuses, ["loading", "error"], "a failed mount reports an error");
  assert.equal(destroyedHere, 1, "the overlay is destroyed when the controls fail to mount");
  assert.equal(closedHere, 1, "the frame source is closed when the controls fail to mount");
  assert.equal(mountCtrl.instances.size, 0, "a failed mount registers no instance");

  // The image can be picked again, into a single fresh player.
  failMount = false;
  await mountCtrl.processImage(img);
  assert.equal(created, 2, "a re-pick after a failed mount builds one new overlay");
  assert.equal(mountCtrl.instances.size, 1, "a re-pick after a failed mount registers");
  mountCtrl.teardownAll();
  document.body.replaceChildren();
});

// The step before the controls: nothing has been put on the page yet that the
// unwind could miss, but the frame source is already open and must be closed,
// and the image must be pickable again.
test("a throw from the overlay itself leaves nothing behind", async () => {
  const statuses: string[] = [];
  let closedHere = 0;
  let mounted = 0;
  let failOverlay = true;
  const overlayFailDeps = {
    fetchBytes: async () => new ArrayBuffer(8),
    decode: async () => ({
      frames: [
        { time: 100, delay: 100 },
        { time: 200, delay: 100 },
      ],
      source: {
        width: 4,
        height: 4,
        frameCount: 2,
        withBitmap: () => undefined,
        close: () => closedHere++,
      },
      duration: 200,
      repeat: Infinity,
    }),
    createEngine: () => ({
      setLoop: () => {},
      setRepeat: () => {},
      setSpeed: () => {},
      setReverse: () => {},
      setPingPong: () => {},
    }),
    createOverlay: () => {
      if (failOverlay) throw new Error("no 2d context");
      return { canvas: document.createElement("canvas"), destroy: () => {} };
    },
    mountControls: () => {
      mounted++;
      return () => {};
    },
  } as never;
  const overlayCtrl = createController(overlayFailDeps);
  const img = imgWith("http://x/overlay-fails.gif");
  document.body.appendChild(img);
  await overlayCtrl.processImage(img, (s) => statuses.push(s));

  assert.deepEqual(statuses, ["loading", "error"], "a failed overlay reports an error");
  assert.equal(closedHere, 1, "the frame source is closed when the overlay fails");
  assert.equal(mounted, 0, "no controls are mounted when the overlay fails");
  assert.equal(overlayCtrl.instances.size, 0, "a failed overlay registers no instance");

  failOverlay = false;
  await overlayCtrl.processImage(img);
  assert.equal(overlayCtrl.instances.size, 1, "a re-pick after a failed overlay registers");
  assert.equal(mounted, 1, "…with one set of controls");
  overlayCtrl.teardownAll();
  assert.equal(closedHere, 2, "…and its own frame source, closed on teardown");
  document.body.replaceChildren();
});

test("a throw from the engine still closes the frame source", async () => {
  let closedHere = 0;
  let created = 0;
  const engineFailDeps = {
    fetchBytes: async () => new ArrayBuffer(8),
    decode: async () => ({
      frames: [
        { time: 100, delay: 100 },
        { time: 200, delay: 100 },
      ],
      source: {
        width: 4,
        height: 4,
        frameCount: 2,
        withBitmap: () => undefined,
        close: () => closedHere++,
      },
      duration: 200,
      repeat: Infinity,
    }),
    createEngine: () => {
      throw new Error("engine failed");
    },
    createOverlay: () => {
      created++;
      return { canvas: document.createElement("canvas"), destroy: () => {} };
    },
    mountControls: () => () => {},
  } as never;
  const engineCtrl = createController(engineFailDeps);
  await engineCtrl.processImage(imgWith("http://x/engine-fails.gif"));
  assert.equal(closedHere, 1, "the frame source is closed when the engine fails");
  assert.equal(created, 0, "no overlay is created when the engine fails");
  assert.equal(engineCtrl.instances.size, 0, "a failed engine registers no instance");
});

// An image can change, move or go while its animation is still being fetched or
// decoded. Each fetch and decode below is parked until the test settles it, and
// everything a load attaches or opens is counted, so each case can end by
// checking that nothing was left behind.
describe("an image that changes while it loads", () => {
  interface Parked {
    url: string;
    signal: AbortSignal;
    resolve: () => void;
    reject: (err: unknown) => void;
  }
  const A = "http://x/a.gif";
  const B = "http://x/b.gif";
  const C = "http://x/c.gif";

  let fetches: Parked[];
  let decodes: Parked[];
  let opened: number;
  let closed: number;
  /** URL of each overlay put up, in order. */
  let mounted: string[];
  let observers: number;
  /** Listeners currently on the image under test, and `popstate` ones on the window. */
  let listeners: number;
  let statuses: string[];
  let frames: number;
  let loadCtrl: ReturnType<typeof createController>;
  let img: HTMLImageElement;
  let undoSpies: Array<() => void>;

  /** Keep `listeners` up to date with what is attached to `target`. */
  const countListeners = (target: EventTarget, types: string[]) => {
    const addEventListener = target.addEventListener.bind(target);
    const removeEventListener = target.removeEventListener.bind(target);
    target.addEventListener = (...args: Parameters<typeof addEventListener>) => {
      if (types.includes(args[0])) listeners++;
      addEventListener(...args);
    };
    target.removeEventListener = (...args: Parameters<typeof removeEventListener>) => {
      if (types.includes(args[0])) listeners--;
      removeEventListener(...args);
    };
    undoSpies.push(() => Object.assign(target, { addEventListener, removeEventListener }));
  };

  /** A parked step that, like the real ones, rejects as soon as it is aborted. */
  const park = <T>(list: Parked[], url: string, signal: AbortSignal, value: () => T) =>
    new Promise<T>((resolve, reject) => {
      signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
      list.push({ url, signal, resolve: () => resolve(value()), reject });
    });

  beforeEach(() => {
    fetches = [];
    decodes = [];
    opened = closed = observers = listeners = 0;
    mounted = [];
    statuses = [];
    frames = 2;
    undoSpies = [];
    const RealObserver = globalThis.MutationObserver;
    globalThis.MutationObserver = class extends RealObserver {
      override observe(...args: Parameters<MutationObserver["observe"]>) {
        observers++;
        super.observe(...args);
      }
      override disconnect() {
        observers--;
        super.disconnect();
      }
    };
    undoSpies.push(() => (globalThis.MutationObserver = RealObserver));
    img = imgWith(A);
    countListeners(img, ["load", "error"]);
    countListeners(window, ["popstate"]);

    const urls = new WeakMap<ArrayBuffer, string>();
    loadCtrl = createController({
      fetchBytes: (url: string, signal: AbortSignal) =>
        park(fetches, url, signal, () => {
          const bytes = new ArrayBuffer(8);
          urls.set(bytes, url);
          return bytes;
        }),
      decode: (bytes: ArrayBuffer, signal: AbortSignal) => {
        const url = urls.get(bytes)!;
        return park(decodes, url, signal, () => {
          opened++;
          return {
            format: "GIF",
            frames: Array.from({ length: frames }, (_, i) => ({ time: 100 * (i + 1), delay: 100 })),
            source: {
              width: 4,
              height: 4,
              frameCount: frames,
              url,
              withBitmap: () => undefined,
              close: () => closed++,
            },
            duration: 100 * frames,
            repeat: Infinity,
          };
        });
      },
      createEngine: () => ({ setRepeat: () => {} }),
      createOverlay: (_img: unknown, _engine: unknown, source: { url: string }) => {
        mounted.push(source.url);
        return { canvas: document.createElement("canvas"), destroy: () => {} };
      },
      mountControls: () => () => {},
    } as never);
  });

  afterEach(() => {
    loadCtrl.teardownAll();
    for (const undo of undoSpies) undo();
    document.body.replaceChildren();
  });

  const start = () => loadCtrl.processImage(img, (s) => statuses.push(s));
  /** Swap the picture, and have it arrive (or fail to). */
  const swap = (url: string, event: "load" | "error" = "load") => {
    img.src = url;
    img.dispatchEvent(new window.Event(event));
  };
  const settle = async (list: Parked[]) => {
    list.at(-1)!.resolve();
    await flush();
  };
  /** Let the newest load through its fetch and its decode. */
  const finish = async () => {
    await settle(fetches);
    await settle(decodes);
  };
  const fetched = () => fetches.map((f) => f.url);
  /** Every load but the last was aborted, and the last wasn't. */
  const assertOnlyLastLive = () =>
    assert.deepEqual(
      fetches.map((f) => f.signal.aborted),
      fetches.map((_, i) => i < fetches.length - 1),
      "only the superseded loads are aborted",
    );
  /** A player for `url`, and only it, is up and being watched. */
  const assertPlaying = (url: string) => {
    assert.deepEqual(mounted, [url], "only the picture on the page is played");
    assert.deepEqual(statuses, ["loading", "ready"], "one continuous load, as the user sees it");
    assert.equal(loadCtrl.instances.size, 1);
    assert.equal(opened - closed, 1, "only the player's frame source is open");
    assert.equal(observers, 1, "one removal watcher");
    assert.equal(listeners, 3, "one pair of source listeners and one popstate listener");
    loadCtrl.teardown(img);
    assertIdle();
  };
  const assertIdle = () => {
    assert.equal(loadCtrl.instances.size, 0, "no player is left");
    assert.equal(opened, closed, "every frame source is closed");
    assert.equal(observers, 0, "the removal watcher is detached");
    assert.equal(listeners, 0, "every listener is removed");
  };

  test("a swap during the fetch restarts with the new picture", async () => {
    const done = start();
    swap(B);
    assert.deepEqual(fetched(), [A, B], "the new picture is fetched straight away");
    assertOnlyLastLive();
    await flush();
    await finish();
    await done;
    assertPlaying(B);
  });

  test("a swap during the decode restarts with the new picture", async () => {
    const done = start();
    await settle(fetches);
    assert.equal(decodes.length, 1);
    swap(B);
    assert.equal(decodes[0]!.signal.aborted, true, "the old decode is aborted");
    await finish();
    await done;
    assertPlaying(B);
  });

  test("several swaps in a row play only the last picture", async () => {
    const done = start();
    swap(B);
    swap(C);
    await settle(fetches);
    swap("http://x/d.gif");
    assert.deepEqual(fetched(), [A, B, C, "http://x/d.gif"]);
    assertOnlyLastLive();
    await finish();
    await done;
    assertPlaying("http://x/d.gif");
  });

  test("a swap away and back plays the original picture", async () => {
    const done = start();
    swap(B);
    swap(A);
    assert.deepEqual(fetched(), [A, B, A]);
    await finish();
    await done;
    assertPlaying(A);
  });

  test("a swap undone before the other picture arrives changes nothing", async () => {
    const done = start();
    img.src = B;
    swap(A);
    await finish();
    await done;
    assert.deepEqual(fetched(), [A], "the load is left to finish");
    assertPlaying(A);
  });

  // The new picture is on its way, but its `load` has yet to say so.
  test("a swap that hasn't arrived is noticed before the old frames go up", async () => {
    const done = start();
    await settle(fetches);
    img.src = B;
    await settle(decodes);
    assert.deepEqual(mounted, [], "the old picture's frames are not put up");
    assert.deepEqual(fetched(), [A, B]);
    assert.equal(closed, 1, "the old picture's frame source is closed");
    img.dispatchEvent(new window.Event("load"));
    assert.deepEqual(fetched(), [A, B], "its arrival doesn't restart the load again");
    await finish();
    await done;
    assertPlaying(B);
  });

  // Until the new picture is there, Firefox names and shows the old one.
  describe("where the old picture stays until the new one is there", () => {
    let current: string;
    let complete: boolean;
    beforeEach(() => {
      current = A;
      complete = true;
      Object.defineProperty(img, "currentSrc", { get: () => current });
      Object.defineProperty(img, "complete", { get: () => complete });
    });
    const arrive = (url: string) => {
      current = url;
      complete = true;
      img.dispatchEvent(new window.Event("load"));
    };

    test("a swap is waited for before the old frames go up", async () => {
      const done = start();
      await settle(fetches);
      complete = false;
      await settle(decodes);
      assert.deepEqual(mounted, [], "the old picture's frames are not put up");
      arrive(B);
      await flush();
      assert.equal(closed, 1, "the old picture's frame source is closed");
      assert.deepEqual(fetched(), [A, B]);
      await finish();
      await done;
      assertPlaying(B);
    });

    test("the same picture loaded again is played when it is there", async () => {
      const done = start();
      await settle(fetches);
      complete = false;
      await settle(decodes);
      arrive(A);
      await done;
      assert.deepEqual(fetched(), [A]);
      assertPlaying(A);
    });

    test("a first picture that is still arriving isn't waited for", async () => {
      complete = false;
      const done = start();
      await finish();
      await done;
      assertPlaying(A);
    });
  });

  test("a failure to load the old picture isn't reported for the new one", async () => {
    const done = start();
    img.src = B;
    fetches[0]!.reject(new Error("HTTP 404"));
    await flush();
    assert.deepEqual(statuses, ["loading"]);
    await finish();
    await done;
    assertPlaying(B);
  });

  test("a swap to a still picture reports that it isn't animated", async () => {
    const done = start();
    swap(B);
    frames = 1;
    await finish();
    await done;
    assert.deepEqual(statuses, ["loading", "not-animated"]);
    assertIdle();
  });

  test("a swap to a broken url reports an error", async () => {
    const done = start();
    swap(B, "error");
    assert.deepEqual(fetched(), [A, B]);
    fetches[1]!.reject(new Error("HTTP 404"));
    await done;
    assert.deepEqual(statuses, ["loading", "error"]);
    assertIdle();
  });

  // Picked before its own first picture had arrived: `currentSrc` is empty at
  // that point, and may come back without the fragment `src` carries.
  test("the first picture arriving doesn't restart the load", async () => {
    img.src = `${A}#frag`;
    let currentSrc = "";
    Object.defineProperty(img, "currentSrc", { get: () => currentSrc });
    const done = start();
    currentSrc = A;
    img.dispatchEvent(new window.Event("load"));
    assert.equal(fetches.length, 1, "the load carries on");
    assert.equal(fetches[0]!.signal.aborted, false);
    await finish();
    await done;
    assertPlaying(`${A}#frag`);
  });

  // With `srcset` the browser chooses the picture, and Chrome doesn't say which
  // one it chose until it has loaded. `src` is no more than a fallback.
  describe("chosen from a srcset", () => {
    let currentSrc: string;
    beforeEach(() => {
      currentSrc = "";
      img.srcset = `${B} 2x`;
      Object.defineProperty(img, "currentSrc", { get: () => currentSrc });
      Object.defineProperty(img, "complete", { get: () => currentSrc !== "" });
    });
    const arrive = (url: string) => {
      currentSrc = url;
      img.dispatchEvent(new window.Event("load"));
    };

    test.for([A, B])("a first picture still loading is waited for (%s)", async (url) => {
      const done = start();
      assert.deepEqual(fetched(), [], "nothing is fetched on a guess");
      arrive(url);
      await flush();
      assert.deepEqual(fetched(), [url]);
      await finish();
      await done;
      assertPlaying(url);
    });

    test("a new choice still loading is waited for", async () => {
      currentSrc = A;
      const done = start();
      await settle(fetches);
      currentSrc = "";
      await settle(decodes);
      assert.deepEqual(mounted, []);
      assert.deepEqual(fetched(), [A]);
      arrive(B);
      await finish();
      await done;
      assertPlaying(B);
    });

    test("the wait can be cancelled", async () => {
      const done = start();
      loadCtrl.teardown(img);
      await done;
      assert.deepEqual(fetched(), []);
      assert.deepEqual(statuses, ["loading"]);
      assertIdle();
    });
  });

  test("the user can cancel before or after a restart", async () => {
    const first = start();
    loadCtrl.teardown(img);
    await first;
    assert.equal(fetches[0]!.signal.aborted, true);
    assertIdle();

    const second = start();
    swap(B);
    loadCtrl.teardown(img);
    await second;
    assert.ok(
      fetches.every((f) => f.signal.aborted),
      "the restarted load is aborted too",
    );
    assert.deepEqual(statuses, ["loading", "loading"], "a cancel reports nothing further");
    swap(C);
    assert.equal(fetches.length, 3, "a cancelled load no longer follows the image");
    assertIdle();
  });

  test("a re-pick during a load leaves the load alone", async () => {
    const done = start();
    swap(B);
    const again: string[] = [];
    await loadCtrl.processImage(img, (s) => again.push(s));
    assert.deepEqual(again, [], "the second pick puts up no message of its own");
    assert.deepEqual(fetched(), [A, B]);
    await finish();
    await done;
    assertPlaying(B);
  });

  // A pipeline that ignores its abort for a while must not act on the pick that
  // replaced it when it does unwind.
  test("a superseded load that finishes late stays silent", async () => {
    const late: Array<(result: unknown) => void> = [];
    let lateClosed = 0;
    const lateCtrl = createController({
      ...(deps as object),
      decode: () => new Promise((resolve) => late.push(resolve)),
    } as never);
    const result = {
      format: "GIF",
      frames: [
        { time: 100, delay: 100 },
        { time: 200, delay: 100 },
      ],
      source: { close: () => lateClosed++ },
      duration: 200,
      repeat: Infinity,
    };
    void lateCtrl.processImage(img, (s) => statuses.push(s));
    await flush();
    swap(B);
    await flush();
    late[0]!(result);
    await flush();
    assert.equal(lateClosed, 1, "the late frame source is closed");
    assert.equal(lateCtrl.instances.size, 0);
    assert.deepEqual(statuses, ["loading"], "the newer load's message stays up");
    late[1]!(result);
    await flush();
    assert.deepEqual(statuses, ["loading", "ready"]);
    lateCtrl.teardownAll();
  });

  test("removing the image cancels its load", async () => {
    const done = start();
    img.remove();
    await done;
    assert.equal(fetches[0]!.signal.aborted, true);
    assert.deepEqual(statuses, ["loading", "cancelled"]);
    assertIdle();
  });

  test("one image's removal leaves another's load watched", async () => {
    const other = imgWith(C);
    const done = start();
    const otherStatuses: string[] = [];
    const otherDone = loadCtrl.processImage(other, (s) => otherStatuses.push(s));
    img.remove();
    await done;
    assert.equal(observers, 1, "the watcher stays for the other load");
    other.remove();
    await otherDone;
    assert.deepEqual(otherStatuses, ["loading", "cancelled"]);
    assertIdle();
  });

  // The document's observer doesn't see into shadow roots.
  test("an image removed from a shadow root gets no player", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    host.attachShadow({ mode: "open" }).appendChild(img);
    const done = start();
    img.remove();
    await finish();
    await done;
    assert.deepEqual(mounted, []);
    assert.deepEqual(statuses, ["loading", "cancelled"]);
    assertIdle();
  });

  test("moving the image doesn't cancel its load", async () => {
    const done = start();
    const elsewhere = document.createElement("div");
    document.body.appendChild(elsewhere);
    img.remove();
    elsewhere.appendChild(img);
    await flush();
    assert.equal(fetches[0]!.signal.aborted, false);
    await finish();
    await done;
    assertPlaying(A);
  });

  test("an image already gone when its load would start is cancelled", async () => {
    img.remove();
    await start();
    assert.deepEqual(fetches, []);
    assert.deepEqual(statuses, ["cancelled"], "clears a message put up before the load");
    assertIdle();
  });

  test("teardownAll during a load cancels it and clears its message", async () => {
    const done = start();
    swap(B);
    loadCtrl.teardownAll();
    await done;
    assert.ok(fetches.every((f) => f.signal.aborted));
    assert.deepEqual(statuses, ["loading", "cancelled"]);
    assertIdle();
  });
});
