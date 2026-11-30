// The player bundle — everything heavy, loaded on demand.
//
// Preact, the engine, the overlay and the controls UI all live behind this ESM
// entry point. The thin content script (./index) is what actually gets injected
// into every page; it `import()`s this module from `web_accessible_resources`
// the first time the user picks an image, so a tab that never activates Jiffy
// never pays for any of it. The decoders normally run in the decode worker, so
// this bundle loads its own copies only when a decode has to happen on the page's
// thread (see ./decodeInWorker).
//
// Nothing here runs on import beyond wiring the controller: the loader drives it
// entirely through the `controller` export.
import { createEngine } from "../engine/engine";
import { createController } from "./controller";
import { decodeInWorker } from "./decodeInWorker";
import { fetchGifBytes } from "./fetchGif";
import { mountControls } from "./mount";
import { createOverlay } from "./overlay";

/** Default wiring used when running as the actual player. */
export const controller = createController({
  fetchBytes: fetchGifBytes,
  // The worker-backed decode, which falls back to `engine/decode` on this
  // thread wherever a worker can't run (see ./decodeInWorker).
  decode: decodeInWorker,
  createEngine,
  createOverlay,
  mountControls,
});
