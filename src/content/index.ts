// Content-script loader — the only code Jiffy injects into a page, and only once
// the user has asked for it.
//
// This script is deliberately tiny: a runtime message listener, the pick-mode
// state machine (with its hover highlight), and the status toast. Everything with
// real weight (Preact, the decoders, the engine, the overlay, the
// controls UI) lives in ./player, an ESM bundle listed in
// `web_accessible_resources` that this module `import()`s the
// first time the user actually picks an image. The overwhelming majority of tabs never activate
// Jiffy, and those pay for this file alone.
//
// Discovery scope: ON-DEMAND via the toolbar popup. Nothing is declared in the
// manifest's content_scripts; the popup injects this file into the active tab
// (the access `activeTab` grants when the toolbar button is clicked) and then
// sends PICK_GIF, which enters a one-shot "pick mode": the next click on an <img>
// enhances it (or tears it down if already enhanced); Esc or clicking anything
// else cancels, with a word about why if it was a video or a background that looks
// like an animated image. Only images the user opts into spin up an engine/overlay/controls.
//
// Because injection is per-click, the same frame can be handed this file again on
// the next pick — the bootstrap at the bottom makes the second and later
// injections no-ops, so a frame never ends up with two message listeners.
//
// Frames: the popup injects into every frame of the tab, because plenty of
// animated images live inside embeds (forum posts, comment widgets, sandboxed
// previews) rather than the top document. PICK_GIF is broadcast to the whole tab,
// so every frame arms itself and the one the user actually clicks in resolves the
// pick — then announces it (endPick) so the others disarm. See PickEndedRequest.
// Each frame loads its own copy of the player bundle, on its own first pick.
// (`activeTab` reaches the tab's own origin, so cross-origin embeds are only
// injected into once the user turns on all-sites access from the popup.)
//
// Any <img> is a valid pick — there is deliberately no URL/extension pre-filter.
// Plenty of animated images live behind extension-less CDN paths, signed URLs,
// or blob:/data: sources, and rejecting those made pick mode look broken. The
// byte-sniff in decode() is the authority: it throws NotAnimatedError for static
// bytes, which surfaces as a "Not an animated image" toast.
import { isExitPickRequest, isPickGifRequest } from "../messages";
import type { PickEndedRequest } from "../messages";
import type { Controller, StatusFn } from "./controller";
import { createHighlight } from "./highlight";
import type { Highlight } from "./highlight";
import { findImageAtPoint, findUnsupportedAtPoint } from "./pick";
import type { Unsupported } from "./pick";
import { showToast } from "./toast";

/** The slice of the player bundle this loader drives. */
export type Player = Pick<Controller, "processImage" | "teardown" | "teardownAll" | "instances">;

/** Shape of the lazily-imported ./player module. */
export interface PlayerModule {
  readonly controller: Player;
}

/** Built output name of the player bundle (see scripts/build.mjs + the manifests). */
const PLAYER_BUNDLE = "player.js";

/**
 * How the player bundle is obtained. Firefox and Chrome both allow a content
 * script to `import()` an extension URL that is web-accessible; the specifier
 * has to be built at runtime because the origin is never fixed — per-profile in
 * Firefox, and per-session in Chrome, where the entry carries
 * `use_dynamic_url` so a page can't probe a stable URL to detect Jiffy.
 * `runtime.getURL()` returns whichever of those is current, so this line is the
 * same in both. Swappable so the headless tests can drive pick mode without an
 * extension runtime — the same dependency-injection seam the pipeline uses
 * (see PipelineDeps).
 */
let importPlayer = (): Promise<PlayerModule> =>
  import(browser.runtime.getURL(PLAYER_BUNDLE)) as Promise<PlayerModule>;

/** Replace the player import (tests). Also drops any already-loaded player. */
export function setPlayerLoader(load: () => Promise<PlayerModule>): void {
  importPlayer = load;
  player = null;
  loading = null;
}

/** The loaded player, once the bundle has arrived. Null until the first pick. */
let player: Player | null = null;
/** In-flight import, so two quick picks share one load. */
let loading: Promise<Player | null> | null = null;

/**
 * Resolve the player, importing the bundle on first use. A failure (the page
 * blocked the request, the extension was reloaded mid-pick) resolves to null and
 * clears the memo so a later pick retries rather than being stuck forever.
 */
