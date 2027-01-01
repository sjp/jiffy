// Headless tests for finding the dialog, popover or fullscreen element an image
// is in, and for hosts attaching to it.
//
// jsdom has no top layer: it knows neither the selectors that say what is in it
// nor `showPopover()`. Both are stubbed, which leaves the walk up the page, and
// the moves in and out, to check. That the result can be seen and clicked is for
// the smoke test.
import "../test/setup-dom.ts";
import assert from "node:assert/strict";

import { afterEach, beforeEach, describe, test } from "vitest";

import { createHighlight } from "./highlight.ts";
import { createHost } from "./host.ts";
import { showToast } from "./toast.ts";
import { topLayerPlace } from "./topLayer.ts";

// ---- stubs ----------------------------------------------------------------

const inTopLayer = new Set<Element>();
const proto = window.Element.prototype as { matches: (this: Element, selector: string) => boolean };
const { matches } = proto;
proto.matches = function (selector: string) {
  return selector.includes(":modal") ? inTopLayer.has(this) : matches.call(this, selector);
};
let shown: Element[] = [];
(window.HTMLElement.prototype as { showPopover: () => void }).showPopover = function (
  this: HTMLElement,
) {
  shown.push(this);
};

/** An image in `parent`; `displayed` is whether it has a box. */
function imageIn(parent: Element, displayed = true): HTMLImageElement {
  const img = document.createElement("img");
  img.getClientRects = () => (displayed ? [{}] : []) as unknown as DOMRectList;
  parent.appendChild(img);
  return img;
}
function add(tag: string, parent: Element | ShadowRoot = document.body): HTMLElement {
  return parent.appendChild(document.createElement(tag));
}
/** What the browser does to a dialog on `showModal()`, and on `close()`. */
function open(dialog: Element): void {
  dialog.setAttribute("open", "");
  inTopLayer.add(dialog);
}
function close(dialog: Element): void {
  dialog.removeAttribute("open");
  inTopLayer.delete(dialog);
}

beforeEach(() => {
  document.body.replaceChildren();
  inTopLayer.clear();
  shown = [];
});

describe("where an image is", () => {
  test("on the ordinary page, in nothing", () => {
    assert.deepEqual(topLayerPlace(imageIn(document.body)), { container: null, alone: false });
  });

  test("in the nearest of several", () => {
    const outer = add("dialog");
    const inner = add("div", outer);
    open(outer);
    inTopLayer.add(inner);
    assert.equal(topLayerPlace(imageIn(add("p", inner))).container, inner);
    assert.equal(topLayerPlace(imageIn(outer)).container, outer);
  });

  test("not in a dialog opened with show()", () => {
    const dialog = add("dialog");
    dialog.setAttribute("open", "");
    assert.equal(topLayerPlace(imageIn(dialog)).container, null);
  });

  test("in a dialog around the component it is inside", () => {
    const dialog = add("dialog");
    open(dialog);
    const shadow = add("div", dialog).attachShadow({ mode: "open" });
    assert.equal(topLayerPlace(imageIn(add("p", shadow))).container, dialog);
  });

  test("in a dialog inside the component it is slotted into", () => {
    const component = add("div");
    const dialog = add("dialog", component.attachShadow({ mode: "open" }));
    add("slot", dialog);
    open(dialog);
    assert.equal(topLayerPlace(imageIn(component)).container, dialog);
  });

  test("a fullscreen page is still the page", () => {
    inTopLayer.add(document.documentElement);
    assert.equal(topLayerPlace(imageIn(document.body)).container, null);
  });

  test("by itself, when it is the fullscreen element", () => {
    const img = imageIn(document.body);
    inTopLayer.add(img);
    assert.deepEqual(topLayerPlace(img), { container: null, alone: true });
  });

  test("a video is by itself too, and anything else is the container", () => {
    const video = add("video");
    inTopLayer.add(video);
    assert.deepEqual(topLayerPlace(video), { container: null, alone: true });
    const dialog = add("dialog");
    open(dialog);
    assert.deepEqual(topLayerPlace(dialog), { container: dialog, alone: false });
  });

  test("in a closed dialog only if out of sight, or there already", () => {
    const dialog = add("dialog");
    assert.equal(topLayerPlace(imageIn(dialog, false)).container, dialog);
    // A page can display a closed dialog, which is then an ordinary box.
    const img = imageIn(dialog);
    assert.equal(topLayerPlace(img).container, null);
    assert.equal(topLayerPlace(img, dialog).container, dialog, "as one fading out does");
  });
});

