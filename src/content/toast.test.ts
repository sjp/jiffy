// Headless tests for the pick-flow status toast.
//
// The toast is a small DOM widget (a fixed host + shadow root) with timer-driven
// auto-dismiss and idempotent teardown. jsdom gives us the DOM; we drive the
// auto-dismiss timer with a fake clock so the test stays deterministic and fast.
//
// Run: `npm test`.
import "../test/setup-dom.ts";
import assert from "node:assert/strict";

import { afterAll, describe, test } from "vitest";

import { showToast } from "./toast.ts";

// Fake timers: capture pending setTimeout callbacks keyed by id so we can
// fire/clear them by hand. A toast has one to announce its text, from when it is
// created, and then at most one to dismiss it, so they are kept apart by delay.
const ANNOUNCE_MS = 200;
let nextTimer = 1;
const timers = new Map<number, () => void>();
const announcements = new Map<number, () => void>();
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
(globalThis as { setTimeout: unknown }).setTimeout = (cb: () => void, ms: number) => {
  const id = nextTimer++;
  (ms === ANNOUNCE_MS ? announcements : timers).set(id, cb);
  return id;
};
(globalThis as { clearTimeout: unknown }).clearTimeout = (id: number) => {
  timers.delete(id);
  announcements.delete(id);
};
/** Fire the timer with the given id (no-op if already cleared/fired). */
const fire = (id: number) => {
  const cb = timers.get(id);
  timers.delete(id);
  cb?.();
};

/** Let the time pass after which toasts are announced. */
const passAnnounceDelay = () => {
  const due = [...announcements.values()];
  announcements.clear();
  for (const cb of due) cb();
};

const hosts = () => Array.from(document.body.children).filter((el) => el.shadowRoot);
const boxText = (host: Element) => host.shadowRoot?.querySelector(".toast")?.textContent ?? null;
const region = (host: Element) => host.shadowRoot!.querySelector('[role="status"]')!;

const toast = showToast(120, 40);
const host = hosts()[0]!;

// Each case drives the same toast on from where the one before left it.
describe("a toast from creation to auto-dismiss", () => {
  test("creation anchors a fixed host at the point", () => {
    assert.equal(hosts().length, 1, "one toast host attached to <body>");
    assert.equal((host as HTMLElement).style.position, "fixed", "host is viewport-fixed");
    toast.set("");
    assert.equal((host as HTMLElement).style.left, "128px", "anchored to the right of clientX");
    assert.equal((host as HTMLElement).style.top, "34px", "anchored above clientY");
    assert.equal((host as HTMLElement).style.pointerEvents, "none", "toast never eats clicks");
  });

  // The toast is the pick flow's only report, so a screen reader has to hear it.
  // The region is apart from the box, so the ✕ coming and going doesn't re-announce
  // the message beside it.
  test("the message has a live region", () => {
    const live = region(host);
    assert.equal(live.getAttribute("aria-live"), "polite", "announced politely, not assertively");
    assert.equal(live.closest(".toast"), null, "it has no part in the toast's size");
    assert.equal(
      live.getAttribute("aria-atomic"),
      "true",
      "read whole, not just the changed words",
    );
  });

  test("set() writes text into the shadow box", () => {
    toast.set("Loading…");
    assert.equal(boxText(host), "Loading…", "set() updates the message");
    toast.set("Not an animated image");
    assert.equal(boxText(host), "Not an animated image", "set() replaces the text");
  });

  test("auto-dismiss removes the host after the delay fires", () => {
    assert.equal(timers.size, 0, "no timer pending before an auto-dismiss set");
    toast.set("Couldn't load this image", 2500);
    assert.equal(timers.size, 1, "auto-dismiss schedules a timer");
    const timerId = [...timers.keys()][0]!;
    fire(timerId);
    assert.equal(hosts().length, 0, "host removed when the auto-dismiss fires");
  });

  test("set() after removal is a no-op (no resurrection)", () => {
    toast.set("late");
    assert.equal(hosts().length, 0, "set() after dismissal does not re-add a host");
  });
});

