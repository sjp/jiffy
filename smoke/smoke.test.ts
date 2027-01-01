// Real-browser smoke test: load the built Chrome extension in the oldest Chrome
// the manifest claims to support, pick an animated GIF on a real page, and check
// the pixels that end up on screen.
//
// Everything in `npm test` runs against jsdom with a faked `browser`, which is
// what makes it fast and what makes it blind to a whole class of bug: the ones
// that only exist in the extension runtime. Three bugs Jiffy has had were
// exactly that shape, and none of them could have been caught there:
//
//   - the `browser.*` namespace not existing in the Chrome version the manifest
//     names, so the service worker dies before it registers a listener;
//   - the decode worker being refused an extension-URL script and needing the
//     `blob:` fallback, which no headless test exercises;
//   - the overlay being mounted into a containing block it didn't expect, which
//     needs real layout to go wrong.
//
// So the assertions here are deliberately *outcome* assertions — what a user
// would see — rather than unit-level ones, and the fixture page is built to be
// hostile in the ways that broke those three: a scaled, margined <body> that a
// misplaced overlay cannot survive, the page scrolled away from the origin, and
// a cross-origin image alongside the same-origin one.
//
//   npm run test:smoke              # downloads the pinned Chrome if needed
//   JIFFY_SMOKE_CHANNEL=stable npm run test:smoke   # what most users have
//   JIFFY_SMOKE_CHROME=/usr/bin/chromium npm run test:smoke
//   JIFFY_SMOKE_HEADFUL=1 npm run test:smoke   # watch it happen
//
// It runs under its own Vitest config (vitest.smoke.config.ts), so `npm test`
// never picks it up. The tests in each `describe` are the steps of one scenario
// on one page, run in order: each acts on the page as the one before left it,
// so narrowing a run with `-t` to a single step doesn't work. A `beforeAll`
// that can't do its part (a pick that never comes up) fails its block's tests
// without running them; a failed check doesn't stop the steps after it.
//
// Which Chrome: the milestone in `dist-chrome/manifest.json`'s
// `minimum_chrome_version`, resolved to a Chrome for Testing build. That is the
// point of the exercise — if the floor is a lie, this fails on the build the
// store would serve to those users. `JIFFY_SMOKE_CHANNEL` asks for the current
// build of a release channel instead, to notice a change in Chrome that breaks
// Jiffy. `JIFFY_SMOKE_CHROME` overrides both with a local binary, which is how
// to run this on a platform Chrome for Testing has no build for (linux-arm64
// before milestone 153, notably: `@puppeteer/browsers` hands out the x64 archive
// there and it won't execute).
//
// Chrome only, deliberately. Firefox's MV3 background is an event page rather
// than a service worker and is exposed as no target puppeteer can attach to, so
// there is no extension context to arm the pick from without adding a second
// driving mechanism (an extension page opened as a tab) on top of a second
// browser, a second install path and a second set of timing. All three bugs
// this exists for are Chrome's; what stays uncovered is the Firefox content
// script's own realm, where the overlay's mounting has to cross an Xray
// boundary. Nothing automated exercises that, so it needs a manual run in
// Firefox.
//
// The one thing this can't drive is the permission grant. `activeTab` is given
// out when the user clicks the toolbar button, and `permissions.request` needs a
// user gesture on browser UI — neither exists headlessly. So the copy of the
// build under test has a host permission for the fixture's origins patched into
// its manifest, and the pick is started the way popup.ts starts it
// (`scripting.executeScript` + a PICK_GIF message) rather than by clicking the
// button. Nothing else about the build is touched; `src/popup/popup.test.ts`
// covers the popup's own logic.

import { cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  Browser,
  ChromeReleaseChannel,
  detectBrowserPlatform,
  install,
  resolveBuildId,
} from "@puppeteer/browsers";
import puppeteer, {
  TargetType,
  type Browser as PuppeteerBrowser,
  type CDPSession,
  type Frame,
  type KeyInput,
  type Page,
  type WebWorker,
} from "puppeteer-core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "vitest";

import { gifFile } from "../src/test/gifEncoder.ts";
import { GIF } from "../src/test/gifFixture.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dist = path.join(root, "dist-chrome");
const cache = path.join(root, "node_modules/.cache");
const extDir = path.join(cache, "jiffy-smoke-ext");
const localPage = path.join(cache, "jiffy-smoke-local.html");
const fixtures = path.join(root, "src/test/fixtures");
const downloadsDir = path.join(cache, "jiffy-smoke-downloads");
const browsersDir = path.join(cache, "jiffy-browsers");

/** Rendered size of the fixture images. Tall enough that the control bar, which
 *  anchors to the bottom edge, is nowhere near the pixels sampled at 25% down. */
const IMG_W = 320;
const IMG_H = 240;
/** How far the fixture is scrolled before picking, so page ≠ viewport coordinates. */
const SCROLL_Y = 150;
/** Long enough for a cold player bundle + worker spawn on a loaded CI runner. */
const READY_MS = 30_000;

/** What the readout's tooltip says for each fixture: format, frames, duration. */
const GIF_INFO = "GIF · 2 frames · 0.2s";
const WEBP_INFO = "WebP · 2 frames · 0.2s";
const APNG_INFO = "APNG · 2 frames · 0.2s";
const LONG_INFO = "GIF · 480 frames · 48.0s";

// ---------------------------------------------------------------- the fixture

/**
 * The page under test. Two animated images on a deliberately awkward layout:
 *
 * - a `transform` and a margin on <body>, which once put the overlay off the image.
 *   A transformed <body> is a containing block, so an overlay hosted inside it
 *   is both offset by body's own box and scaled again by the transform — and
 *   subtracting the containing block's origin cannot undo a scale. Hosting on
 *   <html> is what keeps it right; the pixel checks below land on the page's own
 *   grey background if it isn't. (The scale is also mirrored onto the overlay by
 *   ./transformBox, so a correct build draws the frame at 1.25× over an image
 *   the page drew at 1.25× — both halves of that have to be right to pass.)
 * - a spacer that makes the document scrollable, so the pick happens with a
 *   scroll offset applied and a page/viewport mix-up can't pass.
 * - one same-origin image and one served from the other loopback name. A
 *   content-script fetch is subject to the page's CORS, and the server sends no
 *   allow-origin header, so the second image can only be read through the
 *   background's privileged fetch — which puts the whole port-streaming tier on
 *   the same path as the pick.
 *
 * The GIF itself is `src/test/gifFixture.ts`: 2×1, frame 0 = black|white and
 * frame 1 = white|black, which is what makes a screenshot readable as "which
 * frame is on screen" with no image decoding on this side.
 */
function fixtureHtml(crossOriginSrc: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Jiffy smoke fixture</title>
<style>
  body { transform: scale(1.25); transform-origin: 0 0; margin: 40px; background: #808080; font: 14px sans-serif; }
  img { display: block; width: ${IMG_W}px; height: ${IMG_H}px; }
  .spacer { height: 200px; }
  .tail { height: 600px; }
</style>
</head>
<body>
  <div class="spacer">same-origin below, cross-origin under it</div>
  <a id="local-link" href="/elsewhere"><img id="local" src="/cat.gif" alt="local"></a>
  <div class="spacer"></div>
  <img id="remote" src="${crossOriginSrc}" alt="remote">
  <div class="tail"></div>
</body>
</html>
`;
}

/**
 * The Content-Security-Policy the strict fixture page is served with. It leaves
 * out `'unsafe-inline'` for styles, which is what a `<style>` element inserted
 * into the page (the pick cursor, every shadow root's stylesheet) would need if
 * the page's policy applied to it, and it leaves out `blob:` for workers, which
 * is the one way Chrome lets the decode worker start.
 */
const STRICT_CSP = "default-src 'self'; style-src 'self'; worker-src 'self'";

/** A page under STRICT_CSP: one image, and its styles from a file, as the policy requires. */
const CSP_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Jiffy strict-CSP fixture</title>
<link rel="stylesheet" href="/csp.css">
</head>
<body>
  <img id="csp" src="/cat.gif" alt="strict CSP">
</body>
</html>
`;
const CSP_CSS = `body { margin: 40px; background: #808080; }
img { display: block; width: ${IMG_W}px; height: ${IMG_H}px; }
`;

/**
 * The other formats, each the same two frames as the GIF, made by a real
 * encoder (see src/test/fixtures/make.sh). Both decoders rebuild every frame
 * as a file of its own and hand it to `createImageBitmap`, which only a browser
 * can say it accepts. Beside them, a GIF that gives its own size as 0×0, which
 * the browser shows at the size of its first frame, and one too long to hold in
 * memory decoded.
 */
const FORMATS_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Jiffy formats fixture</title>
<style>
  body { margin: 40px; background: #808080; }
  img { display: block; width: ${IMG_W}px; height: ${IMG_H}px; margin-bottom: 40px; }
</style>
</head>
<body>
  <img id="webp" src="/cat.webp" alt="WebP">
  <img id="apng" src="/cat.png" alt="APNG">
  <img id="sizeless" src="/sizeless.gif" alt="GIF declared as 0×0">
  <img id="long" src="/long.gif" alt="long GIF">
</body>
</html>
`;

/** The GIF with its black and white swapped for red and blue, to tell it from the original. */
const COLOUR_GIF = Buffer.from(GIF);
COLOUR_GIF.set([0xff, 0x00, 0x00, 0x00, 0x00, 0xff], 13);

/** The GIF with its logical screen declared as 0×0. */
const SIZELESS_GIF = Buffer.from(GIF);
SIZELESS_GIF.fill(0, 6, 10);

/**
 * The GIF's two frames at 1920×1080, 240 times over. Decoded, its frames take
 * about 1.3 GB, over the most Jiffy allows on any machine, so they have to be
 * decoded as they are shown.
 */
const LONG_GIF = ((): Buffer => {
  const [width, height] = [1920, 1080];
  const pair = [0, 1].map((left) => ({
    width,
    height,
    pixels: Uint8Array.from({ length: width * height }, (_, i) =>
      i % width < width / 2 ? left : 1 - left,
    ),
    minCodeSize: 2,
    gce: { delay: 10 },
  }));
  const globalTable = [0, 0, 0, 0xff, 0xff, 0xff];
  const once = Buffer.from(gifFile({ width, height, globalTable, frames: pair, trailer: false }));
  const head = 13 + globalTable.length;
  const both = once.subarray(head);
  return Buffer.concat([
    once.subarray(0, head),
    ...Array.from({ length: 240 }, () => both),
    Buffer.of(0x3b),
  ]);
})();

/** How long the GIF is held back from whoever `/slow.gif?<who>` names. */
const SLOW_MS = 1500;

/**
 * An image whose own copy arrives at once but whose animation takes Jiffy a
 * while to fetch, which leaves the page time to change it in between.
 */
const SWAP_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Jiffy swapped-image fixture</title>
<style>
  body { margin: 40px; background: #808080; }
  img { display: block; width: ${IMG_W}px; height: ${IMG_H}px; }
</style>
</head>
<body>
  <img id="swap" src="/slow.gif?script" alt="swapped">
</body>
</html>
`;

/**
 * Images in the browser's top layer, which paints above everything on the page
 * itself. What can put a player in the wrong place, or out of reach, is all here:
 * a page scrolled away from the origin, a transform around the dialogs that
 * doesn't apply to them, borders, padding, scrolling and transforms of their own,
 * a dialog smaller than the control bar, a dialog inside a component that the
 * image is slotted into, page rules for what is in a dialog and for every
 * backdrop, and a lightbox that closes on any click in it.
 */
const TOP_LAYER_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Jiffy top-layer fixture</title>
<style>
  body { margin: 40px; height: 3000px; background: #808080; }
  .around { transform: translate(30px, 20px) scale(1.1); }
  img { display: block; width: ${IMG_W}px; height: ${IMG_H}px; }
  dialog, [popover] { background: #808080; }
  dialog > * { margin: 10px; padding: 10px; }
  dialog > img { margin: 0; padding: 0; }
  ::backdrop { background: #808080; }
  #scrolled { box-sizing: border-box; height: 400px; padding: 13px; border: 7px solid #606060; }
  #turned { transform: rotate(180deg) scale(0.9); height: 400px; border: 7px solid #606060; }
  #tipped { transform: perspective(900px) rotateY(20deg); }
  #small img { width: 100px; height: 100px; }
  #pane { height: 300px; overflow: auto; }
  #pane, #pane img { margin: 0; padding: 0; }
  .spacer { height: 500px; }
</style>
</head>
<body>
  <div class="around">
    <dialog id="modal"><button id="before">before</button><img src="/cat.gif" alt="modal"></dialog>
    <dialog id="scrolled"><div class="spacer"></div><img src="/cat.gif" alt="scrolled"><div class="spacer"></div></dialog>
    <dialog id="turned"><div class="spacer"></div><img src="/cat.gif" alt="turned"><div class="spacer"></div></dialog>
    <dialog id="tipped"><img src="/cat.gif" alt="tipped"></dialog>
    <dialog id="small"><img src="/cat.gif" alt="small"></dialog>
    <dialog id="paned"><div id="pane"><div style="height: 180px"></div><img src="/cat.gif" alt="paned"></div></dialog>
    <div id="pop" popover><img src="/cat.gif" alt="popover"></div>
    <div id="full"><img src="/cat.gif" alt="fullscreen"></div>
    <x-dialog id="component"><img src="/cat.gif" alt="slotted"></x-dialog>
    <dialog id="slow"><img src="/slow.gif?script" alt="slow"></dialog>
  </div>
  <script>
    document.querySelector("#modal").addEventListener("click", (event) => event.currentTarget.close());
    document.querySelector("#component").attachShadow({ mode: "open" }).innerHTML =
      "<dialog><slot></slot></dialog>";
  </script>
</body>
</html>
`;

/** The same picture in both frames, so that a screenshot doesn't depend on its timing. */
const STEADY_GIF = Buffer.from(COLOUR_GIF);
STEADY_GIF.copyWithin(60, 37, 42);

/** That one again, with its left half transparent. */
const CLEAR_GIF = Buffer.from(STEADY_GIF);
for (const extension of [19, 42]) {
  CLEAR_GIF[extension + 3] = 0x09; // transparent, and cleared after each frame
  CLEAR_GIF[extension + 6] = 0; // colour 0
}

/**
 * One image for the tests to style, in a card with a striped background that shows
 * through wherever the image doesn't cover it. The SVG effects are there to be
 * referred to by the image's style.
 */
const STYLED_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Jiffy styled-image fixture</title>
<style>
  body { margin: 0; height: 3000px; background: #808080; }
  .card { box-sizing: border-box; width: 600px; height: 500px; padding: 60px;
    background: repeating-linear-gradient(45deg, #ffe0a0 0 20px, #a0e0ff 20px 40px); }
  img { display: block; width: ${IMG_W}px; height: ${IMG_H}px; }
</style>
</head>
<body>
  <svg width="0" height="0" style="position: absolute">
    <mask id="half"><rect width="160" height="999" fill="white"/></mask>
  </svg>
  <dialog id="box"></dialog>
  <div class="card"><img id="pic" src="/steady.gif" alt="styled"></div>
</body>
</html>
`;

/**
 * Names for the GIF with letters, and ways of writing them, that an ASCII name
 * doesn't have, each with the name a saved frame should get on disk.
 */
const NAMED_GIFS = [
  { path: "/%E7%8C%AB.gif", saved: "猫-f001.png" },
  { path: "/caf%C3%A9%20%D0%BA%D0%BE%D1%82.gif", saved: "café-кот-f001.png" },
  { path: "/%E0%A4%B9%E0%A4%BF%E0%A4%A8%E0%A5%8D%E0%A4%A6%E0%A5%80.gif", saved: "हिन्दी-f001.png" },
  // With a character that has what follows it written backwards, as "cat" and "gif.exe".
  { path: "/cat%E2%80%AEexe.fig.gif", saved: "cat-exe.fig-f001.png" },
  { path: "/con.%E7%8C%AB.gif", saved: "con-猫-f001.png" },
  { path: `/${"%E7%8C%AB".repeat(200)}.gif`, saved: `${"猫".repeat(64)}-f001.png` },
];

/** A name that isn't private, for a page on the public web. Chrome is told to resolve it here. */
const PUBLIC_HOST = "public.test";

/**
 * A page whose image sits in a frame written inline, and so with no URL of its
 * own to say whose it is. `/framed` is that page, `/framed?sandbox` the same with
 * the frame sandboxed. The image is on a loopback name either way, and is
 * asked for with the page's own host in the query, to tell the requests apart.
 */
function framedHtml(src: string, sandboxed: boolean): string {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Jiffy framed fixture</title></head>
<body>
  <iframe ${sandboxed ? 'sandbox="allow-scripts"' : ""} width="600" height="400"
    srcdoc='<img id="framed" width="${IMG_W}" height="${IMG_H}" src="${src}" alt="framed">'></iframe>
</body>
</html>
`;
}

/**
 * What people take for animated images but isn't one: a video that plays like a
 * GIF, and a picture shown as a background, on a page with a background of its own.
 * The videos have no source, which changes nothing about where they are. `/looks-like`
 * is that page, `/looks-like?framed` just the video, for the frames in it.
 */
const GIF_LIKE_VIDEO = "<video loop muted playsinline></video>";
const looksLikeHtml = (otherOrigin: string): string => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Jiffy look-alikes fixture</title>
<style>
  body { margin: 0; height: 3000px; background: #808080 url(/cat.gif) no-repeat; }
  video, .picture { display: block; width: 200px; height: 120px; margin: 10px; }
  .picture, .hero, #lightbox { background: url(/cat.gif) center / cover; }
  .hero { width: 100%; height: 300px; }
  .hero + div { height: 100px; }
  .card { width: 200px; height: 120px; background: #fff; }
  iframe { width: 300px; height: 150px; border: 0; }
  #component { display: block; width: 200px; }
  #stacked { position: relative; width: 200px; height: 120px; }
  #stacked > * { position: absolute; inset: 0; margin: 0; width: 200px; height: 120px; }
  dialog, [popover] { border: 0; padding: 30px; }
  #lightbox { width: 200px; height: 120px; }
</style>
</head>
<body>
  <div class="hero"></div><div id="empty"></div>
  <video id="plain"></video>
  <a id="link" href="#followed">${GIF_LIKE_VIDEO}</a>
  <div id="picture" class="picture"></div>
  <div id="stacked"><img src="/cat.gif" alt="under">${GIF_LIKE_VIDEO}</div>
  <x-video id="component"></x-video>
  <iframe id="same" src="/looks-like?framed"></iframe>
  <iframe id="other" src="${otherOrigin}/looks-like?framed"></iframe>
  <dialog id="modal">${GIF_LIKE_VIDEO}</dialog>
  <dialog id="lightbox"></dialog>
  <div id="pop" popover>${GIF_LIKE_VIDEO}</div>
  <div id="full">${GIF_LIKE_VIDEO}</div>
  <script>
    document.querySelector("#component").attachShadow({ mode: "open" }).innerHTML =
      '<video loop style="display: block; width: 200px; height: 120px"></video>';
    document.querySelector("#component").shadowRoot.querySelector("video").muted = true;
  </script>
</body>
</html>
`;

/** Requests for the GIF made by a script of some kind rather than an `<img>`. */
const gifFetches: { query: string; origin: string | undefined }[] = [];

/**
 * Serve the fixture on 127.0.0.1 and the GIF on both loopback names. No CORS
 * header is sent, which is what makes the cross-origin image a real test of the
 * background fetch tier: the content script's own fetch is refused and the
 * bytes have to come back over the runtime port instead.
 */
async function startServer(): Promise<{ server: Server; port: number }> {
  const images: Record<string, [type: string, body: Buffer]> = {
    "/cat.webp": ["image/webp", await readFile(path.join(fixtures, "img2webp-2x1.webp"))],
    // Served as image/png, as APNGs usually are.
    "/cat.png": ["image/png", await readFile(path.join(fixtures, "apngasm-2x1.png"))],
    "/sizeless.gif": ["image/gif", SIZELESS_GIF],
    "/long.gif": ["image/gif", LONG_GIF],
  };
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
    if (url.pathname === "/cat.gif" || NAMED_GIFS.some((gif) => gif.path === url.pathname)) {
      if (req.headers["sec-fetch-dest"] === "empty") {
        gifFetches.push({ query: url.search, origin: req.headers.origin });
      }
      res.writeHead(200, {
        "content-type": "image/gif",
        "cache-control": "no-store",
      });
      res.end(Buffer.from(GIF));
      return;
    }
    const still = { "/steady.gif": STEADY_GIF, "/clear.gif": CLEAR_GIF }[url.pathname];
    if (still) {
      res.writeHead(200, {
        "content-type": "image/gif",
        "cache-control": "no-store",
      });
      res.end(still);
      return;
    }
    if (url.pathname === "/styled") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(STYLED_HTML);
      return;
    }
    if (url.pathname === "/colour.gif" || url.pathname === "/slow.gif") {
      const colour = url.pathname === "/colour.gif";
      const asker = req.headers["sec-fetch-dest"] === "empty" ? "?script" : "?img";
      const send = (): void => {
        res.writeHead(200, {
          "content-type": "image/gif",
          "cache-control": "no-store",
        });
        res.end(colour ? COLOUR_GIF : Buffer.from(GIF));
      };
      // The held-back image outlasts the held-back fetch, so the page is still
      // waiting for its new picture when Jiffy has the old one ready.
      const delay = url.search !== asker ? 0 : asker === "?img" ? SLOW_MS * 2 : SLOW_MS;
      setTimeout(send, delay);
      return;
    }
    if (url.pathname === "/top-layer") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(TOP_LAYER_HTML);
      return;
    }
    if (url.pathname === "/looks-like") {
      const { port } = server.address() as AddressInfo;
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        url.searchParams.has("framed")
          ? `<!doctype html><style>video { width: 200px; height: 120px; }</style>${GIF_LIKE_VIDEO}`
          : looksLikeHtml(`http://localhost:${port}`),
      );
      return;
    }
    if (url.pathname === "/swap") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(SWAP_HTML);
      return;
    }
    const image = images[url.pathname];
    if (image) {
      res.writeHead(200, {
        "content-type": image[0],
        "cache-control": "no-store",
      });
      res.end(image[1]);
      return;
    }
    if (url.pathname === "/formats") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(FORMATS_HTML);
      return;
    }
    if (url.pathname === "/csp") {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": STRICT_CSP,
      });
      res.end(CSP_HTML);
      return;
    }
    if (url.pathname === "/csp.css") {
      res.writeHead(200, { "content-type": "text/css" });
      res.end(CSP_CSS);
      return;
    }
    if (url.pathname === "/framed") {
      const { port } = server.address() as AddressInfo;
      // The other loopback name from the private page's, so that page's own
      // fetch is refused as well and both need the background's.
      const src = `http://localhost:${port}/cat.gif?${url.hostname}`;
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(framedHtml(src, url.searchParams.has("sandbox")));
      return;
    }
    if (url.pathname === "/") {
      const { port } = server.address() as AddressInfo;
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(fixtureHtml(`http://localhost:${port}/cat.gif`));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, port: (server.address() as AddressInfo).port };
}

