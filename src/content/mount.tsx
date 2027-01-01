// Shadow root + Preact render of the controls UI.
//
// Mounts a host near the <img> with a shadow root (clean two-way CSS + event
// boundary; see ./host), installs the stylesheet, and renders <Controls> bound
// to the engine. Preact attaches real DOM listeners inside the shadow tree (no
// synthetic event system), so events work across the boundary.
import { render } from "preact";

import type { Engine, ImageFormat } from "../engine/types";
import { Controls } from "../ui/Controls";
import type { FrameActions } from "../ui/Controls";
import type { FrameExport } from "./exportFrame";
import { createHost } from "./host";
import { showToast } from "./toast";
import { isFullscreen } from "./topLayer";
import { trackImageBox } from "./trackBox";

import controlsCss from "../ui/controls.css";

// Above the overlay canvas so the bar is clickable over the frame.
const HOST_Z_INDEX = "2147483647";
// Keep at least this much of the bar on screen when clamping a drag, so it can
// never be lost entirely off the viewport edge.
const MIN_VISIBLE_PX = 24;
// How long a "Frame copied" / "Frame saved" confirmation stays up.
const EXPORT_TOAST_MS = 2000;

/**
 * The size of the layout viewport, which is what `position: absolute` in page
 * coordinates is clamped against. Not `innerWidth`/`innerHeight`: a mobile
 * browser widens those to take in content that overflows the page — which a
 * bar pushed past the right edge is — so each drag would move the edge it is
 * clamped to further out, and the bar off the screen. The scrolling element's
 * client size is the viewport's in both standards and quirks mode; it is zero
 * only with no layout at all (jsdom), where `inner*` is all there is.
 */
function viewportSize(): { width: number; height: number } {
  const root = document.scrollingElement;
  return {
    width: root?.clientWidth || window.innerWidth,
    height: root?.clientHeight || window.innerHeight,
  };
}

/** The element with the focus, looked for inside the page's open shadow trees too. */
function focusedElement(): Element | null {
  let focused = document.activeElement;
  while (focused?.shadowRoot?.activeElement) focused = focused.shadowRoot.activeElement;
  return focused;
}

/**
 * Mount the controls in a shadow root anchored to `img`. Returns a teardown
 * function that unmounts Preact, detaches listeners, and removes the host.
 *
 * `frameExport` is what the menu's copy/save rows drive; the outcome is
 * reported here, next to the bar, because the export itself has no UI of its
 * own (a copy is invisible, and a download may or may not raise browser chrome).
 * `format` names the container for the readout's tooltip. `isUserEvent` is for
 * unit tests, whose clicks are all scripted (see ControlsProps).
 */