function ensurePlayer(): Promise<Player | null> {
  if (player) return Promise.resolve(player);
  // `.then(importPlayer)` rather than calling it directly: `browser.runtime`
  // throws outright once the extension context is invalidated (reloaded or
  // updated mid-pick), and that must surface as a rejected load, not as an
  // exception thrown back into the click handler.
  loading ??= Promise.resolve()
    .then(importPlayer)
    .then((module) => (player = module.controller))
    .catch((err: unknown) => {
      console.debug("[jiffy] could not load the player bundle", err);
      loading = null;
      return null;
    });
  return loading;
}

/**
 * How long an armed frame waits before disarming itself. A resolved pick disarms
 * every frame through the background relay, but an ABANDONED one (the user
 * wanders off, the embed scrolls out of sight) has no such signal — and a frame
 * left armed swallows the user's next click on one of its images. Generous
 * enough to hunt for the right GIF, short enough that a forgotten pick expires.
 */
const PICK_TIMEOUT_MS = 60_000;

let picking = false;
let pickTimer: ReturnType<typeof setTimeout> | undefined;

/** Pointer/scroll tracking never blocks the page, and beats a page that stops propagation. */
const TRACK_OPTS: AddEventListenerOptions = { passive: true, capture: true };
/** Presses are intercepted, so they can't be passive; the touch one only stops propagation. */
const PRESS_OPTS: AddEventListenerOptions = { capture: true };
const TOUCH_OPTS: AddEventListenerOptions = { capture: true, passive: true };

/**
 * The crosshair that says "Jiffy is armed". A `cursor` on <html> would be
 * inherited, so it only shows where nothing else sets one — and the images
 * people pick are exactly the ones that do: a link-wrapped GIF takes `pointer`
 * from the UA sheet, a lightbox thumbnail takes `zoom-in` from the site's. Over
 * those the user would see the page's own cursor and have no signal at all until
 * the highlight box appears. One blanket rule covers the lot.
 *
 * `:root` is in the selectors purely for weight: at 0-1-0 this ties with a
 * page's `.thumb { cursor: zoom-in !important }` and wins on order, because the
 * <style> is appended after the page's own. A page rule carrying an id still
 * beats it — that is as far as an author-origin sheet can reach.
 */
const PICK_CURSOR_CSS =
  ":root, :root *, :root *::before, :root *::after { cursor: crosshair !important; }";

/** The injected rule while picking, or null. Also the "is the cursor up?" flag. */
let cursorStyle: HTMLStyleElement | null = null;

function showPickCursor(): void {
  if (cursorStyle) return;
  const style = document.createElement("style");
  style.textContent = PICK_CURSOR_CSS;
  // <head> normally, but an XML document (or a torn-down one) may not have one.
  (document.head ?? document.documentElement).appendChild(style);
  cursorStyle = style;
}

function hidePickCursor(): void {
  cursorStyle?.remove();
  cursorStyle = null;
}

/** The hover outline, created on the first candidate and destroyed on exit. */
let highlight: Highlight | null = null;
/** Last pointer position seen while picking, in viewport coordinates. */
let hoverX = 0;
let hoverY = 0;
/** False until the pointer has actually moved: (0, 0) is a real point, not "unknown". */
let hovered = false;
/** Pending rAF for the hover update, or 0. Real rAF ids start at 1. */
let hoverFrame = 0;

/**
 * The image a pick at this viewport point means: the topmost one there, whether or
 * not Jiffy is already playing it.
 *
 * The hit test can't find one that is playing: the overlay hides the <img> with
 * `visibility: hidden` and its own host takes no pointer events, and hit testing
 * skips both. The click target is then whatever sits under the image — often a link
 * wrapping it — so a click meant to toggle the player off would end pick mode, leave
 * the player up and let the link navigate. Going by the image's box alone would
 * find it, but also where something else is on top, such as a dialog with another
 * image in it. So the hosts take pointer events for as long as the test takes, and
 * it finds them wherever the players can really be seen.
 */
function imageAtPoint(x: number, y: number): HTMLImageElement | null {
  const covers = new Map<Element, HTMLImageElement>();
  for (const [img, { overlay }] of player?.instances ?? []) covers.set(overlay.host, img);
  const setPointerEvents = (value: string): void => {
    for (const host of covers.keys()) (host as HTMLElement).style.pointerEvents = value;
  };
  setPointerEvents("auto");
  try {
    return findImageAtPoint(x, y, document, covers);
  } finally {
    setPointerEvents("none");
  }
}

