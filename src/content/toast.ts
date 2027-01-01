// Transient status toast for the pick flow.
//
// Picking is a one-shot action with a slow middle (fetch + decode of a large GIF
// can take a moment) and several silent dead-ends (a static PNG that sniffs as
// not-animated, a network error). Without feedback the user clicks, nothing
// happens, and it looks broken. This shows a small message anchored at the click
// point: "Loading…" while the pipeline runs (cleared when the overlay mounts) and
// a short auto-dismissing message for the not-animated / error outcomes.
//
// Built like the rest of Jiffy's chrome (see ./host): a host element positioned
// in the page and a shadow root for a clean style/event boundary. Position is
// `fixed` to the viewport (click coords are viewport-relative) and pointer-events
// are off so the toast never eats clicks.
import { createHost } from "./host";

const HOST_Z_INDEX = "2147483647";

// How far the toast keeps from the point it is about: to the side, above it, and
// below it, which is further because the cursor hangs down from the point.
const BESIDE_PX = 8;
const ABOVE_PX = 6;
const BELOW_PX = 22;
/** How far it keeps from the edges of the screen. */
const EDGE_PX = 4;

/**
 * How long the toast is up before its text goes to screen readers. They are told
 * of a live region's changes, not of what it holds when it appears, and browsers
 * pass on what happened in the page in batches, so a region filled at once can
 * look like one that came with its text. Long enough to be in a later batch, and
 * too short to be noticed.
 */
const ANNOUNCE_DELAY_MS = 200;

const TOAST_CSS = `
  .toast {
    display: flex;
    /* As wide as its text, up to the max-width it is given for the screen. */
    box-sizing: border-box;
    width: max-content;
    overflow-wrap: anywhere;
    align-items: center;
    gap: 8px;
    font: 13px/1.4 system-ui, -apple-system, sans-serif;
    background: rgba(20, 20, 20, 0.92);
    color: #fff;
    padding: 6px 10px;
    border-radius: 6px;
    box-shadow: 0 2px 8px rgba(0, 0, 0, 0.35);
  }
  /* Out of sight, but not display: none, which would hide it from screen readers
     too. Out of the flow, so it has no part in the toast's size. */
  .announcement {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }
  .cancel {
    /* The host has pointer-events: none so the toast never eats page clicks;
       re-enable them on the button alone so it stays clickable. */
    pointer-events: auto;
    cursor: pointer;
    flex: none;
    display: flex;
    align-items: center;
    justify-content: center;
    width: 16px;
    height: 16px;
    padding: 0;
    border: 0;
    border-radius: 3px;
    background: rgba(255, 255, 255, 0.15);
    color: inherit;
    font: inherit;
    line-height: 1;
  }
  .cancel:hover {
    background: rgba(255, 255, 255, 0.3);
  }
  /* Forced colours drop the background and the shadow, which would leave white
     text on the page itself. Repaint from the system palette, same as the bar. */
  @media (forced-colors: active) {
    .toast {
      background: Canvas;
      color: CanvasText;
      border: 1px solid CanvasText;
    }
    .cancel:hover {
      background: Highlight;
      color: HighlightText;
    }
  }
`;

/** A live toast: update its text (optionally auto-dismissing) or remove it. */
export interface Toast {
  /** Replace the message. With `autoDismissMs`, removes itself after that delay. */
  set(text: string, autoDismissMs?: number): void;
  /**
   * Take the ✕ away, for a toast that has reached an outcome: there is no
   * longer a pick to cancel, and a live-looking button that does nothing is
   * worse than no button. Idempotent, and a no-op on a toast that never had one.
   */
  hideCancel(): void;
  /** Remove the toast immediately (idempotent). */
  dismiss(): void;
}

/**
 * The part of the page on screen, in viewport coordinates. Pinching to zoom in
 * leaves the viewport that `position: fixed` goes by as it was, and shows only a
 * part of it.
 */
