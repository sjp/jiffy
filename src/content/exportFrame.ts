// Getting one frame back out: a PNG on the clipboard, or a PNG on disk.
//
// Frame-stepping to an exact moment is only half of what people want to do with
// it — the frame they stopped on is usually the point of the exercise. The
// pixels are already composited in the FrameSource, so an export is one draw
// plus one encode: nothing is re-fetched and nothing is re-decoded.
//
// The two sinks have deliberately different shapes:
//
//   Clipboard — browsers gate a clipboard write on the user gesture that asked
//     for it, and the PNG encode is asynchronous. So the encode is handed to
//     `ClipboardItem` as a PROMISE and `write()` is called immediately, inside
//     the click, rather than after awaiting the bytes.
//   Download — a temporary `<a download>` pointed at an object URL. This needs
//     no permission at all, where the `downloads` API would. The URL belongs to
//     the page's origin, so the link is kept where the page can't see it (see
//     `download`).
import type { FrameSource } from "../engine/frameSource";
import { hideFromPromises, sharesPageRealm } from "../engine/pageRealm";
import { createHost } from "./host";

const PNG_TYPE = "image/png";

/**
 * Longest stem we build a file name from, in characters as people count them; a
 * CDN path can be absurdly long.
 */
const MAX_STEM_LENGTH = 64;
/**
 * The same in UTF-8 bytes. Linux allows a name 255 of them, and some letters take
 * four, or are several code points in one. This leaves room for the frame number
 * and for what the browser adds: " (1)" to a second copy, and an extension of its
 * own while it is still writing the file.
 */
const MAX_STEM_BYTES = 200;

/**
 * What can't stay in a name: anything but letters, marks and digits of any script,
 * "_", "." and "-". That leaves out what file systems object to, spaces, and the
 * invisible characters that can make a name read as something it isn't, such as
 * the one that turns the text after it round. The joiners are invisible too, but
 * some scripts can't be spelled without them, so they stay between letters. A mark
 * goes along with the character it is on.
 */
const UNSAFE =
  /(?:(?:[^\p{L}\p{M}\p{N}\p{Join_Control}_.-]|(?<![\p{L}\p{M}])\p{Join_Control}|\p{Join_Control}(?!\p{L}))\p{M}*)+/gu;

/** Names that mean a device to Windows, which they do with any extension after them. */
const WINDOWS_DEVICE = /^(con|prn|aux|nul|(?:com|lpt)[\d¹²³])\./i;

/** Stem used when the URL carries no meaningful name of its own. */
const DEFAULT_STEM = "frame";

/**
 * Schemes whose "file name" is an artefact rather than a name: a `data:` URL's
 * path is its payload, and a `blob:` URL's is a UUID. Neither tells the user
 * anything, so both fall back to {@link DEFAULT_STEM}.
 */
const OPAQUE_SCHEME = /^(?:data|blob):/i;

/** The slice of a frame source an export needs: full-canvas size + pixels. */
export type ExportSource = Pick<FrameSource, "width" | "height" | "withBitmap">;

/** Copy/save the frame at an index. Both reject if the export can't be done. */
export interface FrameExport {
  /** Put the frame on the clipboard as a PNG. */
  copy(index: number): Promise<void>;
  /** Download the frame as a PNG named after the image. */
  save(index: number): Promise<void>;
}

/**
 * Name for a saved frame: the image's own basename plus the frame number, e.g.
 * `https://example.com/cat.gif` frame 12 → `cat-f012.png`. The number is
 * 1-based so it matches the readout in the control bar rather than the internal
 * index, and zero-padded so a directory of saved frames sorts in play order.
 */
export function frameFileName(url: string, index: number): string {
  return `${stemFromUrl(url)}-f${String(index + 1).padStart(3, "0")}.png`;
}