/**
 * Resolve the image under the last known pointer position and outline it, so the
 * user can see which image the click would land on before committing to it. The
 * candidate comes from the same hit test the click uses, so the box can't
 * promise one image and the click deliver another.
 */
function updateHighlight(): void {
  hoverFrame = 0;
  if (!picking) return;
  const img = imageAtPoint(hoverX, hoverY);
  if (!img) {
    highlight?.hide();
    return;
  }
  // Created on the first candidate rather than on entering pick mode, so a pick
  // that never hovers an image adds nothing to the page.
  (highlight ??= createHighlight()).show(img.getBoundingClientRect(), img);
}

/**
 * Coalesce to one hit test per frame. `pointermove` fires far more often than
 * the screen updates, and each test walks a hit stack (plus any open shadow
 * roots below it), which is not work to do on every event.
 */
function scheduleHighlight(): void {
  if (hoverFrame !== 0) return;
  hoverFrame = requestAnimationFrame(updateHighlight);
}

function onPickPointerMove(event: PointerEvent): void {
  hoverX = event.clientX;
  hoverY = event.clientY;
  hovered = true;
  scheduleHighlight();
}

/**
 * A scroll moves the page under a stationary cursor, so the outlined image is no
 * longer the one that would be picked — re-resolve from the last pointer
 * position. Captured, because the scroll may well be an inner scroller's.
 */
function onPickScroll(): void {
  if (hovered) scheduleHighlight();
}

/**
 * Build a status callback that drives a toast about `img`, anchored at the given
 * viewport point. The toast is created lazily on the first status, so a pick that reports
 * nothing (such as one that turns a player back off) leaves nothing on screen;
 * the "Loading…" message clears when the overlay mounts or the image leaves the
 * page, while the terminal messages auto-dismiss.
 */
function toastReporter(
  img: HTMLImageElement,
  clientX: number,
  clientY: number,
  onCancel?: () => void,
): StatusFn {
  let toast: ReturnType<typeof showToast> | null = null;
  const ensure = () => (toast ??= showToast(clientX, clientY, onCancel, img));
  // Every outcome comes through here. The toast is reused from the "Loading…"
  // state, so without this the ✕ would sit next to "Couldn't load this image"
  // for the whole auto-dismiss with nothing left to cancel.
  const finish = (text: string, autoDismissMs: number) => {
    const shown = ensure();
    shown.hideCancel();
    shown.set(text, autoDismissMs);
  };
  return (status, detail) => {
    switch (status) {
      case "loading":
        ensure().set("Loading…");
        break;
      case "ready":
      case "cancelled":
        toast?.dismiss();
        break;
      case "not-animated":
        finish("Not an animated image", 2000);
        break;
      case "too-large":
        // The size is what makes this actionable — otherwise "too large" reads
        // as a bug rather than a limit the image genuinely blew past.
        finish(detail ? `Image too large to play (${detail})` : "Image too large to play", 2500);
        break;
      case "unsupported":
        // The image is fine and the browser is happy to animate it in the page —
        // it just gives us no way to decode it. Naming the format is what stops
        // that reading as Jiffy being broken.
        finish(
          detail
            ? `${detail} isn't supported in this browser`
            : "This format isn't supported in this browser",
          3000,
        );
        break;
      case "error":
        finish("Couldn't load this image", 2500);
        break;
    }
  };
}

/**
 * Toggle Jiffy on `img`: enhance it, or tear it down if it's already enhanced.
 * Feedback is anchored at the viewport point the user acted on.
 *
 * On the frame's very first pick the player bundle has to come across before
 * anything can happen, so the "Loading…" toast goes up straight away — the same
 * one the fetch/decode then keeps writing to, so the user sees one continuous
 * message rather than a dead pause followed by a toast. Cancelling during that
 * window stops the pick; the module load itself is left to finish and is reused
 * by the next one.
 */
async function togglePlayer(
  img: HTMLImageElement,
  clientX: number,
  clientY: number,
): Promise<void> {
  let cancelled = false;
  const report = toastReporter(img, clientX, clientY, () => {
    cancelled = true;
    player?.teardown(img);
  });

  let target = player;
  if (!target) {
    report("loading");
    target = await ensurePlayer();
    if (!target) {
      report("error");
      return;
    }
    if (cancelled) return;
  }

  if (target.instances.has(img)) target.teardown(img);
  else void target.processImage(img, report);
}

