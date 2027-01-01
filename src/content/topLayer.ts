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

/** Where an image is, as far as the top layer is concerned. */
export interface TopLayerPlace {
  /**
   * The nearest dialog, popover or fullscreen element the image is in, to attach
   * to; null when it is in none, and the page itself will do.
   */
  readonly container: Element | null;
  /**
   * The image is in the top layer all by itself. It can't hold children, so what
   * covers it has to be put in the top layer as well.
   */
  readonly alone: boolean;
}

/**
 * Find `img`'s place, looking up through shadow hosts and slots: a dialog in a
 * web component's shadow tree holds the images slotted into it.
 *
 * A dialog that is closed counts too while the image isn't displayed, or while
 * `current`, the container in use, is that dialog. A player whose dialog closes
 * then stays in it, out of sight, and is back when the dialog is, instead of
 * moving out onto the page with no image under it.
 */
export function topLayerPlace(img: Element, current: Element | null = null): TopLayerPlace {
  const alone = matches(img, IN_TOP_LAYER);
  const displayed = img.getClientRects().length > 0;
  for (let node = parentElementOrHost(img); node; node = parentElementOrHost(node)) {
    // Everything is inside a fullscreen <html> already.
    if (node === document.documentElement) break;
    if (matches(node, IN_TOP_LAYER) || ((!displayed || node === current) && matches(node, SHUT))) {
      return { container: node, alone };
    }
  }
  return { container: null, alone };
}
