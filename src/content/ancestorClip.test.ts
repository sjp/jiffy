// Headless tests for what cuts an image off. jsdom has no layout, so the boxes are
// stubs, and it leaves out some of the CSS, so the computed styles are as well. Which
// styles cut what in a browser is for the smoke test to compare.
import "../test/setup-dom.ts";
import assert from "node:assert/strict";

import { beforeEach, describe, test } from "vitest";

import { ancestorClips } from "./ancestorClip.ts";
import type { Polygon } from "./polygon.ts";

const styles = new Map<Element, Record<string, string>>();
const fakeGetComputedStyle = (el: Element): Record<string, string> => ({
  display: "block",
  position: "static",
  overflowX: "visible",
  overflowY: "visible",
  contain: "none",
  clipPath: "none",
  perspective: "none",
  transform: "none",
  ...styles.get(el),
});
(globalThis as Record<string, unknown>).getComputedStyle = fakeGetComputedStyle;
(window as unknown as Record<string, unknown>).getComputedStyle = fakeGetComputedStyle;

beforeEach(() => {
  styles.clear();
  document.body.replaceChildren();
});

const HIDDEN = { overflowX: "hidden", overflowY: "hidden" };

/** An element in `parent`, its border box at 100,50 and 200 by 100 in size. */
function add(style: Record<string, string> = {}, parent: Element | ShadowRoot = document.body) {
  const el = parent.appendChild(document.createElement("div"));
  styles.set(el, style);
  el.getBoundingClientRect = () => ({ left: 100, top: 50, width: 200, height: 100 }) as DOMRect;
  return el;
}

const PAGE = { top: null, within: null };
/** The outermost edges of each shape: left, top, right, bottom. */
const edges = (shapes: Polygon[]): number[][] =>
  shapes.map((shape) => {
    const xs = shape.map((p) => p.x);
    const ys = shape.map((p) => p.y);
    return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
  });
const BOX = [100, 50, 300, 150];

describe("overflow", () => {
  test("cuts at the padding box", () => {
    const pane = add({ ...HIDDEN, borderLeftWidth: "10px", borderBottomWidth: "4px" });
    assert.deepEqual(edges(ancestorClips(add({}, pane), PAGE)), [[110, 50, 300, 146]]);
  });

  test("cuts nothing where there is none, or in one direction only", () => {
    assert.deepEqual(ancestorClips(add({}, add()), PAGE), []);
    const [only] = edges(ancestorClips(add({}, add({ overflowX: "clip" })), PAGE));
    assert.deepEqual([only![0], only![2]], [100, 300]);
    assert.ok(only![1]! < -1e6 && only![3]! > 1e6, "as far up and down as there is page");
  });

  test.each([
    ["ltr", 0, [100, 50, 285, 135]],
    ["rtl", 15, [115, 50, 300, 135]],
  ])("leaves out the scrollbars of a pane that is %s", (direction, clientLeft, expected) => {
    const pane = add({ overflowX: "scroll", overflowY: "scroll", direction });
    for (const [name, value] of Object.entries({ clientLeft, clientWidth: 185, clientHeight: 85 }))
      Object.defineProperty(pane, name, { value });
    assert.deepEqual(edges(ancestorClips(add({}, pane), PAGE))[1], expected);
  });

  test("cuts on a whole device pixel", () => {
    const pane = add(HIDDEN);
    pane.getBoundingClientRect = () =>
      ({ left: 100.4, top: 50.6, width: 200, height: 100.2 }) as DOMRect;
    assert.deepEqual(edges(ancestorClips(add({}, pane), PAGE)), [[100, 51, 300, 151]]);
  });

  test("turns with its element", () => {
    const pane = add({ ...HIDDEN, transform: "matrix(0, 1, -1, 0, 0, 0)", width: "100px" });
    styles.get(pane)!["height"] = "200px";
    styles.get(pane)!["borderTopWidth"] = "10px";
    styles.get(pane)!["boxSizing"] = "border-box";
    // A quarter turn clockwise: the top is on the right.
    assert.deepEqual(edges(ancestorClips(add({}, pane), PAGE)), [[100, 50, 290, 150]]);
  });
});