export function enterPickMode(): void {
  // Choosing to pick again while a pick is on starts its time again. This frame
  // may still be armed from before even if another has dropped out.
  clearTimeout(pickTimer);
  pickTimer = setTimeout(exitPickMode, PICK_TIMEOUT_MS);
  if (picking) return;
  picking = true;
  // The user has declared intent, so warm the bundle now rather than on the
  // click: by the time they've aimed at an image it has usually arrived, and the
  // pick lands with no "Loading…" step at all.
  void ensurePlayer();
  showPickCursor();
  document.addEventListener("click", onPickClick, true);
  window.addEventListener("keydown", onPickKey, true);
  document.addEventListener("pointerdown", onPickPress, PRESS_OPTS);
  document.addEventListener("mousedown", onPickPress, PRESS_OPTS);
  document.addEventListener("touchstart", onPickTouchStart, TOUCH_OPTS);
  document.addEventListener("pointermove", onPickPointerMove, TRACK_OPTS);
  window.addEventListener("scroll", onPickScroll, TRACK_OPTS);
  // Self-disarming safety nets, all local to this frame (see endPick).
  document.addEventListener("visibilitychange", onPickVisibilityChange);
  window.addEventListener("blur", exitPickMode);
}

/** Leave pick mode in THIS frame only. Idempotent. */
export function exitPickMode(): void {
  if (!picking) return;
  picking = false;
  hidePickCursor();
  document.removeEventListener("click", onPickClick, true);
  window.removeEventListener("keydown", onPickKey, true);
  document.removeEventListener("pointerdown", onPickPress, PRESS_OPTS);
  document.removeEventListener("mousedown", onPickPress, PRESS_OPTS);
  document.removeEventListener("touchstart", onPickTouchStart, TOUCH_OPTS);
  document.removeEventListener("pointermove", onPickPointerMove, TRACK_OPTS);
  window.removeEventListener("scroll", onPickScroll, TRACK_OPTS);
  document.removeEventListener("visibilitychange", onPickVisibilityChange);
  window.removeEventListener("blur", exitPickMode);
  clearTimeout(pickTimer);
  // A queued hover update would run after the exit and redraw a box nobody can
  // dismiss, so drop it along with the box itself.
  if (hoverFrame !== 0) cancelAnimationFrame(hoverFrame);
  hoverFrame = 0;
  hovered = false;
  highlight?.destroy();
  highlight = null;
}

/**
 * Leave pick mode here AND in every other frame of the tab, by telling the
 * background to relay an EXIT_PICK broadcast. For the outcomes the user
 * deliberately produced — a click, or Escape — so one pick stays one pick.
 *
 * The safety nets deliberately do NOT come through here. A frame losing focus is
 * precisely what happens when the user clicks into a sibling frame, so
 * broadcasting from there would cancel the sibling a moment before it handles the
 * very click it was armed for.
 */
function endPick(): void {
  exitPickMode();
  if (typeof browser === "undefined" || !browser.runtime?.sendMessage) return;
  const message: PickEndedRequest = { type: "PICK_ENDED" };
  try {
    // A rejection only means nothing was listening; the local exit already ran.
    void browser.runtime.sendMessage(message).catch(() => {});
  } catch {
    // Extension context invalidated (reloaded or updated mid-pick).
  }
}

// Switching tabs abandons the pick. Visibility is shared by every frame of the
// document, so each one disarms on its own without needing the relay.
function onPickVisibilityChange(): void {
  if (document.hidden) exitPickMode();
}

/**
 * Whether the click has a pointer position. Keyboard-activated clicks (Enter on a
 * focused link) report (0, 0) instead; hit-testing there would find whatever happens
 * to sit in the top-left corner of the viewport.
 */
function hasPoint(event: MouseEvent): boolean {
  return event.detail > 0 || event.clientX !== 0 || event.clientY !== 0;
}

/**
 * Which image did this click mean? The point the user aimed at is the honest
 * answer — an image is very often covered by a stretched link or a caption
 * gradient, which the click target can't see past, and an image Jiffy has
 * enhanced is hidden under its overlay. The `event.target` path stays as the
 * fallback for clicks that carry no usable pointer position.
 */
