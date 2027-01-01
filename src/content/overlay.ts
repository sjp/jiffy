// Canvas-over-img overlay: positioning + scroll/resize sync + blit.
//
// We deliberately do NOT swap the <img> for a <canvas> — swapping breaks
// selectors, intrinsic sizing and object-fit. Instead the <img> stays
// in place (preserving layout + styling) and an absolutely-positioned canvas is
// laid exactly over its box, covering it, and we drive that canvas from the
// engine's current frame.
//
// That canvas lives in a *closed* shadow root (see ./host). Left in the page's
// own DOM it would be a `document.querySelector("canvas")` away from any script
// on the page, and `getImageData()` on it reads back every frame Jiffy draws —
// including images fetched through the extension's host permissions, which the
// same-origin policy would never have let the page read for itself.
import type { FrameSource } from "../engine/frameSource";
import type { Engine } from "../engine/types";
import { createHost } from "./host";
import { trackImageBox } from "./trackBox";
import { boxWithin, overlayBox, parentElementOrHost } from "./transformBox";
import type { OverlayBox } from "./transformBox";

export interface Overlay {
  canvas: HTMLCanvasElement;
  /** Tear down listeners and remove the canvas. */
  destroy(): void;
}

// Sit above page content but leave headroom for the controls host.
const OVERLAY_Z_INDEX = "2147483646";

// Far enough out that no shadow or outline reaches it.
const CLIP_NOTHING = "-9999px";

// Signatures of the transparency backdrop browsers paint on a transparent image
// in a top-level image document, so we can preserve it (see getEffectiveBgColor):
//   Firefox — a chrome:// noise PNG over a grey base (background: hsl(0,0%,90%) url(...))
//   Chrome  — the bare grey base colour (background-color: hsl(0,0%,90%))
// IMAGEDOC_BACKDROP is hsl(0,0%,90%) as getComputedStyle normalises it.
const IMAGEDOC_NOISE = "imagedoc-lightnoise";
const IMAGEDOC_BACKDROP = "rgb(230, 230, 230)";

/**
 * Walk up the DOM from `el` and return the first non-transparent background
 * colour found. The canvas is mounted at the top of the document, so its
 * transparent pixels reveal the page background rather than the img's container
 * background; applying the effective colour as the canvas's CSS
 * background-color corrects this.
 *
 * `top` is the top-layer element `el` is in, if any. The canvas is then mounted in
 * there, over whatever is behind the image, and the page's own background isn't:
 * a lightbox without one of its own shows its backdrop.
 */
function getEffectiveBgColor(el: Element, top: Element | null): string {
  let node: Element | null = el;
  while (node) {
    const style = getComputedStyle(node);
    // A directly-opened transparent image renders as a top-level image document
    // whose UA sheet paints a light backdrop on the <img> itself (see the
    // IMAGEDOC_* constants for the Firefox/Chrome signatures). We hide that <img>,
    // so without preserving it the backdrop is lost and transparent frames fall
    // through to the bare page. Firefox's noise PNG can't be loaded from a content
    // script, but the shared flat grey base is a faithful stand-in — adopt that
    // rather than bailing below on Firefox's background-image.
    if (
      node === el &&
      (style.backgroundImage.includes(IMAGEDOC_NOISE) ||
        style.backgroundColor === IMAGEDOC_BACKDROP)
    ) {
      return style.backgroundColor;
    }
    // Any ancestor with a background-image (gradient, texture; body/html included)
    // can't be flattened to a single colour. Bail to '' so the canvas stays
    // transparent and the real background shows through, rather than compositing
    // the GIF over a wrong opaque colour found further up the tree.
    if (style.backgroundImage !== "none") return "";
    const color = style.backgroundColor;
    if (color !== "rgba(0, 0, 0, 0)" && color !== "transparent") return color;
    if (node === top) return "";
    node = top ? parentElementOrHost(node) : node.parentElement;
  }
  return "";
}

/**
 * Position a canvas exactly over `img` and blit the engine's current frame,
 * keeping the canvas synced on scroll/resize. The canvas drawing buffer is set
 * to the GIF's native resolution.
 *
 * Frames come from `source` by index rather than being held here: most of them
 * aren't resident, so asking for one can be asynchronous (see engine/frameSource).
 */
