// Hit-testing for pick mode: which <img> did the user actually click?
//
// `event.target.closest("img")` is not enough. Cards, galleries and lightboxes
// routinely stack something over the image — a stretched link overlay, a
// transparent "click to open" div, a caption gradient — so the click target is
// that overlay, `closest("img")` finds nothing, and the pick looks broken.
//
// So we hit-test the click POINT instead and take the topmost <img> in the
// returned stack. `elementsFromPoint` retargets shadow content to its host, so a
// host in the stack is re-tested against its own shadow root (open roots only —
// a closed one is nothing we can see into) before moving on down the stack.
//
// An image Jiffy has already enhanced is invisible to this: the overlay hides it
// with `visibility: hidden` and hit testing skips hidden elements. What can be
// found in its place is the overlay's host, which is exactly where the player
// shows; `covers` says which image each of those stands for.
//
// When there is no image, `findUnsupportedAtPoint` looks for what people take for
// one: a silent looping <video>, or a picture shown as a CSS background.
//
// The stack-walking is a pure function over an element list: jsdom implements
// neither `elementsFromPoint` nor layout, so tests hand it a stack directly.

/** Anything that can hit-test a viewport point: `document`, or an open shadow root. */
export interface PointHitTester {
  elementsFromPoint?(x: number, y: number): Element[];
}

/** The images under Jiffy's players, by the element that covers each. */
export type Covers = ReadonlyMap<Element, HTMLImageElement>;

/** Tag check rather than `instanceof`: an <img> from another realm is still an <img>. */
const isImage = (el: Element): el is HTMLImageElement => el.tagName === "IMG";

/**
 * An image with a zero-size box isn't what the user aimed at — a 0×0 tracking
 * pixel, a lazy-loading placeholder that hasn't been given a size yet. Hit stacks
 * can contain them, and enhancing one produces an overlay nobody can see.
 */