function pickTarget(event: MouseEvent): HTMLImageElement | null {
  if (hasPoint(event)) {
    const hit = imageAtPoint(event.clientX, event.clientY);
    if (hit) return hit;
  }
  return (event.target as Element | null)?.closest("img") ?? null;
}

/**
 * Take the press, not just the click, when it lands on an image.
 *
 * Only `click` used to be intercepted, so a page that opens a lightbox, starts a
 * drag or focuses an input on `pointerdown`/`mousedown` had already acted by the
 * time the pick resolved — the pick then landed on a page that had changed under
 * it. Swallowing the press over an image makes the pick atomic; anywhere else
 * the press is the page's, and the click that follows hands pick mode back to it
 * anyway.
 *
 * `preventDefault` also stops the press's own native behaviour (dragging the
 * image out, starting a selection). `click` still fires afterwards — it is not
 * one of the compatibility events a prevented `pointerdown` suppresses — and
 * that is what actually resolves the pick.
 */
function onPickPress(event: MouseEvent): void {
  if (!pickTarget(event)) return;
  event.stopPropagation();
  // Everything except touch. A prevented touch press is the one case where the
  // compatibility `click` is not reliably delivered, and losing it would leave a
  // tap on an image doing nothing at all; stopping propagation already keeps the
  // page's own handlers out.
  if ((event as PointerEvent).pointerType !== "touch") event.preventDefault();
}

/**
 * The touch equivalent. `touchstart` is not a compatibility event, so a
 * prevented `pointerdown` does not suppress it and a page's `touchstart`
 * handlers would still run first. Propagation only, for the reason above —
 * preventing a `touchstart`'s default is what genuinely does cancel the click.
 */
function onPickTouchStart(event: TouchEvent): void {
  const touch = event.touches[0];
  if (touch && imageAtPoint(touch.clientX, touch.clientY)) event.stopPropagation();
}

const UNSUPPORTED_TEXT: Record<Unsupported["kind"], string> = {
  video: "This is a video, not an animated image",
  background: "Background images aren't supported",
};

/**
 * Say why a click that found no image did nothing, if it landed on something that
 * looks like one. Anywhere else it was most likely meant to cancel, so say nothing.
 *
 * What was clicked is settled now, but the message waits for the page to have dealt
 * with the click, which it may do by removing the element or closing the dialog it
 * is in. The message then goes with the nearest thing around the click that is still
 * there, so that it can be seen.
 */
function explainMiss(event: MouseEvent): void {
  if (!hasPoint(event)) return;
  const { clientX, clientY } = event;
  const found = findUnsupportedAtPoint(clientX, clientY);
  if (!found) return;
  const around = [found.el, ...event.composedPath()];
  setTimeout(() => {
    const anchor = around.find(
      (node): node is Element => node instanceof Element && node.getClientRects().length > 0,
    );
    showToast(clientX, clientY, undefined, anchor).set(UNSUPPORTED_TEXT[found.kind], 3000);
  }, 0);
}

function onPickClick(event: MouseEvent): void {
  const img = pickTarget(event);
  // Clicking anything that isn't an image (empty space, a link, a button): just
  // leave pick mode and let the click behave normally — don't swallow it, so a
  // link still navigates and a button still presses.
  if (!img) {
    endPick();
    explainMiss(event);
    return;
  }
  // Landing on an image: consume the click so it doesn't reach the page (a link
  // wrapping the GIF, or the overlay we found it underneath — that one would
  // otherwise navigate away the moment the pick lands), then enhance it (or
  // toggle it back off). Whether the bytes are actually animated is decode()'s
  // call, reported via the toast.
  event.preventDefault();
  event.stopPropagation();
  endPick();
  void togglePlayer(img, event.clientX, event.clientY);
}

/** Keep `event` from the page, and from what the browser would do with it. */
function consumeKey(event: KeyboardEvent): void {
  event.preventDefault();
  event.stopImmediatePropagation();
}

/**
 * Escape ends the pick and nothing else. Left alone it would also close the
 * lightbox the image is in: the page's own handler would, or the browser itself
 * for a modal dialog or a popover, which only `preventDefault` on the `keydown`
 * stops. On `window`, ahead of the page's listeners on the document.
 */
