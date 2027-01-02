# Changelog

All notable changes to this project are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and the project aims to follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Releases are cut on an up-to-date `master` with `scripts/release.sh <version>`,
which rolls the `[Unreleased]` section below into a dated one, bumps the version
in `package.json` and `package-lock.json` and pushes a `release/<version>` tag.
The tag stamps `<version>` into the built manifests and publishes a GitHub
Release carrying that section as its notes, with the packaged Firefox and Chrome
`.zip`s attached — so what is written here is what people read on the release.

## [Unreleased]

## [0.5.0] — 2027-01-02

### Added

- `,` and `.` step a frame back and forward, as `←` and `→` do, following the
  video-player convention.
- `[` and `]` slow playback down and speed it up, a step at a time through the
  rates the ⚙ menu's Speed offers, and `L` turns Loop on or off. The bar shows
  the new setting for a moment above its left end, and announces it to screen
  readers.
- `?` on the player bar, or **Keyboard shortcuts** in the ⚙ menu, shows a
  panel listing the shortcuts; `Esc` or `?` closes it. The bar's buttons and
  menu rows also name their keys to screen readers.
- Hovering the player bar's frame and time readout shows which format is
  playing, with its frame count and length, such as `GIF · 48 frames · 4.2s`.
  Screen readers read the same text with the readout.
- Picking something that only looks like an animated image says why nothing
  happens: "This is a video, not an animated image" for a silent video that loops
  or plays by itself, and "Background images aren't supported" for a picture that
  is the background of something else. The click still does what it does on the
  page, and one on an empty part of the page still cancels without a message.

### Changed

- On a touchscreen phone or tablet, such as Firefox for Android, the player
  bar's buttons, drag grip, scrubber and ⚙ menu rows are at least 44px tall
  and wide, so a fingertip can hit them. The icons stay the same size. On a
  narrow screen held upright the bar takes two rows, the scrubber and readout
  above the buttons, so it fits on a 360px-wide phone instead of running off
  the right edge; the ⚙ menu opens above the whole bar. Two quick taps on a
  button no longer zoom the page, a finger that drifts while scrubbing no
  longer scrolls it, and a tapped button no longer stays highlighted. With a
  mouse the bar is unchanged.
- On a touchscreen, the toolbar popup's **Choose an image** button and its
  **Allow on all sites** checkbox row are 44px tall too.
- The player bar's shortcuts no longer act on keys held with Ctrl, Cmd or Alt,
  so browser shortcuts such as Alt+← (back) work while the bar has focus.
- A player scrolled out of view stops drawing frames until it comes back, which
  saves CPU and battery on long pages with several players. Playback carries on
  in the meantime, so it is at the right point when it reappears.
- Playing an animation forwards draws each frame straight onto the player,
  instead of first copying the whole frame into a new image and drawing that.
  That is half the copying per frame, and no allocation, which matters most for
  large animations. Except for AVIF, it holds when playback skips frames too,
  at a high speed or to keep up with the clock.
- Playing a GIF, WebP or APNG backwards, in reverse or the backward half of
  ping-pong, takes about a quarter of the work. Each frame used to be rebuilt
  from the nearest stored one, drawing most of the same frames again every time;
  the frames drawn on the way are now kept until their turn comes. Large
  animations play more smoothly in reverse, and use no more memory.
- In Chrome, an animation whose frames never revert to the one before is
  composited with the browser's normal, hardware-accelerated canvas rather than
  a software one, which makes each frame cheaper to draw.
- A frame that reverts to the one before it now keeps a copy of only the area
  it draws over, not of the whole image, so these animations take less memory
  and less work to play.
- Long or large GIFs that used to be refused as too large to play now open, and
  every GIF takes less memory while it loads. Each frame is now decoded on its
  own, straight into the compact form the player keeps, instead of the whole
  file first being expanded into a temporary copy several times bigger.
- Long, high-resolution GIFs that are small files, such as a screen recording of
  a minute or two, open instead of being refused as too large to play. When a
  GIF's decoded frames wouldn't fit in memory, they are now kept compressed and
  decoded as they are shown, if that fits. These take longer to seek in, and to
  play backwards, than other GIFs, which play as before.