function visibleArea(): { left: number; top: number; width: number; height: number } {
  const view = window.visualViewport;
  // Missing in jsdom.
  if (!view) return { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
  return { left: view.offsetLeft, top: view.offsetTop, width: view.width, height: view.height };
}

/** `value` kept between the two; `min` wins where there isn't room for both. */
const clamp = (value: number, min: number, max: number): number =>
  Math.max(min, Math.min(value, max));

/**
 * Show a toast anchored at viewport coordinates `clientX`/`clientY`. When
 * `onCancel` is given, a ✕ button is shown (used for the cancellable "Loading…"
 * state); clicking it dismisses the toast and invokes the callback. `anchor` is the
 * image, or other element, the message is about: in a modal dialog, the toast has to
 * be inside it to be seen or clicked.
 */
export function showToast(
  clientX: number,
  clientY: number,
  onCancel?: () => void,
  anchor?: Element,
): Toast {
  const { shadow, place, remove } = createHost({
    position: "fixed",
    zIndex: HOST_Z_INDEX,
    mode: "open",
    css: TOAST_CSS,
    pointerEvents: "none",
    anchor,
  });

  // The toast is the ONLY report a pick or an export ever makes, so without a live
  // region "Loading…", "Not an animated image" and "Frame copied" are visible-only
  // and a screen-reader user gets silence. Polite, not assertive: none of these is
  // worth interrupting for.
  //
  // It is apart from the text people see because it has to be there, empty, before
  // it is given something to say (see ANNOUNCE_DELAY_MS), while the toast should
  // show its text, and be measured with it, from the start.
  const announcement = document.createElement("div");
  announcement.className = "announcement";
  announcement.setAttribute("role", "status");
  announcement.setAttribute("aria-live", "polite");
  announcement.setAttribute("aria-atomic", "true");
  shadow.appendChild(announcement);

  const box = document.createElement("div");
  box.className = "toast";
  shadow.appendChild(box);

  // The message lives in its own node so the cancel button (a sibling) survives
  // a set() — writing box.textContent directly would wipe the button. Hidden from
  // screen readers, which would otherwise find the same words twice.
  const label = document.createElement("span");
  label.setAttribute("aria-hidden", "true");
  box.appendChild(label);

  /**
   * Put the toast just above and to the right of the point, or wherever near it
   * there is room on screen. It is never put over the point if that can be helped:
   * the second click of a double-click would land on the ✕.
   */
  const position = (): void => {
    const view = visibleArea();
    box.style.maxWidth = `${view.width - 2 * EDGE_PX}px`;
    // A page with a transform on its <body> moves, and may scale, what `fixed` is
    // measured from, so see where that is first.
    place(0, 0);
    const origin = box.getBoundingClientRect();
    const scale = origin.width / box.offsetWidth || 1;
    const { width, height } = origin;

    const minLeft = view.left + EDGE_PX;
    const minTop = view.top + EDGE_PX;
    const maxLeft = view.left + view.width - EDGE_PX - width;
    const maxTop = view.top + view.height - EDGE_PX - height;
    let left = clamp(clientX + BESIDE_PX, minLeft, maxLeft);
    let top = clientY - ABOVE_PX - height;
    if (top < minTop) top = clientY + BELOW_PX;
    if (top > maxTop) {
      // No room above or below, as in a low frame: level with the point, then, and
      // on its other side if need be.
      top = clamp(clientY - height / 2, minTop, maxTop);
      const before = clientX - BESIDE_PX - width;
      if (left <= clientX && before >= minLeft) left = before;
    }
    place((left - origin.left) / scale, (top - origin.top) / scale);
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  let removed = false;

  // Only the latest text is announced: a "Loading…" already replaced by then is
  // old news.
  let announcing = false;
  const announce = (): void => {
    const text = label.textContent;
    // Writing the same text again could have it read out again.
    if (announcing && announcement.textContent !== text) announcement.textContent = text;
  };
  const announceTimer = setTimeout(() => {
    announcing = true;
    announce();
  }, ANNOUNCE_DELAY_MS);

  const dismiss = (): void => {
    if (removed) return;
    removed = true;
    if (timer != null) clearTimeout(timer);
    clearTimeout(announceTimer);
    remove();
  };

  const set = (text: string, autoDismissMs?: number): void => {
    if (removed) return;
    label.textContent = text;
    position(); // it depends on the size, and so on the text
    announce();
    if (timer != null) clearTimeout(timer);
    timer = autoDismissMs != null ? setTimeout(dismiss, autoDismissMs) : undefined;
  };

  let cancel: HTMLButtonElement | null = null;
  if (onCancel) {
    cancel = document.createElement("button");
    cancel.className = "cancel";
    cancel.type = "button";
    cancel.textContent = "✕";
    cancel.setAttribute("aria-label", "Cancel");
    cancel.addEventListener("click", (event) => {
      event.stopPropagation();
      dismiss();
      onCancel();
    });
    box.appendChild(cancel);
  }

  const hideCancel = (): void => {
    cancel?.remove();
    cancel = null;
  };

  return { set, hideCancel, dismiss };
}
