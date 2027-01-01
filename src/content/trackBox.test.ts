// Headless tests for the shared image-box tracker.
//
// The interesting behaviour is all scheduling and teardown: one callback per
// animation frame however many events arrive, capture-phase scroll so nested
// scrollers count, style changes on the image's chain counting too, and nothing
// firing once the caller has torn down. jsdom has
// no layout, so we drive the tracker with events rather than real geometry, and
// pump animation frames by hand so "one per frame" is actually observable.
import "../test/setup-dom.ts";
import assert from "node:assert/strict";

import { test } from "vitest";

// ---- controllable animation frames ----------------------------------------
const frameQueue: Array<() => void> = [];
(globalThis as Record<string, unknown>).requestAnimationFrame = (cb: () => void): number => {
  frameQueue.push(cb);
  return frameQueue.length;
};
/** Run everything queued for the next frame (callbacks queued during it wait). */
function flushFrame(): void {
  const due = frameQueue.splice(0, frameQueue.length);
  for (const cb of due) cb();
}

// ---- ResizeObserver stub, recording what was observed ----------------------
const observers: Array<{
  targets: unknown[];
  fire: () => void;
  disconnected: boolean;
}> = [];
(globalThis as Record<string, unknown>).ResizeObserver = class {
  #entry: (typeof observers)[number];
  constructor(callback: () => void) {
    this.#entry = { targets: [], fire: callback, disconnected: false };
    observers.push(this.#entry);
  }
  observe(target: unknown): void {
    this.#entry.targets.push(target);
  }
  disconnect(): void {
    this.#entry.disconnected = true;
  }
};

const { trackImageBox } = await import("./trackBox.ts");

function setup(parent: HTMLElement = document.body) {
  const img = document.createElement("img");
  parent.appendChild(img);
  let calls = 0;
  const stop = trackImageBox(img, () => {
    calls++;
  });
  return {
    img,
    stop,
    observer: observers[observers.length - 1]!,
    calls: () => calls,
  };
}

test("places the caller once, synchronously", () => {
  const { calls, stop } = setup();
  assert.equal(calls(), 1, "onChange runs once at setup, before any event");
  stop();
});

test("a burst of events collapses into one call per frame", () => {
  const { calls, stop } = setup();
  for (let i = 0; i < 5; i++) window.dispatchEvent(new window.Event("scroll"));
  window.dispatchEvent(new window.Event("resize"));
  assert.equal(calls(), 1, "events schedule rather than call straight through");
  flushFrame();
  assert.equal(calls(), 2, "the whole burst costs exactly one callback");
  window.dispatchEvent(new window.Event("scroll"));
  flushFrame();
  assert.equal(calls(), 3, "a later scroll schedules again");
  stop();
});

test("scroll is heard in the capture phase, so nested scrollers count", () => {
  const { calls, stop } = setup();
  const pane = document.createElement("div");
  document.body.appendChild(pane);
  // A scroll event on an inner element does not bubble; only a capturing
  // listener on window sees it.
  pane.dispatchEvent(new window.Event("scroll", { bubbles: false }));
  flushFrame();
  assert.equal(calls(), 2, "a nested scroller repositions the caller");
  stop();
});

test("the image resizing in place repositions", () => {
  const { img, calls, observer, stop } = setup();
  assert.equal(observer.targets[0], img, "the img itself is observed for resize");
  observer.fire();
  flushFrame();
  assert.equal(calls(), 2, "a ResizeObserver notification repositions");
  stop();
});

// A banner collapsing or an accordion opening beside the image reflows it
// without touching its own box and without a scroll, so the ancestor that
// absorbed the change is what has to be watched — up to <html>, whose box
// tracks the document's own height.
test("everything the image is laid out inside is observed", () => {
  const card = document.createElement("div");
  document.body.appendChild(card);
  const { img, observer, calls, stop } = setup(card);
  assert.deepEqual(
    observer.targets,
    [img, card, document.body, document.documentElement],
    "the img and every element it is laid out inside are observed",
  );
  observer.fire();
  flushFrame();
  assert.equal(calls(), 2, "an ancestor resizing repositions the caller");
  stop();
  card.remove();
});

// An image inside a web component has no parentElement at the tree boundary;
// the elements around the host are still what reflow it.
test("the chain is walked out of a shadow tree", () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const shadow = host.attachShadow({ mode: "open" });
  const inner = document.createElement("span");
  shadow.appendChild(inner);
  const { img, observer, stop } = setup(inner);
  assert.deepEqual(
    observer.targets,
    [img, inner, host, document.body, document.documentElement],
    "the walk steps out of the shadow tree to its host",
  );
  stop();
  host.remove();
});

// Fading or turning the image changes no box size and no scroll position, so
// only the transition's own events say it happened.
test("a CSS transition or animation on the chain repositions", () => {
  const card = document.createElement("div");
  document.body.appendChild(card);
  const { img, calls, stop } = setup(card);
  let expected = 1;
  for (const [target, type] of [
    [img, "transitionrun"],
    [img, "transitionend"],
    [card, "transitioncancel"],
    [document.body, "animationend"],
  ] as const) {
    target.dispatchEvent(new window.Event(type, { bubbles: true }));
    assert.equal(calls(), expected, `${type} schedules rather than calls straight through`);
    flushFrame();
    assert.equal(calls(), ++expected, `${type} on the chain repositions the caller`);
  }
  stop();
  card.remove();
});