- GIF frames are turned into pixels faster, both while an animation loads and
  each time a frame is redrawn during playback. Each pixel's colour is now
  looked up and written in one step instead of four, and a frame the same size
  as the one before reuses its buffer instead of allocating a new one.
- The check that refuses an image too large to play safely now counts all the
  memory the player needs, not only the frames it keeps. A few recently shown
  frames, the canvases it draws with, and the copies kept for frames that
  revert to the one before were left out, so an animation with a very large
  canvas but few frames could be let through and then exhaust the tab's memory
  instead of being refused with a message. Those copies are also handed over
  from the background decoder instead of being duplicated on the way.

### Fixed

- In Firefox, large GIFs play at their proper speed and no longer bring the page
  to a halt. Drawing one frame of a megapixel GIF took about half a second there,
  all of it on the page's own thread.
- In Firefox, the first image picked on a page is decoded in the background, like
  the ones after it, so a large one no longer freezes the page while it loads.
- In Firefox, an animated WebP with a colour profile, such as one in Display P3,
  keeps its colours while it plays. They used to turn duller. Chrome ignores the
  profile of an animated WebP, so there the player goes on doing the same.
- **Speed** in the ⚙ menu shows the speeds to choose from. In Chrome, choosing
  it closed the whole menu instead, so the speed could not be changed there.
- `Shift`+`Tab` out of the ⚙ menu closes it, as `Tab` does. It used to stay open
  behind the focus.
- A cross-origin image on a slow connection or from a slow server loads however
  long it takes, as long as data keeps coming. The download used to be cut off
  after two minutes, and the browser could end it sooner, after 30 seconds of
  quiet, by shutting down the extension's background script. It is now given up
  on only when nothing arrives for a minute.
- An animation whose frames take longer to make than they are shown for, such as
  a very large APNG or WebP with short delays or an AVIF in reverse, keeps
  moving. The picture used to stutter or stand still while the readout ran on,
  and after a pause it could take seconds to reach the right frame. It now shows
  as many frames as it can make, in time with the clock, and settles soon after
  a pause. Dragging the scrubber keeps up in the same way.
- An image keeps its look while it plays. Its border and padding used to
  disappear, with the picture stretched over them, and so did its shadow,
  outline, filter, mask, blend mode and background image; pixel art shown with
  `image-rendering: pixelated` turned blurry. Changes to any of these while the
  player is up, such as a filter that goes away when the pointer is over the
  image's card, are followed too. A mask or filter that refers to an SVG element
  in the page (`url(#…)`) is still left out.
- An image that is partly cut off by what it is in, such as a carousel, a
  scrolling pane or a round card, is cut off the same way while it plays. The
  player used to spill out over whatever was beside it, and stayed in full view
  when the image was scrolled out of its pane.
- The player slides along with a carousel that moves in a transition, instead of
  waiting where it was and jumping to the end. It also follows a pane that
  scrolls inside a web component.
- An image in a faded container, such as a dimmed card or a slide that fades in
  and out, plays as faded as the image was, and follows the fade. It used to play
  at full strength, even over a container the page had hidden with `opacity: 0`.
- An image turned or scaled with the CSS `rotate` and `scale` properties, as
  Tailwind CSS 4 does, plays at that angle and size. Only `transform` was looked
  at, so a turned image got an upright player over the whole rectangle around it.
- An image in a link or other inline element that has a transform or perspective
  gets a player that fits it. Browsers ignore those on inline elements, but the
  player was turned and sized as if they applied. An image with a blend mode in
  such a link keeps blending with the page, too.
- A transparent animation shows whatever is behind it on the page, as the image
  does, instead of a box in the nearest background colour.
- An image in a modal dialog, a popover or a fullscreen element, such as a
  lightbox, can be played. The browser draws those above everything else on the
  page, so the player, the pick outline and Jiffy's messages were hidden behind
  them: the image just vanished. They now go inside the dialog and follow the
  image when it closes, reopens or goes fullscreen. Clicks and keys on the player
  bar don't reach the dialog, so a lightbox that closes on any click stays open.
  While an image is fullscreen all by itself, it plays without the bar, which
  is back when it leaves fullscreen.
