// Mounting Jiffy's own chrome into someone else's page.
//
// Everything Jiffy adds to a page — the overlay canvas, the control bar, the
// pick highlight, the toast — is the same shape: a host <div> carrying the
// position and the stacking order, a shadow root holding the actual content
// behind a style and event boundary, and one teardown. Two details of that are
// easy to get wrong, which is why they live here rather than in four copies.
//
// **Where an absolutely positioned host is attached.** `left`/`top` resolve
// against the host's *containing block*, which is the initial containing block
// (i.e. page coordinates) only while no ancestor establishes one. `position:
// relative` on <body> is extremely common in site CSS, and `transform`,
// `filter`, `perspective`, `contain: paint/layout` and `will-change` on it do
// the same — at which point body's own margin (8px by UA default) and offset
// silently shift everything Jiffy draws. Attaching to <html> instead takes body
// out of the picture entirely, and `place()` corrects for the far rarer case of
// a positioned <html>. A containing block with a *transform* on it is the one
// case still not handled: the coordinate space is scaled or rotated, not just
// moved, and correcting an origin can't undo that.
//
// **Unless the image is in a modal dialog, an open popover or a fullscreen
// element.** Those paint above all of <html> (see ./topLayer), so there the host
// goes inside that element, and `settle()` moves it in and out as they open and
// close. Being a mere child of it is rarely enough: a dialog scrolls or clips
// what runs past its edge, and a control bar is often wider than the image it
// belongs to. So the host is itself made a popover, which puts it in the top
// layer in its own right: above the dialog, not clipped, scrolled, faded or
// transformed by it, and placed in page coordinates as ever. Being inside the
// dialog is still what lets it be clicked and focused. A host that is exactly as
// big as the image, and should scroll and fade with it, can ask to be drawn
// inside instead.
//
// **Whether the page can reach inside.** A closed shadow root is not decoration
// for the overlay: its canvas holds decoded pixels that the page's own script is
// not allowed to read (Jiffy's background tier fetches cross-origin images the
// same-origin policy would deny the page). Nor is it for the control bar, whose
// menu hands those pixels out to the clipboard or a file. `element.shadowRoot` is null for a
// closed root, so page script has no way in; the content script keeps the only
// reference. Content-script realms in both browsers use their own
// `attachShadow`, so a page-side prototype patch cannot intercept the call.
// Seen from outside, an event in a closed tree is retargeted to the host and
// `composedPath()` leaves the tree out, for the content script's own document
// listeners too. The toast and the pick highlight hold nothing of the kind and
// stay open.
import { topLayerPlace } from "./topLayer";

// `contain` values that make an element a containing block, and the
// `will-change` values that promise one of the properties that would.
const CONTAINING_CONTAIN = new Set(["paint", "layout", "strict", "content"]);
const CONTAINING_WILL_CHANGE = new Set([
  "transform",
  "translate",
  "rotate",
  "scale",
  "filter",
  "perspective",
  "contain",
]);

/** The keywords in a space- or comma-separated computed value. */
function keywords(value: string | undefined): string[] {
  return (value ?? "").split(/[\s,]+/).filter(Boolean);
}

/** A `getComputedStyle` length, or 0 for the ones jsdom/UA leave blank. */
function px(value: string | undefined): number {
  const n = Number.parseFloat(value ?? "");
  return Number.isFinite(n) ? n : 0;
}

/**
 * Whether `style` makes its element the containing block for absolutely
 * positioned descendants. Anything that promotes an element to a containing
 * block for *fixed* descendants does so for absolute ones too, hence the
 * transform/filter/contain family alongside the position check.
 *
 * jsdom resolves most of these to `""` rather than `"none"`; both count as
 * absent, so this reads the same headless as it does in a browser.
 */
function establishesContainingBlock(style: CSSStyleDeclaration): boolean {
  if (style.position !== "" && style.position !== "static") return true;
  for (const value of [
    style.transform,
    style.translate,
    style.rotate,
    style.scale,
    style.filter,
    style.backdropFilter,
    style.perspective,
  ]) {
    if (value !== undefined && value !== "" && value !== "none") return true;
  }
  // Matched as whole keywords: `will-change: transform-origin` promises nothing
  // that moves a containing block, and a substring test would say it does.
  if (keywords(style.contain).some((word) => CONTAINING_CONTAIN.has(word))) return true;
  if (keywords(style.willChange).some((word) => CONTAINING_WILL_CHANGE.has(word))) return true;
  return false;
}