// ------------------------------------------------------- the build under test

interface Manifest {
  minimum_chrome_version?: string;
  [key: string]: unknown;
}

/**
 * Copy `dist-chrome/` somewhere writable and patch a host permission into it.
 * Returns the manifest as built, so the caller can read the version floor off
 * the real one rather than the patched copy.
 */
async function stageExtension(port: number): Promise<Manifest> {
  const manifest = JSON.parse(await readFile(path.join(dist, "manifest.json"), "utf8")) as Manifest;
  await rm(extDir, { recursive: true, force: true });
  await mkdir(path.dirname(extDir), { recursive: true });
  await cp(dist, extDir, { recursive: true });
  await writeFile(
    path.join(extDir, "manifest.json"),
    JSON.stringify(
      {
        ...manifest,
        host_permissions: [
          ...["127.0.0.1", "localhost", PUBLIC_HOST].map((host) => `http://${host}:${port}/*`),
          "file:///*",
        ],
      },
      null,
      2,
    ),
  );
  return manifest;
}

/** The Chrome to run: the manifest's floor, unless JIFFY_SMOKE_CHANNEL names a
 *  release channel or JIFFY_SMOKE_CHROME a local binary. */
async function resolveChrome(
  manifest: Manifest,
): Promise<{ executablePath: string; described: string }> {
  const override = process.env["JIFFY_SMOKE_CHROME"];
  if (override)
    return {
      executablePath: override,
      described: `${override} (JIFFY_SMOKE_CHROME)`,
    };

  const channel = process.env["JIFFY_SMOKE_CHANNEL"];
  let wanted: string;
  let source: string;
  if (channel) {
    // Checked here because resolveBuildId passes a name it doesn't know through
    // as if it were a build, which then fails as a download that isn't there.
    const channels: string[] = Object.values(ChromeReleaseChannel);
    expect(channels, "JIFFY_SMOKE_CHANNEL is a Chrome release channel").toContain(channel);
    wanted = channel;
    source = `JIFFY_SMOKE_CHANNEL ${channel}`;
  } else {
    wanted = manifest.minimum_chrome_version ?? "";
    expect(wanted, "minimum_chrome_version is a milestone number").toMatch(/^\d+$/);
    source = `minimum_chrome_version ${wanted}`;
  }
  const platform = detectBrowserPlatform();
  if (!platform) throw new Error("Chrome for Testing has no build for this platform");
  const buildId = await resolveBuildId(Browser.CHROME, platform, wanted);
  const installed = await install({
    browser: Browser.CHROME,
    platform,
    buildId,
    cacheDir: browsersDir,
  });
  return {
    executablePath: installed.executablePath,
    described: `Chrome for Testing ${buildId} (${source})`,
  };
}

// ---------------------------------------------------------------- the helpers

type Rgb = [r: number, g: number, b: number];
interface Sample {
  left: Rgb;
  right: Rgb;
}

/** A place on an image, as fractions of its box across and down. */
type Spot = [across: number, down: number];

/**
 * Colours at `spots` on the image at `selector`, read off a real screenshot.
 *
 * The overlay's canvas lives in a CLOSED shadow root, so that page script can't
 * read back the decoded pixels (see src/content/host.ts). That is deliberate and
 * not something to work around here, so the only honest way to ask what is on
 * screen is to look at the screen. The screenshot goes back into the page as a
 * data: URL (which taints nothing) and is read with getImageData, so no PNG
 * decoder is needed on this side.
 *
 * `decodeIn` is the page that reads the screenshot back, for a page whose own
 * CSP refuses a data: image.
 */
async function sampleSpots(
  page: Page,
  selector: string,
  spots: Spot[],
  decodeIn: Page = page,
): Promise<Rgb[]> {
  const rect = await page.evaluate((sel) => {
    const r = document.querySelector(sel)!.getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  }, selector);
  const shot = await page.screenshot({ encoding: "base64", type: "png" });
  return decodeIn.evaluate(
    async (b64, box, at) => {
      const img = new Image();
      img.src = `data:image/png;base64,${b64}`;
      await img.decode();
      const canvas = document.createElement("canvas");
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      const ctx = canvas.getContext("2d")!;
      ctx.drawImage(img, 0, 0);
      return at.map(([fx, fy]): [number, number, number] => {
        const x = Math.round(box.x + box.width * fx);
        const y = Math.round(box.y + box.height * fy);
        const [r = 0, g = 0, b = 0] = ctx.getImageData(x, y, 1, 1).data;
        return [r, g, b];
      });
    },
    shot,
    rect,
    spots,
  );
}

/**
 * Colours at 25% and 75% across `selector`, a quarter of the way down it unless
 * `down` says otherwise. `decodeIn` is as for `sampleSpots`.
 */
async function sampleImage(
  page: Page,
  selector: string,
  decodeIn: Page = page,
  down = 0.25,
): Promise<Sample> {
  const spots: Spot[] = [
    [0.25, down],
    [0.75, down],
  ];
  const [left, right] = await sampleSpots(page, selector, spots, decodeIn);
  return { left: left!, right: right! };
}

/**
 * How many pixels differ between two screenshots, and the first that does. The
 * slack is for smoothing, along curved edges and in a picture that is stretched,
 * which needn't come out the same to the last digit.
 *
 * `reach` is how many pixels away a colour may come from. An edge at an angle is
 * smoothed differently for a canvas than for an image, all along its length, but
 * never beyond the colours right beside it.
 */
function compareShots(
  page: Page,
  before: string,
  after: string,
  reach = 0,
): Promise<[number, string]> {
  return page.evaluate(
    async (shots, near) => {
      const [a, b] = await Promise.all(
        shots.map(async (b64) => {
          const img = new Image();
          img.src = `data:image/png;base64,${b64}`;
          await img.decode();
          const canvas = new OffscreenCanvas(img.naturalWidth, img.naturalHeight);
          const ctx = canvas.getContext("2d")!;
          ctx.drawImage(img, 0, 0);
          return ctx.getImageData(0, 0, canvas.width, canvas.height);
        }),
      );
      let count = 0;
      let first = "";
      for (let i = 0; i < a!.data.length; i += 4) {
        const was = Array.from(a!.data.subarray(i, i + 3));
        const is = Array.from(b!.data.subarray(i, i + 3));
        if (was.every((value, channel) => Math.abs(value - is[channel]!) <= 24)) continue;
        const at = i / 4;
        const low = [...was];
        const high = [...was];
        for (let dy = -near; dy <= near; dy++) {
          for (let dx = -near; dx <= near; dx++) {
            const x = (at % a!.width) + dx;
            const y = Math.floor(at / a!.width) + dy;
            if (x < 0 || y < 0 || x >= a!.width || y >= a!.height) continue;
            for (let channel = 0; channel < 3; channel++) {
              const value = a!.data[(y * a!.width + x) * 4 + channel]!;
              low[channel] = Math.min(low[channel]!, value);
              high[channel] = Math.max(high[channel]!, value);
            }
          }
        }
        if (is.every((v, channel) => v >= low[channel]! - 24 && v <= high[channel]! + 24)) continue;
        first ||= `at ${at % a!.width},${Math.floor(at / a!.width)}: ${was.join()} became ${is.join()}`;
        count++;
      }
      return [count, first] as [number, string];
    },
    [before, after],
    reach,
  );
}

const isDark = ([r, g, b]: Rgb) => Math.max(r, g, b) < 60;
const isLight = ([r, g, b]: Rgb) => Math.min(r, g, b) > 195;
/** Neither black nor white: the page's own grey. */
const isGrey = (rgb: Rgb) => !isDark(rgb) && !isLight(rgb);

/**
 * Expect the two halves to read as `frame`, and say what was actually there
 * when they don't — a failure here is "the overlay isn't where it should be" or
 * "it drew the wrong frame", and the colours tell those apart (the fixture's own
 * background is mid-grey, so a misplaced overlay reads as neither).
 */
function expectFrame(sample: Sample, frame: 0 | 1, what: string): void {
  const [dark, light] = frame === 0 ? [sample.left, sample.right] : [sample.right, sample.left];
  const seen = `left=rgb(${sample.left.join(",")}) right=rgb(${sample.right.join(",")})`;
  expect(isDark(dark) && isLight(light), `${what}: expected frame ${frame}, saw ${seen}`).toBe(
    true,
  );
}

/** The parts of a DevTools Protocol DOM node read here. */
interface DomNode {
  backendNodeId: number;
  localName: string;
  attributes?: string[];
  children?: DomNode[];
  shadowRoots?: DomNode[];
}

/** One DevTools session per page, for looking inside shadow roots (see barNodes). */
const sessions = new WeakMap<Page, Promise<CDPSession>>();
function devtools(page: Page): Promise<CDPSession> {
  let session = sessions.get(page);
  if (!session) {
    session = page.createCDPSession();
    sessions.set(page, session);
  }
  return session;
}

/** The value of `node`'s attribute `name`, or undefined if it has none. */
function attr(node: DomNode, name: string): string | undefined {
  const list = node.attributes ?? [];
  const at = list.findIndex((value, i) => i % 2 === 0 && value === name);
  return at < 0 ? undefined : list[at + 1];
}

/** `node` and everything under it, shadow trees included, in document order. */
function flatten(node: DomNode): DomNode[] {
  return [node, ...[...(node.shadowRoots ?? []), ...(node.children ?? [])].flatMap(flatten)];
}

const isBar = (node: DomNode): boolean =>
  attr(node, "aria-label") === "Jiffy playback controls" &&
  (attr(node, "class") ?? "").split(" ").includes("bar");

/**
 * Every control bar on the page, as the list of nodes in it, the bar itself
 * first. Page script can't be used to find them, so they are read over the
 * DevTools Protocol, which sees into any shadow root; nothing in the build has
 * to open one up for the test.
 */
async function barNodes(page: Page): Promise<DomNode[][]> {
  const session = await devtools(page);
  const { root: doc } = await session.send("DOM.getDocument", {
    depth: -1,
    pierce: true,
  });
  return flatten(doc as DomNode)
    .filter(isBar)
    .map(flatten);
}

/** Run `fn` in the page with `node` as its argument, and return what it returns. */
async function onNode<T>(page: Page, node: DomNode, fn: (el: HTMLElement) => T): Promise<T> {
  const session = await devtools(page);
  const { object } = await session.send("DOM.resolveNode", {
    backendNodeId: node.backendNodeId,
  });
  const { result, exceptionDetails } = await session.send("Runtime.callFunctionOn", {
    objectId: object.objectId!,
    functionDeclaration: `function () { return (${fn.toString()})(this); }`,
    returnByValue: true,
  });
  if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? "onNode failed");
  return result.value as T;
}

/**
 * How many overlays and control bars are on the page, read from their hosts
 * wherever they are attached, the page's open shadow trees included. The
 * overlay's host is told apart by the stacking order it carries.
 */
async function jiffyHosts(page: Page): Promise<{ overlays: number; controls: number }> {
  const overlays = await page.evaluate(() => {
    const within = (tree: Document | ShadowRoot): HTMLElement[] =>
      [...tree.querySelectorAll<HTMLElement>("*")].flatMap((el) =>
        el.shadowRoot ? [el, ...within(el.shadowRoot)] : [el],
      );
    return within(document).filter(
      (el) => el.shadowRoot === null && el.style.zIndex === "2147483646",
    ).length;
  });
  return { overlays, controls: (await barNodes(page)).length };
}

/** The first control in any bar for which `matches` holds. */
async function findControl(
  page: Page,
  matches: (node: DomNode) => boolean,
): Promise<DomNode | undefined> {
  return (await barNodes(page)).flat().find(matches);
}

/** Click `node` with the real mouse, as a user would. */
async function clickNode(page: Page, node: DomNode): Promise<void> {
  const session = await devtools(page);
  const { backendNodeId } = node;
  await session.send("DOM.scrollIntoViewIfNeeded", { backendNodeId });
  const centre = await onNode(page, node, (el) => {
    const r = el.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  });
  await page.mouse.click(centre.x, centre.y);
}

/**
 * Click the control labelled `label` in the first control bar that has one, and
 * say whether there was one.
 */
async function pressControl(page: Page, label: string): Promise<boolean> {
  const control = await findControl(page, (node) => attr(node, "aria-label") === label);
  if (!control) return false;
  await clickNode(page, control);
  return true;
}

interface AxNode {
  role: string;
  name: string;
  /** States such as `checked` and `focused`, by name; only those the browser gives. */
  states: Record<string, unknown>;
}

/**
 * `node` and what is under it as the browser describes it to assistive tech, less
 * what it leaves out of that.
 */
async function axNodes(page: Page, node: DomNode): Promise<AxNode[]> {
  const session = await devtools(page);
  const { nodes } = await session.send("Accessibility.queryAXTree", {
    backendNodeId: node.backendNodeId,
  });
  return nodes
    .filter((ax) => !ax.ignored)
    .map((ax) => ({
      role: String(ax.role?.value),
      name: String(ax.name?.value ?? ""),
      states: Object.fromEntries((ax.properties ?? []).map((p) => [p.name, p.value.value])),
    }));
}

/** Focus the first control for which `matches` holds, so real key presses go to it. */
async function focusControl(page: Page, matches: (node: DomNode) => boolean): Promise<void> {
  const control = await findControl(page, matches);
  await onNode(page, control!, (el) => el.focus());
}

/** Focus the first control bar, so real key presses go to it. */
function focusBar(page: Page): Promise<void> {
  return focusControl(page, isBar);
}

/** Whether the first control bar has something in it for which `matches` holds. */
async function barHas(page: Page, matches: (node: DomNode) => boolean): Promise<boolean> {
  return (await barNodes(page))[0]?.some(matches) ?? false;
}

/**
 * The first control bar's readout tooltip: its `title`, and the visually hidden
 * copy of it that assistive tech reads. Null if there is no bar.
 */
async function readoutInfo(
  page: Page,
): Promise<{ title: string | null; hidden: string | null } | null> {
  const bar = await findControl(page, isBar);
  if (!bar) return null;
  return onNode(page, bar, (el) => {
    const readout = el.querySelector(".readout");
    if (!readout) return null;
    return {
      title: readout.getAttribute("title"),
      hidden: readout.querySelector(".visually-hidden")?.textContent.trim() ?? null,
    };
  });
}

/** The `visibility` the image at `selector` has on its own style: "hidden" while a player covers it. */
function visibility(page: Page, selector: string): Promise<string | null> {
  return page.evaluate(
    (sel) => document.querySelector<HTMLElement>(sel)?.style.getPropertyValue("visibility") ?? null,
    selector,
  );
}

/** Wait for the image at `selector` to get its own visibility back; false if it never does. */
async function waitRestored(page: Page, selector: string): Promise<boolean> {
  try {
    await page.waitForFunction(
      (sel) =>
        document.querySelector<HTMLElement>(sel)?.style.getPropertyValue("visibility") === "",
      { timeout: READY_MS },
      selector,
    );
    return true;
  } catch {
    return false;
  }
}