export function mountControls(
  img: HTMLImageElement,
  engine: Engine,
  onClose: () => void,
  frameExport?: FrameExport,
  format?: ImageFormat,
  isUserEvent?: (event: Event) => boolean,
): () => void {
  // Closed, like the overlay's. The bar holds no pixels itself, but its menu
  // exports them, and a page that could reach in could step through the frames
  // and work the menu. The content script keeps its own reference to the root,
  // which is all Preact needs.
  const { host, shadow, place, settle, remove } = createHost({
    position: "absolute",
    zIndex: HOST_Z_INDEX,
    mode: "closed",
    css: controlsCss,
    anchor: img,
  });

  // User drag offset, in page pixels, relative to the default anchored spot.
  // Lives for the lifetime of this mount so the bar stays
  // where the user dropped it across scroll/resize re-anchoring (per-session).
  let userDx = 0;
  let userDy = 0;

  // Where reposition() last put the bar, in viewport coordinates. A drag reads
  // these back to undo its own over-drag (see beginDrag); the host's own
  // `style.left` can't stand in, because that is relative to whatever
  // containing block the host landed in, not to the viewport.
  let placedLeft = 0;
  let placedTop = 0;

  // Pin the bar to the bottom-left of the img box, in page coordinates, plus any
  // user drag offset so a moved bar tracks the image as the page scrolls. The
  // final position is clamped so at least MIN_VISIBLE_PX of the bar, and all of
  // its grip, stays within the viewport — a drag (or the image scrolling away)
  // can't strand it off-screen with no way back. The bar's own size comes from
  // offset* (the host is laid out by the time reposition first runs, after the
  // Preact render).
  const reposition = (): void => {
    settle(); // first, as it may move the bar into or out of a dialog
    // An image that is fullscreen by itself has no inside to put the bar in, and
    // Chrome makes everything outside it inert. Better no bar until the image is
    // back in the page than one that shows and doesn't answer.
    host.style.visibility = isFullscreen(img) ? "hidden" : "inherit";
    const rect = img.getBoundingClientRect();
    const w = host.offsetWidth;
    const h = host.offsetHeight;
    // Default anchor (viewport coords): bottom-left inside the image, + user drag.
    // `top` is the bar's top edge, so we subtract its height from the bottom anchor
    // instead of relying on a CSS translate (which clamping would have to undo).
    const vpLeft = rect.left + 8 + userDx;
    const vpTop = rect.top + rect.height - 8 - h + userDy;
    const { width: vw, height: vh } = viewportSize();
    // The grip — the bar's only drag handle — has to stay whole, not just
    // touched by the visible strip: a finger needs all of it. Where it sits in
    // the bar depends on the layout (a phone puts it on a second row), so it is
    // measured, as offsets from the bar's top-left. With no layout to measure
    // (jsdom) it has no size, and MIN_VISIBLE_PX alone decides.
    const bar = host.getBoundingClientRect();
    const box = shadow.querySelector(".grip")?.getBoundingClientRect();
    const grip =
      box && box.width > 0
        ? { top: box.top - bar.top, right: box.right - bar.left, bottom: box.bottom - bar.top }
        : { top: h, right: 0, bottom: 0 };
    const keepX = Math.max(Math.min(MIN_VISIBLE_PX, w), grip.right);
    const keepY = Math.min(MIN_VISIBLE_PX, h);
    // The grip sits at the bar's LEFT end, so the horizontal clamp keeps that
    // end reachable: the left edge is bounded to [0, vw - keepX], so a hard left
    // drag stops with the grip at the viewport edge and a right drag still
    // leaves the grip side on screen. Vertically, at least keepY of the bar and
    // the whole of the grip stay in view at either edge.
    const clampedLeft = Math.min(Math.max(vpLeft, 0), vw - keepX);
    const clampedTop = Math.min(
      Math.max(vpTop, keepY - h, -grip.top),
      vh - Math.max(keepY, grip.bottom),
    );
    placedLeft = clampedLeft;
    placedTop = clampedTop;
    place(clampedLeft + window.scrollX, clampedTop + window.scrollY);
  };

  // reposition() clamps the bar into the viewport; fold that clamp back into the
  // offset so pushing at an edge doesn't build up a debt that has to be paid
  // back before the bar visually responds again. Called after every move.
  const absorbClamp = (): void => {
    const rect = img.getBoundingClientRect();
    userDx = placedLeft - rect.left - 8;
    userDy = placedTop - (rect.top + rect.height - 8 - host.offsetHeight);
  };

  // Snap back to the default anchored position (double-click or Enter on the grip).
  const resetPosition = (): void => {
    userDx = 0;
    userDy = 0;
    reposition();
  };

  // Keyboard move, from the grip's arrow keys. Same offset the drag accumulates
  // into, so the two ways of moving the bar compose rather than fight.
  const nudge = (dx: number, dy: number): void => {
    userDx += dx;
    userDy += dy;
    reposition();
    absorbClamp();
  };

  // Begin dragging the bar from the grip handle. Tracks the pointer on `window`
  // (capturing it on the grip) so the drag survives the pointer leaving the bar,
  // accumulating into the persistent offset that reposition() applies.
  const beginDrag = (event: PointerEvent): void => {
    event.preventDefault();
    const grip = event.currentTarget as Element;
    grip.setPointerCapture?.(event.pointerId);
    const startX = event.clientX;
    const startY = event.clientY;
    const baseDx = userDx;
    const baseDy = userDy;

    const onMove = (e: PointerEvent): void => {
      userDx = baseDx + (e.clientX - startX);
      userDy = baseDy + (e.clientY - startY);
      reposition();
      absorbClamp();
    };
    const onUp = (): void => {
      // The capture is auto-released on pointerup, but release explicitly to
      // mirror the setPointerCapture in this handler and keep the pairing obvious.
      grip.releasePointerCapture?.(event.pointerId);
      grip.removeEventListener("pointermove", onMove as EventListener);
      grip.removeEventListener("pointerup", onUp);
      grip.removeEventListener("pointercancel", onUp);
    };
    grip.addEventListener("pointermove", onMove as EventListener);
    grip.addEventListener("pointerup", onUp);
    grip.addEventListener("pointercancel", onUp);
  };

  // Report an export's outcome just above the bar. The bar is where the user
  // asked for it and may have been dragged anywhere by now, so its own box —
  // not the image's — is the honest anchor.
  const notify = (text: string): void => {
    const rect = host.getBoundingClientRect();
    showToast(rect.left, rect.top, undefined, img).set(text, EXPORT_TOAST_MS);
  };

  const report = (work: Promise<void>, done: string, failed: string): void => {
    work.then(
      () => notify(done),
      (err: unknown) => {
        // Blocked clipboard access, a page that forbids downloads, a frame that
        // couldn't be recomposited: the user gets the plain outcome, the
        // console gets the reason.
        console.debug("[jiffy] frame export failed", err);
        notify(failed);
      },
    );
  };

  // Kept as plain calls (not `await`ed here) so the clipboard write starts
  // inside the click that asked for it — see ./exportFrame.
  const frameActions: FrameActions | undefined = frameExport && {
    copy: (index) => report(frameExport.copy(index), "Frame copied", "Couldn't copy this frame"),
    save: (index) => report(frameExport.save(index), "Frame saved", "Couldn't save this frame"),
  };

  // Where focus was when the bar appeared, for putting it back when the bar goes
  // away (see releaseFocus).
  const focusedBefore = focusedElement();

  /**
   * Hand focus back before the host is removed. Losing it to <body> strands a
   * keyboard user with no idea where they are in the page, and the bar can be
   * closed from inside itself (✕, or Escape on the toast) or from outside
   * (reconcile), so this has to be conditional on actually holding the focus.
   */
  const releaseFocus = (): void => {
    // Focus inside a shadow tree, open or closed, is reported outside it as the
    // host that contains it. The bar's own host may be in one of the page's.
    if ((host.getRootNode() as Document | ShadowRoot).activeElement !== host) return;
    if (
      focusedBefore instanceof HTMLElement &&
      focusedBefore.isConnected &&
      focusedBefore !== document.body
    ) {
      focusedBefore.focus();
      // It can't take the focus if a modal dialog has opened over it since.
      if (focusedElement() === focusedBefore) return;
    }
    // Nothing to go back to — a pick usually starts from a click on the page
    // with nothing focused. Park on the image the bar was about. An <img> takes
    // no focus of its own, so lend it a tabindex and take it back the moment it
    // gives the focus up, leaving the page's own markup as we found it.
    if (!img.hasAttribute("tabindex")) {
      img.setAttribute("tabindex", "-1");
      img.addEventListener("blur", () => img.removeAttribute("tabindex"), { once: true });
    }
    img.focus();
  };

  // Render into a dedicated mount point so Preact's diffing never touches the
  // sibling <style> node.
  const mountPoint = document.createElement("div");
  shadow.appendChild(mountPoint);
  render(
    <Controls
      engine={engine}
      onDragStart={beginDrag}
      onResetPosition={resetPosition}
      onNudge={nudge}
      onClose={onClose}
      frameActions={frameActions}
      isUserEvent={isUserEvent}
      format={format}
    />,
    mountPoint,
  );

  // Anchor the bar now — the host is laid out, so reposition can measure it —
  // and keep it on the img's box as the page scrolls, resizes, or reflows.
  const untrack = trackImageBox(img, reposition);

  return () => {
    // Before the unmount, while the focused control is still there to be asked about.
    releaseFocus();
    render(null, mountPoint);
    untrack();
    remove();
  };
}