- An image that the page changes while Jiffy is loading it, as carousels and
  lazy-loaders do, plays the new picture. The old picture's animation used to
  be put over the new one and stay there. An image removed from the page during
  a load has the load cancelled and its "Loading…" message cleared.
- `Space` presses the button that has the focus in the player bar, as it does
  everywhere else: it steps on **Next frame**, opens the ⚙ menu and closes the
  player on ✕. It used to play or pause whichever button was focused. It still
  plays and pauses with the focus on the bar itself or the scrubber.
- Screen readers announce the play button as just "Pause" while the animation
  plays. They used to say "Pause, pressed", which sounds as if it were paused.
- The **Back** row in the ⚙ menu's lists of choices is a menu item to screen
  readers, like the rows around it. Some could skip it or count the rows wrong.
- Screen readers are given messages such as "Frame copied" and "Frame saved" a
  moment after the message appears. They could miss one that was there from the
  start, and those two are only ever shown once.
- Holding `Space` down on the player bar plays or pauses once, instead of
  switching back and forth until the key is let go.
- The ⚙ menu opens downwards when the player bar is too near the top of the
  screen for it to open upwards, instead of putting its first rows off the top
  where they can't be tapped or clicked. Either way it stays within the screen,
  and scrolls if it has to.
- Dragging the player bar past the right edge of a phone screen no longer
  carries it off the screen for good. The mobile browser widened the page to
  take in the overhanging bar, and the next drag was kept on that wider page.
  The bar is now kept on the visible screen, and its whole drag grip, not just
  a 24px strip of the bar, stays in reach at every edge.
- Clicking an image Jiffy is already playing turns it off again, as the README
  says. Because the original image is hidden under the player, the click used to
  miss it: pick mode ended, the player stayed up, and a link around the image
  was followed.
- Playback follows the image when the page fades, rotates or scales it without
  scrolling, such as a lazy-loader fading the image in after it loads or a
  gallery turning it with a CSS transition. The player used to stay at the
  opacity and angle it started with until the page was scrolled.
- If the player fails partway through starting up, the image comes back as it
  was. It used to stay hidden under a frozen frame with no controls to close
  it, and picking it again stacked a second player on top.
- Coming back to a tab that was in the background resumes playback where it
  left off. An image set to play a few times used to jump ahead and keep
  playing past its count, since the time away counted as a single pass.
- In ping-pong mode, pressing play on the first or last frame bounces off it
  and plays towards the other end. It used to jump to the opposite end and keep
  going the way it was heading before the pause.
- A WebP or APNG that was cut short or is slightly damaged plays the frames it
  still has, as the browser does, and a single frame that won't decode is left
  blank instead of taking the rest with it. Such files used to fail with
  "Couldn't load this image" while the page animated them without trouble.
- The time readout goes from `59.9s` straight to `1:00`. Just under a minute
  it used to show `60.0s` first, and the wider text nudged the buttons beside
  it.
- Letting go of the seek bar with the pointer off it resumes playback. Released
  away from the bar, playback could stay paused.
- A GIF containing an extension block Jiffy doesn't recognise plays all its
  frames. The frames after such a block used to be dropped.
- A GIF that declares a size smaller than its first frame, often 0×0 or 1×1,
  plays at the size the browser shows it. It used to fail with "Couldn't load
  this image", or play cropped and stretched.
- An APNG with a frame that reaches past the picture's edges, which the format
  forbids, plays only the frames before it, as in Chrome. If there is just one,
  it reports "Not an animated image". Such a frame could take far more memory
  than Jiffy allows for an image.
- A WebP with a frame that reaches past the picture's edges, which browsers
  refuse to show, fails with "Couldn't load this image" instead of playing. That
  frame too could take more memory than Jiffy allows.
- Messages, the pick outline and **Save frame…** work on pages without a
  `<body>`, such as frameset pages. There, messages and the outline used to
  stay invisible, and on a page with no `<body>` at all they failed with an
  error.
