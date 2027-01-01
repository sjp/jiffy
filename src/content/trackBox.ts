// Keep something pinned to an <img>'s box.
//
// The overlay canvas and the controls bar are both laid out from the image's
// box in page coordinates, so both have to re-measure whenever that box moves
// under them: the page (or any nested scroller) scrolls, the viewport resizes,
// the image itself changes size, or a style change fades, moves or turns it
// without touching layout. That is one listener set with one teardown, wanted
// identically in two places — hence this helper rather than a copy in each.
import { parentElementOrHost } from "./transformBox";

// Capture phase so scrolling in a nested container — a lightbox, a feed pane —
// reaches us too: those events don't bubble to window. The same object is handed
// to removeEventListener so the listener is actually removed.
const SCROLL_OPTS: AddEventListenerOptions = { passive: true, capture: true };

// What is listened for on the image and everything around it.
//
// CSS transitions and animations that start or settle there. `transitionrun` catches
// one as it begins (a gallery spinning an image round, a carousel sliding to the
// next), to be followed on every frame until it is over; the end events catch the
// value it lands on. A cancelled transition stops at a new value too, so it counts as
// an end.
//
// `scroll` is for a pane inside a web component: the event stays in the shadow tree,
// out of reach of the listener on window.
//
// `toggle` is a dialog or popover around the image opening or closing, which takes
// it into or out of the top layer.
//
// `pointerenter` and `pointerleave` are an element starting and ceasing to match
// `:hover`, where a rule without a transition changes the image's look with no
// other sign. The image itself is hidden under a player, so the pointer only ever
// reaches what is around it: `.card:hover img` applies, `img:hover` doesn't.
const CHAIN_EVENTS = [
  "scroll",
  "transitionrun",
  "transitionend",
  "transitioncancel",
  "animationend",
  "toggle",
  "pointerenter",
  "pointerleave",
];
const CHAIN_EVENT_OPTS: AddEventListenerOptions = { passive: true, capture: true };

// The attributes a script writes to fade, move, turn or restyle an element: its
// inline style directly, or a class that pulls in rules that do.
const STYLE_ATTRIBUTES = ["style", "class"];

/** Whether a transition is under way on `node`, or about to be. */
function isInTransition(node: Element): boolean {
  // A transition is the kind of animation that names a property. Other animations
  // may never end, and would have us measure on every frame for as long.
  return (
    typeof node.getAnimations === "function" && // not in jsdom
    node
      .getAnimations()
      .some((animation) => "transitionProperty" in animation && animation.playState === "running")
  );
}

/**
 * Call `onChange` whenever `img`'s box may have moved, plus once immediately so
 * the caller doesn't need its own initial placement. Returns a teardown that
 * detaches everything.
 *
 * Bursts are coalesced into one call per animation frame: scroll fires far more
 * often than the screen repaints, and re-measuring per event thrashes layout.
 * A frame already queued when teardown runs is dropped rather than firing at a
 * caller that has finished with it.
 */
export function trackImageBox(img: Element, onChange: () => void): () => void {
  let scheduled = false;
  let stopped = false;
  /** Elements seen starting a transition, which move on every frame until it ends. */
  const inTransition = new Set<Element>();

  const schedule = (): void => {
    if (scheduled || stopped) return;
    scheduled = true;
    requestAnimationFrame(() => {
      scheduled = false;
      if (stopped) return;
      onChange();
      for (const node of inTransition) if (!isInTransition(node)) inTransition.delete(node);
      if (inTransition.size > 0) schedule();
    });
  };

  onChange();

  window.addEventListener("scroll", schedule, SCROLL_OPTS);
  window.addEventListener("resize", schedule, { passive: true });
  // Going fullscreen needn't resize the image, but what covers it has to move.
  window.addEventListener("fullscreenchange", schedule, SCROLL_OPTS);

  // The image also moves when something *around* it resizes and reflows the
  // content it sits in: a cookie banner collapsing, an accordion opening, a web
  // font landing, an ad slot filling in. None of that touches the img's own box
  // or fires scroll/resize, so observing the img alone leaves the canvas behind
  // until the next scroll. Observing every element the img is laid out inside —
  // up through shadow hosts to <html>, whose box grows and shrinks with the
  // document — catches the reflow at whichever ancestor absorbed it.
  //
  // The chain is walked once: an element being re-parented while a player is up
  // is rare, and re-observing per callback risks ResizeObserver's
  // fire-on-observe re-arming us in a loop.
  const chain: Element[] = [];
  for (let node: Element | null = img; node; node = parentElementOrHost(node)) chain.push(node);

  const resizeObserver = new ResizeObserver(schedule);
  for (const node of chain) resizeObserver.observe(node);

  // An opacity or transform change on the image or an ancestor fades, moves or
  // turns the image without changing any box size or scroll position, so none
  // of the above notices it: a lazy-loader fading the image in after `load`
  // would leave the caller at the opacity it was picked at, and a gallery
  // rotating it would leave the caller at the old angle, until the next scroll.
  //
  // CSS transitions and animations announce themselves with events, heard on
  // each element of the chain in the capture phase: they don't cross into or
  // out of a shadow tree, so one listener on window would miss those inside a
  // web component. Events from elements off the chain — a hover fade on a
  // button elsewhere on the page — can't move the image and are ignored.
  const inChain = new Set<EventTarget>(chain);
  const onChainEvent = (event: Event): void => {
    if (!event.target || !inChain.has(event.target)) return;
    if (event.type === "transitionrun") inTransition.add(event.target as Element);
    schedule();
  };
  for (const node of chain) {
    for (const type of CHAIN_EVENTS) node.addEventListener(type, onChainEvent, CHAIN_EVENT_OPTS);
  }

  // A script that writes the style or class directly fires no event, so the
  // same chain's attributes are watched too.
  const mutationObserver = new MutationObserver(schedule);
  for (const node of chain) {
    mutationObserver.observe(node, { attributes: true, attributeFilter: STYLE_ATTRIBUTES });
  }

  return () => {
    stopped = true;
    window.removeEventListener("scroll", schedule, SCROLL_OPTS);
    window.removeEventListener("resize", schedule);
    window.removeEventListener("fullscreenchange", schedule, SCROLL_OPTS);
    resizeObserver.disconnect();
    for (const node of chain) {
      for (const type of CHAIN_EVENTS) {
        node.removeEventListener(type, onChainEvent, CHAIN_EVENT_OPTS);
      }
    }
    mutationObserver.disconnect();
  };
}
