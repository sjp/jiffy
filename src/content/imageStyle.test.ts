// Headless tests for copying an image's look onto the canvas over it: which
// values are copied, that they follow the page, and where a blend mode applies.
// Whether the result looks the same is the browser's doing, and the smoke test's
// to check.
import "../test/setup-dom.ts";
import assert from "node:assert/strict";

import { afterEach, describe, test } from "vitest";

import { hostBlendMode, mirrorStyle, shownOpacity } from "./imageStyle.ts";

afterEach(() => document.body.replaceChildren());

function styled(css: string, parent: Element = document.body): HTMLImageElement {
  const img = document.createElement("img");
  img.style.cssText = css;
  parent.appendChild(img);
  return img;
}

function box(css: string, parent: Element = document.body): HTMLElement {
  const el = document.createElement("div");
  el.style.cssText = css;
  parent.appendChild(el);
  return el;
}

describe("mirrorStyle", () => {
  test("copies each side's border and padding", () => {
    const img = styled(
      "border: 3px solid red; border-left: 5px dashed blue; padding: 1px 2px 3px 4px",
    );
    const { style } = document.createElement("canvas");
    mirrorStyle(img, { style } as HTMLElement)();
    assert.equal(style.borderTopWidth, "3px");
    assert.equal(style.borderLeftWidth, "5px");
    assert.equal(style.borderLeftStyle, "dashed");
    assert.equal(style.borderLeftColor, "rgb(0, 0, 255)");
    assert.equal(style.borderRightColor, "rgb(255, 0, 0)");
    assert.equal(style.padding, "1px 2px 3px 4px");
  });

  // Firefox resolves the sides to pixels, but not the shorthand for all of them.
  test("copies a padding in percent in pixels", () => {
    const img = styled("padding: 5%");
    const real = window.getComputedStyle;
    const resolved = new Map(
      ["top", "right", "bottom", "left"].map((s) => [`padding-${s}`, "24px"]),
    );
    const g = globalThis as { getComputedStyle: unknown };
    g.getComputedStyle = (el: Element) => {
      const style = real.call(window, el);
      return {
        getPropertyValue: (name: string) => resolved.get(name) ?? style.getPropertyValue(name),
      };
    };
    const canvas = document.createElement("canvas");
    mirrorStyle(img, canvas)();
    g.getComputedStyle = real;
    assert.equal(canvas.style.padding, "24px");
  });

  test.each([
    ["image-rendering", "pixelated"],
    ["filter", "blur(2px)"],
    ["clip-path", "circle(40%)"],
    ["object-fit", "contain"],
    ["object-position", "1px 2px"],
    ["outline-width", "4px"],
    ["background-image", 'url("http://a.test/spinner.gif")'],
    ["mask-image", 'url("http://a.test/shapes.svg#star")'],
  ])("copies %s", (name, value) => {
    const canvas = document.createElement("canvas");
    mirrorStyle(styled(`${name}: ${value}`), canvas)();
    assert.equal(canvas.style.getPropertyValue(name), value);
  });

  test("follows a change, and writes only what changed", () => {
    const img = styled("filter: grayscale(1); object-fit: cover");
    const canvas = document.createElement("canvas");
    const written: string[] = [];
    const setProperty = canvas.style.setProperty.bind(canvas.style);
    canvas.style.setProperty = (name, value) => {
      written.push(name);
      setProperty(name, value);
    };
    const sync = mirrorStyle(img, canvas);
    sync();
    written.length = 0;
    sync();
    assert.deepEqual(written, [], "nothing changed");
    img.style.filter = "none";
    sync();
    assert.deepEqual(written, ["filter"]);
    assert.equal(canvas.style.filter, "none");
    assert.equal(canvas.style.objectFit, "cover");
  });

  // From inside the shadow root these name nothing, and a mask that isn't found
  // hides the canvas altogether.
  test.each(["mask-image", "filter", "clip-path"])(
    "leaves out a %s that refers to an element in the page",
    (name) => {
      const canvas = document.createElement("canvas");
      mirrorStyle(styled(`${name}: url("#shape")`), canvas)();
      assert.equal(canvas.style.getPropertyValue(name), "none");
    },
  );

  test("keeps the grey behind a transparent image opened on its own, not its texture", () => {
    const img = styled(
      'background: rgb(230, 230, 230) url("chrome://global/skin/media/imagedoc-lightnoise.png")',
    );
    const canvas = document.createElement("canvas");
    mirrorStyle(img, canvas)();
    assert.equal(canvas.style.backgroundColor, "rgb(230, 230, 230)");
    assert.equal(canvas.style.backgroundImage, "none");
  });

  // What is behind the image shows through the canvas by itself. A copy of its
  // colour would be filtered and blended along with the picture.
  test("takes no background from what the image is in", () => {
    const canvas = document.createElement("canvas");
    mirrorStyle(styled("", box("background: red")), canvas)();
    assert.equal(canvas.style.backgroundColor, "rgba(0, 0, 0, 0)");
  });
});

