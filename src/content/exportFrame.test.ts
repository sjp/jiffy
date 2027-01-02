// Headless tests for the frame export: file-name derivation, the PNG encode
// (through the software canvas in ../test/fakeCanvas), and the two sinks —
// clipboard write and <a download> — with their platform APIs stubbed.
import "../test/setup-dom.ts";
import assert from "node:assert/strict";

import { describe, test, vi } from "vitest";

import { FakeImageBitmap, FakeOffscreenCanvas, installFakeCanvas } from "../test/fakeCanvas.ts";
import { createFrameExport, frameFileName, frameToPng } from "./exportFrame.ts";

installFakeCanvas();

test("frame numbers are 1-based and zero-padded", () => {
  // Frame numbers are 1-based (matching the readout) and zero-padded to three, so
  // a directory of saved frames sorts in play order.
  assert.equal(frameFileName("https://example.com/cat.gif", 0), "cat-f001.png");
  assert.equal(frameFileName("https://example.com/cat.gif", 11), "cat-f012.png");
  assert.equal(frameFileName("https://example.com/cat.gif", 999), "cat-f1000.png");
});

test("the query string and fragment are dropped and the extension replaced", () => {
  // The query string and fragment name nothing; the extension is replaced.
  assert.equal(frameFileName("https://cdn.example.com/a/b/dance.webp?v=3#x", 0), "dance-f001.png");
  assert.equal(frameFileName("https://example.com/no-extension", 0), "no-extension-f001.png");
});

test("percent-encoding is decoded, and an undecodable one falls back to the raw segment", () => {
  // Percent-encoding is a transport detail; an undecodable one falls back to the
  // raw segment rather than throwing.
  assert.equal(frameFileName("https://example.com/happy%20cat.gif", 0), "happy-cat-f001.png");
  assert.equal(frameFileName("https://example.com/100%.gif", 0), "100-f001.png");
});

test("characters the file system might object to are folded and dots trimmed", () => {
  // Anything the file system might object to is folded into '-'; leading dots
  // (hidden files) and trailing dots (Windows) are trimmed.
  assert.equal(frameFileName("https://example.com/a:b*c?.gif", 0), "a-b-c-f001.png");
  assert.equal(frameFileName("https://example.com/.hidden.gif", 0), "hidden-f001.png");
});

test("a name that carries nothing usable falls back to a generic stem", () => {
  // Names that carry nothing usable, and schemes whose path is an artefact
  // rather than a name, fall back to a generic stem.
  assert.equal(frameFileName("https://example.com/gallery/", 0), "frame-f001.png");
  assert.equal(frameFileName("data:image/gif;base64,R0lGODlh", 0), "frame-f001.png");
  assert.equal(frameFileName("blob:https://example.com/0e4a-11ee", 0), "frame-f001.png");
});

const nameOf = (segment: string) => frameFileName(`https://example.com/${segment}.gif`, 0);

test("letters, marks and digits of every script are kept", () => {
  for (const name of ["猫", "café", "cafe\u0301", "кот", "हिन्दी", "٣", "𠮷野家"]) {
    assert.equal(nameOf(encodeURIComponent(name)), `${name}-f001.png`);
  }
  // Persian needs the joiner it has inside a word; anywhere else one says nothing.
  const joined = "می\u200cخواهم";
  assert.equal(nameOf(encodeURIComponent(joined)), `${joined}-f001.png`);
  assert.equal(nameOf("a%E2%80%8D"), "a-f001.png");
  assert.equal(nameOf(encodeURIComponent("👨\u200d👩")), "frame-f001.png");
  assert.equal(nameOf(encodeURIComponent("❤\ufe0f love")), "love-f001.png", "no mark is left over");
});

test("control and direction characters are folded", () => {
  assert.equal(nameOf("a%00b%1Fc%7Fd"), "a-b-c-d-f001.png");
  assert.equal(nameOf("cat%E2%80%AEexe"), "cat-exe-f001.png", "a right-to-left override");
  assert.equal(nameOf("cat%E2%81%A6exe"), "cat-exe-f001.png", "a direction isolate");
  assert.equal(nameOf("a%2Fb%5Cc"), "a-b-c-f001.png", "an encoded path separator");
});