- Jiffy's messages stay on screen. "Loading…" and its ✕, or the reason an image
  can't be played, were cut off when the click was near the top or the right edge
  of the window. They now go below or beside the click when there is no room
  above it, and a long one wraps in a narrow window.
- `Esc` while choosing an image only cancels the choice. It also closed the
  dialog or lightbox the image was in.
- Choosing **Choose an image** again while already choosing gives you the full
  minute again, in embedded frames too.
- A frame saved from an image with a name in another script, or with accents,
  keeps that name: `猫.gif` is saved as `猫-f001.png`, not `frame-f001.png`, and
  `café.gif` as `café-f001.png`, not `caf-f001.png`.
- Picking an image in a dialog that lies over an image Jiffy is already playing
  plays the one in the dialog. It used to turn off the one behind.
- An image that is fullscreen all by itself keeps its black backdrop while it
  plays. The page used to show in the bars around it.
- In Firefox before 149, picking an animated AVIF says "Animated AVIF isn't
  supported in this browser". It used to say "Not an animated image", as the
  decoder in those versions only finds the first frame.
- In Firefox, a GIF with frames that revert to the one before opens on a page
  that doesn't allow web workers. It used to say "Couldn't load this image".

### Security

- A page can no longer read a frame saved with **Save frame…**. With access to
  all sites turned on, Jiffy can play images from other sites that the page
  isn't allowed to read, and the download link it made for a saved frame was
  visible to the page's scripts, which could fetch the frame through it.
- **Copy frame** and **Save frame…** only answer to a real click, tap or key
  press. A script on the page could press them itself, to overwrite the
  clipboard or start a download.
- The player bar is closed off from the page's scripts, as the player's picture
  already was. They could reach in and work its buttons and menu.
- With access to all sites turned on, a public page can no longer get Jiffy to
  fetch an image from your local network or this computer by writing the
  address in a less obvious form. Addresses with a trailing dot
  (`http://localhost./`, `http://intranet./`) and private IPv4 addresses
  written inside an IPv6 address (`http://[::ffff:10.0.0.1]/`, or the NAT64
  form `64:ff9b::…`) used to get past the check. Benchmarking (`198.18.0.0/15`),
  multicast, reserved and broadcast addresses, and IPv6 multicast, are refused
  as well now. So are names ending in `.internal`, `.home.arpa` or `.lan`, and
  the IPv6 forms 6to4 (when the address inside is private), local-use NAT64
  (`64:ff9b:1::/48`) and site-local (`fec0::/10`).
- A public page can no longer get round that check by putting the image in a
  frame written inline (`<iframe srcdoc="…">`) or otherwise without an address
  of its own. Such a frame used to be trusted like a local file; it is now
  treated as the site that made it, and a sandboxed frame as a public page.
- An image on a public site that redirects to your local network or this
  computer is refused before any of it is read, so Jiffy no longer passes those
  bytes back to the page. The request itself still reaches the private address,
  since the browser follows the redirect before Jiffy can see where it leads,
  and only the address it ends up at is checked, not any in between.
- In Firefox, a page can no longer get at the frames of an image while Jiffy
  plays, saves or copies them. With access to all sites turned on, the image may
  be from another site and not the page's to read, but a page that had replaced
  some of JavaScript's built-in functions was handed its pixels. It could also
  learn the address Firefox gives the extension, which is different for every
  user.

## [0.4.0] — 2026-09-27

### Added

- Copy or save the frame on screen, from the ⚙ menu: **Copy frame** puts a PNG
  on the clipboard, **Save frame…** downloads one named after the image and the
  frame number (`cat-f012.png`). Both come from the same composited pixels the
  overlay is showing, so what you get is exactly the frame you stepped to.
- Nothing is asked for at install: no content script is declared and no host
  permission is required, so there's no "read and change all your data on all
  websites" warning. Clicking the toolbar button grants access to that tab alone
  and injects the picker on the spot. Access to every site is an optional
  checkbox in the popup, off by default, needed only for images inside
  cross-origin frames and images whose server won't let another page read them.
- Images embedded in an iframe can be picked, given all-sites access.
- While picking, the image under the cursor is outlined — with a reminder that
  Esc cancels — so on a dense page the pick is never a guess.
