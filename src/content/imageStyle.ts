// Making the overlay canvas look like the <img> it stands in for.
//
// The page's CSS applies to the img, which is hidden while a player is up, and
// not to a canvas in a shadow root. Both are replaced elements, though: given the
// same computed values, a canvas lays its picture out inside its padding and
// borders, fits it, clips it and filters it exactly as the img does.
import { parentElementOrHost } from "./transformBox";

/**
 * What is copied from the img, as computed. Percentages in these resolve against
 * the element's own box, which for the canvas is the same as the img's; padding
 * percentages don't, but a computed padding is already in pixels.
 *
 * Shorthands only where every computed value can be written as one. `background`
 * and `mask` can't be when their lists differ in length, and then read as "".
 */
const COPIED = [
  "opacity",
  "border-width",
  "border-style",
  "border-color",
  "border-image-source",
  "border-image-slice",
  "border-image-width",
  "border-image-outset",
  "border-image-repeat",
  "border-radius",
  "corner-shape",
  "padding",
  // Shows in the padding, and through a transparent picture.
  "background-color",
  "background-image",
  "background-position",
  "background-size",
  "background-repeat",
  "background-origin",
  "background-clip",
  "background-attachment",
  "background-blend-mode",
  // The fit changes when the image itself goes fullscreen, where the browser
  // letterboxes it instead of stretching it.
  "object-fit",
  "object-position",
  "image-rendering",
  "box-shadow",
  "outline-width",
  "outline-style",
  "outline-color",
  "outline-offset",
  "filter",
  "clip-path",
  "mask-image",
  "mask-position",
  "mask-size",
  "mask-repeat",
  "mask-origin",
  "mask-clip",
  "mask-composite",
  "mask-mode",
] as const;

// `url(#shape)` names an SVG element in the page, which can't be found from
// inside a shadow root. A filter or clip path that isn't found does nothing, but
// a mask hides everything, so these are left out: better unmasked than unseen.
const LOCAL_REFERENCE = /url\(["']?#/;

// The noise texture Firefox puts behind a transparent image opened on its own. It
// is a chrome:// URL that a content script can't load; the flat grey it lies on
// is copied as the background colour, and is a faithful stand-in.
const IMAGEDOC_NOISE = "imagedoc-lightnoise";

function copyable(value: string): string {
  return LOCAL_REFERENCE.test(value) || value.includes(IMAGEDOC_NOISE) ? "none" : value;
}

/**
 * Returns a function that brings `canvas` up to date with how `img` looks now.
 *
 * Read live rather than once, because pages change these under a player: a
 * lazy-loader fades its image in after `load`, a hover rule lifts a greyscale
 * filter, padding shrinks at a breakpoint. It runs on scroll, where hardly
 * anything has changed, so only what has is written.
 */
export function mirrorStyle(img: Element, canvas: HTMLElement): () => void {
  const written = new Map<string, string>();
  const computed = getComputedStyle(img); // live: always the current values
  return () => {
    for (const name of COPIED) {
      const value = computed.getPropertyValue(name);
      if (written.get(name) === value) continue;
      written.set(name, value);
      canvas.style.setProperty(name, copyable(value));
    }
  };
}

const ISOLATING_CONTAIN = /\b(paint|layout|strict|content)\b/;
const ISOLATING_WILL_CHANGE =
  /(^|[\s,])(transform|translate|rotate|scale|perspective|opacity|filter|backdrop-filter|clip-path|mask|mask-image|mix-blend-mode|isolation|position|z-index)(?=$|[\s,])/;

/** Whether `value` is anything but `initial`; jsdom leaves some of them blank. */
const isSet = (value: string | undefined, initial = "none"): boolean =>
  value !== undefined && value !== "" && value !== initial;

/** Whether an element makes a stacking context, which its content blends within. */
function isolates(style: CSSStyleDeclaration, parentDisplay: string): boolean {
  return (
    style.position === "fixed" ||
    style.position === "sticky" ||
    // z-index does nothing without positioning, except on a flex or grid item.
    (isSet(style.zIndex, "auto") &&
      (isSet(style.position, "static") || /flex|grid/.test(parentDisplay))) ||
    isSet(style.opacity, "1") ||
    isSet(style.mixBlendMode, "normal") ||
    isSet(style.isolation, "auto") ||
    [
      style.transform,
      style.translate,
      style.rotate,
      style.scale,
      style.perspective,
      style.filter,
      style.backdropFilter,
      style.clipPath,
      style.maskImage,
    ].some((value) => isSet(value)) ||
    ISOLATING_CONTAIN.test(style.contain) ||
    ISOLATING_WILL_CHANGE.test(style.willChange)
  );
}

/**
 * The `mix-blend-mode` for the overlay's host. It goes there rather than on the
 * canvas, because the host is a stacking context: a canvas would only blend with
 * the nothing behind it in there.
 *
 * The img blends with what is behind it in its own stacking context, and the host
 * with everything behind it on the page. Those come to the same when something
 * around the img, within that context, has a background. When nothing does, as in
 * a carousel track moved with a transform, the blend has nothing to act on and the
 * page shows the picture plain; so must the host.
 *
 * `top` is the top-layer element the img is in, if any, which is a stacking
 * context whatever its style.
 */
export function hostBlendMode(img: Element, top: Element | null): string {
  const mode = getComputedStyle(img).mixBlendMode;
  if (!isSet(mode, "normal")) return "normal";
  let node: Element | null = img;
  while (node !== top && (node = parentElementOrHost(node)) !== null) {
    if (node === document.documentElement) break;
    const style = getComputedStyle(node);
    if (isSet(style.backgroundImage) || isSet(style.backgroundColor, "rgba(0, 0, 0, 0)")) break;
    const parent = parentElementOrHost(node);
    if (node === top || isolates(style, parent ? getComputedStyle(parent).display : "")) {
      return "normal";
    }
  }
  return mode;
}