test("a name isn't one Windows keeps for a device", () => {
  // It goes by what comes before the first dot.
  assert.equal(nameOf("con.x"), "con-x-f001.png");
  assert.equal(nameOf(".COM1.x"), "COM1-x-f001.png");
  assert.equal(nameOf("com%C2%B9.x"), "com¹-x-f001.png");
  assert.equal(nameOf("con"), "con-f001.png");
  assert.equal(nameOf("icon.x"), "icon.x-f001.png");
});

test("what can't be decoded stays, and the rest is decoded", () => {
  assert.equal(nameOf("%E7%8C%AB%"), "猫-f001.png");
  assert.equal(nameOf("caf%E9"), "caf-E9-f001.png", "not UTF-8");
});

test("a stem is cut between characters, and by its size in bytes", () => {
  assert.equal(nameOf("猫".repeat(100)), `${"猫".repeat(64)}-f001.png`);
  // Four bytes, and two UTF-16 units, each.
  assert.equal(nameOf("𠮷".repeat(100)), `${"𠮷".repeat(50)}-f001.png`);
  // An accent isn't parted from its letter.
  assert.equal(nameOf("e\u0301".repeat(100)), `${"e\u0301".repeat(64)}-f001.png`);
  assert.equal(nameOf(`${"x".repeat(63)}.y`), `${"x".repeat(63)}-f001.png`, "no dot at the end");
});

test("a long stem is truncated", () => {
  // A CDN path can be absurdly long; the stem is capped.
  const long = frameFileName(`https://example.com/${"x".repeat(300)}.gif`, 0);
  assert.equal(long.length, 64 + "-f001.png".length, "stem is truncated");
});

// A source whose frames are 2x2 bitmaps; frame 1 answers with a promise, as a
// real source does for a frame it has to recomposite. It lends each bitmap for
// the call only and closes it the moment `borrow` returns — the earliest a real
// source may evict — so an export that drew any later would encode nothing.
const bitmapFor = (index: number) =>
  new FakeImageBitmap({
    width: 2,
    height: 2,
    data: new Uint8ClampedArray(16).fill(index + 1),
  });
let requested: number[] = [];
let closedByExport = false;
const source = {
  width: 2,
  height: 2,
  withBitmap<R>(index: number, borrow: (bitmap: ImageBitmap) => R): R | Promise<R> {
    requested.push(index);
    const bitmap = bitmapFor(index);
    const lend = (): R => {
      const result = borrow(bitmap);
      if (bitmap.closed) closedByExport = true;
      bitmap.close();
      return result;
    };
    return index === 1 ? Promise.resolve().then(lend) : lend();
  },
};
const pngBytes = async (png: Blob) => [...new Uint8Array(await png.arrayBuffer())];

test("a frame is encoded as PNG without consuming the source's bitmap", async () => {
  const png = await frameToPng(source, 0);
  assert.equal(png.type, "image/png", "encodes as PNG");
  assert.deepEqual(await pngBytes(png), Array(16).fill(1), "the whole frame is encoded");
  assert.deepEqual(requested, [0], "asked the source for exactly the frame requested");
  // The frame belongs to the source, so the export must leave it open for playback.
  assert.equal(closedByExport, false, "the source's bitmap is drawn from, not consumed");
});

test("an async frame is awaited", async () => {
  // A frame that has to be recomposited (promise) works the same way.
  requested = [];
  assert.deepEqual(
    await pngBytes(await frameToPng(source, 1)),
    Array(16).fill(2),
    "awaits an async frame",
  );
  assert.deepEqual(requested, [1]);
});