- The playback overlay honours the page's own CSS: an image the page has
  rotated, scaled or skewed — by its own `transform`, or one on a container above
  it (a shadow host included) — plays back at that same angle and size instead of
  upright inside its bounding box, and the image's `border-radius` and
  `clip-path` come across too, so rounded avatars and clipped images keep their
  shape. 3D transforms, which no 2D matrix can stand in for, fall back to
  covering the bounding box.

### Changed

- The image to control is resolved by hit-testing the click point, so images
  covered by a link overlay, a caption gradient or a lightbox trigger now pick.
- On-demand player bundle: what gets injected when you click the toolbar button
  is a ~13 KB loader, and the decoders, engine and UI (~115 KB) are imported only
  when you actually pick an image.
- Decoding runs in a Worker, so picking a large image no longer freezes the
  page: scrolling, the page's own animations and the "Loading…" toast all keep
  going while the frames are built. Cancelling with the toast's ✕ terminates the
  worker, stopping the work rather than discarding its result. Where a worker
  can't be spawned the decode falls back to the page's thread as before.
- The decode worker now actually starts on Chrome. A worker script has to be
  same-origin with the document that asks for one, and a content script counts
  as the page there — so `chrome-extension://…` was refused every time and every
  decode quietly ran on the page's thread. The bundle is fetched and run from a
  `blob:` URL when the extension URL is refused, which is same-origin with the
  page. A page whose CSP excludes `blob:` workers still falls back to the page's
  thread, and says so once in the console.
- Bounded decode memory: only every 16th frame is held as a full-canvas bitmap.
  The frames in between are recomposited on demand from their (much smaller)
  source patches, and animated AVIF is re-decoded by index from a live decoder,
  so a long animation costs roughly an order of magnitude less than holding a
  bitmap per frame.
- Decode memory ceiling sized to the machine: on Chromium it is a share of
  `navigator.deviceMemory`, elsewhere a fixed ~1.2 GB. An image whose decode
  would go over it is refused before any pixels are allocated, and the toast
  names the size it would have needed, so an outsized image can no longer take
  the tab down with it.
- Two-tier image fetch: the content script fetches the bytes itself first, so it
  reuses the browser's cache, carries the page's cookies and Referer (images that
  a cookie-less background fetch 403s), and can read `blob:` sources. The
  background's privileged fetch remains the fallback for cross-origin images that
  send no CORS headers.
- Minimum browser versions raised to Firefox 142 and Chrome 148. Chrome only
  exposes the `browser.*` namespace — and promise-returning `runtime.onMessage`
  listeners — from 148, both of which every entry point here relies on.
- Animated AVIF starts playing without decoding first. Its frame timings used to
  come from decoding the entire sequence up front — the only way `ImageDecoder`
  reports a duration — so a long clip spent its whole decode behind the
  "Loading…" toast before showing anything. They are now read straight from the
  container's sample table, which the file already carries, and only a file that
  won't give them up falls back to the old pass.
- A browser that can't decode animated AVIF at all — Firefox for Android, and
  desktop Firefox before 133, neither of which has the WebCodecs image decoder —
  now says "Animated AVIF isn't supported in this browser" instead of showing
  the generic "Couldn't load this image" over a file the browser is happily
  animating in the page.
- Release builds no longer write source maps, and each browser's package now
  carries only the icon format its manifest names, so the store archives are
  roughly a quarter of their previous size (~58 KB rather than ~232 KB). Watch
  builds inline their maps as before, and `JIFFY_SOURCEMAP=1` puts external ones
  back into a one-off build. `npm run pack` deletes the old archives before
  writing new ones, so a local zip can no longer keep files that a rebuild
  dropped.

### Fixed

- The control bar can be used without a pointer. The move handle now takes focus
  and the arrow keys nudge the bar (Shift for a single pixel, Enter to snap it
  back), so a bar sitting over the part of the image you're watching is no longer
  stuck there. It advertised itself as a button before, and wasn't one.
- The ⚙ menu behaves like the menu it announces: Up/Down/Home/End move between
  rows, Right opens a setting's choices and Left comes back out onto the row it
  was opened from, and only one row is in the tab order at a time, so Tab leaves
  the menu instead of walking it. Arrow keys used to do nothing there but scroll
  the page behind it.
