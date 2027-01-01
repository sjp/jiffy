// Which part of the page Jiffy has to attach to for an image to be covered.
//
// A modal dialog, an open popover and a fullscreen element are in the browser's
// *top layer*: they paint above everything else whatever its `z-index`, and a
// modal dialog makes the rest of the document inert on top of that. Nothing
// attached to <html> can be seen over them, and nothing outside a modal dialog
// can be clicked. So for an image inside one, Jiffy's hosts go inside it too.
import { parentElementOrHost } from "./transformBox";

// Only `showModal()` makes a dialog modal: one opened with `show()` is an
// ordinary positioned box, and matches none of these.
const IN_TOP_LAYER = ":modal, :popover-open, :fullscreen";
// A dialog or popover that is closed, and so, by default, not displayed.
const SHUT = "dialog:not([open]), [popover]:not(:popover-open):not(dialog[open])";

/** `el.matches`, for selectors an engine may not know (jsdom throws on these). */
function matches(el: Element, selector: string): boolean {
  try {
    return el.matches(selector);
  } catch {
    return false;
  }
}

/** Whether `el` itself, rather than something around it, fills the screen. */
export function isFullscreen(el: Element): boolean {
  return matches(el, ":fullscreen");
}

/** Where an image, or whatever else a message is about, is in the top layer. */
export interface TopLayerPlace {
  /**
   * The nearest dialog, popover or fullscreen element it is in, to attach to; null
   * when it is in none, and the page itself will do.
   */
  readonly container: Element | null;
  /**
   * It is an image or a video in the top layer all by itself. Neither shows
   * children, so what covers it has to be put in the top layer as well.
   */
  readonly alone: boolean;
}

/**
 * Find `el`'s place, looking up through shadow hosts and slots: a dialog in a
 * web component's shadow tree holds the images slotted into it. Anything but an
 * image or a video can be that dialog itself.
 *
 * A dialog that is closed counts too while `el` isn't displayed, or while
 * `current`, the container in use, is that dialog. A player whose dialog closes
 * then stays in it, out of sight, and is back when the dialog is, instead of
 * moving out onto the page with no image under it.
 */
export function topLayerPlace(el: Element, current: Element | null = null): TopLayerPlace {
  const childless = el.localName === "img" || el.localName === "video";
  const alone = childless && matches(el, IN_TOP_LAYER);
  const displayed = el.getClientRects().length > 0;
  for (
    let node = childless ? parentElementOrHost(el) : el;
    node;
    node = parentElementOrHost(node)
  ) {
    // Everything is inside a fullscreen <html> already.
    if (node === document.documentElement) break;
    if (matches(node, IN_TOP_LAYER) || ((!displayed || node === current) && matches(node, SHUT))) {
      return { container: node, alone };
    }
  }
  return { container: null, alone };
}