export function createOverlay(img: HTMLImageElement, engine: Engine, source: FrameSource): Overlay {
  const mounted = createHost({
    position: "absolute",
    zIndex: OVERLAY_Z_INDEX,
    mode: "closed", // decoded pixels stay out of the page's reach
    pointerEvents: "none", // don't intercept page interaction
    anchor: img,
    // Inside a dialog, scroll and fade with the image, unless the dialog has a
    // transform that the canvas can't be placed under (see boxWithin).
    drawInside: (container) =>
      boxWithin(overlayBox(img, container), container as HTMLElement) !== null,
  });
  // Any transform we mirror onto the host is measured from the untransformed
  // box's top-left corner (see ./transformBox), so that is the origin it has to
  // turn about — not the centre the CSS default would use.
  mounted.host.style.transformOrigin = "0 0";
  // The canvas may run on past a host that is trimmed (see `fitWithin`), and that
  // mustn't give a dialog more to scroll. Containment makes it count for no more
  // than a shadow does, without clipping the image's own shadow and outline away.
  mounted.host.style.contain = "layout";

  const canvas = document.createElement("canvas");

  // Drawing buffer = GIF native pixel size (device pixels). The source composites
  // at the image's native resolution, so its dimensions are the buffer's.
  canvas.width = source.width || img.naturalWidth;
  canvas.height = source.height || img.naturalHeight;

  // Base styling; the size is set per-reposition. Copying the img's
  // object-fit/position lets the canvas — a replaced element whose intrinsic size
  // is its buffer — reproduce the page's fit/crop intent natively.
  const computed = getComputedStyle(img);
  Object.assign(canvas.style, {
    display: "block",
    margin: "0",
    padding: "0",
    border: "0",
    boxSizing: "border-box",
    objectPosition: computed.objectPosition,
    // The page's own rounding and clipping — a circular avatar, an image cut to
    // a shape — apply to the img, not to a canvas sitting on top of it. Copying
    // them keeps the playback the same shape as the picture it replaces; both
    // resolve percentages against the element's own box, which is the img's.
    borderRadius: computed.borderRadius,
    clipPath: computed.clipPath,
  });

  // The canvas covers the img entirely; hide the original so transparent canvas
  // regions show the page background rather than the underlying image.
  //
  // `visibility`, not `opacity`. Both hide without disturbing layout, but pages
  // animate an image's opacity constantly — lazy-loaders fade one in from 0 on
  // `load`, hover rules dim one — and whichever of us wrote last would win:
  // overwriting the page's value here, or having ours overwritten there and the
  // original animation showing through the canvas. Leaving `opacity` alone means
  // the page keeps it, and `reposition` can mirror whatever it currently is onto
  // the canvas (see `syncOpacity`). An <img> whose inline `visibility` a page
  // rewrites mid-playback is the same class of edge case, on a property almost
  // nothing scripts.
  //
  // !important: a page rule carrying its own `visibility … !important` would
  // outrank a plain inline value, and an inline declaration is the strongest an
  // author-origin sheet can be answered with.
  const savedVisibility = img.style.getPropertyValue("visibility");
  const savedVisibilityPriority = img.style.getPropertyPriority("visibility");
  img.style.setProperty("visibility", "hidden", "important");

  mounted.shadow.appendChild(canvas);

  const ctx = canvas.getContext("2d");

  /**
   * Take the img's current opacity and fit onto the canvas.
   *
   * Read live rather than snapshotted at mount. The opacity is the one thing
   * about the image that routinely changes underneath a player: a lazy-loader
   * that fades its image in after `load` would otherwise leave the canvas stuck
   * at the `opacity: 0` the pick caught it at, and a hover rule that dims the
   * image would leave the canvas at full strength. The img's own opacity is
   * untouched by us (see the visibility hide above), so this is the page's own
   * current value. The fit changes when the image itself goes fullscreen, where
   * the browser letterboxes it instead of stretching it.
   */
  const syncStyle = (): void => {
    const { opacity, objectFit } = getComputedStyle(img);
    canvas.style.opacity = opacity;
    canvas.style.objectFit = objectFit;
  };

  /**
   * How much of `box`, placed inside `container`, can show without giving the
   * container more to scroll than the page put in it. An image in a scrolling
   * pane within a dialog has a box that runs on past the dialog's edge; the pane
   * cuts the image off there, but nothing does the canvas.
   */
  const fitWithin = (box: OverlayBox, container: Element): { width: number; height: number } => {
    const right = box.left + box.width;
    const bottom = box.top + box.height;
    if (
      box.transform !== "none" ||
      (right <= container.clientWidth && bottom <= container.clientHeight)
    ) {
      return box;
    }
    // Only the page's own content may count, so measure without the host.
    mounted.host.style.width = mounted.host.style.height = "0";
    return {
      width: Math.max(0, Math.min(box.width, container.scrollWidth - box.left)),
      height: Math.max(0, Math.min(box.height, container.scrollHeight - box.top)),
    };
  };

  /** The top-layer element the background colour was worked out for. */
  let backgroundFor: Element | null | undefined;

  /**
   * Lay the host over the img's current border-box, and mirror whatever CSS
   * transform the page has on it (see ./transformBox).
   *
   * The transform chain is re-read every time rather than cached at mount: a
   * page is free to rotate or scale the image while the player is up.
   */
  const reposition = (): void => {
    const { top, within } = mounted.settle();
    const onPage = overlayBox(img, top);
    const box = (within && boxWithin(onPage, within as HTMLElement)) ?? onPage;
    const shown = within ? fitWithin(box, within) : box;
    mounted.host.style.width = `${shown.width}px`;
    mounted.host.style.height = `${shown.height}px`;
    // Cut the canvas off at the edges that were trimmed, and only there.
    const right = shown.width < box.width ? "0" : CLIP_NOTHING;
    const bottom = shown.height < box.height ? "0" : CLIP_NOTHING;
    mounted.host.style.clipPath =
      shown === box ? "none" : `inset(${CLIP_NOTHING} ${right} ${bottom} ${CLIP_NOTHING})`;
    canvas.style.width = `${box.width}px`;
    canvas.style.height = `${box.height}px`;
    mounted.host.style.transform = box.transform;
    mounted.place(box.left, box.top);
    syncStyle();
    if (backgroundFor !== top) {
      canvas.style.backgroundColor = getEffectiveBgColor(img, top);
      backgroundFor = top;
    }
  };

  // Bumped on every draw request, so a bitmap that arrives after a newer frame
  // was asked for is dropped instead of painting a stale frame over it.
  let drawSeq = 0;
  let destroyed = false;

  const blit = (image: ImageBitmap | OffscreenCanvas): void => {
    if (!ctx || destroyed) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(image, 0, 0);
  };

  /**
   * Blit the frame at `index` (clear first so transparency shows through).
   * Asked for as a drawable rather than a bitmap, so a frame played forwards is
   * drawn straight from the source's work canvas: one copy, no allocation.
   */
  const draw = (index: number): void => {
    if (!ctx || destroyed) return;
    const seq = ++drawSeq;
    const painted = source.withImage(index, (image) => {
      if (seq === drawSeq) blit(image);
    });
    // A resident frame has already painted. One that's recomposited on demand
    // paints when it arrives; teardown and cancellation reject instead, and
    // there's nothing to paint either way, so swallow it. Duck-typed rather
    // than `instanceof Promise`: the source may build its promise in another
    // realm (Firefox's page/sandbox split).
    if (typeof (painted as Partial<PromiseLike<void>> | undefined)?.then === "function") {
      (painted as Promise<void>).then(undefined, () => {});
    }
  };

  // Place the canvas now, and keep it on the img's box through scroll, viewport
  // resize and any change to the box itself.
  const untrack = trackImageBox(img, reposition);

  // Initial paint.
  draw(engine.state.index);

  // Whether any of the img's box is in the viewport. A player scrolled out of
  // view still advances — its clock keeps running, so the position stays right —
  // but fetching and blitting frames nobody can see is wasted work, and on a
  // long page with several players it adds up. Assumed visible until the
  // observer's first report, and always where there is no IntersectionObserver.
  let onScreen = true;
  const visibility =
    typeof IntersectionObserver === "function"
      ? new IntersectionObserver((entries) => {
          const entry = entries[entries.length - 1];
          if (!entry) return;
          const wasOnScreen = onScreen;
          onScreen = entry.isIntersecting;
          // Coming back into view: the canvas still shows whatever frame was up
          // when it left, so bring it to the one the engine is on now.
          if (onScreen && !wasOnScreen) draw(engine.state.index);
        })
      : null;
  // Observed on the img, not the canvas: the canvas mirrors the img's box, and
  // the img is what the page lays out, scrolls and clips.
  visibility?.observe(img);

  // Redraw whenever the engine advances/seeks, while it can be seen.
  const unsubscribe = engine.subscribe((s) => {
    if (onScreen) draw(s.index);
  });

  return {
    canvas,
    destroy() {
      destroyed = true; // an in-flight frame must not paint onto a dead canvas
      // Restore the inline visibility we hid the img with on mount — value and
      // priority both, since we may have introduced the !important. Accepted
      // edge case: if the page mutated the img's inline visibility while the
      // player was active, this clobbers that newer value with the one from
      // mount.
      if (savedVisibility)
        img.style.setProperty("visibility", savedVisibility, savedVisibilityPriority);
      else img.style.removeProperty("visibility");
      unsubscribe();
      visibility?.disconnect();
      untrack();
      mounted.remove();
    },
  };
}