/** Arm pick mode in the tab at `pageUrl` the way the popup does. */
async function armPick(worker: WebWorker, pageUrl: string): Promise<void> {
  await worker.evaluate(async (url) => {
    const [tab] = await browser.tabs.query({ url });
    if (tab?.id == null) throw new Error(`no tab for ${url}`);
    await browser.scripting.executeScript({
      target: { tabId: tab.id, allFrames: true },
      files: ["content.js"],
    });
    // Nothing answers PICK_GIF; the injection above is what proves the page is
    // reachable. Same swallow as popup.ts.
    await browser.tabs.sendMessage(tab.id, { type: "PICK_GIF" }).catch(() => {});
  }, pageUrl);
}

/** Arm pick mode, then click `selector`. */
async function pick(worker: WebWorker, page: Page, pageUrl: string, selector: string) {
  await armPick(worker, pageUrl);
  await pickArmed(page, selector);
}

/** Click `selector` in a page whose pick mode is already armed, and wait for the player. */
async function pickArmed(page: Page, selector: string): Promise<void> {
  await page.click(selector);
  // The overlay hides the <img> it takes over, with !important, and puts it back
  // on teardown — so this is both "a player is up" and a page-visible signal
  // that survives the closed shadow root.
  await page.waitForFunction(
    (sel) =>
      document.querySelector<HTMLElement>(sel)!.style.getPropertyValue("visibility") === "hidden",
    { timeout: READY_MS },
    selector,
  );
}

interface Seen {
  pageErrors: string[];
  mainThreadNotes: string[];
  backgroundFetches: string[];
  workerUrls: string[];
}

/** Start collecting what `page` says about itself: errors, workers and Jiffy's console notes. */
function watch(page: Page): Seen {
  const seen: Seen = {
    pageErrors: [],
    mainThreadNotes: [],
    backgroundFetches: [],
    workerUrls: [],
  };
  page.on("pageerror", (err) =>
    seen.pageErrors.push(err instanceof Error ? err.message : String(err)),
  );
  page.on("workercreated", (w) => seen.workerUrls.push(w.url()));
  page.on("console", (msg) => {
    // decodeInWorker says this, once and loudly, when no way of spawning a
    // worker worked and the decode ran on the page's main thread instead.
    if (/decoding on the main thread|worker bundle could not be loaded/.test(msg.text())) {
      seen.mainThreadNotes.push(msg.text());
    }
    // fetchGif says this when the page's own fetch was refused and the
    // background's host access is being asked to do it instead.
    if (/direct fetch failed, retrying via background/.test(msg.text())) {
      seen.backgroundFetches.push(msg.text());
    }
  });
  return seen;
}

/** What a page script watching Jiffy save a frame came by. */
interface Spied {
  /** Every address seen on an added element, a click or a navigation. */
  urls: string[];
  /** Size of each `blob:` among them that the page managed to fetch. */
  read: number[];
  /** Text of each toast Jiffy showed. */
  toasts: string[];
}
type SpyWindow = Window & { spied: Spied };

/**
 * Have the page watch for a saved frame in every way it has: links added to the
 * document, clicks on them, and navigations, which is how starting a download
 * from a link looks to `window.navigation`. It fetches any `blob:` it finds.
 */
function spyOnSaves(page: Page): Promise<void> {
  return page.evaluate(() => {
    const spied: Spied = { urls: [], read: [], toasts: [] };
    (window as unknown as SpyWindow).spied = spied;
    const found = (url: string): void => {
      spied.urls.push(url);
      if (!url.startsWith("blob:")) return;
      void fetch(url)
        .then((res) => res.arrayBuffer())
        .then((bytes) => spied.read.push(bytes.byteLength));
    };
    const links = (node: Node): void => {
      if (!(node instanceof Element)) return;
      for (const el of [node, ...node.querySelectorAll("*")]) {
        for (const name of ["href", "src"]) {
          const url = el.getAttribute(name);
          if (url) found(url);
        }
      }
    };
    new MutationObserver((records) => {
      for (const { addedNodes } of records) {
        for (const node of addedNodes) {
          links(node);
          const toast = (node as Element).shadowRoot?.querySelector(".toast");
          if (toast) spied.toasts.push(toast.textContent);
        }
      }
    }).observe(document, { childList: true, subtree: true });
    document.addEventListener("click", (event) => links(event.target as Node), true);
    window.navigation.addEventListener("navigate", (event) => found(event.destination.url));
  });
}

const spied = (page: Page): Promise<Spied> =>
  page.evaluate(() => (window as unknown as SpyWindow).spied);

// ------------------------------------------------------------------ the tests

let server: Server | undefined;
let chrome: PuppeteerBrowser | undefined;
let port: number;
let worker: WebWorker;

beforeAll(async () => {
  try {
    await readFile(path.join(dist, "manifest.json"), "utf8");
  } catch {
    throw new Error("dist-chrome/ is missing — run `npm run build:chrome` first");
  }

  ({ server, port } = await startServer());
  const manifest = await stageExtension(port);
  const resolved = await resolveChrome(manifest);
  console.log(`[jiffy] smoke: ${resolved.described}`);

  chrome = await puppeteer.launch({
    browser: "chrome",
    executablePath: resolved.executablePath,
    headless: process.env["JIFFY_SMOKE_HEADFUL"] !== "1",
    // Scrollbars take up room that the image in a scrolling pane can't show in.
    ignoreDefaultArgs: ["--hide-scrollbars"],
    enableExtensions: [extDir],
    // A path list is installed over CDP as `Extensions.loadUnpacked`, which
    // Chrome only answers on a browser-level target reached over the pipe
    // transport — a websocket client is refused `AllowUnsafeOperations` and the
    // command comes back "Method not available.".
    pipe: true,
    defaultViewport: { width: 1000, height: 1050 },
    args: [
      // The other half of that gate, and the reason this stopped working when
      // puppeteer-core went 24 → 25: up to and including milestone 148,
      // `Extensions.loadUnpacked` also needs this switch. Puppeteer 24 always
      // passed it for `enableExtensions`; 25 does not, because Chrome dropped
      // the check after 148 — but the manifest's floor is what runs here, so we
      // pass it ourselves. Newer Chrome ignores a switch it no longer reads.
      "--enable-unsafe-extension-debugging",
      // Containers and CI runners have no user namespace to sandbox into, and
      // /dev/shm is routinely too small for Chrome's default shared memory use.
      "--no-sandbox",
      `--host-resolver-rules=MAP ${PUBLIC_HOST} 127.0.0.1`,
      "--disable-dev-shm-usage",
    ],
  });

  const swTarget = await chrome.waitForTarget((t) => t.type() === TargetType.SERVICE_WORKER, {
    timeout: READY_MS,
  });
  const sw = await swTarget.worker();
  if (!sw) throw new Error("the background service worker target has no worker");
  worker = sw;
});

afterAll(async () => {
  await chrome?.close();
  server?.close();
});

// A `browser is not defined` at registration leaves the worker without its
// listeners, which is exactly what shipping below the namespace's floor does.
// `hasListeners()` is the difference between "the worker exists" and "the
// worker ran background.ts to the end". It is Chrome's, and missing from the
// Firefox typings `browser` is declared with, hence the cast.
describe("the background service worker", () => {
  let background: { namespace: string; onMessage: boolean; onConnect: boolean };
  beforeAll(async () => {
    background = await worker.evaluate(() => {
      type ChromeEvent = { hasListeners(): boolean };
      return {
        namespace: typeof browser,
        onMessage: (browser.runtime.onMessage as unknown as ChromeEvent).hasListeners(),
        onConnect: (browser.runtime.onConnect as unknown as ChromeEvent).hasListeners(),
      };
    });
  });

  test("the background sees the browser namespace", () => {
    expect(background.namespace).toBe("object");
  });
  test("the background registered its message listener", () => {
    expect(background.onMessage).toBe(true);
  });
  test("the background registered its fetch-port listener", () => {
    expect(background.onConnect).toBe(true);
  });
});

describe("a transformed, scrolled page with a same-origin and a cross-origin image", () => {
  let page: Page;
  let pageUrl: string;
  let seen: Seen;
  beforeAll(async () => {
    pageUrl = `http://127.0.0.1:${port}/`;
    page = await chrome!.newPage();
    seen = watch(page);
    await page.goto(pageUrl, { waitUntil: "load" });
    await page.evaluate((y) => window.scrollTo(0, y), SCROLL_Y);
  });

  describe("picking the same-origin image", () => {
    beforeAll(() => pick(worker, page, pageUrl, "#local"));

    test("the overlay draws frame 0 over the image", async () => {
      expectFrame(await sampleImage(page, "#local"), 0, "after the pick");
    });

    test("the readout's tooltip names the GIF", async () => {
      expect(await readoutInfo(page)).toEqual({
        title: GIF_INFO,
        hidden: GIF_INFO,
      });
    });

    // Chrome refuses a dedicated worker whose script is an extension URL, so the
    // bundle is fetched and spawned from a blob: URL instead. A `blob:` worker
    // here is the positive evidence that fallback works; the console note is the
    // negative one, and they should never both be true.
    test("the decode ran in a worker spawned from a blob URL", () => {
      expect(
        seen.workerUrls.some((url) => url.startsWith("blob:")),
        `no blob: worker was created (saw ${JSON.stringify(seen.workerUrls)})`,
      ).toBe(true);
    });
    test("nothing fell back to decoding on the main thread", () => {
      expect(seen.mainThreadNotes).toEqual([]);
    });

    test("the control bar is mounted next to the image", async () => {
      expect(await pressControl(page, "Next frame")).toBe(true);
    });
    test("stepping forward puts frame 1 on screen", async () => {
      expectFrame(await sampleImage(page, "#local"), 1, "after Next frame");
    });

    // jsdom's dispatched events say nothing about whether a real keypress
    // reaches the bar inside its shadow root, or what Shift+/ arrives as.
    test("pressing , steps back to frame 0", async () => {
      await focusBar(page);
      await page.keyboard.press(",");
      expectFrame(await sampleImage(page, "#local"), 0, "after ,");
    });
    test("pressing . steps forward to frame 1", async () => {
      await page.keyboard.press(".");
      expectFrame(await sampleImage(page, "#local"), 1, "after .");
    });
    test("pressing ? opens the shortcuts help", async () => {
      await page.keyboard.press("?");
      expect(
        await barHas(
          page,
          (node) =>
            attr(node, "role") === "dialog" && attr(node, "aria-label") === "Keyboard shortcuts",
        ),
      ).toBe(true);
    });
    test("Escape closes the shortcuts help", async () => {
      await page.keyboard.press("Escape");
      expect(await barHas(page, (node) => attr(node, "role") === "dialog")).toBe(false);
    });
  });

  // A second pick on the same page: the frame re-arms, a second player mounts
  // alongside the first, and the bytes come from an origin the page itself
  // could not have read.
  describe("picking the cross-origin image", () => {
    beforeAll(() => pick(worker, page, pageUrl, "#remote"));

    test("a cross-origin image plays too", async () => {
      expectFrame(await sampleImage(page, "#remote"), 0, "cross-origin pick");
    });
    // Which tier served those bytes isn't a detail here: the page's own fetch
    // has to have been refused for the background's to run at all, so this is
    // the one check that the port streaming works outside jsdom.
    test("the cross-origin bytes came back over the background port", () => {
      expect(seen.backgroundFetches, `saw ${JSON.stringify(seen.backgroundFetches)}`).toHaveLength(
        1,
      );
    });
    test("both players are up at once", async () => {
      expect(await visibility(page, "#local")).toBe("hidden");
      expect(await visibility(page, "#remote")).toBe("hidden");
    });
    test("each player has its own overlay and control bar", async () => {
      expect(await jiffyHosts(page)).toEqual({ overlays: 2, controls: 2 });
    });
  });

  // The overlay hides the <img> with `visibility: hidden`, and a real hit test
  // skips hidden elements, so this is the one place the toggle-off path meets
  // real layout. `page.click` refuses a hidden element, so the click goes to the
  // image's centre by coordinates. The image sits inside a link: if the pick
  // misses it, the click is let through and the page navigates away.
  describe("picking a playing image again", () => {
    beforeAll(async () => {
      await armPick(worker, pageUrl);
      const centre = await page.evaluate(() => {
        const img = document.querySelector("#local")!;
        img.scrollIntoView({ block: "center" });
        const r = img.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      });
      await page.mouse.click(centre.x, centre.y);
    });

    test("picking a playing image again turns it off", async () => {
      expect(await waitRestored(page, "#local")).toBe(true);
    });
    // Its image coming back is half of it; the overlay and the bar have to go
    // too, or a canvas frozen on the last frame would still sit over the picture.
    test("turning it off removes its overlay and control bar", async () => {
      expect(await jiffyHosts(page)).toEqual({ overlays: 1, controls: 1 });
    });
    test("the link around the toggled image was not followed", () => {
      expect(page.url()).toBe(pageUrl);
    });
    test("the other player stays up", async () => {
      expect(await visibility(page, "#remote")).toBe("hidden");
    });
  });

  // The remaining player shows an image the page may not read, so a saved frame
  // must reach the user's disk without the page seeing it, and only when the
  // user is the one who asked.
  describe("saving a frame of the cross-origin image", () => {
    const started: string[] = [];
    const rowNamed = (label: string) => async (): Promise<DomNode | undefined> => {
      for (const node of (await barNodes(page)).flat()) {
        if (attr(node, "role") !== "menuitem") continue;
        if ((await onNode(page, node, (el) => el.textContent))?.includes(label)) return node;
      }
      return undefined;
    };
    const copyRow = rowNamed("Copy frame");
    const saveRow = rowNamed("Save frame");

    beforeAll(async () => {
      await rm(downloadsDir, { recursive: true, force: true });
      await mkdir(downloadsDir, { recursive: true });
      const session = await chrome!.target().createCDPSession();
      session.on("Browser.downloadWillBegin", (event) => started.push(event.suggestedFilename));
      await session.send("Browser.setDownloadBehavior", {
        behavior: "allow",
        downloadPath: downloadsDir,
        eventsEnabled: true,
      });
      await spyOnSaves(page);
    });

    test("the page can't read the image itself", async () => {
      const outcome = await page.evaluate(() => {
        const ctx = document.createElement("canvas").getContext("2d")!;
        ctx.drawImage(document.querySelector<HTMLImageElement>("#remote")!, 0, 0);
        try {
          ctx.getImageData(0, 0, 1, 1);
          return "read";
        } catch (err) {
          return (err as Error).name;
        }
      });
      expect(outcome).toBe("SecurityError");
    });
    test("the page can't reach into the overlay or the control bar", async () => {
      const open = await page.evaluate(
        () => [...document.documentElement.children].filter((el) => el.shadowRoot).length,
      );
      expect(open).toBe(0);
    });
    // The page has no way to these rows, so the test hands them over: even
    // then, a click made by a script is not the user's.
    test("a scripted click on an export row does nothing", async () => {
      expect(await pressControl(page, "Settings")).toBe(true);
      for (const row of [await copyRow(), await saveRow()]) {
        await onNode(page, row!, (el) => el.click());
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(started).toEqual([]);
      expect((await spied(page)).toasts).toEqual([]);
      expect(await saveRow(), "the menu is still open").toBeDefined();
    });
    test("a real click on Save frame… downloads the frame on screen", async () => {
      await clickNode(page, (await saveRow())!);
      const file = path.join(downloadsDir, "cat-f001.png");
      await expect
        .poll(() => readdir(downloadsDir), { timeout: READY_MS })
        .toEqual([path.basename(file)]);
      expect(started).toEqual([path.basename(file)]);
      const png = (await readFile(file)).toString("base64");
      const pixels = await page.evaluate(async (b64) => {
        const img = new Image();
        img.src = `data:image/png;base64,${b64}`;
        await img.decode();
        const ctx = document.createElement("canvas").getContext("2d")!;
        ctx.drawImage(img, 0, 0);
        return [...ctx.getImageData(0, 0, 2, 1).data];
      }, png);
      expect(pixels).toEqual([0, 0, 0, 255, 255, 255, 255, 255]);
    });
    test("the page saw no link to the saved frame", async () => {
      await expect.poll(async () => (await spied(page)).toasts).toHaveLength(1);
      const { urls, read } = await spied(page);
      expect(urls.filter((url) => url.startsWith("blob:"))).toEqual([]);
      expect(read).toEqual([]);
    });
    test("Enter on the row saves it too", async () => {
      expect(await pressControl(page, "Settings")).toBe(true);
      await onNode(page, (await saveRow())!, (el) => el.focus());
      await page.keyboard.press("Enter");
      await expect.poll(() => started.length, { timeout: READY_MS }).toBe(2);
      expect((await spied(page)).urls.filter((url) => url.startsWith("blob:"))).toEqual([]);
    });
  });

  // The other way out, and the one most people use. The remote player is the
  // only one left, so its bar is the only one with a Close button, and closing
  // it should leave the page as it was before the first pick.
  describe("the ✕", () => {
    test("the control bar has a close button", async () => {
      expect(await pressControl(page, "Close")).toBe(true);
    });
    test("closing a player puts its image back", async () => {
      expect(await waitRestored(page, "#remote")).toBe(true);
    });
    test("closing a player removes its overlay and control bar", async () => {
      expect(await jiffyHosts(page)).toEqual({ overlays: 0, controls: 0 });
    });
  });

  // Lazy-loaders pick an image up at `opacity: 0` and fade it in once it has
  // loaded. Nothing about that scrolls, resizes or reflows, so the overlay has
  // to hear of it from the transition itself, or it stays as invisible as the
  // image was when it was picked. The fade is driven from a stylesheet rather
  // than the image's own `style` or `class`, which the overlay also watches,
  // so that the transition's events are the only signal there is.
  describe("a fade with no scroll", () => {
    beforeAll(async () => {
      await page.evaluate(() => {
        const style = document.createElement("style");
        style.id = "fade";
        style.textContent = "#local { opacity: 0; }";
        document.head.append(style);
      });
      await pick(worker, page, pageUrl, "#local");
    });

    test("the overlay is as transparent as the image it covers", async () => {
      const transparent = await sampleImage(page, "#local");
      expect(
        isGrey(transparent.left) && isGrey(transparent.right),
        `saw left=rgb(${transparent.left.join(",")}) right=rgb(${transparent.right.join(",")})`,
      ).toBe(true);
    });
    test("the image faded in", async () => {
      const fadedIn = await page.evaluate(
        () =>
          new Promise<boolean>((resolve) => {
            const img = document.querySelector("#local")!;
            const timer = setTimeout(() => resolve(false), 5000);
            img.addEventListener(
              "transitionend",
              () => {
                clearTimeout(timer);
                resolve(true);
              },
              { once: true },
            );
            document.querySelector("#fade")!.textContent =
              "#local { opacity: 1; transition: opacity 300ms linear; }";
          }),
      );
      expect(fadedIn).toBe(true);
    });
    test("an opacity fade with no scroll shows on the overlay", async () => {
      // The overlay's update is coalesced to the next animation frame; give it two.
      await page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
      );
      expectFrame(await sampleImage(page, "#local"), 0, "after the fade");
    });
  });

  test("the page logged no uncaught errors", () => {
    expect(seen.pageErrors).toEqual([]);
  });
});