// jsdom lays nothing out, so a toast is given a size here: 10px to a character, and
// 30px high. That is enough to see where it is put; smoke/ checks the real thing.
test("each new text is kept on the part of the page that shows", () => {
  const view = { offsetLeft: 100, offsetTop: 50, width: 400, height: 300 };
  Object.defineProperty(window, "visualViewport", { value: view, configurable: true });
  const placeAt = (x: number, y: number, ...texts: string[]): string[] => {
    const shown = showToast(x, y);
    const at = hosts().at(-1) as HTMLElement;
    const box = at.shadowRoot!.querySelector<HTMLElement>(".toast")!;
    const width = () => box.textContent.length * 10;
    Object.defineProperty(box, "offsetWidth", { get: width });
    box.getBoundingClientRect = () =>
      ({
        left: parseFloat(at.style.left),
        top: parseFloat(at.style.top),
        width: width(),
        height: 30,
      }) as DOMRect;
    const spots = texts.map((text) => {
      shown.set(text);
      return `${at.style.left} ${at.style.top}`;
    });
    shown.dismiss();
    return spots;
  };
  assert.deepEqual(placeAt(200, 200, "Loading"), ["208px 164px"], "above and to the right");
  assert.deepEqual(placeAt(200, 60, "Loading"), ["208px 82px"], "below, with no room above");
  assert.deepEqual(
    placeAt(400, 200, "Loading", "Something longer"),
    ["408px 164px", "336px 164px"],
    "moved left once the text no longer fits",
  );
  view.height = 50;
  assert.deepEqual(placeAt(200, 75, "Loading"), ["208px 60px"], "beside, with no room for either");
  assert.deepEqual(placeAt(480, 75, "Loading"), ["402px 60px"], "on the other side at the edge");
  delete (window as { visualViewport?: unknown }).visualViewport;
});

test("explicit dismiss() is idempotent and clears a pending timer", () => {
  const toast2 = showToast(0, 0);
  toast2.set("Loading…", 2000);
  assert.equal(hosts().length, 1, "second toast mounted");
  assert.equal(timers.size, 1, "second toast has a pending auto-dismiss");
  toast2.dismiss();
  assert.equal(hosts().length, 0, "dismiss() removes the host");
  assert.equal(timers.size, 0, "dismiss() clears the pending auto-dismiss timer");
  toast2.dismiss(); // idempotent — must not throw or double-remove
  assert.equal(hosts().length, 0, "second dismiss() is a no-op");
});

// A "loading" set with no timer after an auto-dismiss set must clear the old
// timer, so the earlier dismissal can't fire and yank a still-live toast.
test("re-setting cancels the previous timer (no stale dismissal)", () => {
  const toast3 = showToast(0, 0);
  toast3.set("Not animated", 2000);
  assert.equal(timers.size, 1, "auto-dismiss armed");
  toast3.set("Loading…"); // no autoDismissMs → should disarm
  assert.equal(timers.size, 0, "re-setting without a delay clears the old timer");
  assert.equal(hosts().length, 1, "toast still on screen");
  toast3.dismiss();
});

// A screen reader is told when a live region changes, not what it held on arrival.
test("a text is shown at once, and announced once the region has been there a while", () => {
  const shown = showToast(0, 0);
  const at = hosts().at(-1)!;
  const spoken = region(at);
  const changes = new window.MutationObserver(() => {});
  changes.observe(spoken, { childList: true, characterData: true, subtree: true });

  shown.set("Loading…");
  assert.equal(boxText(at), "Loading…", "seen straight away");
  assert.equal(spoken.textContent, "", "not in the region as it arrives");
  shown.set("Frame copied", 2000);
  passAnnounceDelay();
  assert.equal(spoken.textContent, "Frame copied", "only the latest text is announced");
  assert.equal(changes.takeRecords().length, 1, "in one change");

  shown.set("Frame copied", 2000);
  assert.equal(changes.takeRecords().length, 0, "the same text again is not repeated");
  shown.set("Frame saved", 2000);
  assert.equal(spoken.textContent, "Frame saved", "a later text needs no wait");
  assert.equal(changes.takeRecords().length, 1);

  const label = at.shadowRoot!.querySelector(".toast span")!;
  assert.equal(label.getAttribute("aria-hidden"), "true", "the seen text isn't read as well");
  shown.dismiss();
});