// In a Firefox content script a promise a web API answers with is the page's, and
// resolving one asks the object it is given for a `then`, which the page may have
// put there for every object.
test("in a Firefox content script the PNG never goes through the page's promises", async () => {
  const canvas = new FakeOffscreenCanvas(2, 2);
  const proto = window.HTMLCanvasElement.prototype;
  const spies = [
    vi.spyOn(proto, "getContext").mockReturnValue(canvas.getContext() as never),
    vi.spyOn(proto, "toBlob").mockImplementation((done, type) => {
      void canvas.convertToBlob({ type: type! }).then((blob) => {
        Object.defineProperty(blob, "wrappedJSObject", { value: blob });
        done(blob);
      });
    }),
  ];
  Object.defineProperty(window, "wrappedJSObject", { value: window, configurable: true });
  try {
    const png = await frameToPng(source, 1);
    assert.equal(png.type, "image/png");
    assert.deepEqual(await pngBytes(png), Array(16).fill(2), "the whole frame is encoded");
    assert.ok(Object.hasOwn(png, "then"), "nothing looks for the page's");
  } finally {
    for (const spy of spies) spy.mockRestore();
    delete (window as { wrappedJSObject?: unknown }).wrappedJSObject;
  }
});

// Stand-in for the platform clipboard, recording what it was handed.
interface Written {
  types: string[];
  data: unknown;
}
let written: Written[] = [];
let writeError: Error | null = null;
let writesStarted = 0;

class FakeClipboardItem {
  constructor(readonly items: Record<string, unknown>) {}
}
const globals = globalThis as Record<string, unknown>;
globals.ClipboardItem = FakeClipboardItem;
Object.defineProperty(navigator, "clipboard", {
  configurable: true,
  value: {
    async write(items: FakeClipboardItem[]): Promise<void> {
      writesStarted++;
      // `writeError` is a module-level `let`, and the rule reads its declared
      // `Error | null` rather than following the narrowing on this line.
      // eslint-disable-next-line typescript/only-throw-error
      if (writeError !== null) throw writeError;
      for (const item of items) {
        for (const [type, data] of Object.entries(item.items)) {
          written.push({ types: [type], data: await data });
        }
      }
    },
  },
});

const exporter = createFrameExport(source, "https://example.com/cat.gif");

test("clipboard.write is called synchronously with the copy", async () => {
  // The write must start while the click's user activation is still live, so the
  // PNG goes into the ClipboardItem as a pending promise rather than being
  // awaited first: the clipboard is called before the encode has resolved.
  const copying = exporter.copy(0);
  assert.equal(writesStarted, 1, "clipboard.write is called synchronously with the copy");
  await copying;
  assert.equal(written.length, 1, "one clipboard item written");
  assert.deepEqual(written[0]!.types, ["image/png"], "written as a PNG");
  assert.equal((written[0]!.data as Blob).size, 2 * 2 * 4, "carries the encoded frame");
});

test("a refused pending promise is retried with the resolved blob", async () => {
  // An engine that refuses a pending promise inside a ClipboardItem gets a second
  // attempt with the resolved blob.
  written = [];
  writesStarted = 0;
  let firstWrite = true;
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: {
      async write(items: FakeClipboardItem[]): Promise<void> {
        writesStarted++;
        if (firstWrite) {
          firstWrite = false;
          throw new TypeError("promise values are not supported");
        }
        for (const item of items) {
          for (const [type, data] of Object.entries(item.items)) {
            assert.ok(data instanceof Blob, "the retry hands over a resolved blob");
            written.push({ types: [type], data });
          }
        }
      },
    },
  });
  await exporter.copy(0);
  assert.equal(writesStarted, 2, "retried once");
  assert.equal(written.length, 1, "the retry put the frame on the clipboard");
});

test("a clipboard that can't take images rejects", async () => {
  // A clipboard that can't take images at all rejects, so the caller can say so.
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
  await assert.rejects(() => exporter.copy(0), /clipboard/, "no clipboard → rejects");
});

