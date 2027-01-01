// Headless tests for pick-mode hit-testing: which <img> a click point resolves
// to when the page has stacked something over the image.
//
// jsdom has neither layout nor `elementsFromPoint`, so both are supplied here:
// the hit stack is handed to findImageInStack directly (topmost first, exactly
// what a browser returns), and each element is given the box it's meant to have.
import "../test/setup-dom.ts";
import assert from "node:assert/strict";

import { test } from "vitest";

import { findImageAtPoint, findImageInStack, findUnsupportedAtPoint } from "./pick.ts";

/** An element with a real box, since jsdom measures everything as 0×0. */
const sized = <T extends Element>(el: T, width = 200, height = 100): T => {
  el.getBoundingClientRect = () => ({ width, height, top: 0, left: 0 }) as DOMRect;
  return el;
};

const img = (src = "http://x/a.gif") => {
  const el = sized(document.createElement("img"));
  el.src = src;
  return el;
};
const div = () => sized(document.createElement("div"));

test("the topmost image in the stack wins", () => {
  const overlay = div(); // a stretched link overlay, a caption gradient, …
  const target = img();
  assert.equal(
    findImageInStack([overlay, target, document.body], 10, 10),
    target,
    "an image under a non-image overlay is found",
  );

  assert.equal(findImageInStack([target], 10, 10), target, "a direct hit is found");
  assert.equal(findImageInStack([overlay, document.body], 10, 10), null, "no image → null");
  assert.equal(findImageInStack([], 10, 10), null, "an empty stack → null");

  // Two images stacked (a thumbnail behind a hover-swap sprite): the top one is
  // what the user is looking at.
  const above = img("http://x/top.gif");
  assert.equal(findImageInStack([above, target], 10, 10), above, "the topmost image wins");
});

test("invisible images are skipped", () => {
  const pixel = sized(document.createElement("img"), 0, 0); // 0×0 tracking pixel
  const real = img();
  assert.equal(
    findImageInStack([pixel, real], 10, 10),
    real,
    "a zero-size image is skipped for the one behind it",
  );
  assert.equal(findImageInStack([pixel], 10, 10), null, "a zero-size image alone → null");
});

// `elementsFromPoint` retargets shadow content to its host, so the image inside
// a custom element only shows up when the host's root is hit-tested in turn.
test("shadow hosts are re-tested against their own root", () => {
  const host = div();
  document.body.appendChild(host);
  const root = host.attachShadow({ mode: "open" });
  const inner = img("http://x/shadow.gif");
  root.appendChild(inner);
  // jsdom's ShadowRoot has no elementsFromPoint; stand one in. The real one
  // returns the host's ancestors below the shadow content, so include them —
  // revisiting the host must not send the walk round in circles.
  const withHitTest = root as ShadowRoot & { elementsFromPoint: () => Element[] };
  withHitTest.elementsFromPoint = () => [inner, host, document.body];

  assert.equal(
    findImageInStack([host, document.body], 10, 10),
    inner,
    "an image inside an open shadow root is found through its host",
  );

  // Nothing in the shadow tree: the walk carries on down the outer stack.
  const behind = img("http://x/behind.gif");
  withHitTest.elementsFromPoint = () => [host, document.body];
  assert.equal(
    findImageInStack([host, behind], 10, 10),
    behind,
    "an empty shadow root doesn't stop the walk",
  );

  // A closed root (or an engine without ShadowRoot.elementsFromPoint) is simply
  // opaque — no throw, just keep going.
  delete (root as { elementsFromPoint?: unknown }).elementsFromPoint;
  assert.equal(
    findImageInStack([host, behind], 10, 10),
    behind,
    "a host we can't hit-test into is skipped",
  );
  host.remove();
});

// An image that is playing is hidden, and so never in the stack itself.
test("a player in the stack stands for its image", () => {
  const player = div();
  const playing = img("http://x/playing.gif");
  const other = img("http://x/other.gif");
  const covers = new Map([[player, playing]]);
  assert.equal(findImageInStack([player, other], 10, 10, covers), playing, "it is on top");
  assert.equal(findImageInStack([other, player], 10, 10, covers), other, "another image is");
  assert.equal(findImageInStack([div(), player], 10, 10, covers), playing, "only a link is");
});

test("findImageAtPoint drives the document", () => {
  const overlay = div();
  const beneath = img("http://x/point.gif");
  const hitTester = {
    elementsFromPoint: (x: number, y: number) =>
      x === 40 && y === 60 ? [overlay, beneath, document.body] : [document.body],
  };
  assert.equal(findImageAtPoint(40, 60, hitTester), beneath, "the point's image is returned");
  assert.equal(findImageAtPoint(0, 0, hitTester), null, "a point with no image → null");
  // Anything that can't hit-test (jsdom, an old engine) yields nothing rather
  // than throwing — the caller falls back to the click target.
  assert.equal(findImageAtPoint(40, 60, {}), null, "no elementsFromPoint → null");
});

// ---- what isn't an image, but looks like one --------------------------------

/** What is found at a point with `stack` under it, all of it in the page. */
const unsupported = (...stack: Element[]) => {
  document.body.replaceChildren(
    ...stack.filter((el) => el.localName !== "body" && el.localName !== "html"),
  );
  return findUnsupportedAtPoint(10, 10, { elementsFromPoint: () => stack });
};
const video = (props: Partial<HTMLVideoElement> = { loop: true, muted: true }) =>
  Object.assign(sized(document.createElement("video")), props);
