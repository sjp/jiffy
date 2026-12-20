// Headless tests for the per-image pipeline: de-duplication, single-frame skip,
// teardown, cancellation and DOM reconciliation. The pipeline collaborators are
// stubbed (real decode/overlay need a canvas), so we exercise the registry /
// teardown orchestration in jsdom. Pick mode and the player loader live in
// ./index and are tested in index.test.ts.
import "../test/setup-dom.ts";
import assert from "node:assert/strict";
import { test } from "node:test";

import { DecodeBudgetError, UnsupportedFormatError } from "../engine/types.ts";
import { createController } from "./controller.ts";

const imgWith = (src: string) => {
  const img = document.createElement("img");
  img.src = src;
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
await test("the shared controller registers, de-duplicates and tears down players", async (t) => {
  const gif = imgWith("http://x/a.gif");

  await t.test("an image is enhanced with an overlay and controls", async () => {
    await ctrl.processImage(gif);
    assert.equal(overlays, 1, "overlay created");
    assert.equal(controls, 1, "controls mounted");
    assert.equal(mountedFormat, "WebP", "the decoded format reaches the controls");
    assert.equal(ctrl.instances.size, 1, "instance registered");
  });

  await t.test("the same element is not processed twice", async () => {
    await ctrl.processImage(gif);
    assert.equal(overlays, 1, "same element not processed twice");
    assert.equal(ctrl.instances.size, 1);
  });

  await t.test("a single-frame image is skipped and its source closed", async () => {
    frameCount = 1;
    closedSources = 0;
    await ctrl.processImage(imgWith("http://x/single.gif"));
    assert.equal(ctrl.instances.size, 1, "single-frame image gets no controls");
    assert.equal(overlays, 1);
    assert.equal(closedSources, 1, "the skipped single-frame image's frame source is closed");
  });

  await t.test("per-element teardown destroys the overlay and closes the source", async () => {
    frameCount = 3;
    closedSources = 0;
    ctrl.teardown(gif);
    assert.equal(destroyed, 1, "overlay destroyed");
    assert.equal(unmounted, 1, "controls unmounted");
    assert.equal(ctrl.instances.size, 0);
    assert.equal(closedSources, 1, "the torn-down instance's frame source is closed");
  });

  await t.test("several instances are enhanced and torn down together", async () => {
    frameCount = 3;
    await ctrl.processImage(imgWith("http://x/1.gif"));
    await ctrl.processImage(imgWith("http://x/2.webp"));
    await ctrl.processImage(imgWith("http://x/3.png"));
    assert.equal(ctrl.instances.size, 3, "multiple images enhanced");

    ctrl.teardownAll();
    assert.equal(ctrl.instances.size, 0, "everything torn down");
  });

  await t.test("reconcile tears down players whose img left the dom", async () => {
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

  await t.test("the removal watcher auto-attaches while players are live", async () => {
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

  await t.test("the watcher detaches when idle and re-attaches on the next enhance", async () => {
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
await test("cancel aborts an in-flight load", async () => {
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

await test("teardownAll aborts in-flight loads", async () => {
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
await test('an over-budget decode reports "too-large"', async () => {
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
await test('a format this browser can\'t decode reports "unsupported"', async () => {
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
await test("cancel then immediately re-pick the same image", async () => {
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
await test("a change of source tears the overlay down", async () => {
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
await test("a throw while mounting undoes the steps that already ran", async () => {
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
await test("a throw from the overlay itself leaves nothing behind", async () => {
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

await test("a throw from the engine still closes the frame source", async () => {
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