/**
 * Page coordinates of the origin an absolutely positioned `host`'s `left`/`top`
 * are measured from: the *padding box* of the nearest ancestor that establishes
 * a containing block, or (0, 0) when none does and the initial containing block
 * applies.
 *
 * Exported for its own tests — this is arithmetic over computed styles and
 * rects, so it can be exercised with stubs where the placement it feeds cannot
 * (jsdom has no layout).
 */
export function containingBlockOrigin(host: Element): { x: number; y: number } {
  for (let node = host.parentElement; node; node = node.parentElement) {
    const style = getComputedStyle(node);
    if (!establishesContainingBlock(style)) continue;
    const rect = node.getBoundingClientRect();
    return {
      x: rect.left + window.scrollX + px(style.borderLeftWidth),
      y: rect.top + window.scrollY + px(style.borderTopWidth),
    };
  }
  return { x: 0, y: 0 };
}

/**
 * The page's <body>, or the root element when there isn't a usable one. Not
 * every document has a <body>: an SVG or other XML document has none, and in a
 * frameset `document.body` is the <frameset>, which renders no other children.
 */
function bodyOrRoot(): Element {
  const body = document.body;
  return body?.localName === "body" ? body : document.documentElement;
}

/** What a host is attached to, once settled. */
export interface HostPlace {
  /** The top-layer element the image is in, or is; null on the ordinary page. */
  readonly top: Element | null;
  /**
   * The same element if the host is drawn inside it, which makes `place()` take
   * coordinates within it (see `boxWithin`). Null everywhere else.
   */
  readonly within: Element | null;
}

export interface MountedHost {
  /** The host element in the page. Size, transform and display live here. */
  readonly host: HTMLDivElement;
  /** The shadow root to put content in. */
  readonly shadow: ShadowRoot;
  /**
   * Move the host's top-left corner to `x`/`y` — page coordinates for an
   * `absolute` host, viewport coordinates for a `fixed` one, and the container's
   * own for a host drawn inside one (see {@link HostPlace}).
   *
   * `this: void` because every caller destructures this off the returned
   * object; the implementation is a closure over `createHost`'s locals and
   * never reads `this`, and saying so keeps `unbound-method` quiet.
   */
  place(this: void, x: number, y: number): void;
  /**
   * Attach the host wherever `anchor` (by default the one it was created with)
   * now needs it, and say where that is. Cheap when nothing changed, so it can be
   * called before every `place()`.
   */
  settle(this: void, anchor?: Element): HostPlace;
  /** Remove the host, and everything in its shadow tree, from the page. */
  remove(this: void): void;
}

export interface HostOptions {
  /**
   * `absolute` sticks to a page position through scroll without waiting on a
   * scroll handler; `fixed` is for chrome anchored to the viewport instead.
   */
  position: "absolute" | "fixed";
  zIndex: string;
  /** `closed` where page script must not reach the content (see above). */
  mode: "open" | "closed";
  /** Stylesheet text for the shadow tree, if the content needs one. */
  css?: string;
  /** Pass `"none"` so the host never intercepts the page's own interaction. */
  pointerEvents?: "none";
  /**
   * The image this host belongs to. Inside a modal dialog, popover or fullscreen
   * element, the host is attached there. Without one it stays on the page.
   */
  anchor?: Element;
  /**
   * Whether to draw the host as a plain child of `container`, to scroll and be
   * clipped with it. Asked each time it settles; if not, it goes on top.
   */
  drawInside?: (container: Element) => boolean;
}

// A popover has a backdrop of its own. It is transparent, unless the page's rules
// for `::backdrop` were written with only its own dialogs in mind: then a whole
// screen of them would come between the dialog and the host.
const NO_BACKDROP_CSS = ":host::backdrop { display: none !important; }";

// What using a control sets off. See where they are stopped.
const INPUT_EVENTS = [
  "pointerdown",
  "pointerup",
  "mousedown",
  "mouseup",
  "touchstart",
  "touchend",
  "click",
  "dblclick",
  "keydown",
  "keyup",
];

/**
 * Create a host element with a shadow root, insert it, and return the handles
 * needed to fill it, move it and take it away again.
 */