- Closing the player no longer drops keyboard focus on the floor: it goes back to
  wherever it came from, or to the image itself when the pick started from a
  click with nothing focused.
- The bar, its menu and the status toast are drawn from the system palette in
  Windows High Contrast (and any other forced-colours mode), where they were
  previously an invisible set of controls floating over the image.
- Screen readers now hear the pick flow. The status toast — "Loading…", "Not an
  animated image", the export confirmations — is a live region rather than
  visible-only text, and the seek slider reads out "1.2s of 3.0s" instead of its
  raw millisecond value.
- Slightly stronger contrast on the muted parts of the bar (the move handle and
  the elapsed-time readout), which sat near the legibility floor over a light
  image.
- A controlled image that swaps to a different picture — a carousel advancing, a
  lazy-loader replacing its placeholder, a responsive image re-picking a
  candidate, an app changing the picture on a route change — now closes its
  controls instead of leaving Jiffy playing the old animation on top of the new
  image, which the page could not show while the overlay was up.
- The control bar and the playback overlay are no longer offset from the image
  on sites whose CSS positions `<body>` — very common, and enough to drop both
  down and to the right of the picture by the body's own margin and offset.
  Jiffy's chrome now hangs off `<html>` and corrects for whatever containing
  block it lands in.
- The overlay and the control bar now follow the image through the page's own
  reflows. They were re-measured on scroll, on a viewport resize and when the
  image itself changed size, so anything else that moved the picture — a cookie
  banner collapsing, an accordion opening, a web font landing, an ad slot
  filling in — left playback sitting where the image used to be until the next
  scroll. Every element the image is laid out inside is now watched, so the
  reflow is caught wherever it happens.
- Playback matches the image's opacity as the page changes it, rather than the
  value it happened to have at the moment of the pick: an image caught mid
  fade-in played back invisible, and one the page dims on hover played back at
  full strength. Jiffy also stopped writing to the image's own `opacity` to hide
  it under the canvas — it uses `visibility` now, which pages script far less —
  so its hiding and the page's fade can no longer overwrite each other.
- Large images fetched with all-sites access no longer fail late with
  "Couldn't load this image". The background handed the whole image back in one
  extension message, which browsers cap at tens of megabytes — so anything above
  that downloaded in full and then died on the way back, while the same image
  loaded fine when the page allowed a direct fetch. The bytes now stream back in
  chunks, so both paths share the same 256 MB ceiling, the background never
  holds a whole image in memory, and cancelling a load stops the download
  instead of leaving it running with nobody listening.
- Jiffy's privileged fetch no longer reaches somewhere the page itself couldn't.
  With all-sites access it would fetch an image on `localhost`, a private
  address (`10.x`, `192.168.x`, …) or an intranet name for any page that asked;
  it now does that only when the page asking is on such a host too. It also
  stops on a `Content-Type` the server says isn't an image, rather than
  downloading an error page or a mislabelled video in full first.