// Turning Space into a click is the browser's doing, which jsdom doesn't
// imitate, so only real key presses can show that Space presses the button
// with the focus, and that it does so once.
describe("Space on the player bar", () => {
  let spacePage: Page;
  let seen: Seen;
  const labelled = (label: string) => (node: DomNode) => attr(node, "aria-label") === label;
  const hasRole = (role: string) => (node: DomNode) => attr(node, "role") === role;
  /** Focus the control labelled `label` and press Space on it. */
  const spaceOn = async (label: string): Promise<void> => {
    await focusControl(spacePage, labelled(label));
    await spacePage.keyboard.press("Space");
  };
  /** Whether it is playing, going by what the play button offers to do. */
  const isPlaying = (): Promise<boolean> => barHas(spacePage, labelled("Pause"));
  /**
   * Wait for the focus to reach something with `role`. The menu and the help
   * take it just after they appear, and a key pressed before that goes elsewhere.
   */
  const focusReaches = async (role: string): Promise<void> => {
    const bar = (await findControl(spacePage, isBar))!;
    const focusedRole = () =>
      onNode(
        spacePage,
        bar,
        (el) => (el.getRootNode() as ShadowRoot).activeElement?.getAttribute("role") ?? null,
      );
    await expect.poll(focusedRole).toBe(role);
  };
  /** Menu rows are told apart by their text; the focused one is the one pressed. */
  const focusRow = async (text: string): Promise<void> => {
    for (const node of (await barNodes(spacePage)).flat()) {
      if (!(attr(node, "class") ?? "").split(" ").includes("menu-row")) continue;
      if (!(await onNode(spacePage, node, (el) => el.textContent))?.includes(text)) continue;
      await onNode(spacePage, node, (el) => el.focus());
      return;
    }
    throw new Error(`no menu row says ${text}`);
  };

  beforeAll(async () => {
    const url = `http://127.0.0.1:${port}/?space`;
    spacePage = await chrome!.newPage();
    seen = watch(spacePage);
    await spacePage.goto(url, { waitUntil: "load" });
    await spacePage.evaluate((y) => window.scrollTo(0, y), SCROLL_Y);
    await pick(worker, spacePage, url, "#local");
    // The GIF plays through once, which is over too soon to check on. Loop it.
    await focusBar(spacePage);
    await spacePage.keyboard.press("l");
  });
  // Space scrolls a page that gets it, and every step here has room to.
  afterEach(async () => {
    const scrolled = await spacePage.evaluate(
      () =>
        new Promise<number>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve(window.scrollY))),
        ),
    );
    expect(scrolled, "Space scrolled the page").toBe(SCROLL_Y);
  });

  test("steps a frame on Next frame, without playing", async () => {
    await spaceOn("Next frame");
    expect(await isPlaying()).toBe(false);
    expectFrame(await sampleImage(spacePage, "#local"), 1, "after Space on Next frame");
  });
  test("steps back on Previous frame", async () => {
    await spaceOn("Previous frame");
    expect(await isPlaying()).toBe(false);
    expectFrame(await sampleImage(spacePage, "#local"), 0, "after Space on Previous frame");
  });
  test("plays on Play, then pauses on the same button", async () => {
    await spaceOn("Play");
    expect(await isPlaying()).toBe(true);
    await spacePage.keyboard.press("Space");
    expect(await isPlaying()).toBe(false);
  });
  test("toggles on the scrubber and on the bar itself", async () => {
    await spaceOn("Seek");
    expect(await isPlaying()).toBe(true);
    await focusBar(spacePage);
    await spacePage.keyboard.press("Space");
    expect(await isPlaying()).toBe(false);
  });
  // A second `down` without an `up` is what a held key sends. An even number of
  // them, so toggling on each would end up where it started.
  test("held down, toggles once on the bar and on Play", async () => {
    const hold = async (): Promise<void> => {
      for (let i = 0; i < 4; i++) await spacePage.keyboard.down("Space");
      await spacePage.keyboard.up("Space");
    };
    await focusBar(spacePage);
    await hold();
    expect(await isPlaying()).toBe(true);
    await focusControl(spacePage, labelled("Pause"));
    await hold();
    expect(await isPlaying()).toBe(false);
  });
  test("opens the menu on Settings", async () => {
    await spaceOn("Settings");
    expect(await barHas(spacePage, hasRole("menu"))).toBe(true);
    await focusReaches("menuitemcheckbox");
    expect(await isPlaying()).toBe(false);
  });
  test("flips a toggle row in the menu", async () => {
    const loops = (node: DomNode): boolean =>
      hasRole("menuitemcheckbox")(node) && attr(node, "aria-checked") === "true";
    expect(await barHas(spacePage, loops)).toBe(true);
    await focusRow("Loop");
    await spacePage.keyboard.press("Space");
    expect(await barHas(spacePage, loops)).toBe(false);
  });
  test("opens the shortcuts help from its menu row, and toggles there", async () => {
    await focusRow("Keyboard shortcuts");
    await spacePage.keyboard.press("Space");
    expect(await barHas(spacePage, hasRole("dialog"))).toBe(true);
    await focusReaches("dialog");
    expect(await isPlaying()).toBe(false);
    // The help takes the focus and has no buttons, so Space is the shortcut it lists.
    await spacePage.keyboard.press("Space");
    expect(await isPlaying()).toBe(true);
    await spacePage.keyboard.press("Space");
    expect(await isPlaying()).toBe(false);
    await spacePage.keyboard.press("Escape");
  });
  test("closes the player on Close", async () => {
    await spaceOn("Close");
    expect(await waitRestored(spacePage, "#local")).toBe(true);
    expect(await jiffyHosts(spacePage)).toEqual({ overlays: 0, controls: 0 });
  });
  test("the page logged no uncaught errors", () => {
    expect(seen.pageErrors).toEqual([]);
  });
});

// The browser takes the focus off an element that is removed, and says so or not
// as it likes, which jsdom doesn't imitate. So whether the menu stays open while
// its rows are swapped only shows with real input in a real browser.
describe("the settings menu", () => {
  let page: Page;
  let seen: Seen;
  /** The panel that is open and the row with the focus, or null with the menu closed. */
  const menu = async (): Promise<string | null> =>
    onNode(page, (await findControl(page, isBar))!, (el) => {
      const panel = el.querySelector('[role="menu"]');
      if (!panel) return null;
      const row = (el.getRootNode() as ShadowRoot).activeElement?.closest(".menu-row");
      const text = [...(row?.querySelectorAll(".menu-label, .menu-value") ?? [])]
        .map((part) => part.textContent)
        .join(" ");
      return `${panel.getAttribute("aria-label")} > ${row?.getAttribute("aria-label") ?? text}`;
    });
  /** The label of what has the focus in the bar, or null if it is elsewhere. */
  const focused = async (): Promise<string | null> =>
    onNode(
      page,
      (await findControl(page, isBar))!,
      (el) => (el.getRootNode() as ShadowRoot).activeElement?.getAttribute("aria-label") ?? null,
    );
  /** Click the menu row that says `text`, with the real mouse. */
  const clickRow = async (text: string): Promise<void> => {
    for (const node of (await barNodes(page)).flat()) {
      if (!(attr(node, "class") ?? "").split(" ").includes("menu-row")) continue;
      if (!(await onNode(page, node, (el) => el.textContent)).includes(text)) continue;
      await clickNode(page, node);
      return;
    }
    throw new Error(`no menu row says ${text}`);
  };
  /** Press `keys` in turn. */
  const press = async (...keys: KeyInput[]): Promise<void> => {
    for (const key of keys) await page.keyboard.press(key);
  };
  const openMenu = async (): Promise<void> => {
    expect(await pressControl(page, "Settings")).toBe(true);
    await expect.poll(menu).toBe("Settings > Loop");
  };
  /** Open the menu and go down to the Speed row, which shows `speed`. */
  const goToSpeed = async (speed: string): Promise<void> => {
    await openMenu();
    await press("ArrowDown", "ArrowDown", "ArrowDown");
    expect(await menu()).toBe(`Settings > Speed ${speed}`);
  };
  /** How long a frame stays up while playing, in ms: the median of a few. */
  const frameTime = async (): Promise<number> => {
    const readout = (await findControl(page, (node) => attr(node, "class") === "readout"))!;
    await onNode(page, readout, (el) => {
      let last = el.textContent;
      const changes: number[] = [];
      Object.assign(el, { changes });
      new MutationObserver(() => {
        if (el.textContent === last) return;
        last = el.textContent;
        changes.push(performance.now());
      }).observe(el, { characterData: true, childList: true, subtree: true });
    });
    const changes = () =>
      onNode(page, readout, (el) => (el as unknown as { changes: number[] }).changes);
    await pressControl(page, "Play");
    await expect.poll(async () => (await changes()).length, { timeout: 10_000 }).toBeGreaterThan(5);
    await pressControl(page, "Pause");
    const times = await changes();
    const gaps = times.slice(1).map((time, i) => time - times[i]!);
    return gaps.toSorted((a, b) => a - b)[Math.floor(gaps.length / 2)]!;
  };

  beforeEach(async () => {
    const url = `http://127.0.0.1:${port}/?menu`;
    page = await chrome!.newPage();
    seen = watch(page);
    await page.goto(url, { waitUntil: "load" });
    await pick(worker, page, url, "#local");
    // The GIF plays through once; looped, there is time to measure its speed.
    await focusBar(page);
    await press("l");
  });
  afterEach(async () => {
    expect(seen.pageErrors).toEqual([]);
    await page.close();
  });

  test("sets the speed by mouse, and goes on to other settings", async () => {
    expect(await frameTime()).toBeLessThan(200);
    await openMenu();
    await clickRow("Speed");
    await expect.poll(menu).toBe("Speed > Normal");
    await clickRow("0.25×");
    await expect.poll(menu).toBe("Settings > Speed 0.25×");
    await clickRow("Reverse");
    expect(await menu()).toBe("Settings > Reverse");
    await clickRow("Speed");
    await expect.poll(menu).toBe("Speed > 0.25×");
    await clickRow("Speed"); // the header, which goes back
    await expect.poll(menu).toBe("Settings > Speed 0.25×");
    await pressControl(page, "Settings");
    expect(await menu()).toBe(null);
    expect(await frameTime()).toBeGreaterThan(300);
  });

  test.each(["Enter", "Space", "ArrowRight"] as const)(
    "sets the speed by keyboard, opening it with %s",
    async (key) => {
      const choose = key === "ArrowRight" ? "Enter" : key;
      await goToSpeed("Normal");
      await press(key);
      await expect.poll(menu).toBe("Speed > Normal");
      await press("ArrowUp", "ArrowUp", choose);
      await expect.poll(menu).toBe("Settings > Speed 0.25×");
      // Out again without choosing: by the header, then by the arrow.
      await press(key);
      await expect.poll(menu).toBe("Speed > 0.25×");
      await press("Home", choose);
      await expect.poll(menu).toBe("Settings > Speed 0.25×");
      await press(key);
      await expect.poll(menu).toBe("Speed > 0.25×");
      await press("ArrowLeft");
      await expect.poll(menu).toBe("Settings > Speed 0.25×");
      // And on to another setting.
      await press("ArrowUp", choose);
      expect(await menu()).toBe("Settings > Ping Pong");
      await press("Escape");
      expect(await menu()).toBe(null);
      expect(await frameTime()).toBeGreaterThan(300);
    },
  );

  // From the main panel, and from a sub-panel, which is the one that was swapped in.
  describe.each(["Settings", "Speed"])("closes from the %s panel", (panel) => {
    beforeEach(async () => {
      await page.evaluate(() => {
        document.body.append(Object.assign(document.createElement("button"), { id: "other" }));
      });
      await goToSpeed("Normal");
      if (panel === "Settings") return;
      await press("Enter");
      await expect.poll(menu).toBe("Speed > Normal");
    });

    test("on Tab, which goes on to the next control", async () => {
      await press("Tab");
      expect(await menu()).toBe(null);
      expect(await focused()).toBe("Close");
    });
    test("on Shift+Tab, which goes back to the cog", async () => {
      await page.keyboard.down("Shift");
      await press("Tab");
      await page.keyboard.up("Shift");
      expect(await menu()).toBe(null);
      expect(await focused()).toBe("Settings");
    });
    test("on Escape, which goes back to the cog", async () => {
      await press("Escape");
      expect(await menu()).toBe(null);
      expect(await focused()).toBe("Settings");
    });
    test("on a press elsewhere in the bar", async () => {
      await pressControl(page, "Next frame");
      expect(await menu()).toBe(null);
      expect(await focused()).toBe("Next frame");
    });
    test("on a press on the page", async () => {
      await page.mouse.click(2, 2);
      expect(await menu()).toBe(null);
      expect(await focused()).toBe(null);
    });
    test("on a press of the cog", async () => {
      await pressControl(page, "Settings");
      expect(await menu()).toBe(null);
    });
    test("when a script moves the focus", async () => {
      await page.evaluate(() => document.querySelector<HTMLElement>("#other")!.focus());
      expect(await menu()).toBe(null);
      expect(await page.evaluate(() => document.activeElement?.id)).toBe("other");
    });
    test("when the window loses the focus", async () => {
      const other = await chrome!.newPage();
      await other.bringToFront();
      await expect.poll(menu).toBe(null);
      await other.close();
    });
  });

  test("closes on an action row, after the speed was changed", async () => {
    await goToSpeed("Normal");
    await press("Enter");
    await expect.poll(menu).toBe("Speed > Normal");
    await press("ArrowDown", "Enter");
    await expect.poll(menu).toBe("Settings > Speed 1.5×");
    await clickRow("Keyboard shortcuts");
    expect(await menu()).toBe(null);
    await expect.poll(focused).toBe("Keyboard shortcuts");
  });
});

// What a screen reader is told, as far as the browser's side of it goes.
describe("the accessibility tree", () => {
  let page: Page;
  const bar = async (): Promise<AxNode[]> => axNodes(page, (await findControl(page, isBar))!);

  beforeAll(async () => {
    const url = `http://127.0.0.1:${port}/?accessibility`;
    page = await chrome!.newPage();
    await page.goto(url, { waitUntil: "load" });
    await pick(worker, page, url, "#local");
    // The GIF plays through once, which is over too soon to check on. Loop it.
    await focusBar(page);
    await page.keyboard.press("l");
  });
  afterAll(() => page?.close());

  test("says whether it is playing by the play button's name alone", async () => {
    const button = async (name: string): Promise<AxNode | undefined> =>
      (await bar()).find((ax) => ax.role === "button" && ax.name === name);
    const play = await button("Play");
    expect(play).toBeDefined();
    expect(play!.states).not.toHaveProperty("pressed");
    await pressControl(page, "Play");
    await expect.poll(() => button("Pause")).toBeDefined();
    expect((await button("Pause"))!.states).not.toHaveProperty("pressed");
    expect(await button("Play")).toBeUndefined();
    await pressControl(page, "Pause");
    await expect.poll(() => button("Play")).toBeDefined();
  });

  test("lists every row of the menu as a menu item", async () => {
    /** The open menu, then its rows with the one that has the focus starred. */
    const menu = async (): Promise<string[]> => {
      const node = await findControl(page, (n) => attr(n, "role") === "menu");
      if (!node) return [];
      return (await axNodes(page, node))
        .filter((ax) => /^(menu|button)/.test(ax.role))
        .map(({ role, name, states }) => {
          const checked = "checked" in states ? ` ${String(states["checked"])}` : "";
          return `${role} ${name}${checked}${states["focused"] ? " *" : ""}`;
        });
    };
    await pressControl(page, "Settings");
    const main = [
      "menu Settings",
      "menuitemcheckbox Loop true",
      "menuitemcheckbox Reverse false",
      "menuitemcheckbox Ping Pong false",
      "menuitem Speed Normal",
      "menuitem Copy frame",
      "menuitem Save frame…",
      "menuitem Keyboard shortcuts",
    ];
    const withFocusOn = (rows: string[], i: number): string[] =>
      rows.map((row, at) => (at === i ? `${row} *` : row));
    await expect.poll(menu).toEqual(withFocusOn(main, 1));
    for (let i = 0; i < 3; i++) await page.keyboard.press("ArrowDown");
    await expect.poll(menu).toEqual(withFocusOn(main, 4));
    await page.keyboard.press("Escape");
    await expect.poll(menu).toEqual([]);
  });

  // A live region is announced when it changes, so the text has to come after it.
  test("has the message about a saved frame once, in a region that was there first", async () => {
    const session = await chrome!.target().createCDPSession();
    await mkdir(downloadsDir, { recursive: true });
    await session.send("Browser.setDownloadBehavior", {
      behavior: "allow",
      downloadPath: downloadsDir,
    });
    /** What the toast shows, its place, and what its region holds, at each change. */
    await page.evaluate(() => {
      const log: string[] = [];
      const note = (host: Element): void => {
        const { left, top } = host.getBoundingClientRect();
        const text = (of: string) => host.shadowRoot!.querySelector(of)?.textContent;
        log.push(`${text(".toast")} at ${left},${top}: ${text("[role=status]")}`);
      };
      new MutationObserver((records) => {
        for (const host of records.flatMap((record) => [...record.addedNodes])) {
          if (!(host instanceof Element) || !host.shadowRoot?.querySelector(".toast")) continue;
          note(host);
          new MutationObserver(() => note(host)).observe(host.shadowRoot, {
            childList: true,
            characterData: true,
            subtree: true,
          });
        }
      }).observe(document.body, { childList: true });
      Object.assign(window, { toastLog: log });
    });

    await pressControl(page, "Settings");
    for (const node of (await barNodes(page)).flat()) {
      if (attr(node, "role") !== "menuitem") continue;
      if (!(await onNode(page, node, (el) => el.textContent)).includes("Save frame")) continue;
      await clickNode(page, node);
      break;
    }
    const log = () => page.evaluate(() => (window as unknown as { toastLog: string[] }).toastLog);
    await expect.poll(log, { timeout: READY_MS }).toHaveLength(2);
    const { nodes } = await (await devtools(page)).send("Accessibility.getFullAXTree");
    const said = nodes.filter(
      (ax) => !ax.ignored && ax.role?.value === "StaticText" && ax.name?.value === "Frame saved",
    );
    expect(said).toHaveLength(1);
    const parent = nodes.find((ax) => ax.nodeId === said[0]!.parentId);
    expect(parent?.role?.value).toBe("status");
    expect(parent?.properties).toContainEqual(
      expect.objectContaining({
        name: "live",
        value: expect.objectContaining({ value: "polite" }),
      }),
    );

    const [before, after] = (await log()) as [string, string];
    expect(before).toMatch(/^Frame saved at [\d.]+,[\d.]+: $/);
    expect(after, "it stays where it was").toBe(`${before}Frame saved`);
    await session.detach();
  });
});