// The download link is made in a frame of its own, in a closed shadow root. Each
// frame's document is reached through the getter the export itself uses, and a
// link made there records its click instead of navigating, which jsdom can't do.
const clicks: Array<{ download: string; href: string; attached: boolean }> = [];
const frameDocument = Object.getOwnPropertyDescriptor(
  window.HTMLIFrameElement.prototype,
  "contentDocument",
)!;
const savingFrames: HTMLIFrameElement[] = [];
Object.defineProperty(window.HTMLIFrameElement.prototype, "contentDocument", {
  configurable: true,
  get(this: HTMLIFrameElement) {
    const owner = frameDocument.get!.call(this) as Document;
    savingFrames.push(this);
    const createElement = owner.createElement.bind(owner);
    owner.createElement = (name: string) => {
      const link = createElement(name) as HTMLAnchorElement;
      link.click = () => {
        clicks.push({ download: link.download, href: link.href, attached: link.isConnected });
      };
      return link;
    };
    return owner;
  },
});

// Everything the page's own document hears of while frames are being saved.
const pageSaw: string[] = [];
new window.MutationObserver((records) => {
  for (const { addedNodes } of records) {
    for (const node of addedNodes) pageSaw.push((node as Element).outerHTML);
  }
}).observe(document, { childList: true, subtree: true });
document.addEventListener("click", () => pageSaw.push("a click"), true);

const revoked: string[] = [];
let objectUrls = 0;
globals.URL = Object.assign(URL, {
  createObjectURL: () => `blob:test/${++objectUrls}`,
  revokeObjectURL: (url: string) => revoked.push(url),
});

const realSetTimeout = globalThis.setTimeout;

// Each case reads the clicks and revokes the saves before it left behind.
describe("save downloads the encoded frame", () => {
  // Capture the deferred revoke instead of waiting out its real delay.
  const deferred: Array<() => void> = [];

  test("the download is named after the image and the frame", async () => {
    globals.setTimeout = (fn: () => void, ms: number) => {
      deferred.push(fn);
      assert.ok(ms > 0, "the revoke is deferred, not queued for the next tick");
      return 0;
    };
    try {
      await exporter.save(4);
    } finally {
      globals.setTimeout = realSetTimeout;
    }

    assert.equal(clicks.length, 1, "the download was triggered");
    assert.equal(clicks[0]!.download, "cat-f005.png", "named after the image and the frame");
    assert.equal(clicks[0]!.href, "blob:test/1", "points at the encoded frame");
  });

  test("the page sees neither the link nor the frame it is in", () => {
    assert.equal(clicks[0]!.attached, false, "the link is never attached");
    const root = savingFrames[0]!.getRootNode() as ShadowRoot;
    assert.equal(root.mode, "closed", "its frame is out of the page's reach");
    assert.equal(pageSaw.length, 1, "only the host was added to the page");
    assert.doesNotMatch(pageSaw[0]!, /blob:|<a|<iframe/, "and it says nothing of the download");
  });

  test("the object URL is released only after the download has started", () => {
    // The object URL is released, but only after the browser has had a chance to
    // start reading it — revoking inline can cancel the download.
    assert.deepEqual(revoked, [], "not revoked while the download is starting");
    assert.equal(savingFrames[0]!.isConnected, true, "nor is its frame taken away");
    assert.equal(deferred.length, 1, "a revoke was scheduled");
    deferred[0]!();
    assert.deepEqual(revoked, ["blob:test/1"], "the blob is released afterwards");
    assert.equal(savingFrames[0]!.isConnected, false, "and the frame goes with it");
  });

  test("a document with no <body> still gets its download", async () => {
    // A document with no <body> (an SVG or XML document) still gets its download:
    // the frame it starts from goes on the root element instead.
    const body = document.body;
    body.remove();
    globals.setTimeout = () => 0;
    try {
      await exporter.save(0);
    } finally {
      globals.setTimeout = realSetTimeout;
      document.documentElement.appendChild(body);
    }
    assert.equal(clicks.length, 2, "the download was triggered without a <body>");
    assert.equal(clicks[1]!.download, "cat-f001.png");
  });
});