describe("shownOpacity", () => {
  const PAGE = { top: null, within: null };
  const near = (actual: number, expected: number): void =>
    assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} is not ${expected}`);
  afterEach(() => document.documentElement.removeAttribute("style"));

  test("is 1 where nothing is faded", () => {
    assert.equal(shownOpacity(styled("", box("")), PAGE), 1);
  });
  test("multiplies the image's own with that of every element around it", () => {
    const img = styled("opacity: 0.5", box("opacity: 0.8", box("", box("opacity: 0.5"))));
    near(shownOpacity(img, PAGE), 0.2);
  });
  test("is 0 in a container that is faded out", () => {
    assert.equal(shownOpacity(styled("opacity: 0.5", box("opacity: 0")), PAGE), 0);
  });
  test("leaves out <html>, which the overlay is in too", () => {
    document.documentElement.style.opacity = "0.5";
    near(shownOpacity(styled("", box("opacity: 0.4")), PAGE), 0.4);
  });
  test("counts inline elements, but not those with no box", () => {
    near(shownOpacity(styled("", box("display: inline; opacity: 0.4")), PAGE), 0.4);
    assert.equal(shownOpacity(styled("", box("display: contents; opacity: 0.4")), PAGE), 1);
  });
  test("finds the elements around a slot and a shadow host", () => {
    const host = box("opacity: 0.5");
    const frame = document.createElement("div");
    frame.style.opacity = "0.4";
    frame.append(document.createElement("slot"));
    host.attachShadow({ mode: "open" }).append(frame);
    near(shownOpacity(styled("", host), PAGE), 0.2);
  });
  test("leaves out the dialog the overlay is drawn in, and what is around that", () => {
    const dialog = box("opacity: 0.5", box("opacity: 0.1"));
    const img = styled("opacity: 0.9", box("opacity: 0.8", dialog));
    near(shownOpacity(img, { top: dialog, within: dialog }), 0.72);
  });
  test("counts the dialog, but nothing around it, for an overlay on top of it", () => {
    const dialog = box("opacity: 0.5", box("opacity: 0.1"));
    const img = styled("opacity: 0.9", box("opacity: 0.8", dialog));
    near(shownOpacity(img, { top: dialog, within: null }), 0.36);
  });
  test("is the image's own alone when that is in the top layer itself", () => {
    const img = styled("opacity: 0.9", box("opacity: 0.1"));
    near(shownOpacity(img, { top: img, within: null }), 0.9);
  });
});

describe("hostBlendMode", () => {
  const MULTIPLY = "mix-blend-mode: multiply";

  test("is normal for an image that doesn't blend", () => {
    assert.equal(hostBlendMode(styled(""), null), "normal");
  });
  test("is the image's own, over the page", () => {
    assert.equal(hostBlendMode(styled(MULTIPLY, box("")), null), "multiply");
  });
  test.each([
    "transform: translateX(5px)",
    "isolation: isolate",
    "opacity: 0.9",
    "position: relative; z-index: 1",
    "will-change: transform",
    "contain: paint",
  ])("is normal where { %s } leaves nothing behind the image", (css) => {
    assert.equal(hostBlendMode(styled(MULTIPLY, box("", box(css))), null), "normal");
    const filled = box("background: #fff", box(css));
    assert.equal(hostBlendMode(styled(MULTIPLY, filled), null), "multiply", "with a background");
    const same = box(`${css}; background: #fff`);
    assert.equal(hostBlendMode(styled(MULTIPLY, same), null), "multiply", "or one of its own");
  });
  test("ignores a z-index that has no effect", () => {
    assert.equal(hostBlendMode(styled(MULTIPLY, box("z-index: 1")), null), "multiply");
    const item = box("z-index: 1", box("display: flex"));
    assert.equal(hostBlendMode(styled(MULTIPLY, item), null), "normal", "it has on a flex item");
  });
  test.each(["transform: translateX(5px)", "rotate: 5deg", "contain: paint", "will-change: scale"])(
    "ignores { %s } on an inline element, where it has no effect",
    (css) => {
      const inline = box(`display: inline; ${css}`);
      assert.equal(hostBlendMode(styled(MULTIPLY, inline), null), "multiply");
    },
  );
  test.each(["opacity: 0.9", "filter: blur(1px)", "isolation: isolate", "will-change: opacity"])(
    "is normal within an inline element with { %s }",
    (css) => {
      const inline = box(`display: inline; ${css}`);
      assert.equal(hostBlendMode(styled(MULTIPLY, inline), null), "normal");
    },
  );
  test("passes over an element with no box, whatever its style", () => {
    const css = "display: contents; isolation: isolate; background: #fff";
    assert.equal(hostBlendMode(styled(MULTIPLY, box(css)), null), "multiply");
    const moved = box(css, box("transform: translateX(5px)"));
    assert.equal(hostBlendMode(styled(MULTIPLY, moved), null), "normal");
  });
  test("looks no further than the top-layer element around the image", () => {
    const top = box("", box("background: #fff"));
    assert.equal(hostBlendMode(styled(MULTIPLY, top), top), "normal");
  });
});
