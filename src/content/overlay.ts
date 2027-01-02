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
import { ancestorClips } from "./ancestorClip";
import { createHost } from "./host";
import type { HostPlace } from "./host";
import { hostBlendMode, mirrorStyle, shownOpacity } from "./imageStyle";
import { FAR, intersect, rectangle, toClipPath } from "./polygon";
import { isFullscreen } from "./topLayer";
import { trackImageBox } from "./trackBox";
import {
  apply,
  boxWithin,
  IDENTITY,
  invert,
  isIdentity,
  overlayBox,
  parseLinear,
} from "./transformBox";
import type { OverlayBox } from "./transformBox";

export interface Overlay {
  canvas: HTMLCanvasElement;
  /** The element in the page that holds the canvas, and covers the image. */
  host: HTMLElement;
  /** Tear down listeners and remove the canvas. */
  destroy(): void;
}

// Sit above page content but leave headroom for the controls host.
const OVERLAY_Z_INDEX = "2147483646";

/**
 * Whether the browser measures a clip path from the whole device pixel nearest to its
 * element's corner. Firefox does, and Chromium from the corner itself. A difference of
 * part of a pixel shows, as a faint line along an image that just fills its box. No
 * script can see where a clip path ends up, so Firefox is told by a property of its own.
 */
const snapsClipOrigin = (): boolean =>
  typeof CSS !== "undefined" && CSS.supports("-moz-orient", "inline");

/** `x` at the nearest whole device pixel. */
function toDevicePixel(x: number): number {
  const ratio = window.devicePixelRatio || 1;
  return Math.round(x * ratio) / ratio;
}

/** A frame the source is still producing. */
interface FrameRequest {
  index: number;
  /** Whether the animation was playing when the frame was asked for. */
  playing: boolean;
  /** Something newer has been shown since, or is about to be: see `isWorthPainting`. */
  overtaken: boolean;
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

  // Base styling; the size, and everything the page's CSS gives the img, is set
  // per-reposition. The canvas is a replaced element whose intrinsic size is its
  // buffer, so it reproduces the page's fit and crop intent natively.
  Object.assign(canvas.style, {
    display: "block",
    margin: "0",
    boxSizing: "border-box",
  });
  const syncStyle = mirrorStyle(img, canvas);

  // The canvas covers the img entirely; hide the original so transparent canvas
  // regions show the page background rather than the underlying image.
  //
  // `visibility`, not `opacity`. Both hide without disturbing layout, but pages
  // animate an image's opacity constantly — lazy-loaders fade one in from 0 on
  // `load`, hover rules dim one — and whichever of us wrote last would win:
  // overwriting the page's value here, or having ours overwritten there and the
  // original animation showing through the canvas. Leaving `opacity` alone means
  // the page keeps it, and `reposition` can mirror whatever it currently is onto
  // the canvas (see ./imageStyle). An <img> whose inline `visibility` a page
  // rewrites mid-playback is the same class of edge case, on a property almost
  // nothing scripts.
  //
  // !important: a page rule carrying its own `visibility … !important` would
  // outrank a plain inline value, and an inline declaration is the strongest an
  // author-origin sheet can be answered with.
  const savedVisibility = img.style.getPropertyValue("visibility");
  const savedVisibilityPriority = img.style.getPropertyPriority("visibility");
  img.style.setProperty("visibility", "hidden", "important");

  // An image that is fullscreen by itself has a backdrop, black unless the page
  // says otherwise, and that inherits the `visibility` above: without it, the page
  // would show all around the image. Any rule at all comes before inheritance, and
  // one as weak as this, ahead of the page's own, gives way to whatever the page has
  // for the backdrop. It goes in the image's own tree, as a stylesheet doesn't reach
  // into another.
  const backdrop = document.createElement("style");
  backdrop.textContent = ":where(img:fullscreen)::backdrop { visibility: visible; }";
  const keepBackdrop = (): void => {
    if (!isFullscreen(img)) {
      backdrop.remove();
      return;
    }
    const tree = img.getRootNode();
    const parent = tree instanceof ShadowRoot ? tree : (document.head ?? document.documentElement);
    if (backdrop.parentNode !== parent) parent.prepend(backdrop);
  };

  mounted.shadow.appendChild(canvas);

  const ctx = canvas.getContext("2d");

  /**
   * How much of `box`, placed inside `container`, can show without giving the
   * container more to scroll than the page put in it. An image in a scrolling
   * pane within a dialog has a box that runs on past the dialog's edge. The pane
   * keeps that from the dialog; the host's clip path only keeps it from being seen.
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

  /**
   * The host's `clip-path`: the part of it that shows, `shown` in size, and through
   * the elements around the img. `onPage` is where the host is on the page.
   *
   * A clip path is drawn with its element's own transform, so what the page cuts off
   * has to be turned back by that first. What paints around the picture, such as its
   * shadow, is only cut where something cuts it. The page's own `clip-path` for the
   * img is no part of this: the canvas has that one (see ./imageStyle).
   */
  const clipPath = (
    onPage: OverlayBox,
    box: OverlayBox,
    shown: { width: number; height: number },
    place: HostPlace,
  ): string => {
    let visible = rectangle({
      top: -FAR,
      right: shown.width < box.width ? shown.width : FAR,
      bottom: shown.height < box.height ? shown.height : FAR,
      left: -FAR,
    });
    const matrix = parseLinear(onPage.transform) ?? IDENTITY;
    const undo = invert(matrix);
    // With no way back, the picture is flat, and there is nothing of it to see.
    if (!undo) return "none";
    let left = onPage.left - window.scrollX;
    let top = onPage.top - window.scrollY;
    if (isIdentity(matrix) && snapsClipOrigin()) {
      left = toDevicePixel(left);
      top = toDevicePixel(top);
    }
    for (const shape of ancestorClips(img, place)) {
      const own = shape.map(({ x, y }) => apply(undo, x - left, y - top));
      visible = intersect(visible, own);
    }
    return toClipPath(visible, shown.width, shown.height);
  };