- The page can no longer read the frames Jiffy draws. The overlay canvas sat in
  the page's own DOM, where any script could find it and read the pixels back —
  including for images fetched with the extension's host permissions, which the
  page itself would never have been allowed to read (something on an intranet
  host, or behind another site's cookies). It now lives in a closed shadow root.
- Transparent animated WebP and APNG images no longer gain a solid box behind
  them while controlled. Both formats carry a suggested background colour that
  browsers are told to ignore — and do — but which the encoders most people use
  write as opaque white; it was being painted in, so a transparent sticker went
  from showing the page to sitting in a white rectangle. The saved and copied
  frames were carrying it too.
- An animated image served from a URL with no recognisable file extension is no
  longer skipped before it is looked at.
- Long GIFs no longer hit "Image too large to play" when they would have played
  perfectly well. The memory estimate charged every block the parser saw — the
  loop extension and comments included — at the size of the whole canvas, but a
  real GIF is mostly small patches over a static background, so a 1280×720
  animation of 300 patches was costed at 2.2 GB against an actual 48 MB and
  refused outright. Each frame's declared size is now used, which the parser
  already knows before anything is decompressed.
- An image that says how many times it plays now stops when it has. Every
  container carries a repeat count — a GIF's `NETSCAPE2.0` count, an animated
  WebP's loop count, an APNG's `num_plays`, an AVIF track's repetitions — and
  all of it was being flattened to "does this loop at all", so a GIF asking for
  three plays ran forever and an AVIF asking for one never stopped. The declared
  count is now carried through and playback parks on the last frame once it runs
  out, as the browser's own `<img>` does. **Loop** in the ⚙ menu still overrides
  it — on plays forever, off plays once — and the play button replays the whole
  thing. GIFs written with the older `ANIMEXTS1.0` spelling of the looping
  extension are recognised as well.
- A colour-tagged animated PNG no longer shifts colour while controlled. Each
  frame is handed to the browser as a small PNG of its own, and the chunks that
  say how its pixels decode — `gAMA`, `cHRM`, `iCCP`, `sRGB`, `sBIT`, `cICP` —
  were left out of them, so a wide-gamut or gamma-tagged APNG rendered slightly
  differently under Jiffy than as the page's own image. They are now copied into
  every frame.
- The crosshair is now shown over every part of the page while picking. It was
  set as an inherited cursor, so anything with a cursor of its own kept it — a
  link-wrapped GIF stayed a hand, a lightbox thumbnail stayed a magnifier — and
  those are exactly the images people pick, leaving no sign that Jiffy was armed.
- Picking an image no longer lets the page act on the same press first. Only the
  click was taken, so a gallery that opens a lightbox, starts a drag or moves
  focus on mouse-down had already done so by the time the pick resolved, and the
  controls landed on a page that had rearranged itself. The press is now taken
  along with the click, but only over an image — everywhere else it still
  belongs to the page. Tapping works the same way.
- The ✕ on the status toast disappears once the load has an outcome, instead of
  sitting next to "Couldn't load this image" with nothing left to cancel.
- A page with a frame Jiffy can't reach — an ad iframe on a site without
  all-sites access — no longer risks reporting "Jiffy can't run on this page".
  Firefox can refuse to inject into any frame when one of them is off limits, so
  the top frame is now armed on its own if that happens.
- A website can no longer tell that Jiffy is installed. The two bundles it loads
  on demand have to be reachable from the page, and Chrome served them from the
  extension's fixed address — so any site could ask for one and learn from the
  answer who has Jiffy, without the extension ever being used there. Chrome now
  hands them out from a random per-session address instead, and both browsers
  offer them only to the pages Jiffy can be used on — `http`, `https` and local
  `file:` pages — rather than to every scheme there is.

## [0.3.0] — 2026-06-18

### Added

- Loading a large image can be cancelled from the toast, and the size limits are
  raised now that a long decode is abortable.

## [0.2.1] — 2026-06-09

### Fixed

- Chrome rejected the byte buffer handed back by the background fetch, so images
  that took the privileged path failed to load there.

## [0.2.0] — 2026-06-09

### Added

- A ⚙ settings menu on the control bar.
- Playback speed control.
- Loop detection, with playback looping on or off.
- Reverse and "ping pong" (alternating forward/reverse) playback.

### Changed

- The frame readout keeps a stable width as the digit count changes (1, 10,
  100…), so the bar no longer jitters during playback.
- The mutation observer is bound only while a player is active.

## [0.1.0] — 2026-06-01

### Added

- Video-like playback controls (play/pause, frame-step, seek) for animated
  GIF, WebP, APNG, and AVIF images.
- Pick mode: click the toolbar button, then click an image to attach controls.
  Standalone image pages — a `.gif` opened directly — toggle controls without
  picking.
- Keyboard shortcuts scoped to the focused control bar (Space, ←/→, Home, End).
- Draggable, repositionable control bar with snap-back-to-default, kept within
  the viewport, and a ✕ to put the image back.
- Transparent frames composite over the background the page (or the browser's
  own image document) would have shown, rather than over the image underneath.
- Loading and error states, with limits and timeouts so an oversized or stalled
  image can't leave the page stuck.
- Firefox and Chrome builds.