// Jiffy styles what it adds with `<style>` elements, and whether a page's CSP
// governs one a content script inserts has differed between engines and
// versions. The policy here also refuses the `blob:` worker, so the decode has
// to fall back to the page's main thread, which no other page here makes it do.
describe("a page with a strict Content-Security-Policy", () => {
  let cspPage: Page;
  let cspUrl: string;
  let seen: Seen;
  /** A page that accepts data: images, to read the screenshots in. */
  let decodePage: Page;
  beforeAll(async () => {
    cspUrl = `http://127.0.0.1:${port}/csp`;
    decodePage = await chrome!.newPage();
    cspPage = await chrome!.newPage();
    seen = watch(cspPage);
    await cspPage.goto(cspUrl, { waitUntil: "load" });
    await armPick(worker, cspUrl);
  });

  test("the pick cursor shows under a strict CSP", async () => {
    const cursor = await cspPage.evaluate(
      () => getComputedStyle(document.querySelector("#csp")!).cursor,
    );
    expect(cursor).toBe("crosshair");
  });

  describe("its player", () => {
    beforeAll(() => pickArmed(cspPage, "#csp"));

    test("a strict-CSP page still gets a player", async () => {
      expectFrame(await sampleImage(cspPage, "#csp", decodePage), 0, "after the strict-CSP pick");
    });
    // The bar's stylesheet is a `<style>` in its shadow root. Unstyled, the bar
    // is a plain block of default buttons rather than a flex row.
    test("the control bar is styled under a strict CSP", async () => {
      const bar = await findControl(cspPage, isBar);
      const barDisplay = bar && (await onNode(cspPage, bar, (el) => getComputedStyle(el).display));
      expect(barDisplay).toBe("inline-flex");
    });
    test("a strict CSP keeps the decode out of a blob: worker", () => {
      expect(seen.workerUrls.filter((url) => url.startsWith("blob:"))).toEqual([]);
    });
    test("the decode fell back to the main thread, and said so once", () => {
      expect(seen.mainThreadNotes, `saw ${JSON.stringify(seen.mainThreadNotes)}`).toHaveLength(1);
    });
    test("the strict-CSP player steps forward", async () => {
      expect(await pressControl(cspPage, "Next frame"), "no Next frame button").toBe(true);
      expectFrame(
        await sampleImage(cspPage, "#csp", decodePage),
        1,
        "after Next frame under a strict CSP",
      );
    });
  });

  test("the strict-CSP page logged no uncaught errors", () => {
    expect(seen.pageErrors).toEqual([]);
  });
});

// One at a time, so the only control bar on the page is the one being driven.
describe("WebP, APNG, a GIF declared as 0×0 and a long one", () => {
  let formatsPage: Page;
  let formatsUrl: string;
  let seen: Seen;
  beforeAll(async () => {
    formatsUrl = `http://127.0.0.1:${port}/formats`;
    formatsPage = await chrome!.newPage();
    seen = watch(formatsPage);
    await formatsPage.goto(formatsUrl, { waitUntil: "load" });
  });

  describe.for([
    { format: "WebP", selector: "#webp", info: WEBP_INFO },
    { format: "APNG", selector: "#apng", info: APNG_INFO },
    { format: "GIF declared as 0×0", selector: "#sizeless", info: GIF_INFO },
    { format: "long GIF", selector: "#long", info: LONG_INFO },
  ])("an animated $format", ({ format, selector, info }) => {
    beforeAll(() => pick(worker, formatsPage, formatsUrl, selector));

    test(`the readout's tooltip names the ${format}`, async () => {
      expect(await readoutInfo(formatsPage)).toEqual({
        title: info,
        hidden: info,
      });
    });
    test(`an animated ${format} draws frame 0`, async () => {
      expectFrame(await sampleImage(formatsPage, selector), 0, `after the ${format} pick`);
    });
    test(`an animated ${format} steps to frame 1`, async () => {
      expect(await pressControl(formatsPage, "Next frame"), "no Next frame button").toBe(true);
      expectFrame(await sampleImage(formatsPage, selector), 1, `after Next frame on the ${format}`);
    });
    test(`the ${format} player closes`, async () => {
      expect(await pressControl(formatsPage, "Close"), "no Close button").toBe(true);
      expect(await waitRestored(formatsPage, selector)).toBe(true);
    });
  });

  test("their decodes ran in a worker", () => {
    expect(
      seen.workerUrls.some((url) => url.startsWith("blob:")),
      `no blob: worker was created (saw ${JSON.stringify(seen.workerUrls)})`,
    ).toBe(true);
    expect(seen.mainThreadNotes).toEqual([]);
  });
  test("the formats page logged no uncaught errors", () => {
    expect(seen.pageErrors).toEqual([]);
  });
});

// A frame written inline reports `about:srcdoc` as its URL, whoever wrote it, so
// what the background may fetch for it turns on the origin Chrome supplies.
describe("an image on this computer, in a srcdoc frame", () => {
  /** Pick the framed image, and say what the frame showed for it. */
  async function pickFramed(pageUrl: string): Promise<"plays" | "refused"> {
    const page = await chrome!.newPage();
    await page.goto(pageUrl, { waitUntil: "load" });
    const frame = await (await page.$("iframe"))!.contentFrame();
    await armPick(worker, pageUrl);
    await frame.click("#framed");
    const outcome = await frame.waitForFunction(
      () => {
        const img = document.querySelector<HTMLElement>("#framed")!;
        if (img.style.getPropertyValue("visibility") === "hidden") return "plays";
        const toasts = [...document.querySelectorAll("*")].map(
          (el) => el.shadowRoot?.querySelector(".toast")?.textContent ?? "",
        );
        return toasts.some((text) => text.includes("Couldn't load this image")) && "refused";
      },
      { timeout: READY_MS, polling: 50 },
    );
    return (await outcome.jsonValue()) || "refused";
  }
  /** The background's requests for the image: a frame's own carry the frame's origin. */
  const fromBackground = (from: string) =>
    gifFetches.filter(
      ({ query, origin }) => query === `?${from}` && !/^(http:|null)/.test(origin ?? ""),
    );

  // Shows the two refusals below are the guard's doing, not the frame's.
  test("plays when a page on this computer made the frame", async () => {
    expect(await pickFramed(`http://127.0.0.1:${port}/framed`)).toBe("plays");
    expect(fromBackground("127.0.0.1")).toHaveLength(1);
  });
  test("plays when a local file made the frame", async () => {
    await writeFile(localPage, framedHtml(`http://localhost:${port}/cat.gif?file`, false));
    expect(await pickFramed(pathToFileURL(localPage).href)).toBe("plays");
    expect(fromBackground("file")).toHaveLength(1);
  });
  test.for([
    { kind: "frame", query: "" },
    { kind: "sandboxed frame", query: "?sandbox" },
  ])("is not requested for a public page's $kind", async ({ query }) => {
    expect(await pickFramed(`http://${PUBLIC_HOST}:${port}/framed${query}`)).toBe("refused");
    expect(fromBackground(PUBLIC_HOST)).toEqual([]);
  });
});

// A carousel or lazy-loader can move an image on to another picture, or take it
// off the page, while Jiffy is still fetching the one that was clicked.
describe("an image that changes while it loads", () => {
  let swapPage: Page;
  let swapUrl: string;
  let seen: Seen;
  beforeEach(async () => {
    swapUrl = `http://127.0.0.1:${port}/swap`;
    swapPage = await chrome!.newPage();
    seen = watch(swapPage);
    await swapPage.goto(swapUrl, { waitUntil: "load" });
    await armPick(worker, swapUrl);
    await swapPage.click("#swap");
    await waitForToast(true);
  });
  afterEach(async () => {
    expect(seen.pageErrors).toEqual([]);
    await swapPage.close();
  });

  /** Wait for the "Loading…" message to be up, or to be gone. */
  const waitForToast = (up: boolean) =>
    swapPage.waitForFunction(
      (want) =>
        [...document.querySelectorAll("*")].some((el) =>
          el.shadowRoot?.querySelector(".toast")?.textContent.includes("Loading…"),
        ) === want,
      { timeout: READY_MS },
      up,
    );

  const isRed = ([r, g, b]: Rgb) => r > 195 && g < 60 && b < 60;
  const isBlue = ([r, g, b]: Rgb) => r < 60 && g < 60 && b > 195;

  test.for([
    { what: "a new src", name: "src", url: "/colour.gif" },
    // Still on its way when the old picture is ready to play.
    { what: "a slow new src", name: "src", url: "/colour.gif?img" },
    { what: "a slow new srcset", name: "srcset", url: "/colour.gif?img" },
  ])("plays the new picture after $what", async ({ name, url }) => {
    await new Promise((resolve) => setTimeout(resolve, 300));
    await swapPage.evaluate(
      (attribute, value) => {
        document.querySelector("#swap")!.setAttribute(attribute, value);
      },
      name,
      url,
    );
    // Past the point where either fetch, or the slow picture, has come in.
    await new Promise((resolve) => setTimeout(resolve, SLOW_MS * 2 + 1000));
    expect(await visibility(swapPage, "#swap"), "a player is up").toBe("hidden");

    const first = await sampleImage(swapPage, "#swap");
    expect(isRed(first.left) && isBlue(first.right), JSON.stringify(first)).toBe(true);
    expect(await pressControl(swapPage, "Next frame"), "no Next frame button").toBe(true);
    const second = await sampleImage(swapPage, "#swap");
    expect(isBlue(second.left) && isRed(second.right), JSON.stringify(second)).toBe(true);
    await waitForToast(false);
  });

  test("a removed image takes its loading message with it", async () => {
    await swapPage.evaluate(() => document.querySelector("#swap")!.remove());
    await waitForToast(false);
    await new Promise((resolve) => setTimeout(resolve, SLOW_MS));
    expect(await jiffyHosts(swapPage)).toEqual({ overlays: 0, controls: 0 });
  });
});

// Where a message ends up depends on how big its text is, and on what the browser
// takes `position: fixed` to mean there.
describe("a message beside the image", () => {
  let page: Page;
  let pageUrl: string;
  const open = async (at: string): Promise<void> => {
    pageUrl = `http://127.0.0.1:${port}${at}`;
    page = await chrome!.newPage();
    await page.goto(pageUrl, { waitUntil: "load" });
  };
  afterEach(() => page.close());

  interface Shown {
    text: string;
    /** How far inside the part of the page on screen each of its edges is. */
    insets: number[];
    cancel: { x: number; y: number } | null;
    /** Whether a click at the point would land on it. */
    hit: boolean;
  }
  /** Wait for a message that says `text`, and say where it is. */
  const message = async (text: string, x: number, y: number): Promise<Shown> => {
    const shown = await page.waitForFunction(
      (want, px, py) => {
        for (const el of document.querySelectorAll("*")) {
          const box = el.shadowRoot?.querySelector(".toast");
          if (!box?.textContent.includes(want)) continue;
          const r = box.getBoundingClientRect();
          const view = window.visualViewport!;
          const c = box.querySelector(".cancel")?.getBoundingClientRect();
          return {
            text: box.textContent,
            insets: [
              r.top - view.offsetTop,
              view.offsetLeft + view.width - r.right,
              view.offsetTop + view.height - r.bottom,
              r.left - view.offsetLeft,
            ],
            cancel: c ? { x: c.x + c.width / 2, y: c.y + c.height / 2 } : null,
            hit: document.elementFromPoint(px, py) === el,
          };
        }
        return false;
      },
      { timeout: READY_MS },
      text,
      x,
      y,
    );
    return (await shown.jsonValue()) as Shown;
  };
  const expectInside = ({ text, insets }: Shown): void =>
    expect(Math.min(...insets), `${text} at ${insets.join()}`).toBeGreaterThanOrEqual(0);

  /** Put the image over the whole of what can be seen. */
  const COVER =
    "img { position: fixed; inset: 0; width: 100% !important; height: 100% !important; }";
  const WIDE = { width: 1000, height: 600 };
  test.for([
    { where: "the top left corner", view: WIDE, x: 3, y: 12 },
    { where: "the top right corner", view: WIDE, x: 996, y: 12 },
    { where: "the bottom right corner", view: WIDE, x: 996, y: 596 },
    { where: "the right of a narrow window", view: { width: 130, height: 400 }, x: 120, y: 30 },
    { where: "a low, wide frame", view: { width: 300, height: 50 }, x: 250, y: 25 },
  ])("stays on screen at $where", async ({ view, x, y }) => {
    await open("/swap");
    await page.addStyleTag({ content: COVER });
    await page.setViewport(view);
    await armPick(worker, pageUrl);
    await page.mouse.click(x, y);
    const loading = await message("Loading…", x, y);
    expectInside(loading);
    expect(loading.hit, "a second click doesn't cancel it").toBe(false);
    await page.mouse.click(loading.cancel!.x, loading.cancel!.y);
    await page.waitForFunction(
      () =>
        ![...document.querySelectorAll("*")].some((el) => el.shadowRoot?.querySelector(".toast")),
    );

    // A longer text, in the place of a shorter one.
    await page.evaluate(() => document.querySelector("img")!.setAttribute("src", "/missing.gif"));
    await armPick(worker, pageUrl);
    await page.mouse.click(x, y);
    expectInside(await message("Couldn't load this image", x, y));
  });

  test("stays on screen when the page is zoomed by pinching", async () => {
    await open("/swap");
    await page.addStyleTag({ content: COVER });
    await (await devtools(page)).send("Emulation.setPageScaleFactor", { pageScaleFactor: 2.5 });
    const view = await page.evaluate(() => {
      const { offsetLeft, offsetTop, width, height, scale } = window.visualViewport!;
      return { right: offsetLeft + width, top: offsetTop, height, scale };
    });
    expect(view.scale).toBeGreaterThan(2);
    await armPick(worker, pageUrl);
    await page.evaluate(
      (x, y) =>
        document
          .querySelector("img")!
          .dispatchEvent(
            new MouseEvent("click", { bubbles: true, detail: 1, clientX: x, clientY: y }),
          ),
      view.right - 4,
      view.top + 4,
    );
    expectInside(await message("Loading…", 0, 0));
  });

  test("stays on screen in a dialog in the corner", async () => {
    await open("/top-layer");
    await page.evaluate(() => {
      const dialog = document.querySelector<HTMLDialogElement>("#slow")!;
      Object.assign(dialog.style, { margin: "0", inset: "0 0 auto auto" });
      dialog.showModal();
    });
    const { x, y } = await page.evaluate(() => {
      const r = document.querySelector("#slow img")!.getBoundingClientRect();
      return { x: r.right - 3, y: r.top + 3 };
    });
    await armPick(worker, pageUrl);
    await page.mouse.click(x, y);
    const loading = await message("Loading…", x, y);
    expectInside(loading);
    expect(loading.hit).toBe(false);
  });

  // The transform makes <body> what a fixed position is measured from.
  test("stays on screen in a page with a transform, scrolled", async () => {
    await open("/?transformed");
    await page.evaluate(() => {
      window.scrollTo(0, 800);
      document.querySelector("#remote")!.setAttribute("src", "/missing.gif");
    });
    const { x, y } = await page.evaluate(() => {
      const r = document.querySelector("#remote")!.getBoundingClientRect();
      return { x: r.x + 30, y: r.y + 30 };
    });
    await armPick(worker, pageUrl);
    await page.mouse.click(x, y);
    expectInside(await message("Couldn't load this image", x, y));
  });
});

