// Headless tests for the pick-flow status toast.
//
// The toast is a small DOM widget (a fixed host + shadow root) with timer-driven
// auto-dismiss and idempotent teardown. jsdom gives us the DOM; we drive the
// auto-dismiss timer with a fake clock so the test stays deterministic and fast.
//
// Run: `npm test`.
import "../test/setup-dom.ts";
import assert from "node:assert/strict";
import { test } from "node:test";

import { showToast } from "./toast.ts";

// Fake timers: capture pending setTimeout callbacks keyed by id so we can
// fire/clear them by hand; the toast only ever has one in flight at a time.
let nextTimer = 1;
const timers = new Map<number, () => void>();
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
(globalThis as { setTimeout: unknown }).setTimeout = (cb: () => void) => {
  const id = nextTimer++;
  timers.set(id, cb);
  return id;
};
(globalThis as { clearTimeout: unknown }).clearTimeout = (id: number) => {
  timers.delete(id);
};
/** Fire the timer with the given id (no-op if already cleared/fired). */
const fire = (id: number) => {
  const cb = timers.get(id);
  timers.delete(id);
  cb?.();
};

const hosts = () => Array.from(document.body.children).filter((el) => el.shadowRoot);
const boxText = (host: Element) => host.shadowRoot?.querySelector(".toast")?.textContent ?? null;

const toast = showToast(120, 40);
const host = hosts()[0]!;

// Each case drives the same toast on from where the one before left it.
await test("a toast from creation to auto-dismiss", async (t) => {
  await t.test("creation anchors a fixed host at the point", () => {
    assert.equal(hosts().length, 1, "one toast host attached to <body>");
    assert.equal((host as HTMLElement).style.position, "fixed", "host is viewport-fixed");
    assert.equal((host as HTMLElement).style.left, "120px", "anchored at clientX");
    assert.equal((host as HTMLElement).style.top, "40px", "anchored at clientY");
    assert.equal((host as HTMLElement).style.pointerEvents, "none", "toast never eats clicks");
  });

  // The toast is the pick flow's only report, so a screen reader has to hear it.
  // The region sits on the label, not the box, so the ✕ coming and going doesn't
  // re-announce the message beside it.
  await t.test("the message is a live region", () => {
    const label = host.shadowRoot!.querySelector("span")!;
    assert.equal(label.getAttribute("role"), "status", "the message is a status region");
    assert.equal(label.getAttribute("aria-live"), "polite", "announced politely, not assertively");
    assert.equal(
      label.getAttribute("aria-atomic"),
      "true",
      "read whole, not just the changed words",
    );
  });

  await t.test("set() writes text into the shadow box", () => {
    toast.set("Loading…");
    assert.equal(boxText(host), "Loading…", "set() updates the message");
    toast.set("Not an animated image");
    assert.equal(boxText(host), "Not an animated image", "set() replaces the text");
  });

  await t.test("auto-dismiss removes the host after the delay fires", () => {
    assert.equal(timers.size, 0, "no timer pending before an auto-dismiss set");
    toast.set("Couldn't load this image", 2500);
    assert.equal(timers.size, 1, "auto-dismiss schedules a timer");
    const timerId = [...timers.keys()][0]!;
    fire(timerId);
    assert.equal(hosts().length, 0, "host removed when the auto-dismiss fires");
  });

  await t.test("set() after removal is a no-op (no resurrection)", () => {
    toast.set("late");
    assert.equal(hosts().length, 0, "set() after dismissal does not re-add a host");
  });
});

await test("explicit dismiss() is idempotent and clears a pending timer", () => {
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
await test("re-setting cancels the previous timer (no stale dismissal)", () => {
  const toast3 = showToast(0, 0);
  toast3.set("Not animated", 2000);
  assert.equal(timers.size, 1, "auto-dismiss armed");
  toast3.set("Loading…"); // no autoDismissMs → should disarm
  assert.equal(timers.size, 0, "re-setting without a delay clears the old timer");
  assert.equal(hosts().length, 1, "toast still on screen");
  toast3.dismiss();
});

await test("the cancel button is only present when onCancel is supplied", () => {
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
await test("the cancel button", async (t) => {
  let cancelled = 0;

  await t.test("clicking it dismisses and fires onCancel once", () => {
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
  await t.test("hideCancel: an outcome leaves nothing to cancel", () => {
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

await test("hideCancel on a toast that never had a ✕ is a no-op", () => {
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

globalThis.setTimeout = realSetTimeout;
globalThis.clearTimeout = realClearTimeout;