export function createHost(options: HostOptions): MountedHost {
  const host = document.createElement("div");
  // Start from nothing: the browser gives popovers a border, a background and a
  // size, and a page's rule for what is in its dialogs (`dialog > *`) would reach
  // the host as well. Visibility is still inherited, so that the host is hidden
  // along with what it is in.
  host.style.all = "initial";
  host.style.visibility = "inherit";
  host.style.position = options.position;
  host.style.margin = "0";
  host.style.padding = "0";
  host.style.border = "0";
  host.style.zIndex = options.zIndex;
  if (options.pointerEvents !== undefined) host.style.pointerEvents = options.pointerEvents;

  // An `absolute` host goes on <html> so a positioned <body> can't shift it; a
  // `fixed` one resolves against the viewport wherever it sits, so it stays in
  // <body> where page tooling expects an extension's chrome to be.
  const pageParent = options.position === "absolute" ? document.documentElement : bodyOrRoot();

  const shadow = host.attachShadow({ mode: options.mode });
  if (options.css !== undefined) {
    // A <style> node rather than a constructable stylesheet: in a Firefox
    // content script `new CSSStyleSheet()` is a sandbox-realm object and
    // `shadow` is a page-realm Xray node, so `adoptedStyleSheets = [sheet]`
    // throws "Accessing from Xray wrapper is not supported". A <style> node is a
    // plain page-realm element with string content, so it crosses no boundary.
    const style = document.createElement("style");
    style.textContent = options.css;
    shadow.appendChild(style);
  }
  const noBackdrop = document.createElement("style");
  noBackdrop.textContent = NO_BACKDROP_CSS;
  shadow.appendChild(noBackdrop);

  let anchor = options.anchor;
  let container: Element | null = null;
  /** The host is a popover, in the top layer in its own right. */
  let lifted = false;

  /** Moving or hiding an element takes the focus from it; give it back after. */
  const keepingFocus = (move: () => void): void => {
    const focused = shadow.activeElement;
    move();
    if (focused instanceof HTMLElement) focused.focus({ preventScroll: true });
  };

  const show = (): void => {
    try {
      // "manual", so that it neither closes the page's own popovers nor closes
      // with them, and Escape passes it by.
      host.setAttribute("popover", "manual");
      host.showPopover();
    } catch (err) {
      // It still shows as an ordinary child of the container.
      console.debug("[jiffy] could not put the host in the top layer", err);
    }
  };

  // The top layer stacks in the order things entered it, so a dialog that closes
  // and opens again comes back above a host that never left.
  const onContainerToggle = (event: Event): void => {
    if (!lifted || (event as ToggleEvent).newState !== "open") return;
    keepingFocus(() => {
      host.removeAttribute("popover");
      show();
    });
  };

  // The container's own handlers now hear what goes on in the host. Many a
  // lightbox closes on any click inside it, or turns the page on an arrow key;
  // neither is meant when the click or key was for Jiffy.
  const onInput = (event: Event): void => {
    if (container) event.stopPropagation();
  };
  for (const type of INPUT_EVENTS) host.addEventListener(type, onInput, { passive: true });

  const settle = (newAnchor = anchor): HostPlace => {
    anchor = newAnchor;
    const found = anchor ? topLayerPlace(anchor, container) : { container: null, alone: false };
    const inside = found.container !== null && !found.alone;
    const lift = found.alone || (inside && !options.drawInside?.(found.container));
    // A custom element shows its shadow tree, and children only if it has a slot
    // for them.
    const parent = found.container ? (found.container.shadowRoot ?? found.container) : pageParent;
    if (host.parentNode !== parent || lift !== lifted) {
      keepingFocus(() => {
        host.removeAttribute("popover");
        if (host.parentNode !== parent) parent.appendChild(host);
        if (lift) show();
      });
      lifted = lift;
    }
    if (container !== found.container) {
      container?.removeEventListener("toggle", onContainerToggle);
      container = found.container;
      container?.addEventListener("toggle", onContainerToggle);
    }
    return {
      top: found.alone && anchor ? anchor : container,
      within: lifted ? null : container,
    };
  };
  settle();

  return {
    host,
    shadow,
    settle,
    place(x, y) {
      // In the top layer there is no containing block but the page's own, and a
      // host drawn inside a container is given coordinates that already fit.
      if (options.position === "fixed" || lifted || container) {
        host.style.left = `${x}px`;
        host.style.top = `${y}px`;
        return;
      }
      // Re-read the origin every time rather than caching it at mount: a page
      // is free to position <html>, or reflow it, while Jiffy is up.
      const origin = containingBlockOrigin(host);
      host.style.left = `${x - origin.x}px`;
      host.style.top = `${y - origin.y}px`;
    },
    remove() {
      container?.removeEventListener("toggle", onContainerToggle);
      host.remove();
    },
  };
}