/** The image's basename, reduced to something safe to hand a file system. */
function stemFromUrl(url: string): string {
  if (OPAQUE_SCHEME.test(url)) return DEFAULT_STEM;
  // Neither the query string nor the fragment is part of the name, and a
  // trailing slash leaves an empty last segment (which falls through to the
  // default below).
  const segment = (url.split(/[?#]/, 1)[0] ?? "").split("/").pop() ?? "";
  const stem = shorten(
    decodeEscapes(segment)
      .replace(/\.[^./]*$/, "") // drop the extension — we always write a PNG
      .replace(UNSAFE, "-")
      .replace(/-{2,}/g, "-")
      .replace(/^[-.\p{M}]+/u, "") // leading dot = hidden file
      .replace(WINDOWS_DEVICE, "$1-"),
  ).replace(/[-.]+$/, ""); // trailing dot = Windows
  return stem || DEFAULT_STEM;
}

/**
 * Undo the percent-encoding in `text`. Each run of it is decoded by itself, so a
 * stray '%', or bytes that aren't UTF-8, stay as they are without taking the rest
 * of the name with them.
 */
function decodeEscapes(text: string): string {
  return text.replace(/(?:%[\da-f]{2})+/gi, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run;
    }
  });
}

/** Cut `stem` to length, between characters rather than in the middle of one. */
function shorten(stem: string): string {
  const encoder = new TextEncoder();
  let short = "";
  let length = 0;
  let bytes = 0;
  for (const { segment } of new Intl.Segmenter().segment(stem)) {
    bytes += encoder.encode(segment).length;
    if (++length > MAX_STEM_LENGTH || bytes > MAX_STEM_BYTES) break;
    short += segment;
  }
  return short;
}

/**
 * Encode one frame as a PNG. The source lends the frame only for the draw, so
 * the pixels are copied onto a canvas of our own and encoded from there.
 */
export async function frameToPng(source: ExportSource, index: number): Promise<Blob> {
  if (sharesPageRealm()) return frameToPngByCallback(source, index);
  const canvas = new OffscreenCanvas(source.width, source.height);
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("exportFrame: failed to acquire 2D context");
  // Synchronous for a resident frame, a promise for one the source has to
  // recomposite; awaiting covers both.
  await source.withBitmap(index, (bitmap) => ctx.drawImage(bitmap, 0, 0));
  return canvas.convertToBlob({ type: PNG_TYPE });
}

/**
 * The same where `convertToBlob` would show the page the PNG, as the promise it
 * answers with is one of the page's (see ../engine/pageRealm). `toBlob` takes a
 * callback instead. The clipboard has a promise of its own for the PNG, which is
 * the page's too.
 */
async function frameToPngByCallback(source: ExportSource, index: number): Promise<Blob> {
  const canvas = document.createElement("canvas");
  canvas.width = source.width;
  canvas.height = source.height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("exportFrame: failed to acquire 2D context");
  await source.withBitmap(index, (bitmap) => ctx.drawImage(bitmap, 0, 0));
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(hideFromPromises(blob));
      else reject(new Error("exportFrame: the frame could not be encoded"));
    }, PNG_TYPE);
  });
}

/**
 * Put a pending PNG on the clipboard. `png` is passed in unresolved on purpose:
 * `write()` then starts inside the click that asked for it, so browsers that
 * require a transient user activation still see one while the encode runs.
 */
async function writeToClipboard(png: Promise<Blob>): Promise<void> {
  const clipboard = navigator.clipboard;
  if (!clipboard?.write || typeof ClipboardItem === "undefined") {
    throw new Error("exportFrame: this browser can't put an image on the clipboard");
  }
  try {
    await clipboard.write([new ClipboardItem({ [PNG_TYPE]: png })]);
  } catch {
    // Not every engine accepts a still-pending promise inside a ClipboardItem;
    // the resolved blob is the portable form. If the write itself was what
    // failed, this fails the same way and the caller reports it.
    await clipboard.write([new ClipboardItem({ [PNG_TYPE]: await png })]);
  }
}

/** How long an object URL is left alive after the download has been triggered. */
const OBJECT_URL_TTL_MS = 10_000;

/**
 * Save `blob` to the user's downloads via a throwaway anchor.
 *
 * The object URL has the page's own origin, so a page script that learns it can
 * `fetch()` the frame — including one from an image the same-origin policy
 * keeps from it. Two things would tell it. An anchor in the page's document is
 * visible to a MutationObserver and to a click listener, so this one is never
 * attached. And a click on any anchor the page's document owns, attached or
 * not, fires `navigate` on the page's `window.navigation` with the URL in it,
 * so this one belongs to an empty <iframe> instead, whose `navigation` is its
 * own. A closed shadow root holds that frame: the page can't get at it there,
 * and frames in a shadow tree aren't listed in `window.frames`.
 */
async function download(blob: Blob, filename: string): Promise<void> {
  const { shadow, remove } = createHost({
    position: "fixed",
    zIndex: "auto",
    mode: "closed",
    pointerEvents: "none",
  });
  const frame = document.createElement("iframe");
  frame.style.display = "none";
  // An engine may swap the frame's first document for another as it loads, which
  // would drop a click made in the first one.
  await new Promise<void>((resolve) => {
    frame.addEventListener("load", () => resolve(), { once: true });
    shadow.appendChild(frame);
  });
  const owner = frame.contentDocument;
  if (!owner) {
    remove();
    throw new Error("exportFrame: no document to start the download from");
  }

  const href = URL.createObjectURL(blob);
  const link = owner.createElement("a");
  link.href = href;
  link.download = filename;
  link.click();
  // Revoking the URL or removing the frame immediately can cancel a download the
  // browser hasn't finished reading; a short grace period frees the bytes
  // without pinning them.
  setTimeout(() => {
    URL.revokeObjectURL(href);
    remove();
  }, OBJECT_URL_TTL_MS);
}

/** Bind the export actions to one image's frames and its URL (for the name). */
export function createFrameExport(source: ExportSource, url: string): FrameExport {
  return {
    // Not `async`: the encode must be handed over unresolved (see writeToClipboard).
    copy: (index) => writeToClipboard(frameToPng(source, index)),
    save: async (index) => {
      await download(await frameToPng(source, index), frameFileName(url, index));
    },
  };
}