  /**
   * Lay the host over the img's current border-box, and mirror whatever CSS
   * transform the page has on it (see ./transformBox).
   *
   * The transform chain is re-read every time rather than cached at mount: a
   * page is free to rotate or scale the image while the player is up.
   */
  const reposition = (): void => {
    keepBackdrop();
    const place = mounted.settle();
    const { top, within } = place;
    const onPage = overlayBox(img, top);
    const box = (within && boxWithin(onPage, within as HTMLElement)) ?? onPage;
    const shown = within ? fitWithin(box, within) : box;
    mounted.host.style.width = `${shown.width}px`;
    mounted.host.style.height = `${shown.height}px`;
    mounted.host.style.clipPath = clipPath(onPage, box, shown, place);
    canvas.style.width = `${box.width}px`;
    canvas.style.height = `${box.height}px`;
    mounted.host.style.transform = box.transform;
    mounted.place(box.left, box.top);
    syncStyle();
    canvas.style.opacity = `${shownOpacity(img, place)}`;
    mounted.host.style.mixBlendMode = hostBlendMode(img, top);
  };

  // At most one frame is being produced at a time, and of the frames asked for
  // meanwhile only the newest is remembered. The source works through everything
  // it is asked for, so when frames take longer to make than to show, asking for
  // each of them would build up a backlog that grows for as long as the animation
  // plays. This way a slow animation shows fewer frames, each close to where the
  // clock is, and settles soon after a pause.
  let running: FrameRequest | null = null;
  /** The newest frame asked for. */
  let wanted = -1;
  /** The frame on the canvas; -1 before the first. */
  let shown = -1;
  let destroyed = false;
  // Whether any of the img's box is in the viewport. A player scrolled out of
  // view still advances — its clock keeps running, so the position stays right —
  // but fetching and blitting frames nobody can see is wasted work, and on a
  // long page with several players it adds up. Assumed visible until the
  // observer's first report, and always where there is no IntersectionObserver.
  let onScreen = true;

  const blit = (image: ImageBitmap | OffscreenCanvas): void => {
    if (!ctx || destroyed) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(image, 0, 0);
  };

  /**
   * Whether a frame that has just arrived should go on the canvas, now that
   * another may be wanted instead.
   *
   * While the animation plays it has to: when frames take longer to make than to
   * show, every one of them is late, and dropping them would leave the picture
   * standing still. The same goes for frames asked for by dragging the scrubber.
   * But nothing may go back in time by replacing a newer frame, and the picture
   * shouldn't move on to yet another wrong frame once it has been paused.
   */
  const isWorthPainting = (request: FrameRequest): boolean => {
    if (request.index === wanted) return true;
    if (request.overtaken) return false;
    return engine.state.playing || !(request.playing || shown === wanted);
  };

  /**
   * Ask for the frame at `index` and blit it (clear first so transparency shows
   * through). While another frame is being produced, only a resident one may be
   * asked for. Asked for as a drawable rather than a bitmap, so a frame played
   * forwards is drawn straight from the source's work canvas: one copy, no
   * allocation.
   */
  const request = (index: number): void => {
    const asked: FrameRequest = { index, playing: engine.state.playing, overtaken: false };
    const painted = source.withImage(index, (image) => {
      if (!isWorthPainting(asked)) return;
      blit(image);
      shown = index;
    });
    // A resident frame has already painted. One that's recomposited on demand
    // paints when it arrives; teardown, cancellation and a failed decode reject
    // instead, and there's nothing to paint then, but the frame after it still
    // has to be asked for. Duck-typed rather than `instanceof Promise`: the
    // source may build its promise in another realm (Firefox's page/sandbox
    // split).
    if (typeof (painted as Partial<PromiseLike<void>> | undefined)?.then === "function") {
      running = asked;
      const finish = (): void => {
        running = null;
        // Off screen there is nobody to draw for; coming back draws again. A
        // frame that failed isn't retried until something asks for it again.
        if (destroyed || !onScreen || wanted === index || wanted === shown) return;
        request(wanted);
      };
      (painted as Promise<void>).then(finish, finish);
    }
  };

  /** Show the frame at `index`: at once if the source has it, or as soon as it can be made. */
  const draw = (index: number): void => {
    if (!ctx || destroyed) return;
    wanted = index;
    if (running) {
      // Either it's the one being produced, or its turn comes after that.
      if (running.index === index || !source.isResident(index)) return;
      running.overtaken = true;
    }
    request(index);
  };

  // Place the canvas now, and keep it on the img's box through scroll, viewport
  // resize and any change to the box itself.
  const untrack = trackImageBox(img, reposition);

  // Initial paint.
  draw(engine.state.index);

  // Keep track of whether the img can be seen.
  const visibility =
    typeof IntersectionObserver === "function"
      ? new IntersectionObserver((entries) => {
          const entry = entries[entries.length - 1];
          if (!entry) return;
          const wasOnScreen = onScreen;
          onScreen = entry.isIntersecting;
          // Coming back into view: the canvas still shows whatever frame was up
          // when it left, so bring it to the one the engine is on now. A frame
          // still being made since before then is from where the animation was.
          if (onScreen && !wasOnScreen) {
            if (running) running.overtaken = true;
            draw(engine.state.index);
          }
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
    host: mounted.host,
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
      backdrop.remove();
      unsubscribe();
      visibility?.disconnect();
      untrack();
      mounted.remove();
    },
  };
}