function isVisible(el: Element): boolean {
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

/**
 * First visible <img> in a hit-test stack (topmost first), or the image of a
 * player that is above it, descending into the open shadow root of any host along
 * the way.
 *
 * `seen` guards the descent: a shadow root's own hit stack includes the host and
 * its ancestors, so without it a host would keep re-entering itself.
 */
export function findImageInStack(
  stack: readonly Element[],
  x: number,
  y: number,
  covers: Covers = new Map(),
  seen: Set<Element> = new Set(),
): HTMLImageElement | null {
  for (const el of stack) {
    if (seen.has(el)) continue;
    seen.add(el);
    const covered = covers.get(el);
    if (covered) return covered;
    if (isImage(el)) {
      if (isVisible(el)) return el;
      continue;
    }
    // Optional call: jsdom's ShadowRoot has no elementsFromPoint, and neither do
    // older engines, so a missing one simply means "can't look inside this host".
    const inner = (el.shadowRoot as PointHitTester | null)?.elementsFromPoint?.(x, y);
    if (!inner) continue;
    const found = findImageInStack(inner, x, y, covers, seen);
    if (found) return found;
  }
  return null;
}

/**
 * Topmost visible <img> at a viewport point, or null if there is none (or if the
 * document can't hit-test — jsdom, and anything predating elementsFromPoint).
 */
export function findImageAtPoint(
  x: number,
  y: number,
  root: PointHitTester = document,
  covers?: Covers,
): HTMLImageElement | null {
  const stack = root.elementsFromPoint?.(x, y);
  return stack ? findImageInStack(stack, x, y, covers) : null;
}

/** Something that looks like an animated image to the user, but isn't an <img>. */
export interface Unsupported {
  readonly kind: "video" | "background";
  readonly el: Element;
}

/**
 * Backgrounds outside these sizes, in CSS pixels on screen, are taken for icons
 * and for the decoration of a page or a section. The upper limit is absolute rather
 * than a share of the window because a picture may well fill a small embed.
 */
const MIN_PICTURE_PX = 64;
const MAX_PICTURE_PX = 1000;

/** Formats that have no animation, by the file's extension or a data: URL's type. */
const STILL_FILE = /\.(?:jpe?g|svgz?|bmp|ico)$/i;
const STILL_DATA = /^data:image\/(?:jpe?g|svg|bmp|x-icon|vnd\.microsoft\.icon)/i;

function isStill(url: string): boolean {
  return url.startsWith("data:") ? STILL_DATA.test(url) : STILL_FILE.test(url.split(/[?#]/, 1)[0]!);
}

/**
 * Whether a video stands in for a GIF: it repeats or starts by itself, and has no
 * sound. Any other is plainly a video, and needs no explaining. `defaultMuted` is
 * the attribute; scripts often set just the property.
 */
function playsLikeGif(video: HTMLVideoElement): boolean {
  return (video.loop || video.autoplay) && (video.muted || video.defaultMuted);
}

/**
 * Whether `el` shows a picture as its background, rather than being decorated with
 * one. A click on a decorated part of the page is most likely meant to cancel the
 * pick, so this is for when there is little doubt:
 *
 * - at least one layer is a file, and one that could be animated;
 * - the element is the size of a picture, and the point is within it. A dialog is
 *   also hit through its backdrop, and any element through text that runs out of it;
 * - it is shown once. Repeating is the initial value, so it only tells a pattern
 *   from a picture when the size isn't fitted to the element either.
 */
function showsPicture(el: Element, style: CSSStyleDeclaration, x: number, y: number): boolean {
  // Browsers always write these with double quotes. Cut apart rather than matched, as
  // a data: URL can be megabytes long.
  const [, ...layers] = style.backgroundImage.split('url("');
  if (layers.every((layer) => isStill(layer.slice(0, layer.indexOf('")'))))) return false;

  const { left, top, width, height } = el.getBoundingClientRect();
  if (Math.min(width, height) < MIN_PICTURE_PX) return false;
  if (Math.max(width, height) > MAX_PICTURE_PX) return false;
  if (x < left || y < top || x > left + width || y > top + height) return false;

  const size = style.backgroundSize;
  // An icon in the corner of something bigger.
  if (/^[\d.]+px/.test(size) && parseFloat(size) < MIN_PICTURE_PX) return false;
  return style.backgroundRepeat.includes("no-repeat") || /cover|contain|100%/.test(size);
}

/** Whether nothing behind `el` shows through it, going by its background colour. */
function isOpaque({ backgroundColor: colour, opacity }: CSSStyleDeclaration): boolean {
  if (opacity !== "" && Number(opacity) < 1) return false;
  // Only a colour with an alpha below 1 is written with a slash, or as rgba().
  return colour !== "" && colour !== "transparent" && !/^rgba|\//.test(colour);
}

/**
 * Every element at the point, topmost first, with what is in open shadow roots in
 * its place. A shadow root's own hit stack also has what is around and slotted into
 * its host, in the right order, so the host comes after its content, where that
 * stack has it.
 */
function* paintOrder(
  stack: readonly Element[],
  x: number,
  y: number,
  seen: Set<Element> = new Set(),
  entered: Set<Element> = new Set(),
): Generator<Element> {
  for (const el of stack) {
    if (!entered.has(el)) {
      entered.add(el);
      const inner = (el.shadowRoot as PointHitTester | null)?.elementsFromPoint?.(x, y);
      if (inner) yield* paintOrder(inner, x, y, seen, entered);
    }
    if (seen.has(el)) continue;
    seen.add(el);
    yield el;
  }
}

/**
 * The topmost video or background picture at a viewport point that could pass for an
 * animated image, or null. For a pick that found no image, to say why.
 *
 * As with images, what hit testing skips (`visibility: hidden`, `pointer-events:
 * none`) isn't found, and nor is a zero-size box. Unlike for images, nor is what is
 * faded out completely, or is behind something opaque: an image that turns out to be
 * there can be played, but a message about something unseen only confuses.
 */
export function findUnsupportedAtPoint(
  x: number,
  y: number,
  root: PointHitTester = document,
): Unsupported | null {
  for (const el of paintOrder(root.elementsFromPoint?.(x, y) ?? [], x, y)) {
    // The page's own background is never what was aimed at. Nor does it hide
    // anything: it is painted behind even what has a negative z-index, which hit
    // testing puts behind <body>.
    if (el.localName === "html" || el.localName === "body") continue;
    // Optional call: jsdom has no checkVisibility.
    if (!isVisible(el) || !(el.checkVisibility?.({ opacityProperty: true }) ?? true)) continue;
    if (el.localName === "video") {
      // One with sound or controls of its own hides what is behind it as well, such
      // as its poster.
      return playsLikeGif(el as HTMLVideoElement) ? { kind: "video", el } : null;
    }
    const style = getComputedStyle(el);
    if (showsPicture(el, style, x, y)) return { kind: "background", el };
    if (isOpaque(style)) return null;
  }
  return null;
}