// A carousel slides for a while, and says nothing between the start and the end.
test("a transition is followed on every frame until it is over", () => {
  const track = document.createElement("div");
  document.body.appendChild(track);
  let running: object[] = [{ transitionProperty: "transform", playState: "running" }];
  track.getAnimations = () => running as Animation[];
  const { calls, stop } = setup(track);
  track.dispatchEvent(new window.Event("transitionrun", { bubbles: true }));
  for (let frame = 0; frame < 3; frame++) flushFrame();
  assert.equal(calls(), 4, "once a frame");
  // An animation may well run for ever.
  running = [{ animationName: "glow", playState: "running" }];
  for (let frame = 0; frame < 3; frame++) flushFrame();
  assert.equal(calls(), 5, "until there is no transition any more");
  running = [{ transitionProperty: "opacity", playState: "running" }];
  track.dispatchEvent(new window.Event("transitionrun", { bubbles: true }));
  flushFrame();
  stop();
  flushFrame();
  assert.equal(calls(), 6, "and no longer than the player is up");
  track.remove();
});

// A `:hover` rule without a transition changes the image's look and fires nothing
// but these on the element that is hovered.
test("the pointer entering or leaving something around the image repositions", () => {
  const card = document.createElement("div");
  const other = document.createElement("div");
  document.body.append(card, other);
  const { calls, stop } = setup(card);
  card.dispatchEvent(new window.Event("pointerenter")); // doesn't bubble
  flushFrame();
  assert.equal(calls(), 2, "the card becoming hovered repositions");
  card.dispatchEvent(new window.Event("pointerleave"));
  flushFrame();
  assert.equal(calls(), 3, "so does it ceasing to be");
  other.dispatchEvent(new window.Event("pointerenter"));
  flushFrame();
  assert.equal(calls(), 3, "an element beside the image doesn't");
  stop();
  card.remove();
  other.remove();
});

// Neither need resize or scroll anything, but the image enters or leaves the top
// layer, and what covers it has to follow.
test("a dialog around the image toggling, or fullscreen, repositions", () => {
  const dialog = document.createElement("dialog");
  document.body.appendChild(dialog);
  const { calls, stop } = setup(dialog);
  dialog.dispatchEvent(new window.Event("toggle")); // doesn't bubble
  flushFrame();
  assert.equal(calls(), 2, "the dialog opening or closing repositions");
  document.dispatchEvent(new window.Event("fullscreenchange", { bubbles: true }));
  flushFrame();
  assert.equal(calls(), 3, "so does entering or leaving fullscreen");
  stop();
  document.dispatchEvent(new window.Event("fullscreenchange", { bubbles: true }));
  flushFrame();
  assert.equal(calls(), 3, "nothing after teardown");
  dialog.remove();
});

// A hover fade on some unrelated button can't move the image.
test("a transition elsewhere on the page is ignored", () => {
  const { calls, stop } = setup();
  const button = document.createElement("button");
  document.body.appendChild(button);
  button.dispatchEvent(new window.Event("transitionend", { bubbles: true }));
  flushFrame();
  assert.equal(calls(), 1, "a transition off the chain doesn't reposition");
  stop();
  button.remove();
});

// Transition events don't cross a shadow boundary, so they have to be caught
// on the elements inside it.
test("a transition inside a shadow tree is heard", () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const shadow = host.attachShadow({ mode: "open" });
  const inner = document.createElement("span");
  shadow.appendChild(inner);
  const { calls, stop } = setup(inner);
  inner.dispatchEvent(new window.Event("transitionend", { bubbles: true }));
  flushFrame();
  assert.equal(calls(), 2, "a transition inside a web component repositions");
  stop();
  host.remove();
});

// Nor does a scroll event, so the listener on window doesn't hear it.
test("a pane scrolling inside a shadow tree is heard", () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const pane = host.attachShadow({ mode: "open" }).appendChild(document.createElement("div"));
  const { calls, stop } = setup(pane);
  pane.dispatchEvent(new window.Event("scroll"));
  flushFrame();
  assert.equal(calls(), 2, "a pane in a web component repositions");
  stop();
  host.remove();
});

/** Let pending MutationObserver records be delivered. */
const mutationsDelivered = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

// No event fires for a direct write, so the attributes themselves are watched.
test("a script writing style or class on the chain repositions", async () => {
  const card = document.createElement("div");
  document.body.appendChild(card);
  const { img, calls, stop } = setup(card);

  img.style.opacity = "1"; // a lazy-loader finishing its fade
  await mutationsDelivered();
  flushFrame();
  assert.equal(calls(), 2, "an inline style write on the img repositions");

  card.classList.add("rotated"); // a gallery turning the container
  await mutationsDelivered();
  flushFrame();
  assert.equal(calls(), 3, "a class change on an ancestor repositions");

  img.setAttribute("alt", "unrelated");
  card.setAttribute("data-state", "unrelated");
  await mutationsDelivered();
  flushFrame();
  assert.equal(calls(), 3, "other attributes don't reposition");

  stop();
  card.remove();
});

test("teardown detaches everything", async () => {
  const { img, calls, observer, stop } = setup();
  stop();
  assert.equal(observer.disconnected, true, "the ResizeObserver is disconnected");
  window.dispatchEvent(new window.Event("scroll"));
  window.dispatchEvent(new window.Event("resize"));
  img.dispatchEvent(new window.Event("transitionend", { bubbles: true }));
  img.style.opacity = "0.5";
  await mutationsDelivered();
  flushFrame();
  assert.equal(calls(), 1, "no callback after teardown");
});

// The caller has removed the canvas / host by then; firing at it would measure
// and write to something that no longer exists.
test("a frame already queued at teardown never lands", () => {
  const { calls, stop } = setup();
  window.dispatchEvent(new window.Event("scroll")); // queues a frame
  stop();
  flushFrame();
  assert.equal(calls(), 1, "an in-flight frame is dropped by teardown");
});