// Whether hit testing finds these, and whether the message about them can be seen
// over a dialog or a fullscreen element, is the browser's doing.
describe("a click on what only looks like an image", () => {
  const VIDEO = "This is a video, not an animated image";
  const BACKGROUND = "Background images aren't supported";
  let page: Page;
  let pageUrl: string;
  let seen: Seen;
  beforeEach(async () => {
    pageUrl = `http://127.0.0.1:${port}/looks-like`;
    page = await chrome!.newPage();
    seen = watch(page);
    await page.goto(pageUrl, { waitUntil: "load" });
    await page.evaluate(() => {
      const clicks: string[] = [];
      Object.assign(window, { clicks });
      document.addEventListener("click", (event) =>
        clicks.push(event.defaultPrevented ? "prevented" : "click"),
      );
    });
  });
  afterEach(async () => {
    expect(seen.pageErrors).toEqual([]);
    await page.close();
  });

  const clicks = (): Promise<string[]> =>
    page.evaluate(() => (window as unknown as { clicks: string[] }).clicks);
  /**
   * The messages on show in `frame`. One under a dialog isn't: it is hit-tested, for
   * which its host has to take pointer events.
   */
  const messages = (frame: Page | Frame = page): Promise<string[]> =>
    frame.evaluate(() => {
      const within = (tree: Document | ShadowRoot): HTMLElement[] =>
        [...tree.querySelectorAll<HTMLElement>("*")].flatMap((el) =>
          el.shadowRoot ? [el, ...within(el.shadowRoot)] : [el],
        );
      return within(document).flatMap((host) => {
        const box = host.shadowRoot?.querySelector(".toast");
        if (!box) return [];
        const r = box.getBoundingClientRect();
        host.style.pointerEvents = "auto";
        const top = host.shadowRoot!.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
        host.style.pointerEvents = "none";
        return box.contains(top) ? [box.textContent] : [`unseen: ${box.textContent}`];
      });
    });
  const shows = (text: string, frame?: Page | Frame) =>
    expect.poll(() => messages(frame), { timeout: 2000 }).toEqual([text]);
  /** Long enough for a message to have come up. */
  const showsNothing = async (): Promise<void> => {
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await messages()).toEqual([]);
  };
  /** Click the middle of `selector` with the real mouse, whatever is on top there. */
  const clickOn = async (selector: string): Promise<void> => {
    const { x, y } = await page.evaluate(async (sel) => {
      const el = document.querySelector(sel)!;
      el.scrollIntoView({ block: "center", behavior: "instant" });
      // A frame from another site gets its clicks by where it was last drawn.
      for (let i = 0; i < 4; i++) await new Promise(requestAnimationFrame);
      const r = el.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    }, selector);
    await page.mouse.click(x, y);
  };
  const pickMiss = async (selector: string): Promise<void> => {
    await armPick(worker, pageUrl);
    await clickOn(selector);
  };

  test("says it is a video, for a while, and the link around it is followed", async () => {
    await pickMiss("#link video");
    await shows(VIDEO);
    expect(await clicks()).toEqual(["click"]);
    expect(page.url()).toMatch(/#followed$/);
    await expect.poll(() => messages(), { timeout: 5000 }).toEqual([]);
    // The pick is over.
    await page.click("#link video");
    await showsNothing();
  });

  test("says backgrounds aren't supported", async () => {
    await pickMiss("#picture");
    await shows(BACKGROUND);
    expect(await clicks()).toEqual(["click"]);
  });

  test.for([
    { what: "the page's own background", selector: "#empty" },
    { what: "a hero section", selector: ".hero" },
    { what: "an ordinary video", selector: "#plain" },
  ])("says nothing about $what", async ({ selector }) => {
    await page.setViewport({ width: 1400, height: 1050 });
    await pickMiss(selector);
    expect(await clicks()).toEqual(["click"]);
    await showsNothing();
  });

  test("says nothing about what is behind an opaque card, or can't be clicked", async () => {
    await page.evaluate(() => {
      document.querySelector("#picture")!.innerHTML = '<div class="card"></div>';
      document.querySelector<HTMLElement>("#link video")!.style.pointerEvents = "none";
    });
    await pickMiss("#picture");
    await showsNothing();
    await pickMiss("#link video");
    await showsNothing();
  });

  test("picks the image under a video", async () => {
    await pickMiss("#stacked video");
    await expect.poll(() => visibility(page, "#stacked img"), { timeout: READY_MS }).toBe("hidden");
    expect(await messages()).toEqual([]);
    expect(await clicks()).toEqual([]);
  });

  test("says nothing after Escape", async () => {
    await armPick(worker, pageUrl);
    await page.hover("#link video");
    await page.keyboard.press("Escape");
    await showsNothing();
  });

  test("finds a video in a component, muted by a script", async () => {
    await pickMiss("#component");
    await shows(VIDEO);
  });

  test.for(["#same", "#other"])("shows in the frame %s, and ends the pick", async (id) => {
    const frame = (await (await page.$(id))!.contentFrame())!;
    await pickMiss(id);
    await shows(VIDEO, frame);
    expect(await messages()).toEqual([]);
    await page.click("#link video");
    await showsNothing();
  });

  test.for([
    { what: "in a modal dialog", id: "#modal", selector: "#modal video", text: VIDEO },
    { what: "that is a modal dialog", id: "#lightbox", selector: "#lightbox", text: BACKGROUND },
    { what: "in a popover", id: "#pop", selector: "#pop video", text: VIDEO },
    { what: "in a fullscreen element", id: "#full", selector: "#full video", text: VIDEO },
  ])("shows over one $what", async ({ id, selector, text }) => {
    await page.evaluate(async (sel) => {
      const el = document.querySelector<HTMLElement>(sel)!;
      if (el instanceof HTMLDialogElement) el.showModal();
      else if (el.popover) el.showPopover();
      else await el.requestFullscreen();
    }, id);
    await pickMiss(selector);
    await shows(text);
    await expect.poll(() => messages(), { timeout: 5000 }).toEqual([]);
  });

  // The browser lets nothing outside a fullscreen video be clicked, so whether the
  // message is over it is only to be seen: the text is the one bright thing there.
  test("shows over one that is fullscreen", async () => {
    await page.evaluate(() => document.querySelector("#full video")!.requestFullscreen());
    await pickMiss("#full video");
    const box = await page.waitForFunction(() => {
      for (const el of document.querySelectorAll("*")) {
        const r = el.shadowRoot?.querySelector(".toast")?.getBoundingClientRect();
        if (r) return { x: r.x, y: r.y, width: r.width, height: r.height };
      }
      return false;
    });
    const clip = (await box.jsonValue()) as { x: number; y: number; width: number; height: number };
    const shot = await page.screenshot({ encoding: "base64", type: "png", clip });
    const bright = await page.evaluate(async (b64) => {
      const img = new Image();
      img.src = `data:image/png;base64,${b64}`;
      await img.decode();
      const ctx = new OffscreenCanvas(img.naturalWidth, img.naturalHeight).getContext("2d")!;
      ctx.drawImage(img, 0, 0);
      const { data } = ctx.getImageData(0, 0, img.naturalWidth, img.naturalHeight);
      return data.filter((value, i) => i % 4 === 0 && value > 195).length;
    }, shot);
    expect(bright).toBeGreaterThan(100);
  });

  test("says nothing about a dialog clicked on its backdrop", async () => {
    await page.evaluate(() => document.querySelector<HTMLDialogElement>("#lightbox")!.showModal());
    await armPick(worker, pageUrl);
    await page.mouse.click(5, 5);
    await showsNothing();
  });

  test.for([
    { what: "removed from a dialog that stays", remove: "#modal video" },
    { what: "removed along with its dialog", remove: "#modal" },
  ])("shows when what was clicked is $what", async ({ remove }) => {
    await page.evaluate((sel) => {
      const dialog = document.querySelector<HTMLDialogElement>("#modal")!;
      dialog.style.width = "300px";
      dialog.style.height = "200px";
      dialog.showModal();
      dialog.addEventListener("click", () => document.querySelector(sel)!.remove());
    }, remove);
    await pickMiss("#modal video");
    await shows(VIDEO);
    await expect.poll(() => messages(), { timeout: 5000 }).toEqual([]);
  });

  test("shows when the click closes the dialog", async () => {
    await page.evaluate(() => {
      const dialog = document.querySelector<HTMLDialogElement>("#modal")!;
      dialog.showModal();
      dialog.addEventListener("click", () => dialog.close());
    });
    await pickMiss("#modal video");
    await shows(VIDEO);
  });
});

// The browser has the last word on what a file is called.
describe("the name of a saved frame", () => {
  const dir = path.join(downloadsDir, "named");
  let page: Page;
  let session: CDPSession;
  beforeEach(async () => {
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true });
    session = await chrome!.target().createCDPSession();
    await session.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: dir });
    page = await chrome!.newPage();
  });
  afterEach(async () => {
    await session.detach();
    await page.close();
  });

  test.for(NAMED_GIFS)("$path is saved as $saved", async ({ path: src, saved }) => {
    const pageUrl = `http://127.0.0.1:${port}/styled`;
    await page.goto(pageUrl, { waitUntil: "load" });
    await page.evaluate(async (url) => {
      const img = document.querySelector<HTMLImageElement>("#pic")!;
      img.src = url;
      await img.decode();
    }, src);
    await pick(worker, page, pageUrl, "#pic");
    expect(await pressControl(page, "Settings")).toBe(true);
    for (const node of (await barNodes(page)).flat()) {
      if (attr(node, "role") !== "menuitem") continue;
      if (!(await onNode(page, node, (el) => el.textContent)).includes("Save frame")) continue;
      await clickNode(page, node);
      break;
    }
    await expect.poll(() => readdir(dir), { timeout: READY_MS }).toEqual([saved]);
  });
});

// A modal dialog, a popover and a fullscreen element paint above the whole page,
// and a modal dialog makes the rest of it inert, so a player anywhere but inside
// one would be unseen and out of reach. All of that is the browser's doing.
describe("an image in the top layer", () => {
  let topPage: Page;
  let topUrl: string;
  let seen: Seen;
  beforeEach(async () => {
    topUrl = `http://127.0.0.1:${port}/top-layer`;
    topPage = await chrome!.newPage();
    seen = watch(topPage);
    await topPage.goto(topUrl, { waitUntil: "load" });
    await topPage.evaluate((y) => window.scrollTo(0, y), SCROLL_Y);
  });
  afterEach(async () => {
    expect(seen.pageErrors).toEqual([]);
    await topPage.close();
  });

  const showModal = (selector: string): Promise<void> =>
    topPage.evaluate(
      (sel) => document.querySelector<HTMLDialogElement>(sel)!.showModal(),
      selector,
    );
  /** Whether the element at `selector` is in the top layer. */
  const isUp = (selector: string): Promise<boolean> =>
    topPage.evaluate(
      (sel) => document.querySelector(sel)!.matches(":modal, :popover-open, :fullscreen"),
      selector,
    );
  /** Let coalesced updates, and the events that lead to them, run. */
  const settled = (): Promise<void> =>
    topPage.evaluate(
      () =>
        new Promise<void>((resolve) => {
          let frames = 4;
          const next = (): void => {
            if (frames-- > 0) requestAnimationFrame(next);
            else resolve();
          };
          next();
        }),
    );
  const isInBar = (): Promise<boolean> =>
    findControl(topPage, isBar).then((bar) =>
      onNode(topPage, bar!, (el) => (el.getRootNode() as ShadowRoot).activeElement !== null),
    );
  const fullscreen = (selector: string): Promise<void> =>
    topPage.evaluate((sel) => document.querySelector(sel)!.requestFullscreen(), selector);
  const exitFullscreen = (): Promise<void> => topPage.evaluate(() => document.exitFullscreen());

  /** Step to frame 1, with a real click, and close the player with another. */
  async function useAndClose(selector: string, container: string): Promise<void> {
    expect(await pressControl(topPage, "Next frame"), "no Next frame button").toBe(true);
    expectFrame(await sampleImage(topPage, selector), 1, "after Next frame");
    expect(await isUp(container), "using the bar leaves it open").toBe(true);
    expect(await pressControl(topPage, "Close"), "no Close button").toBe(true);
    expect(await waitRestored(topPage, selector)).toBe(true);
    expect(await jiffyHosts(topPage)).toEqual({ overlays: 0, controls: 0 });
    expect(await isUp(container), "closing the player leaves it open").toBe(true);
  }

  test.for([
    { what: "a modal dialog", id: "#modal" },
    { what: "a scrolled dialog with borders and padding", id: "#scrolled" },
    { what: "a dialog smaller than the bar", id: "#small" },
  ])("plays, steps and closes in $what", async ({ id }) => {
    await showModal(id);
    await pick(worker, topPage, topUrl, `${id} img`);
    expectFrame(await sampleImage(topPage, `${id} img`), 0, "after the pick");
    await useAndClose(`${id} img`, id);
  });
  test("plays, steps and closes in a popover", async () => {
    await topPage.evaluate(() => document.querySelector<HTMLElement>("#pop")!.showPopover());
    await pick(worker, topPage, topUrl, "#pop img");
    expectFrame(await sampleImage(topPage, "#pop img"), 0, "after the pick");
    await useAndClose("#pop img", "#pop");
  });
  test("plays, steps and closes in a fullscreen element", async () => {
    await fullscreen("#full");
    await pick(worker, topPage, topUrl, "#full img");
    expectFrame(await sampleImage(topPage, "#full img"), 0, "after the pick");
    await useAndClose("#full img", "#full");
  });
  test("plays, steps and closes in a component's dialog, with the image in its slot", async () => {
    await topPage.evaluate(() =>
      document.querySelector("#component")!.shadowRoot!.querySelector("dialog")!.showModal(),
    );
    await pick(worker, topPage, topUrl, "#component img");
    expectFrame(await sampleImage(topPage, "#component img"), 0, "after the pick");
    expect(await pressControl(topPage, "Next frame"), "no Next frame button").toBe(true);
    expectFrame(await sampleImage(topPage, "#component img"), 1, "after Next frame");
    expect(await pressControl(topPage, "Close"), "no Close button").toBe(true);
    expect(await waitRestored(topPage, "#component img")).toBe(true);
    expect(await jiffyHosts(topPage)).toEqual({ overlays: 0, controls: 0 });
  });

  // Turned half round, the halves of the picture swap sides. A canvas turned
  // twice would have them the right way round again.
  test.for([
    { how: "transform", css: "" },
    {
      how: "rotate and scale",
      css: "#turned { transform: none; rotate: 180deg; scale: 0.9; }",
    },
  ])("is turned once in a dialog that is scrolled, and turned with $how", async ({ css }) => {
    if (css) await topPage.addStyleTag({ content: css });
    await showModal("#turned");
    await pick(worker, topPage, topUrl, "#turned img");
    expectFrame(await sampleImage(topPage, "#turned img"), 1, "frame 0, turned round");
    await topPage.evaluate(() => document.querySelector("#turned")!.scrollBy(0, 60));
    await settled();
    for (const down of [0.1, 0.6]) {
      const sample = await sampleImage(topPage, "#turned img", topPage, down);
      expectFrame(sample, 1, `after scrolling, ${down} of the way down`);
    }
  });
  test("covers the image in a dialog tipped in 3D", async () => {
    await showModal("#tipped");
    await pick(worker, topPage, topUrl, "#tipped img");
    expectFrame(await sampleImage(topPage, "#tipped img"), 0, "after the pick");
    await useAndClose("#tipped img", "#tipped");
  });

  test("moves with the image as the dialog scrolls, and the page", async () => {
    await showModal("#scrolled");
    await pick(worker, topPage, topUrl, "#scrolled img");
    await topPage.evaluate(() => {
      document.querySelector("#scrolled")!.scrollBy(0, 70);
      window.scrollBy(0, 90);
    });
    await settled();
    expectFrame(await sampleImage(topPage, "#scrolled img"), 0, "after scrolling");
    await useAndClose("#scrolled img", "#scrolled");
  });
  test.for(["#modal", "#scrolled", "#small", "#paned"])(
    "adds nothing for %s to scroll",
    async (id) => {
      await showModal(id);
      const extent = (): Promise<number[]> =>
        topPage.evaluate((sel) => {
          const el = document.querySelector(sel)!;
          return [el.scrollWidth, el.scrollHeight, el.clientWidth, el.clientHeight];
        }, id);
      const before = await extent();
      await armPick(worker, topUrl);
      // By hand, as the whole image needn't be in view.
      const point = await topPage.evaluate((sel) => {
        const img = document.querySelector(`${sel} img`)!;
        if (sel !== "#paned") img.scrollIntoView({ block: "center" });
        const r = img.getBoundingClientRect();
        return { x: r.x + 20, y: r.y + 20 };
      }, id);
      await topPage.mouse.click(point.x, point.y);
      await expect
        .poll(() => visibility(topPage, `${id} img`), { timeout: READY_MS })
        .toBe("hidden");
      await settled();
      expect(await extent()).toEqual(before);
    },
  );

  test("the keyboard reaches the bar, and Escape there leaves the dialog open", async () => {
    await showModal("#modal");
    await pick(worker, topPage, topUrl, "#modal img");
    await topPage.focus("#before");
    await topPage.keyboard.press("Tab");
    expect(await isInBar(), "Tab goes on to the bar").toBe(true);
    await focusBar(topPage);
    await topPage.keyboard.press("?");
    const hasHelp = () => barHas(topPage, (node) => attr(node, "role") === "dialog");
    expect(await hasHelp()).toBe(true);
    await topPage.keyboard.press("Escape");
    expect(await hasHelp()).toBe(false);
    expect(await isUp("#modal"), "Escape closed the help").toBe(true);
    await pressControl(topPage, "Settings");
    const hasMenu = () => barHas(topPage, (node) => attr(node, "role") === "menu");
    expect(await hasMenu()).toBe(true);
    await topPage.keyboard.press("Escape");
    expect(await hasMenu()).toBe(false);
    expect(await isUp("#modal"), "Escape closed the menu").toBe(true);
    await topPage.keyboard.press("Escape");
    expect(await isUp("#modal"), "with neither open, Escape is the dialog's").toBe(false);
  });
  // The bar is a popover of its own in there, and what is outside it is inert.
  test("the speed can be set from the menu inside a modal dialog", async () => {
    await showModal("#modal");
    await pick(worker, topPage, topUrl, "#modal img");
    /** The open panel's name and the text of the row with the focus. */
    const menu = async (): Promise<string | null> =>
      onNode(topPage, (await findControl(topPage, isBar))!, (el) => {
        const panel = el.querySelector('[role="menu"]');
        const row = (el.getRootNode() as ShadowRoot).activeElement;
        return panel && `${panel.getAttribute("aria-label")} > ${row?.textContent}`;
      });
    await pressControl(topPage, "Settings");
    await expect.poll(menu).toBe("Settings > Loop");
    for (let i = 0; i < 3; i++) await topPage.keyboard.press("ArrowDown");
    await topPage.keyboard.press("Enter");
    await expect.poll(menu).toBe("Speed > Normal");
    await topPage.keyboard.press("ArrowDown");
    await topPage.keyboard.press("Enter");
    await expect.poll(menu).toBe("Settings > Speed1.5×");
    const row = await findControl(topPage, (node) => attr(node, "data-entry") === "speed");
    await clickNode(topPage, row!);
    await expect.poll(menu).toBe("Speed > 1.5×");
    await topPage.keyboard.press("Escape");
    expect(await menu()).toBe(null);
    expect(await isUp("#modal"), "Escape closed the menu alone").toBe(true);
  });
  test("closing the player gives the focus back inside the dialog", async () => {
    await showModal("#modal");
    await topPage.focus("#before");
    await pick(worker, topPage, topUrl, "#modal img");
    expect(await pressControl(topPage, "Close")).toBe(true);
    expect(await waitRestored(topPage, "#modal img")).toBe(true);
    expect(await topPage.evaluate(() => document.activeElement?.id)).toBe("before");
  });

  test("a frame can be saved from inside a modal dialog", async () => {
    const started: string[] = [];
    const session = await chrome!.target().createCDPSession();
    session.on("Browser.downloadWillBegin", (event) => started.push(event.suggestedFilename));
    await mkdir(downloadsDir, { recursive: true });
    await session.send("Browser.setDownloadBehavior", {
      behavior: "allow",
      downloadPath: downloadsDir,
      eventsEnabled: true,
    });
    await showModal("#modal");
    await pick(worker, topPage, topUrl, "#modal img");
    expect(await pressControl(topPage, "Settings")).toBe(true);
    for (const node of (await barNodes(topPage)).flat()) {
      if (attr(node, "role") !== "menuitem") continue;
      if (!(await onNode(topPage, node, (el) => el.textContent)).includes("Save frame")) continue;
      await clickNode(topPage, node);
      break;
    }
    await expect.poll(() => started, { timeout: READY_MS }).toEqual(["cat-f001.png"]);
    // The message about it is inside the dialog too, where it can be seen.
    const toast = await topPage.evaluate(() =>
      [...document.querySelectorAll("#modal > div")]
        .map((el) => el.shadowRoot?.querySelector(".toast")?.textContent)
        .find(Boolean),
    );
    expect(toast).toBe("Frame saved");
    await session.detach();
  });

  test("the pick outline shows, and the loading message can be cancelled", async () => {
    await showModal("#slow");
    await armPick(worker, topUrl);
    await topPage.hover("#slow img");
    await settled();
    const { left } = await sampleImage(topPage, "#slow img");
    expect(left[2] - left[0], `no blue tint: rgb(${left.join(",")})`).toBeGreaterThan(20);

    await topPage.click("#slow img");
    const cancel = await topPage.waitForFunction(
      () => {
        for (const el of document.querySelectorAll("#slow > div")) {
          const button = el.shadowRoot?.querySelector(".cancel");
          const r = button?.getBoundingClientRect();
          if (r) return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
        }
        return false;
      },
      { timeout: READY_MS },
    );
    const { x, y } = (await cancel.jsonValue()) as { x: number; y: number };
    await topPage.mouse.click(x, y);
    await new Promise((resolve) => setTimeout(resolve, SLOW_MS + 500));
    expect(await visibility(topPage, "#slow img")).toBe("");
    expect(await jiffyHosts(topPage)).toEqual({ overlays: 0, controls: 0 });
    expect(await topPage.$$eval("#slow > div", (els) => els.length)).toBe(0);
  });

  // The player behind is hidden by the dialog, so it isn't what was clicked.
  test("is picked rather than an image playing behind the dialog", async () => {
    await pick(worker, topPage, topUrl, "#full img");
    await topPage.evaluate(() => {
      const behind = document.querySelector("#full img")!.getBoundingClientRect();
      const dialog = document.querySelector<HTMLDialogElement>("#modal")!;
      Object.assign(dialog.style, { margin: "0", left: `${behind.x}px`, top: `${behind.y}px` });
      dialog.showModal();
    });
    await settled();
    await pick(worker, topPage, topUrl, "#modal img");
    expect(await visibility(topPage, "#full img"), "the one behind plays on").toBe("hidden");
    expect(await jiffyHosts(topPage)).toEqual({ overlays: 2, controls: 2 });

    const pickAgain = async (selector: string): Promise<void> => {
      await armPick(worker, topUrl);
      const { x, y } = await topPage.evaluate((sel) => {
        const r = document.querySelector(sel)!.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      }, selector);
      await topPage.mouse.click(x, y);
    };
    await pickAgain("#modal img");
    expect(await waitRestored(topPage, "#modal img"), "picked again, it is turned off").toBe(true);
    expect(await visibility(topPage, "#full img")).toBe("hidden");

    await topPage.evaluate(() => document.querySelector<HTMLDialogElement>("#modal")!.close());
    await pickAgain("#full img");
    expect(await waitRestored(topPage, "#full img"), "and so is the one behind").toBe(true);
    expect(await jiffyHosts(topPage)).toEqual({ overlays: 0, controls: 0 });
  });
  test("is turned off by picking it while it is fullscreen itself", async () => {
    await pick(worker, topPage, topUrl, "#full img");
    await fullscreen("#full img");
    await settled();
    await armPick(worker, topUrl);
    await topPage.mouse.click(500, 525);
    expect(await waitRestored(topPage, "#full img")).toBe(true);
    await exitFullscreen();
  });

  // Closing a dialog or popover is the browser's own doing, so keeping the key
  // from the page isn't enough, and a key held down is pressed again and again.
  test.for(["#modal", "#pop"])("Escape cancels a pick without closing %s", async (id) => {
    await topPage.evaluate((sel) => {
      const el = document.querySelector<HTMLElement>(sel)!;
      if (el instanceof HTMLDialogElement) el.showModal();
      else el.showPopover();
      const heard: string[] = [];
      Object.assign(window, { heard });
      for (const type of ["keydown", "keyup"]) {
        document.addEventListener(type, () => heard.push(type), true);
      }
    }, id);
    const heard = (): Promise<string[]> =>
      topPage.evaluate(() => (window as unknown as { heard: string[] }).heard);
    const isArmed = (): Promise<boolean> =>
      topPage.evaluate(() =>
        [...document.querySelectorAll("style")].some((el) => el.textContent.includes("crosshair")),
      );
    await armPick(worker, topUrl);
    expect(await isArmed()).toBe(true);
    await topPage.keyboard.down("Escape");
    expect(await isArmed(), "the pick is over").toBe(false);
    await topPage.keyboard.down("Escape"); // held down
    await topPage.keyboard.up("Escape");
    expect(await heard()).toEqual([]);
    expect(await isUp(id), "still open").toBe(true);

    await topPage.keyboard.press("Escape");
    expect(await heard()).toEqual(["keydown", "keyup"]);
    expect(await isUp(id), "the next Escape closes it").toBe(false);
  });

  test("goes away with its dialog, and comes back with it", async () => {
    await showModal("#modal");
    await pick(worker, topPage, topUrl, "#modal img");
    await topPage.evaluate(() => document.querySelector<HTMLDialogElement>("#modal")!.close());
    await settled();
    const bar = (await findControl(topPage, isBar))!;
    expect(await onNode(topPage, bar, (el) => el.getClientRects().length)).toBe(0);
    await showModal("#modal");
    await settled();
    expectFrame(await sampleImage(topPage, "#modal img"), 0, "after reopening");
    await useAndClose("#modal img", "#modal");
  });
  // Not modal this time, so an ordinary part of the page, and the player with it.
  test("follows its image out of the top layer", async () => {
    await showModal("#modal");
    await pick(worker, topPage, topUrl, "#modal img");
    await topPage.evaluate(() => {
      const dialog = document.querySelector<HTMLDialogElement>("#modal")!;
      dialog.close();
      dialog.show();
    });
    await settled();
    expectFrame(await sampleImage(topPage, "#modal img"), 0, "after show()");
    expect(await pressControl(topPage, "Next frame")).toBe(true);
    expectFrame(await sampleImage(topPage, "#modal img"), 1, "after Next frame");
    expect(
      await topPage.evaluate(
        () =>
          [...document.documentElement.children].filter(
            (el) => (el as HTMLElement).style.zIndex !== "",
          ).length,
      ),
      "both hosts are back on <html>",
    ).toBe(2);
  });
  test("stays on the image as the element around it goes fullscreen and back", async () => {
    await pick(worker, topPage, topUrl, "#full img");
    await fullscreen("#full");
    await settled();
    expectFrame(await sampleImage(topPage, "#full img"), 0, "in fullscreen");
    expect(await pressControl(topPage, "Next frame")).toBe(true);
    expectFrame(await sampleImage(topPage, "#full img"), 1, "stepped in fullscreen");
    await focusBar(topPage);
    await exitFullscreen();
    await settled();
    expectFrame(await sampleImage(topPage, "#full img"), 1, "out of fullscreen");
    expect(await isInBar(), "the bar keeps the focus").toBe(true);
    await useAndCloseOnPage();
  });
  // Nothing can go inside an image, and Chrome lets nothing outside it be used.
  test("covers an image that goes fullscreen itself, without the bar", async () => {
    await pick(worker, topPage, topUrl, "#full img");
    await fullscreen("#full img");
    await settled();
    // Halfway down, as the browser letterboxes it.
    expectFrame(await sampleImage(topPage, "#full img", topPage, 0.5), 0, "in fullscreen");
    const barVisibility = async () =>
      onNode(
        topPage,
        (await findControl(topPage, isBar))!,
        (el) => getComputedStyle(el).visibility,
      );
    expect(await barVisibility()).toBe("hidden");
    await exitFullscreen();
    await settled();
    expect(await barVisibility()).toBe("visible");
    expect(await pressControl(topPage, "Next frame")).toBe(true);
    await useAndCloseOnPage();
  });
  /** With the player on frame 1 and its image back in the page. */
  async function useAndCloseOnPage(): Promise<void> {
    expectFrame(await sampleImage(topPage, "#full img"), 1, "back in the page");
    expect(await pressControl(topPage, "Previous frame")).toBe(true);
    expectFrame(await sampleImage(topPage, "#full img"), 0, "after Previous frame");
    expect(await pressControl(topPage, "Close")).toBe(true);
    expect(await waitRestored(topPage, "#full img")).toBe(true);
    expect(await jiffyHosts(topPage)).toEqual({ overlays: 0, controls: 0 });
  }
});

