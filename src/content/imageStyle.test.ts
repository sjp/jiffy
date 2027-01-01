// Headless tests for copying an image's look onto the canvas over it: which
// values are copied, that they follow the page, and where a blend mode applies.
// Whether the result looks the same is the browser's doing, and the smoke test's
// to check.
import "../test/setup-dom.ts";
import assert from "node:assert/strict";

import { afterEach, describe, test } from "vitest";

import { hostBlendMode, mirrorStyle } from "./imageStyle.ts";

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
    const img = styled("filter: grayscale(1); opacity: 0.5");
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
    assert.equal(canvas.style.opacity, "0.5");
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
  test("looks no further than the top-layer element around the image", () => {
    const top = box("", box("background: #fff"));
    assert.equal(hostBlendMode(styled(MULTIPLY, top), top), "normal");
  });
});
