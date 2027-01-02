<div align="center">

<img src="public/icons/icon.svg" width="88" height="88" alt="Jiffy logo" />

# Jiffy

**Pause, scrub, and frame-step any animated image — like a video player for GIFs.**

Jiffy adds a little video
player to any animated **GIF, WebP, APNG, or AVIF** on the web.

Works in **Firefox** (142+) and **Chrome** (148+). Animated AVIF is decoded
with the browser's WebCodecs image decoder, and in Firefox needs version 149: the
decoder in those before it only finds the first frame. Where it can't be played,
Jiffy says so rather than failing quietly. AVIF plays forwards smoothly, but reverse playback and stepping or scrubbing
backwards can be slow; see [Known limitations](#known-limitations).

</div>

## Install

- **Firefox**: https://addons.mozilla.org/en-US/firefox/addon/jiffy/
- **Chrome**: https://chromewebstore.google.com/detail/jiffy/ocieajkdbhicpdanpjomgkmcabhghdbg

Prefer to build it yourself? See [Building from source](#building-from-source).

## Demo

<div align="center">

<video src="https://github.com/user-attachments/assets/61902889-da8f-418c-a083-5dd1d66df0e9" width="720" controls muted playsinline></video>

</div>

> ▶️ If the video above doesn't play, [watch the copy in this repository](assets/demo.mp4).

## Usage

1. **Click the Jiffy button** in your browser toolbar. Your cursor turns into a
   crosshair.
2. **Click the animated image** you want to control. The one under your cursor
   is outlined as you move, so you can see which image you'll get before you
   commit — handy in a gallery, or where a link or caption sits over the image.
   A small player bar appears attached to it.
3. **Play with it** — pause, step through frames, scrub, change speed, and more
   (see the controls below).
4. **Click the ✕** (or click the image again) when you're done.

> 💡 **On a standalone image page** — like when you open a `.gif` link directly —
> just click the toolbar button and the controls appear instantly. No need to pick.
> A still PNG, WebP or AVIF opened this way has nothing to play, so the click
> reports "Not an animated image" instead.

> 🔒 **Images in embedded frames** — a GIF inside an embed from another site (an
> ad slot, a comment widget, an embedded post) is out of reach until you tick
> **Allow on all sites** in the popup. See [Permissions](#permissions).

> ⚠️ **Very large animations** — if decoding an image would need more memory than
> the machine can spare, Jiffy declines it and tells you the size it would have
> taken, rather than risking the tab.

### Controls

| Control            | What it does                               |
| ------------------ | ------------------------------------------ |
| ▶ / ⏸ Play / Pause | Start or stop playback                     |
| ◀ / ▶ Step         | Jump one frame back or forward (pauses)    |
| Scrubber           | Click or drag to seek to any frame         |
| Readout            | Frame and time; hover to see the format    |
| Loop               | Repeat forever, or play through once       |
| Speed              | Slow down or speed up playback             |
| Direction          | Forward, reverse, or ping-pong (bounce)    |
| Copy frame         | Put the frame on screen on the clipboard   |
| Save frame…        | Download the frame on screen as a PNG      |
| Grip handle        | Drag to move the player bar out of the way |
| Double-click grip  | Snap the bar back to its default spot      |
| ✕ Close            | Remove the controls                        |

> 🔁 **How many times it plays** — an animation that asks to be played a set
> number of times is played that many times and then parks on its last frame,
> the way the browser plays it. **Loop** in the ⚙ menu overrides that: on repeats
> forever, off plays through once, and ▶ replays from the start either way.

> 💾 **Getting a frame out** — speed, direction, loop and the two frame-export
> actions live behind the ⚙ button, which keeps the bar small enough to sit on
> top of the image. Step to the moment you want, then **Copy frame** to paste it
> straight into an editor or chat, or **Save frame…** to write a PNG named after
> the image and the frame number (`cat-f012.png`).

### Keyboard shortcuts

Click the player bar (or Tab to it) to focus it, then:

| Key       | Action                        |
| --------- | ----------------------------- |
| `Space`   | Play / Pause                  |
| `←` / `→` | Step one frame back / forward |
| `,` / `.` | Step one frame back / forward |
| `Home`    | Jump to the first frame       |
| `End`     | Jump to the last frame        |
| `[` / `]` | Slower / faster               |
| `L`       | Loop on / off                 |
| `?`       | Show / hide this list         |

With the focus on one of the bar's buttons, which clicking it also does, `Space`
presses that button instead.

Shortcuts only affect the player bar you've focused — they won't disturb other
GIFs on the page or get in the way when you're typing in a text box. Keys held
with Ctrl, Cmd or Alt are left to the browser, so shortcuts like Alt+← (back)
still work while the bar has focus. The same list is on the bar itself: press
`?`, or pick **Keyboard shortcuts** from the ⚙ menu.

## Known limitations

- **Animated AVIF backwards is slow.** Most frames of an animated AVIF store
  only what changed since the frames before them, so the browser can decode
  one only by starting from the last full frame and working forwards. Playing
  forwards is cheap, but going back a frame can mean decoding many again:
  reverse playback, the backward half of ping-pong, stepping back (`←`) and
  scrubbing backwards can stutter or crawl, worst on long clips. Jiffy keeps
  the last few frames shown, so a short step back and forth stays quick.
- **Images turned in 3D get an upright player.** When a page rotates, skews or
  scales an image in 2D, the player is turned and sized to match it. A 3D
  transform or a perspective can't be matched that way, so the player covers
  the rectangle the image takes up on screen instead, upright, and won't line
  up with the tilted image. The same goes for an image turned to follow a CSS
  motion path (`offset-path`).
- **SVG effects defined in the page aren't applied.** The player takes on the
  image's own border, padding, shadow, filter, mask and so on, but not a filter,
  mask or clip path that refers to an SVG element in the page (`url(#…)`), which
  the browser can't find from inside the player. The image plays without it.
- **Backgrounds show through in faded containers.** The player is as faded as
  the image was. But it lies over the page rather than inside the container, so
  when a half-transparent container has a background of its own, some of that
  shows through the picture.
- **The player covers what overlaps the image.** The player lies on top of the
  whole page, so a sticky header, an open menu or a cookie banner that would
  cover the image is covered by it instead, also as the page scrolls. Close the
  player, or scroll the image clear of it, to reach what is underneath. Images
  in a dialog are no exception: there the player covers the rest of the dialog.
- **Some clip paths around an image aren't followed.** The player is cut off where
  the page cuts off the image, such as at the edge of a scrolling pane, a
  carousel or a round card. It isn't where that is done to an element around the
  image with a mask, or with a `clip-path` that is a `path()` or `shape()` or
  refers to an SVG element.
- **No controls while an image itself is fullscreen.** When a page makes just the
  image fullscreen, rather than something around it, browsers leave no place for
  the player bar. The animation stays as it was, and the bar is back when you
  leave fullscreen.
- **Strict pages decode on the main thread.** Jiffy normally decodes an image
  in a background worker. In Chrome, a page whose Content Security Policy
  doesn't allow `blob:` workers stops that worker from starting, so Jiffy
  decodes on the page itself instead. The player works and looks the same once
  it's up, but a large animation can make the page stutter or freeze for a
  moment while it loads.
- **Images inside closed shadow roots can't be picked.** Some sites build parts
  of the page as components whose insides are hidden from the rest of the page.
  Jiffy looks inside the open kind, but not the closed kind, so clicking an
  image inside a closed one doesn't pick it.
- **Videos and background images can't be picked.** Many "GIFs" on the web are
  really silent, looping videos, and some are pictures shown as a CSS background.
  Jiffy plays neither. Click one and it tells you so, unless it looks like an
  ordinary video or like part of the page's decoration: then the click just ends
  the pick, as it does on an empty part of the page.
- **A still image opened on its own has nothing to play.** Open a static PNG,
  WebP or AVIF directly and click the toolbar button, and Jiffy reports "Not an
  animated image" instead of entering pick mode.

## Permissions

Jiffy installs with **no access to any site** — none of the "read and change all
your data on all websites" that browsers warn about. Clicking the toolbar button
is what lets it into the page you're on, and the picker is injected only then;
navigate away and that access lapses.

Copying a frame to the clipboard uses the `clipboardWrite` permission. It grants
no access to any page and browsers don't prompt for it; saving a frame needs
nothing at all.

Two things need more reach than a single page, so the popup carries an optional
**Allow on all sites** checkbox. It's off by default, and you can turn it back
off there or in your browser's extension settings at any time:

- **Images inside an embedded frame from another site** — Jiffy can't offer them
  for picking without it.
- **Images a site won't hand over** — some servers refuse to let another page
  read their images. Jiffy then can't get the bytes to decode and says
  "Couldn't load this image"; with all-sites access it fetches them itself.

Even with that access, Jiffy won't use it to reach somewhere the page itself
couldn't: an image on `localhost`, a private address (`10.x`, `192.168.x`, …) or
an intranet name (`nas.local`, `router.lan`, …) is fetched on a page's behalf
only when that page is on such a host too, or is a local file.

## Privacy

Jiffy does its work entirely on your own device. It doesn't collect data, send
anything to a server, or track you. The Firefox build states that in its
manifest, through the `data_collection_permissions` declaration AMO expects —
which is also what sets the Firefox 142 floor, since earlier releases don't
accept that key.

Sites can't tell that you have it until you use it on them. From then on, a page
that looks can notice that the image you picked is hidden, and that the player
was added. The two bundles Jiffy loads once you pick an image have to be
reachable from the page, and in Chrome anything served from an extension
normally sits at a fixed address that any site could ask for — so it hands these
out from a random per-session address instead (`use_dynamic_url`). Firefox
already gives every profile its own address. Neither build offers them to
anything but a page Jiffy can be used on — `http`, `https`, or a local `file:`
page you've allowed it on.

## Building from source

<details>
<summary>For developers — click to expand</summary>

### Prerequisites

- **Node.js** 26 — what CI, the devcontainer and `.nvmrc` all use, and the
  floor `package.json`'s `engines` declares
- **npm** (included with Node)
- **zip**, the command-line tool, for `npm run pack` only. Not every system or
  container image has it; on Debian or Ubuntu it is `apt install zip`

### Setup

```sh
npm install
```

### Build

```sh
npm run build           # both browsers
npm run build:firefox   # → dist-firefox/
npm run build:chrome    # → dist-chrome/
```

A one-off build writes no source maps — they were three quarters of the store
archive. Watch mode inlines them, and `JIFFY_SOURCEMAP=1 npm run build` writes
external ones when a production bundle needs debugging.

### Watch mode (rebuilds on change)

```sh
npm run dev:firefox
npm run dev:chrome
```

### Quality checks

```sh
npm run typecheck       # TypeScript (no emit), sources and tests
npm run test            # Unit tests
npm run test:watch      # Unit tests, re-run on change
npm run test:smoke      # Real-browser test (needs dist-chrome/)
npm audit --omit=dev    # Known vulnerabilities in what ships
npm run lint            # web-ext lint on dist-firefox/
npm run lint:js         # oxlint, including type-aware rules
npm run format          # oxfmt (write)
npm run format:check    # oxfmt (check only)
```

`lint:js` runs the `correctness`, `suspicious` and `perf` categories, plus a
handful of hand-picked bug-catchers (`no-misused-promises`, `only-throw-error`,
`switch-exhaustiveness-check`, `rules-of-hooks`, …). `pedantic`, `style` and
`restriction` are deliberately left off: they are style opinions rather than
error-prevention, and they fight this codebase's conventions. Every rule turned
back off in `.oxlintrc.json` carries the reason next to it.

`lint:js` runs oxlint's type-aware rules too (`no-floating-promises`,
`await-thenable`, `unbound-method`, …), which need a type checker rather than
just the AST. Those are handed to `oxlint-tsgolint`, a devDependency that wraps
the TypeScript compiler's Go port — the same engine `typecheck` uses — so the
lint is a hard failure if that package is missing rather than quietly skipping
them. It reads the nearest `tsconfig.json`, which reaches the test files through
the project reference in it.

The unit tests run under [Vitest](https://vitest.dev/), configured in
`vitest.config.ts`, which loads the `.css` and image-fixture imports the way the
esbuild app build does. Each file runs in its own isolated module graph, and a
failed case doesn't stop the rest of the file. A passing run is quiet: a test's
console output is shown only when it fails. Set `JIFFY_TEST_VERBOSE=1` to see it
for every test, along with the `console.debug` the tests deliberately provoke.
To narrow a run, pass a piece of a file's path, a name pattern (`-t`), or both:
`npm test -- Scrubber -t "resumes playback"`.

`test:smoke` is the one test that isn't headless. It loads `dist-chrome/` into
the oldest Chrome `minimum_chrome_version` claims to support — downloaded from
Chrome for Testing on first run — picks an animated GIF on a fixture page, and
reads the frame back off a screenshot. That is the only coverage for the parts
that exist only in the extension runtime: the `browser.*` namespace, the decode
worker's `blob:` fallback, the background fetch port, and where the overlay
actually lands on a transformed page. Set `JIFFY_SMOKE_CHANNEL=stable` to run it
in the current stable Chrome instead, as a weekly workflow does
(`.github/workflows/smoke-stable.yml`, which can also be started by hand), to
notice a change in Chrome that breaks Jiffy. Chrome for Testing has no
linux-arm64 build as old as the minimum version, so on that platform use the
stable channel or a local browser:
`JIFFY_SMOKE_CHROME=/usr/bin/chromium npm run test:smoke`. Add
`JIFFY_SMOKE_HEADFUL=1` to watch it run. It is a Vitest test too, in
`smoke/smoke.test.ts`, with its own `vitest.smoke.config.ts` so that `npm test`
never needs a browser. Its tests run in order as the steps of one session, each
on the page the one before left behind, so `-t` can't pick out a single step.

### Load your local build

**Firefox** — `about:debugging#/runtime/this-firefox` → **Load Temporary Add-on…**
→ pick `dist-firefox/manifest.json`. Re-run the build and click **Reload** to pick
up changes. (Or run `web-ext run -s dist-firefox/` on your host machine for
auto-reload.)

**Chrome** — `chrome://extensions/` → enable **Developer mode** → **Load unpacked**
→ select `dist-chrome/`. Click the refresh icon on the card after each rebuild.

### Packaging

```sh
npm run pack            # → jiffy-firefox.zip and jiffy-chrome.zip
```

`pack` deletes any existing archives first, so the zips only ever hold what the
current build produced.

### Devcontainer

The repo includes a VS Code devcontainer (`.devcontainer/`) — the official
`devcontainers/base:trixie` image plus the Node 26 feature, with dependencies
installed on create. Open the repo in VS Code and choose **Reopen in Container**.
Note: `web-ext run` launches a browser and must run on your host machine, not
inside the container.

</details>

## License

[MIT](LICENSE)
</content>