// An <img> and the canvas over it only look alike if the canvas is given the
// page's CSS, and whether it has the same effect there is the browser's to say. So
// these compare what is on screen with the player up to what was there before.
describe("an image the page has styled", () => {
  let page: Page;
  let pageUrl: string;
  let seen: Seen;
  beforeEach(async () => {
    pageUrl = `http://127.0.0.1:${port}/styled`;
    page = await chrome!.newPage();
    seen = watch(page);
    await page.goto(pageUrl, { waitUntil: "load" });
  });
  afterEach(async () => {
    expect(seen.pageErrors).toEqual([]);
    await page.close();
  });

  const addCss = (css: string): Promise<unknown> => page.addStyleTag({ content: css });
  /** Two frames: one for a coalesced update to run in, one for it to be painted. */
  const settled = (): Promise<void> =>
    page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
  const shoot = async (): Promise<string> => {
    await settled();
    return page.screenshot({
      encoding: "base64",
      type: "png",
      clip: { x: 0, y: 0, width: 700, height: 500 },
      // That would resize the page for a moment, which the player takes as a cue.
      captureBeyondViewport: false,
    });
  };
  const useGif = (src: string): Promise<void> =>
    page.evaluate(async (url) => {
      const img = document.querySelector<HTMLImageElement>("#pic")!;
      img.src = url;
      await img.decode();
    }, src);
  /** Put the image in the innermost of the elements in `html`, and those in its card. */
  const putInside = (html: string): Promise<void> =>
    page.evaluate((around) => {
      const pic = document.querySelector("#pic")!;
      const card = document.querySelector(".card")!;
      card.innerHTML = around;
      let innermost: Element = card;
      while (innermost.firstElementChild) innermost = innermost.firstElementChild;
      innermost.append(pic);
    }, html);
  /** See through the bar to what it is over. */
  async function hideBar(): Promise<void> {
    const bar = (await findControl(page, isBar))!;
    await onNode(page, bar, (el) => {
      ((el.getRootNode() as ShadowRoot).host as HTMLElement).style.opacity = "0";
    });
  }
  /** Pick the image, and hide the bar. */
  async function pickAlone(): Promise<void> {
    await pick(worker, page, pageUrl, "#pic");
    await hideBar();
  }
  /**
   * The same for an image that is partly cut off: click it where it shows, and don't
   * scroll the rest of it into view.
   */
  async function pickWhereSeen(): Promise<void> {
    const spot = await page.evaluate(() => {
      const pic = document.querySelector("#pic")!;
      for (let y = 5; y < 500; y += 10) {
        for (let x = 5; x < 700; x += 10) {
          if (document.elementFromPoint(x, y) === pic) return { x, y };
        }
      }
      return null;
    });
    expect(spot, "the image can be seen").not.toBeNull();
    await armPick(worker, pageUrl);
    await page.mouse.click(spot!.x, spot!.y);
    await expect.poll(() => visibility(page, "#pic"), { timeout: READY_MS }).toBe("hidden");
    await hideBar();
    // Or things moving under the pointer would say that something has changed.
    await page.mouse.move(690, 600);
  }
  async function expectSame(before: string, what: string, reach = 0): Promise<void> {
    const [count, first] = await compareShots(page, before, await shoot(), reach);
    // A curved border can come out a pixel or two different where its corners meet.
    expect(count, `${what}: ${count} pixels differ, ${first}`).toBeLessThan(20);
  }

  test("keeps its border and padding, with the frame inside them", async () => {
    await useGif("/cat.gif");
    await addCss("#pic { padding: 20px; border: 10px solid #0f0; background: #fff; }");
    // The box is 380 x 300 with them.
    const spots: Spot[] = [
      [5 / 380, 0.5],
      [0.5, 5 / 300],
      [20 / 380, 0.5],
      [0.5, 20 / 300],
    ];
    const green: Rgb = [0, 255, 0];
    const white: Rgb = [255, 255, 255];
    const expected = [green, green, white, white];
    expect(await sampleSpots(page, "#pic", spots), "before the pick").toEqual(expected);
    await pick(worker, page, pageUrl, "#pic");
    expect(await sampleSpots(page, "#pic", spots), "with the player").toEqual(expected);
    expectFrame(await sampleImage(page, "#pic"), 0, "inside the padding");
  });

  test("keeps pixel art sharp", async () => {
    await useGif("/cat.gif");
    await addCss("#pic { image-rendering: pixelated; }");
    await pick(worker, page, pageUrl, "#pic");
    // Right beside the edge between the two pixels, where smoothing makes grey.
    const [left, right] = await sampleSpots(page, "#pic", [
      [0.48, 0.25],
      [0.52, 0.25],
    ]);
    expect([left, right]).toEqual([
      [0, 0, 0],
      [255, 255, 255],
    ]);
  });

  test.for([
    { what: "nothing special", css: "" },
    {
      what: "uneven borders and padding, and a border-box size",
      css: `box-sizing: border-box; border: solid; border-width: 3px 25px 14px 0;
        border-color: red lime blue black; border-style: solid dashed double solid;
        padding: 5px 0 30px 40px;`,
    },
    {
      what: "a border image that reaches outside the box",
      css: `border: 15px solid; border-image: linear-gradient(red, blue) 30 / 15px / 8px round;`,
    },
    {
      what: "a background image in its padding",
      css: `padding: 30px; border: 10px dotted #000;
        background: url(/steady.gif) 5px 5px / 40px 30px, linear-gradient(#fff, #0a0) content-box;`,
    },
    {
      what: "rounding and clipping around a border",
      css: `padding: 10px; border: 12px solid #0f0; border-radius: 50% 40px;
        clip-path: inset(0 25% 0 0);`,
    },
    {
      what: "a fit and position inside its padding",
      css: `padding: 10px 40px; background: #fff; object-fit: contain; object-position: 0 80%;`,
    },
    { what: "a transparent picture over the page", gif: "/clear.gif", css: "" },
    {
      what: "a transparent picture with a background",
      gif: "/clear.gif",
      css: "background: #f0f; padding: 10px;",
    },
    {
      what: "a transparent picture with a filter",
      gif: "/clear.gif",
      css: "filter: invert(1) drop-shadow(20px 10px 5px #00f);",
    },
    {
      what: "a shadow and an outline",
      css: "box-shadow: 10px 10px 20px 5px #000; outline: 5px solid #f0f; outline-offset: 10px;",
    },
    {
      what: "a mask",
      css: "mask: linear-gradient(90deg, #000, transparent) content-box; padding: 20px;",
    },
    {
      what: "a mask from a file",
      css: "mask: url(/clear.gif) 0 0 / 100% 100%;",
    },
    { what: "a blend mode", css: "mix-blend-mode: multiply;" },
    {
      what: "a blend mode and a filter on a transparent picture",
      gif: "/clear.gif",
      css: "mix-blend-mode: difference; filter: hue-rotate(90deg); opacity: 0.8;",
    },
    {
      what: "a blend mode that has nothing to blend with",
      css: "mix-blend-mode: multiply; } .card { background: none; transform: translateX(5px);",
    },
    {
      what: "a transform",
      css: `padding: 10px 20px 30px 40px; border: 6px solid #0f0; background: #fff;
        box-shadow: 10px 20px #000; transform: rotate(90deg) scale(0.5);`,
    },
    {
      what: "rotate, scale and translate as well as a transform",
      reach: 1,
      css: `border-radius: 40px 0; rotate: 30deg; scale: -0.8 0.5;
        translate: 20px 10px; transform: rotate(20deg) skewX(10deg);`,
    },
    {
      what: "rotate and scale on the elements around it",
      reach: 1,
      css: `border-radius: 40px 0; scale: 0.8; }
        .card { rotate: 20deg; scale: 0.7 -0.9; } body { rotate: -5deg;`,
    },
    {
      what: "half a turn about an upright axis",
      css: "rotate: y 180deg; border-radius: 90px 0;",
    },
  ])("looks the same with $what", async ({ css, gif, reach }) => {
    if (gif) await useGif(gif);
    await addCss(`#pic { ${css} }`);
    const before = await shoot();
    await pickAlone();
    await expectSame(before, "with the player", reach);
  });

  // The corner of the box around a turned image is outside the image itself.
  test.for(["rotate: 45deg;", "transform: rotate(45deg);"])(
    "leaves the page showing beside an image with %s",
    async (css) => {
      await addCss(`.card { background: none; padding: 90px; } #pic { ${css} }`);
      const spots: Spot[] = [
        [0.03, 0.03],
        [0.97, 0.03],
        [0.03, 0.97],
        [0.97, 0.97],
      ];
      const grey = spots.map((): Rgb => [128, 128, 128]);
      expect(await sampleSpots(page, "#pic", spots), "before the pick").toEqual(grey);
      await pickAlone();
      expect(await sampleSpots(page, "#pic", spots), "with the player").toEqual(grey);
    },
  );

  // Which elements a transform has an effect on is the browser's to say, and their
  // computed style doesn't tell: it is the same where there is none.
  test.for([
    { around: '<a style="rotate: 45deg">' },
    { around: '<a style="transform: rotate(45deg)">' },
    {
      around: '<a style="scale: 1.5"><span style="display: contents; rotate: 45deg">',
    },
    { around: '<ruby style="rotate: 45deg">' },
    { around: '<a style="perspective: 200px">', css: "rotate: 20deg;" },
    { around: '<a style="display: inline-block; rotate: 20deg">' },
    {
      around: `<svg width="400" height="300"><g style="rotate: 10deg">
        <foreignObject x="60" width="340" height="260">`,
    },
  ])("looks the same within $around", async ({ around, css = "" }) => {
    await addCss(`#pic { display: inline; border-radius: 40px 0; ${css} }`);
    await putInside(around);
    const before = await shoot();
    await pickAlone();
    await expectSame(before, "with the player", 1);
  });

  // Nor does it tell which elements keep the image from blending with the card:
  // those that are a stacking context. Two of these are.
  test.for([
    { around: '<a style="transform: translateX(5px)">' },
    { around: '<a style="translate: 5px">' },
    { around: '<a style="rotate: 5deg">' },
    { around: '<a style="scale: 1.5">' },
    { around: '<a style="perspective: 200px">' },
    { around: '<a style="contain: paint">' },
    { around: '<a style="will-change: transform">' },
    {
      around: '<div style="display: contents; isolation: isolate; filter: brightness(1)">',
    },
    {
      around:
        '<div style="transform: translateX(5px)"><p style="display: contents; background: red">',
    },
    { around: '<a style="filter: brightness(1)">' },
  ])("blends the same within $around", async ({ around }) => {
    await addCss("#pic { display: inline; mix-blend-mode: multiply; }");
    await putInside(around);
    const before = await shoot();
    await pickAlone();
    await expectSame(before, "with the player");
  });

  // What cuts an image off, and along which edge, is up to the browser as well. The
  // shadow and the outline have to go where the picture does, and stay where nothing
  // cuts them.
  const seenIn = (style: string): string => `<div style="width: 200px; height: 150px; ${style}">`;
  test.for([
    { around: seenIn("overflow: hidden") },
    { around: seenIn("overflow: scroll; border: 7.5px solid red; padding: 9px") },
    {
      around: seenIn("overflow: auto; direction: rtl; border: 7px solid red; border-radius: 40px"),
    },
    { around: seenIn("overflow-x: clip; border-radius: 30px; overflow-clip-margin: 20px") },
    { around: seenIn("overflow-y: clip; border-radius: 30px") },
    {
      around: seenIn(`overflow: clip; overflow-clip-margin: content-box 20px; padding: 10px;
        border: 5px solid red; border-radius: 30px`),
    },
    { around: seenIn("contain: paint; border: 5px solid red; overflow-clip-margin: 20px") },
    { around: seenIn("contain: content; border: 5px solid red; border-radius: 30px") },
    { around: seenIn("content-visibility: auto") },
    { around: seenIn("overflow: hidden; border-radius: 50%") },
    {
      around: seenIn(`overflow: hidden; border: 10px solid red; border-left-width: 30px;
        border-radius: 50% 10px 90px / 20% 80px`),
    },
    { around: seenIn("clip-path: circle(farthest-side at 20% 30px)") },
    {
      around: seenIn("clip-path: inset(10px 20% round 30px 10px / 20px) content-box; padding: 5px"),
    },
    { around: seenIn("clip-path: ellipse(40% 30% at right 80px top 90px)") },
    {
      // A star, in a box.
      around: `${seenIn(`clip-path: polygon(50% 0, 61% 35%, 98% 35%, 68% 57%, 79% 91%, 50% 70%,
        21% 91%, 32% 57%, 2% 35%, 39% 35%)`)}<div style="overflow: hidden; height: 120px">`,
    },
    // Edges between pixels.
    { around: seenIn("overflow: hidden; width: 320px; height: 240px; margin: 3.37px 4.61px") },
    // Turned and scaled, the box, the image or both.
    { around: seenIn("overflow: hidden"), css: "rotate: 30deg" },
    { around: seenIn("overflow: hidden; rotate: 20deg") },
    { around: seenIn("overflow: hidden; scale: 1.3 -0.7; border-radius: 30px") },
    {
      around: seenIn("overflow: hidden") + seenIn("overflow: hidden; rotate: 30deg"),
      css: "rotate: 30deg",
    },
    // Boxes that don't cut, whatever their style says, and some that do after all.
    { around: '<a style="overflow: hidden; contain: paint">' },
    { around: seenIn("overflow: hidden; display: contents") },
    { around: seenIn("overflow: hidden; display: inline-block") },
    { around: seenIn("display: table") + seenIn("display: table-row; overflow: hidden") },
    { around: seenIn("display: table; overflow: auto; table-layout: fixed") },
    { around: '<svg width="200" height="150"><foreignObject width="400" height="300">' },
    {
      around:
        '<svg width="200" height="150" style="border: 10px solid red; padding: 10px">' +
        '<foreignObject width="400" height="300">',
    },
    // The window takes over what <body> has, unless <html> has something already.
    { around: "<div>", css: "} body { height: 200px; overflow: hidden;" },
    { around: "<div>", css: "} html { overflow: auto; } body { height: 200px; overflow: hidden;" },
    { around: "<div>", css: "} body { height: 200px; overflow: hidden; contain: paint;" },
    // An image that is positioned only goes by the boxes it is positioned in.
    { around: seenIn("overflow: hidden"), css: "position: absolute" },
    { around: seenIn("overflow: hidden; position: relative"), css: "position: absolute" },
    { around: seenIn("overflow: hidden; position: relative"), css: "position: fixed" },
    { around: seenIn("overflow: hidden; will-change: transform"), css: "position: fixed" },
    { around: seenIn("overflow: hidden; container-type: inline-size"), css: "position: fixed" },
    { around: `${seenIn("overflow: hidden")}<div style="position: absolute">` },
    {
      around: `${seenIn("overflow: hidden")}<a style="transform: scale(2)">`,
      css: "position: fixed",
    },
    {
      around: `${seenIn("overflow: hidden")}<a style="filter: brightness(1)">`,
      css: "position: fixed",
    },
    { around: seenIn("clip-path: circle(40%)"), css: "position: fixed" },
  ])("is cut off the same within $around $css", async ({ around, css = "" }) => {
    await addCss(`#pic { display: inline; outline: 6px solid #f0f;
      box-shadow: 10px 10px 0 10px #000; ${css} }`);
    await putInside(around);
    const before = await shoot();
    await pickWhereSeen();
    await expectSame(before, "with the player", 1);
  });

  test("shows nothing outside a box that is smaller than it", async () => {
    await addCss(`.card { background: none; } #pic { width: 200px; height: 200px; }`);
    await putInside('<div style="overflow: hidden; width: 100px; height: 100px">');
    const spots: Spot[] = [
      [0.25, 0.25],
      [0.75, 0.25],
      [0.25, 0.75],
    ];
    const grey: Rgb = [128, 128, 128];
    const before = await sampleSpots(page, "#pic", spots);
    expect(before[0], "the image shows in the box").not.toEqual(grey);
    expect(before.slice(1)).toEqual([grey, grey]);
    await pickWhereSeen();
    expect(await sampleSpots(page, "#pic", spots), "with the player").toEqual(before);
  });

  /** Shots of the page after each of `steps`, which act on it in order. */
  async function shootEach(steps: (() => Promise<unknown>)[]): Promise<string[]> {
    const shots: string[] = [];
    for (const step of steps) {
      await step();
      shots.push(await shoot());
    }
    return shots;
  }
  /** Each of `steps` looks the same with the player up as it did before. */
  async function expectSameSteps(steps: (() => Promise<unknown>)[]): Promise<void> {
    const before = await shootEach(steps);
    for (const [i, shot] of before.slice(1).entries()) {
      expect(shot === before[i], `step ${i + 2} changes something`).toBe(false);
    }
    await steps[0]!();
    await pickWhereSeen();
    for (const [i, step] of steps.entries()) {
      await step();
      await expectSame(before[i]!, `step ${i + 1}`, 1);
    }
  }

  const PANE_CSS = `#pic { display: block; margin: 250px 0 600px; box-shadow: 0 0 0 10px #000; }
    .pane { width: 360px; height: 300px; overflow: auto; border: 5px solid #0a0; }`;
  const scrollPane = (selector: string, top: number) => (): Promise<void> =>
    page.evaluate(
      (sel, y) => {
        (document.querySelector(sel) ??
          document.querySelector("x-pane")!.shadowRoot!.querySelector(sel))!.scrollTop = y;
      },
      selector,
      top,
    );

  test("follows the pane it scrolls in, out of sight and back", async () => {
    await addCss(`${PANE_CSS} .wide { width: 200px; height: 350px; } .open { overflow: visible; }`);
    await putInside('<div class="pane">');
    const setClass = (name: string) => (): Promise<void> =>
      page.$eval(".pane", (pane, cls) => void (pane.className = `pane ${cls}`), name);
    const scrollPage = (top: number) => (): Promise<void> =>
      page.evaluate((y) => window.scrollTo(0, y), top);
    await expectSameSteps([
      async () => {
        await scrollPage(0)();
        await scrollPane(".pane", 100)();
      },
      scrollPane(".pane", 350),
      scrollPane(".pane", 700), // nothing of it left
      scrollPane(".pane", 220),
      scrollPage(40),
      setClass("wide"),
      setClass("open"),
      setClass(""),
    ]);
  });

  // The bar isn't cut off with the image. It is kept on the screen instead.
  test("can still be worked and closed with the image out of sight", async () => {
    await useGif("/cat.gif");
    await addCss(PANE_CSS);
    await putInside('<div class="pane">');
    await scrollPane(".pane", 250)();
    await pickWhereSeen();
    for (const [label, frame] of [
      ["Next frame", 1],
      ["Previous frame", 0],
    ] as const) {
      await scrollPane(".pane", 700)();
      await settled();
      expect(await pressControl(page, label)).toBe(true);
      await scrollPane(".pane", 250)();
      await settled();
      expectFrame(await sampleImage(page, "#pic"), frame, `after ${label}`);
    }
    await scrollPane(".pane", 700)();
    await settled();
    expect(await pressControl(page, "Close")).toBe(true);
    expect(await waitRestored(page, "#pic")).toBe(true);
  });

  test("follows a pane that scrolls inside a component", async () => {
    await addCss("#pic { margin: 250px 0 600px; }");
    await putInside("<x-pane>");
    await page.evaluate(() => {
      document.querySelector("x-pane")!.attachShadow({
        mode: "open",
      }).innerHTML = `<div class="pane" style="width: 300px; height: 300px; overflow: auto"><slot></slot></div>`;
    });
    await expectSameSteps([scrollPane(".pane", 100), scrollPane(".pane", 350)]);
  });

  // Drawn inside the dialog, which cuts it at its own edge, or on top of it, in one
  // with a 3D transform, where nothing does.
  test.for([
    { where: "a dialog", css: "" },
    { where: "a dialog the player is on top of", css: "transform: translateZ(1px);" },
  ])("follows the pane it scrolls in within $where", async ({ css }) => {
    await addCss(`${PANE_CSS} #box { margin: 20px; padding: 10px; height: 250px; overflow: auto;
      ${css} } #box::backdrop { background: none; }`);
    await page.evaluate(() => {
      const box = document.querySelector<HTMLDialogElement>("#box")!;
      box.innerHTML = '<div class="pane"></div>';
      box.firstElementChild!.append(document.querySelector("#pic")!);
      box.showModal();
      (document.activeElement as HTMLElement).blur();
    });
    await expectSameSteps([
      async () => {
        await scrollPane("#box", 0)();
        await scrollPane(".pane", 100)();
      },
      scrollPane(".pane", 350),
      scrollPane("#box", 40),
      scrollPane(".pane", 700),
    ]);
  });

  test("slides with its carousel, and out of it", async () => {
    await addCss(`.view { width: 340px; overflow: hidden; }
      .track { display: flex; width: 1020px; } .track > * { flex: none; margin: 10px; }
      .next { transform: translateX(-340px); } .slowly { transition: transform 1000s linear; }`);
    await putInside('<div class="view"><div class="track">');
    await page.$eval(".track", (track) => {
      const other = document.createElement("div");
      other.style.cssText = "width: 320px; height: 240px; background: #0a0";
      track.append(other);
    });
    const slide =
      (name: string, style = "") =>
      (): Promise<void> =>
        page.$eval(
          ".track",
          (track, cls, css) => {
            track.className = `track ${cls}`;
            (track as HTMLElement).style.cssText = css;
          },
          name,
          style,
        );
    const [start, half, next] = await shootEach([
      slide(""),
      slide("", "transform: translateX(-170px)"),
      slide("next"),
    ]);
    await slide("")();
    await pickWhereSeen();
    await slide("next")();
    await expectSame(next!, "at once");
    await slide("")();
    await expectSame(start!, "back");
    // Slowed down so far that it stands still, and then put halfway: there is no event
    // for that, as there is none for any other moment of a transition.
    await slide("next slowly")();
    await settled();
    await page.$eval(".track", (track) => {
      track.getAnimations()[0]!.currentTime = 500_000;
    });
    await expectSame(half!, "halfway");
    await page.$eval(".track", (track) => track.getAnimations()[0]!.finish());
    await expectSame(next!, "at the end");
  });

  // The card has no background here, as the page's own colour has to show through
  // the faded image and nothing else.
  test.for([
    { what: "a faded container", around: '<div style="opacity: 0.2">' },
    {
      what: "nested faded containers, and a fade of its own",
      around: '<div style="opacity: 0.8"><p><span style="opacity: 0.5">',
      css: "opacity: 0.7;",
    },
    {
      what: "a container faded out altogether",
      around: '<div style="opacity: 0">',
    },
    { what: "a faded page", around: "<div>", css: "} html { opacity: 0.4;" },
    {
      what: "a fade on an element with no box",
      around: '<div style="opacity: 0.6"><div style="display: contents; opacity: 0.3">',
    },
    {
      what: "a blend mode in a faded container",
      around: '<div style="opacity: 0.5">',
      css: "mix-blend-mode: multiply;",
    },
  ])("looks the same in $what", async ({ around, css = "" }) => {
    await addCss(`.card { background: none; } #pic { ${css} }`);
    await putInside(around);
    const before = await shoot();
    await pickAlone();
    await expectSame(before, "with the player");
  });

  test("follows a fade of its container, at once or in a transition", async () => {
    await addCss(`.card { background: none; } .faded { opacity: 0.2; }
      .slowly { transition: opacity 0.2s; }`);
    const change = (name: string, style = ""): Promise<void> =>
      page.evaluate(
        async (cls, css) => {
          const card = document.querySelector<HTMLElement>(".card")!;
          card.className = `card ${cls}`;
          card.style.cssText = css;
          await Promise.all(card.getAnimations().map((animation) => animation.finished));
        },
        name,
        style,
      );
    const shown = await shoot();
    await change("faded");
    const faded = await shoot();
    await change("", "opacity: 0");
    const gone = await shoot();
    await change("");
    await pickAlone();
    await change("faded");
    await expectSame(faded, "faded by a class");
    await change("", "opacity: 0");
    await expectSame(gone, "faded out by its inline style");
    await change("slowly");
    await expectSame(shown, "after fading in, in a transition");
    await change("slowly faded");
    await expectSame(faded, "after fading, in a transition");
  });

  // What fades the player anyway depends on where it is: on the page, drawn inside
  // the dialog, or, in one with a 3D transform, in the top layer by itself. This
  // transform is 3D in name only, so the image looks as it would without.
  test.for([
    { where: "drawn in the dialog", css: "" },
    {
      where: "on top of the dialog",
      css: "#box { transform: translateZ(1px); }",
    },
  ])("is faded once on the page and $where", async ({ css }) => {
    await addCss(`html { opacity: 0.7; } body { opacity: 0.5; background: #fff; }
      .card { background: none; }
      #box { margin: 0; border: 0; padding: 20px; outline: 0; background: none;
        opacity: 0.5; }
      #box::backdrop { background: none; } #box div { opacity: 0.9; } ${css}`);
    await page.evaluate(() => {
      const inner = document.createElement("div");
      inner.append(document.querySelector("#pic")!);
      document.querySelector("#box")!.append(inner);
    });
    const open = (how: "show" | "showModal"): Promise<void> =>
      page.evaluate((method) => {
        const box = document.querySelector<HTMLDialogElement>("#box")!;
        box.close();
        box[method]();
      }, how);
    await open("show");
    const onPage = await shoot();
    await open("showModal");
    const modal = await shoot();
    await open("show");
    await pickAlone();
    await expectSame(onPage, "on the page");
    await open("showModal");
    await expectSame(modal, "in the modal dialog");
    await open("show");
    await expectSame(onPage, "back on the page");
  });

  test("is faded by nothing around it when it goes fullscreen itself", async () => {
    await addCss(`.card { opacity: 0.3; background: none; } #pic { opacity: 0.5; }
      #pic::backdrop { background: none; }`);
    const fullscreen = (): Promise<void> =>
      page.evaluate(() => document.querySelector("#pic")!.requestFullscreen());
    const faded = await shoot();
    await fullscreen();
    const before = await shoot();
    await page.evaluate(() => document.exitFullscreen());
    await pickAlone();
    await expectSame(faded, "on the page");
    await fullscreen();
    await expectSame(before, "in fullscreen");
    await page.evaluate(() => document.exitFullscreen());
    await expectSame(faded, "back on the page");
  });

  test.for([
    { what: "black", css: "" },
    { what: "as the page has it", css: "#pic::backdrop { background: #0a0; opacity: 0.5; }" },
  ])("keeps the backdrop $what when it goes fullscreen itself", async ({ css }) => {
    await addCss(`${css} #pic { border: 10px solid #0f0; }`);
    const fullscreen = (): Promise<void> =>
      page.evaluate(() => document.querySelector("#pic")!.requestFullscreen());
    const styles = (): Promise<number> => page.$$eval("style", (els) => els.length);
    const onPage = await shoot();
    await fullscreen();
    const before = await shoot();
    await page.evaluate(() => document.exitFullscreen());
    await pickAlone();
    const styled = await styles();
    await fullscreen();
    await expectSame(before, "in fullscreen");
    await page.evaluate(() => document.exitFullscreen());
    await expectSame(onPage, "back on the page");
    expect(await styles(), "nothing is left in the page").toBe(styled);
  });

  test("follows a class that turns and scales it, at once or in a transition", async () => {
    await addCss(`.turned { rotate: 30deg; scale: 0.6 -0.8; }
      .slowly { transition: rotate 0.2s, scale 0.2s; }`);
    const setClass = (selector: string, name: string): Promise<void> =>
      page.evaluate(
        async (sel, cls) => {
          const el = document.querySelector(sel)!;
          el.setAttribute("class", cls);
          await Promise.all(el.getAnimations().map((animation) => animation.finished));
        },
        selector,
        name,
      );
    const upright = await shoot();
    await setClass("#pic", "turned");
    const turned = await shoot();
    await setClass("#pic", "");
    await pickAlone();
    await setClass("#pic", "turned");
    await expectSame(turned, "turned at once", 1);
    await setClass("#pic", "slowly");
    await expectSame(upright, "after turning back in a transition");
    await setClass("#pic", "slowly turned");
    await expectSame(turned, "after turning in a transition", 1);
  });

  // A mask that can't be found hides everything.
  test("shows under a mask the player can't refer to", async () => {
    await useGif("/cat.gif");
    await addCss("#pic { mask: url(#half); }");
    await pick(worker, page, pageUrl, "#pic");
    expectFrame(await sampleImage(page, "#pic"), 0, "unmasked");
  });

  test("follows its padding as a percentage, and at a breakpoint", async () => {
    await addCss(`.card { width: 60vw; } #pic { width: 50%; padding: 5%; background: #fff; }
      @media (max-width: 700px) { #pic { padding: 2%; border: 9px solid #0f0; } }`);
    const before: [width: number, shot: string][] = [];
    for (const width of [900, 650, 1000]) {
      await page.setViewport({ width, height: 1050 });
      before.push([width, await shoot()]);
    }
    await pickAlone();
    for (const [width, shot] of before) {
      await page.setViewport({ width, height: 1050 });
      await settled();
      await expectSame(shot, `at ${width}px wide`);
    }
  });

  test("follows a filter that hovering its card turns off", async () => {
    await useGif("/steady.gif");
    await addCss(".card #pic { filter: grayscale(1); } .card:hover #pic { filter: none; }");
    await pickAlone();
    const isColour = ([r, , b]: Rgb): boolean => Math.abs(r - b) > 100;
    await page.mouse.move(590, 490);
    await settled();
    expect(isColour((await sampleImage(page, "#pic")).left), "hovered").toBe(true);
    await page.mouse.move(690, 600);
    await settled();
    expect(isColour((await sampleImage(page, "#pic")).left), "not hovered").toBe(false);
  });

  // The image runs on past the edge of a pane in the dialog, so the player is cut
  // short there, to give the dialog no more to scroll. Its shadow and outline show
  // on the sides where it isn't.
  test("keeps its shadow in a dialog it is cut short in", async () => {
    await addCss(`#box { margin: 0; padding: 60px; }
      .pane { height: 200px; overflow: clip; overflow-clip-margin: 40px; }
      #pic { height: 500px; outline: 5px solid #f0f; box-shadow: 0 0 0 20px #000; }`);
    await page.evaluate(() => {
      const box = document.querySelector<HTMLDialogElement>("#box")!;
      const pane = document.createElement("div");
      pane.className = "pane";
      pane.append(document.querySelector("#pic")!);
      box.append(pane);
      box.showModal();
    });
    const look = async () => {
      await settled();
      return {
        extent: await page.$eval("#box", (box) => [box.scrollWidth, box.scrollHeight]),
        colours: await sampleSpots(page, "#pic", [
          [-12 / 320, 0.2],
          [-2 / 320, 0.2],
          [0.5, -12 / 500],
          [0.5, -2 / 500],
          [332 / 320, 0.2],
        ]),
      };
    };
    const before = await look();
    const black: Rgb = [0, 0, 0];
    const pink: Rgb = [255, 0, 255];
    expect(before.colours).toEqual([black, pink, black, pink, black]);
    // By hand, as the middle of the image is out of sight.
    await armPick(worker, pageUrl);
    await page.mouse.click(100, 100);
    await expect.poll(() => visibility(page, "#pic"), { timeout: READY_MS }).toBe("hidden");
    expect(await look()).toEqual(before);
  });

  test("keeps its border and padding when it goes fullscreen itself", async () => {
    await addCss(`#pic { padding: 20px; border: 10px solid #0f0; background: #fff; }`);
    const fullscreen = (): Promise<void> =>
      page.evaluate(() => document.querySelector("#pic")!.requestFullscreen());
    await fullscreen();
    const before = await shoot();
    await page.evaluate(() => document.exitFullscreen());
    await pick(worker, page, pageUrl, "#pic");
    await fullscreen();
    await settled();
    await expectSame(before, "in fullscreen");
  });
});