/** An element showing `image` as its background, which is fitted to it by default. */
const background = (image: string, css = "background-size: cover", width = 200, height = 100) => {
  const el = sized(document.createElement("div"), width, height);
  el.style.cssText = css;
  el.style.backgroundImage = image;
  return el;
};
const GIF_URL = 'url("http://x/a.gif")';

test("a video counts only if it plays like a GIF", () => {
  const found = (props: Partial<HTMLVideoElement>) => unsupported(video(props))?.kind ?? null;
  assert.equal(found({ loop: true, muted: true }), "video");
  assert.equal(found({ autoplay: true, muted: true }), "video");
  assert.equal(found({ loop: true, defaultMuted: true }), "video", "muted by its attribute");
  assert.equal(found({ loop: true, autoplay: true }), null, "it has sound");
  assert.equal(found({ muted: true }), null, "it waits to be played, once");
  assert.equal(found({}), null);
});

test("a background counts only if it shows a picture", () => {
  const found = (...args: Parameters<typeof background>) =>
    unsupported(background(...args))?.kind ?? null;
  assert.equal(found(GIF_URL), "background");
  assert.equal(found('url("http://x/media/123?as=x.jpg")'), "background", "it could be anything");
  assert.equal(found(`linear-gradient(red, blue), ${GIF_URL}`), "background", "under a scrim");
  assert.equal(found('url("data:image/gif;base64,R0lGOD")'), "background");
  assert.equal(found(GIF_URL, "background-repeat: no-repeat"), "background");

  assert.equal(found("none"), null);
  assert.equal(found("linear-gradient(red, blue)"), null);
  for (const still of ["http://x/a.jpg", "http://x/a.JPEG?w=1", "http://x/a.svg#b"]) {
    assert.equal(found(`url("${still}")`), null, still);
  }
  assert.equal(found('url("data:image/svg+xml,<svg/>")'), null);
  assert.equal(found(GIF_URL, ""), null, "a repeating tile");
  assert.equal(
    found(GIF_URL, "background-repeat: no-repeat; background-size: 20px"),
    null,
    "an icon in something bigger",
  );
  assert.equal(found(GIF_URL, undefined, 200, 40), null, "a button");
  assert.equal(found(GIF_URL, undefined, 1400, 500), null, "a section of the page");
});

test("the page's own background is not a picture, and hides nothing", () => {
  const { body, documentElement: html } = document;
  for (const el of [body, html]) {
    sized(el);
    el.style.cssText = `background: white ${GIF_URL} no-repeat`;
  }
  assert.equal(unsupported(body, html), null);
  const behind = video();
  assert.equal(unsupported(body, behind, html)?.el, behind);
  for (const el of [body, html]) el.removeAttribute("style");
});

test("a background is only where its element is", () => {
  const dialog = background(GIF_URL);
  document.body.replaceChildren(dialog);
  const hitTester = { elementsFromPoint: () => [dialog] };
  assert.ok(findUnsupportedAtPoint(190, 90, hitTester));
  assert.equal(findUnsupportedAtPoint(400, 90, hitTester), null, "on a dialog's backdrop");
});

test("the topmost that can be seen is the one found", () => {
  const movie = video();
  const picture = background(GIF_URL);
  assert.equal(unsupported(div(), movie, picture)?.el, movie);
  assert.equal(unsupported(picture, movie)?.el, picture);

  const card = div();
  card.style.backgroundColor = "white";
  assert.equal(unsupported(card, movie), null, "behind an opaque card");
  card.style.backgroundColor = "rgba(0, 0, 0, 0.5)";
  assert.equal(unsupported(card, movie)?.el, movie, "under a scrim");
  card.style.cssText = "background-color: black; opacity: 0.5";
  assert.equal(unsupported(card, movie)?.el, movie, "under another kind of scrim");

  assert.equal(unsupported(video({}), picture), null, "behind an ordinary video");
  assert.equal(unsupported(sized(video(), 0, 0), picture)?.el, picture, "a zero-size video");
  const faded = video();
  faded.checkVisibility = () => false;
  assert.equal(unsupported(faded, picture)?.el, picture, "a video faded out completely");
});

test("a shadow root's content comes before its host, and what is around it after", () => {
  const host = div();
  host.style.backgroundColor = "black";
  const root = host.attachShadow({ mode: "open" });
  const controls = div();
  root.append(controls);
  const slotted = video();
  const hitTest = (stack: Element[]) =>
    Object.assign(root, { elementsFromPoint: () => stack }) as unknown;
  hitTest([controls, slotted, host, document.body]);
  assert.equal(unsupported(host, slotted, document.body)?.el, slotted, "over the host's colour");

  const behind = background(GIF_URL);
  hitTest([controls, host, behind, document.body]);
  assert.equal(unsupported(host, behind), null, "behind the host");

  const inner = video();
  root.append(inner);
  hitTest([inner]); // in case an engine gives only what is in the root
  assert.equal(unsupported(host, behind)?.el, inner);
});

test("nothing is found where nothing can be hit-tested", () => {
  assert.equal(findUnsupportedAtPoint(10, 10, {}), null);
});