describe("a host follows its image", () => {
  const create = (img: Element, drawInside?: () => boolean) =>
    createHost({ position: "absolute", zIndex: "1", mode: "closed", anchor: img, drawInside });
  const isPopover = (host: Element) => host.getAttribute("popover") === "manual";

  test("into a dialog, on top of it", () => {
    const dialog = add("dialog");
    open(dialog);
    const { host, place, settle, remove } = create(imageIn(dialog));
    assert.equal(host.parentNode, dialog);
    assert.ok(isPopover(host));
    assert.deepEqual(shown, [host]);
    assert.deepEqual(settle(), { top: dialog, within: null });
    assert.deepEqual(shown, [host], "settling again changes nothing");
    place(12, 34);
    assert.deepEqual([host.style.left, host.style.top], ["12px", "34px"]);
    assert.equal(host.style.position, "absolute", "it takes no space in the dialog");
    remove();
    assert.equal(dialog.querySelector("div"), null);
  });

  test("or as part of it, if it asks to be", () => {
    const dialog = add("dialog");
    open(dialog);
    const { host, settle, remove } = create(imageIn(dialog), () => true);
    assert.equal(host.parentNode, dialog);
    assert.ok(!isPopover(host));
    assert.deepEqual(settle(), { top: dialog, within: dialog });
    remove();
  });

  test("out to the page and back in", () => {
    const wrapper = add("div");
    const { host, settle, remove } = create(imageIn(wrapper));
    assert.equal(host.parentNode, document.documentElement);
    inTopLayer.add(wrapper); // it goes fullscreen
    settle();
    assert.equal(host.parentNode, wrapper);
    assert.ok(isPopover(host));
    inTopLayer.delete(wrapper);
    assert.deepEqual(settle(), { top: null, within: null });
    assert.equal(host.parentNode, document.documentElement);
    assert.ok(!isPopover(host));
    remove();
  });

  test("keeping the focus", () => {
    const wrapper = add("div");
    const { shadow, settle, remove } = create(imageIn(wrapper));
    const button = shadow.appendChild(document.createElement("button"));
    button.focus();
    inTopLayer.add(wrapper);
    settle();
    assert.equal(shadow.activeElement, button);
    remove();
  });

  test("on top again when its dialog closes and reopens", () => {
    const dialog = add("dialog");
    open(dialog);
    const { host, settle, remove } = create(imageIn(dialog));
    const toggled = (newState: string): void => {
      dialog.dispatchEvent(Object.assign(new window.Event("toggle"), { newState }));
    };
    close(dialog);
    toggled("closed");
    settle();
    assert.equal(host.parentNode, dialog, "it stays in the closed dialog, hidden with it");
    assert.equal(shown.length, 1);
    open(dialog);
    toggled("open");
    assert.deepEqual(shown, [host, host]);
    remove();
    toggled("open");
    assert.equal(shown.length, 2, "nothing is left listening");
  });

  test("into the shadow tree of a custom element, which may have no slot", () => {
    const component = add("div");
    const shadow = component.attachShadow({ mode: "open" });
    inTopLayer.add(component);
    const { host, remove } = create(imageIn(component));
    assert.equal(host.parentNode, shadow);
    remove();
  });

  test("an image in the top layer alone is covered from the page, on top", () => {
    const img = imageIn(document.body);
    inTopLayer.add(img);
    const { host, settle, remove } = create(img, () => true);
    assert.equal(host.parentNode, document.documentElement);
    assert.ok(isPopover(host));
    assert.deepEqual(settle(), { top: img, within: null });
    remove();
  });

  test("and only in a container keeps its clicks to itself", () => {
    const dialog = add("dialog");
    const { host, settle, remove } = create(imageIn(dialog));
    let heard = 0;
    const onClick = (): number => heard++;
    document.addEventListener("click", onClick);
    const click = () => host.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
    click();
    assert.equal(heard, 1);
    open(dialog);
    settle();
    click();
    assert.equal(heard, 1, "a lightbox that closes on any click doesn't hear this one");
    document.removeEventListener("click", onClick);
    remove();
  });
});

test("the pick outline goes into the dialog of each image it is shown on", () => {
  const dialog = add("dialog");
  open(dialog);
  const highlight = createHighlight();
  const rect = { top: 50, left: 0, width: 10, height: 10 };
  const hosts = (parent: Element) => [...parent.children].filter((el) => el.shadowRoot).length;
  highlight.show(rect, imageIn(dialog));
  assert.equal(hosts(dialog), 1);
  highlight.show(rect, imageIn(document.body));
  assert.deepEqual([hosts(dialog), hosts(document.body)], [0, 1]);
  highlight.destroy();
});

test("a toast about an image in a dialog goes into the dialog", () => {
  const dialog = add("dialog");
  open(dialog);
  const toast = showToast(0, 0, () => {}, imageIn(dialog));
  assert.ok(dialog.lastElementChild?.shadowRoot?.querySelector(".cancel"));
  toast.dismiss();
  assert.equal(dialog.children.length, 1);
});

afterEach(() => {
  assert.equal(document.documentElement.querySelectorAll(":scope > div").length, 0);
});