test("a toast dismissed before it is announced stays gone", () => {
  const shown = showToast(0, 0);
  const spoken = region(hosts().at(-1)!);
  shown.set("Loading…");
  shown.dismiss();
  assert.equal(announcements.size, 0, "nothing is left waiting");
  passAnnounceDelay();
  assert.equal(spoken.textContent, "", "nothing is announced");
  assert.equal(hosts().length, 0, "and it isn't back");
});

test("the cancel button is only present when onCancel is supplied", () => {
  const plain = showToast(0, 0);
  const plainHost = hosts().at(-1)!;
  assert.equal(
    plainHost.shadowRoot?.querySelector(".cancel") ?? null,
    null,
    "no ✕ button when onCancel is omitted",
  );
  plain.dismiss();
});

// The second case reads the onCancel count the first one left behind.
describe("the cancel button", () => {
  let cancelled = 0;

  test("clicking it dismisses and fires onCancel once", () => {
    const cancellable = showToast(10, 10, () => cancelled++);
    const cancelHost = hosts().at(-1)!;
    cancellable.set("Loading…");
    const button = cancelHost.shadowRoot!.querySelector<HTMLButtonElement>(".cancel");
    assert.ok(button, "onCancel renders a ✕ button");
    assert.equal(
      cancelHost.shadowRoot!.querySelector("span")?.textContent,
      "Loading…",
      "the message lives in its own node beside the button",
    );
    // set() must update the text without wiping the button.
    cancellable.set("Still loading…");
    assert.ok(cancelHost.shadowRoot!.querySelector(".cancel"), "set() preserves the cancel button");
    button.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    assert.equal(cancelled, 1, "clicking ✕ invokes onCancel exactly once");
    assert.equal(hosts().length, 0, "clicking ✕ dismisses the toast");
  });

  // The loading toast is reused for the not-animated/too-large/error messages, so
  // the ✕ has to come off with the pick it would have cancelled.
  test("hideCancel: an outcome leaves nothing to cancel", () => {
    const settled = showToast(0, 0, () => cancelled++);
    const settledHost = hosts().at(-1)!;
    settled.set("Loading…");
    assert.ok(settledHost.shadowRoot!.querySelector(".cancel"), "the loading toast has a ✕");
    settled.hideCancel();
    assert.equal(
      settledHost.shadowRoot!.querySelector(".cancel"),
      null,
      "hideCancel removes the ✕",
    );
    settled.set("Couldn't load this image", 2500);
    assert.equal(boxText(settledHost), "Couldn't load this image", "the message still updates");
    assert.equal(settledHost.shadowRoot!.querySelector(".cancel"), null, "and the ✕ stays gone");
    settled.hideCancel(); // idempotent
    settled.dismiss();
    assert.equal(cancelled, 1, "hiding the ✕ never fires onCancel");
  });
});

test("hideCancel on a toast that never had a ✕ is a no-op", () => {
  const noCancel = showToast(0, 0);
  noCancel.hideCancel();
  noCancel.set("Not an animated image");
  assert.equal(
    boxText(hosts().at(-1)!),
    "Not an animated image",
    "hideCancel is a no-op without ✕",
  );
  noCancel.dismiss();
});

afterAll(() => {
  globalThis.setTimeout = realSetTimeout;
  globalThis.clearTimeout = realClearTimeout;
});