function onPickKey(event: KeyboardEvent): void {
  if (event.key !== "Escape") return;
  consumeKey(event);
  endPick();
  window.addEventListener("keydown", onRestOfEscape, true);
  window.addEventListener("keyup", onRestOfEscape, true);
  window.addEventListener("blur", forgetEscape);
}

/**
 * The press that ended the pick isn't over until the key is let go: held down it
 * repeats, each time as good as a new press to the page and the browser, and some
 * pages act on the `keyup`. The next press is theirs again.
 */
function onRestOfEscape(event: KeyboardEvent): void {
  if (event.key !== "Escape") return;
  if (event.type === "keyup" || event.repeat) consumeKey(event);
  if (!event.repeat) forgetEscape();
}

/** Also for when the window loses the focus, and the `keyup` goes elsewhere. */
function forgetEscape(): void {
  window.removeEventListener("keydown", onRestOfEscape, true);
  window.removeEventListener("keyup", onRestOfEscape, true);
  window.removeEventListener("blur", forgetEscape);
}

const animatedMimeTypes = ["image/gif", "image/webp", "image/png", "image/apng", "image/avif"];

/**
 * Handle a toolbar click on a standalone animated image (top-level navigation to
 * a .gif or .webp renders as an ImageDocument: a generated page whose body is a
 * single <img>). There's exactly one unambiguous target, so toggle it directly —
 * enhance it, or tear it down if already enhanced — instead of entering pick mode.
 *
 * Returns `true` when this is a standalone animated-image document (caller should
 * skip pick mode), `false` on a normal page so the caller falls back to pick mode.
 * Guarded by content type so it never fires on pages that merely contain images.
 * The guards are all cheap and synchronous, so a normal page reaches this and
 * bails without touching the player bundle.
 */
export function enhanceStandaloneImage(): boolean {
  if (typeof document === "undefined") return false;
  // Top frame only. A standalone image document is also what an <iframe> pointed
  // straight at a .gif renders, and a page can hold any number of those; toggling
  // every one of them off a single toolbar click isn't what the user asked for.
  // Sub-frames fall through to pick mode so the user says which image they mean.
  if (typeof window !== "undefined" && window !== window.top) return false;
  const ct = document.contentType;
  if (!animatedMimeTypes.some((m) => m === ct)) return false;
  const img = document.querySelector("img");
  // No cursor here (toolbar click on a full-page image) — anchor feedback at the
  // top-centre of the viewport.
  if (img) void togglePlayer(img, window.innerWidth / 2, 56);
  return true; // a standalone image document — handled here, don't enter pick mode
}

/** Bootstrap the toolbar-driven trigger. Returns a teardown for SPA cleanup. */
export function init(): () => void {
  // Guard so importing this module headlessly (tests) doesn't touch `browser`.
  if (typeof browser === "undefined" || !browser.runtime?.onMessage) {
    return () => {};
  }
  const onMessage = (message: unknown) => {
    // Toolbar click, broadcast to every frame. On a standalone GIF (opened
    // directly) there's exactly one unambiguous target, so toggle it straight
    // away; otherwise fall back to on-demand pick mode so the user chooses which
    // GIF — in whichever frame — to enhance.
    if (isPickGifRequest(message)) {
      if (!enhanceStandaloneImage()) enterPickMode();
    } else if (isExitPickRequest(message)) {
      // Another frame resolved the pick; disarm quietly (re-broadcasting from
      // here would just bounce the message around the tab).
      exitPickMode();
    }
    return undefined;
  };
  browser.runtime.onMessage.addListener(onMessage);
  // The DOM-removal watcher that keeps the player set in sync with the live DOM
  // is attached lazily by the controller once a GIF is actually picked, so an
  // idle page installs nothing beyond this single message listener. teardownAll()
  // below also detaches that watcher if one is active.
  return () => {
    browser.runtime.onMessage.removeListener(onMessage);
    exitPickMode();
    forgetEscape();
    player?.teardownAll();
  };
}

// One document, one loader. The popup injects this file on every pick, and the
// isolated world it lands in persists for the life of the document, so a flag
// there is what tells a repeat injection that the listeners are already up.
const scope = globalThis as { __jiffyLoaded?: boolean };
if (!scope.__jiffyLoaded) {
  scope.__jiffyLoaded = true;
  init();
}
