// Keeping pixels from the page in a Firefox content script.
//
// A Firefox content script runs in a realm of its own, but the objects it gets from
// web APIs belong to the page's, and are reached through a wrapper (an "Xray") that
// hides whatever the page has changed on them. That isn't all there is to it, as
// the browser's own code still runs in the page's realm, and some of it looks up
// things there that the page may have replaced:
//
//   - A promise looks for a `then` on the object it is resolved with. A page with a
//     getter of that name on `Object.prototype` is handed every bitmap, blob or
//     video frame that a web API delivers by promise.
//   - `subarray` and `slice` ask the array's `constructor` what to make the result
//     with, and so call the page's with the array's memory.
//   - A method called on the unwrapped object (`.wrappedJSObject`) is the page's.
//
// The frames may be of an image from another site, which the page isn't allowed to
// read. So nothing with pixels in it may come out of a promise of the page's realm.
// Use what is here instead, or an API that takes a callback or answers at once.
//
// Chrome gives a content script its own version of everything, and a worker has no
// page in it. There all of this does what the plain API does.

/** Whether `value` is another realm's, reached through a Firefox Xray wrapper. */
export const isXray = (value: object): boolean => "wrappedJSObject" in value;

/** Whether web APIs answer with objects, and promises, of the page's realm. */
export const sharesPageRealm = (): boolean => typeof window !== "undefined" && isXray(window);

/** What `canvas` shows now, as a bitmap of its own. */
export async function copyCanvas(canvas: OffscreenCanvas): Promise<ImageBitmap> {
  if (!isXray(canvas)) return createImageBitmap(canvas);
  const copy = new OffscreenCanvas(canvas.width, canvas.height);
  const ctx = copy.getContext("2d");
  if (!ctx) throw new Error("pageRealm: failed to acquire 2D context");
  ctx.drawImage(canvas, 0, 0);
  return copy.transferToImageBitmap();
}

/**
 * Make `object` safe to resolve one of the page's promises with, by giving it a
 * `then` of its own that says it isn't a promise. Nothing looks further than that.
 */
export function hideFromPromises<T extends object>(object: T): T {
  const own = (object as { wrappedJSObject?: object }).wrappedJSObject;
  // eslint-disable-next-line unicorn/no-thenable -- the opposite of one
  if (own) Object.defineProperty(own, "then", { value: undefined });
  return object;
}

/** A window whose promises the page can't listen in on. */
export interface PrivateWindow {
  /** The web APIs to use. What they return is only good until `close`. */
  readonly view: typeof globalThis;
  /** Whether the page has taken the window away; open another one then. */
  readonly gone: boolean;
  close(): void;
}

/**
 * Open a window to call web APIs of that only answer by promise. It is that of an
 * empty <iframe>, whose built-in objects are untouched. A closed shadow root holds
 * the frame: the page can't get at it there, and frames in a shadow tree aren't
 * listed in `window.frames`. Where there is nothing to hide from, this is just the
 * window or worker we are in.
 */
export async function openPrivateWindow(): Promise<PrivateWindow> {
  if (!sharesPageRealm()) return { view: globalThis, gone: false, close() {} };
  const host = document.createElement("div");
  host.style.setProperty("display", "none", "important");
  const frame = document.createElement("iframe");
  host.attachShadow({ mode: "closed" }).appendChild(frame);
  // Firefox may swap the frame's first window for another as it loads.
  await new Promise<void>((resolve) => {
    frame.addEventListener("load", () => resolve(), { once: true });
    document.documentElement.appendChild(host);
  });
  const view = frame.contentWindow as typeof globalThis | null;
  if (!view) {
    host.remove();
    throw new Error("pageRealm: no window to decode in");
  }
  return {
    view,
    get gone() {
      return frame.contentWindow === null;
    },
    close: () => host.remove(),
  };
}