describe("containing blocks", () => {
  const count = (img: Element): number => ancestorClips(img, PAGE).length;

  test("an absolutely positioned image is only cut by what it is positioned in", () => {
    const outer = add({ ...HIDDEN, position: "relative" });
    const inner = add(HIDDEN, outer);
    assert.equal(count(add({}, inner)), 2);
    assert.equal(count(add({ position: "absolute" }, inner)), 1);
    assert.equal(count(add({ position: "fixed" }, inner)), 0);
    assert.equal(count(add({}, add({ position: "absolute" }, inner))), 1, "nor what it is in");
  });

  test("a transform holds a fixed image, unless it is on an inline element", () => {
    const pane = add(HIDDEN);
    const transform = "matrix(1, 0, 0, 1, 5, 0)";
    assert.equal(count(add({ position: "fixed" }, add({ transform }, pane))), 1);
    assert.equal(count(add({ position: "fixed" }, add({ transform, display: "inline" }, pane))), 0);
  });

  test("a clip path cuts whatever is inside, wherever it is positioned", () => {
    const pane = add({ clipPath: "inset(10px 25% 0px)" });
    assert.deepEqual(edges(ancestorClips(add({ position: "fixed" }, pane), PAGE)), [
      [150, 60, 250, 150],
    ]);
  });
});

describe("where it stops", () => {
  test("nothing around a top-layer element counts", () => {
    const dialog = add(HIDDEN, add(HIDDEN));
    const img = add({}, add(HIDDEN, dialog));
    assert.equal(ancestorClips(img, PAGE).length, 3);
    assert.equal(ancestorClips(img, { top: dialog, within: null }).length, 2, "on top of it");
    assert.equal(ancestorClips(img, { top: dialog, within: dialog }).length, 1, "drawn inside it");
    assert.equal(ancestorClips(img, { top: img, within: null }).length, 0, "itself");
  });

  test("goes through slots and out of shadow trees", () => {
    const host = add(HIDDEN);
    const pane = add(HIDDEN, host.attachShadow({ mode: "open" }));
    pane.appendChild(document.createElement("slot"));
    styles.set(pane.firstElementChild!, { display: "contents" });
    assert.deepEqual(edges(ancestorClips(add({}, host), PAGE)), [BOX, BOX]);
  });

  test("leaves the overflow of <body> to the window, unless <html> has its own", () => {
    styles.set(document.body, HIDDEN);
    const img = add();
    assert.equal(ancestorClips(img, PAGE).length, 0);
    styles.set(document.documentElement, { overflowX: "auto", overflowY: "auto" });
    assert.equal(ancestorClips(img, PAGE).length, 1);
  });
});

test.each([
  ["20px 30px", [110, 70, 130, 90]],
  ["right 80px top 30px", [210, 70, 230, 90]],
  ["left 20px bottom 30px", [110, 110, 130, 130]],
  ["right calc(10% + 5px) bottom 25%", [265, 115, 285, 135]],
  ["calc(100% - 80px) 30px", [210, 70, 230, 90]],
])("a circle at %s is cut out there", (position, expected) => {
  const pane = add({ clipPath: `circle(10px at ${position})` });
  const [found] = edges(ancestorClips(add({}, pane), PAGE));
  assert.deepEqual(found!.map(Math.round), expected);
});

test("a clip path that isn't followed cuts nothing", () => {
  for (const clipPath of ['path("M0 0L9 9L0 9Z")', 'url("#shape")', "circle(5px) fill-box"]) {
    assert.deepEqual(ancestorClips(add({}, add({ clipPath })), PAGE), []);
  }
});
