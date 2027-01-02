// Per-image pipeline + player registry.
//
// For each animated image the user picks we run: fetch bytes → decode → engine
// → overlay canvas → controls, tracking every instance so it can be torn down
// cleanly. One engine + overlay + controls per image; a decode failure on one
// must not break the others.
//
// The pipeline's collaborators are injected (createController) so the discovery /
// registry / teardown logic is unit-testable headless without a real canvas or
// the background channel. The real wiring lives in ./player, the lazily-loaded
// bundle; the always-injected loader (./index) only ever sees this interface.
//
// DOM-lifecycle reconciliation: a debounced MutationObserver tears down a GIF's
// player, or cancels its load, when its <img> leaves the document (lazy unmount,
// SPA route change), reusing the idempotent registry + teardown so no rAF loop,
// listener or frame source leaks. Because discovery is ON-DEMAND (the user picks
// GIFs via the popup), the observer does NOT auto-enhance inserted GIFs — it
// only reconciles removals.
// The observer is attached lazily — only while ≥1 player is live or loading — so a
// page where the user picked and then closed everything carries zero observers.
import type { FrameSource } from "../engine/frameSource";
import {
  DecodeBudgetError,
  formatBytes,
  NotAnimatedError,
  UnsupportedFormatError,
} from "../engine/types";
import type { DecodeResult, Engine, Frame, ImageFormat } from "../engine/types";
import { createFrameExport } from "./exportFrame";
import type { FrameExport } from "./exportFrame";
import type { Overlay } from "./overlay";

/**
 * Outcomes of running an image through the pipeline, reported to an optional
 * callback so the content script can surface feedback:
 *   loading       — fetch/decode started (show a transient "Loading…")
 *   ready         — overlay mounted, controls live (clear the loading message)
 *   not-animated  — single-frame or no animated sniffer matched
 *   too-large     — decode would exceed the memory budget
 *   unsupported   — an animated format this browser has no decoder for
 *   error         — genuine fetch/decode failure
 *   cancelled     — stopped by something other than the user, such as the image
 *                   leaving the page (clear the loading message)
 */
export type ProcessStatus =
  | "loading"
  | "ready"
  | "not-animated"
  | "too-large"
  | "unsupported"
  | "error"
  | "cancelled";
/**
 * `detail` is a short human phrase the message may fold in: the decode's
 * estimated size for `too-large` ("~1.8 GB"), the format's name for
 * `unsupported` ("Animated AVIF"). Resolved here rather than in the content
 * script so the always-loaded script keeps no dependency on the engine bundle.
 */
export type StatusFn = (status: ProcessStatus, detail?: string) => void;

/** Collaborators for the per-GIF pipeline (injectable for tests). */
export interface PipelineDeps {
  fetchBytes: (url: string, signal?: AbortSignal) => Promise<ArrayBuffer>;
  decode: (bytes: ArrayBuffer, signal?: AbortSignal) => Promise<DecodeResult>;
  createEngine: (frames: Frame[], duration: number) => Engine;
  createOverlay: (img: HTMLImageElement, engine: Engine, source: FrameSource) => Overlay;
  mountControls: (
    img: HTMLImageElement,
    engine: Engine,
    onClose: () => void,
    frameExport: FrameExport,
    format: ImageFormat,
  ) => () => void;
}

/** A live, controllable GIF on the page. */
interface Instance {
  engine: Engine;
  overlay: Overlay;
  teardownControls: () => void;
  /**
   * Frame pixels owned by this instance. Holds keyframe bitmaps (or, for AVIF, a
   * live decoder), so it must be closed on teardown — ImageBitmap.close() frees
   * deterministically rather than waiting for GC.
   */
  source: FrameSource;
  /**
   * Detaches the source-change listeners. An instance is tied to the bytes we
   * decoded, not to the element it hangs off, so it must go when the <img>
   * loads something else.
   */
  stopSourceWatch: () => void;
}

/** An image on its way to becoming an Instance. */
interface Load {
  /**
   * Cancels the work. Aborting unwinds the fetch wait and breaks the decode loop
   * (see throwIfAborted), so a cancel during a slow large-GIF load stops the
   * work rather than just discarding its result.
   */
  ac: AbortController;
  onStatus: StatusFn | undefined;
  /** Detaches the source-change listeners. */
  stopSourceWatch: () => void;
}

export interface Controller {
  /** Process one image through the pipeline (de-duplicated). */
  processImage(img: HTMLImageElement, onStatus?: StatusFn): Promise<void>;
  /** Tear down a single image's instance. */
  teardown(img: HTMLImageElement): void;
  /** Tear down everything. */
  teardownAll(): void;
  /** Tear down any instance, and cancel any load, whose <img> has left the document. */
  reconcile(): void;
  /** Live registry (exposed for tests). */
  readonly instances: ReadonlyMap<HTMLImageElement, Instance>;
}

/**
 * The URL of the picture `img` shows or is loading. `currentSrc` can be empty
 * while a picture is on its way, which is when `src` stands in for it. Both are
 * already resolved to absolute URLs.
 */
function sourceUrl(img: HTMLImageElement): string {
  return img.currentSrc || img.src;
}

/**
 * Has `img` moved on from `url`? Fragments are ignored: they never reach the
 * server, so the bytes are the same, and a browser may drop one from
 * `currentSrc` that `src` still carries — which would make an image picked
 * before its first load look like it had changed once that load finished.
 */
function sourceChanged(img: HTMLImageElement, url: string): boolean {
  return withoutFragment(sourceUrl(img)) !== withoutFragment(url);
}

function withoutFragment(url: string): string {
  const hash = url.indexOf("#");
  return hash < 0 ? url : url.slice(0, hash);
}

/**
 * Is it too early to say which picture `img` will show? With `srcset` or a
 * `<picture>` the browser chooses, and Chrome leaves `currentSrc` empty until
 * its choice has loaded. `src` is then only a fallback, and often isn't there.
 * A plain `src` is never in doubt.
 */
function undecided(img: HTMLImageElement): boolean {
  return (
    !img.currentSrc &&
    !img.complete &&
    (img.srcset !== "" || img.parentElement?.localName === "picture")
  );
}

/** Resolves once `img` has loaded its picture, or failed to; rejects on abort. */
function pictureArrived(img: HTMLImageElement, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const settle = (): void => {
      img.removeEventListener("load", settle);
      img.removeEventListener("error", settle);
      signal.removeEventListener("abort", settle);
      if (signal.aborted) reject(new DOMException("Aborted", "AbortError"));
      else resolve();
    };
    img.addEventListener("load", settle);
    img.addEventListener("error", settle);
    signal.addEventListener("abort", settle);
  });
}

/**
 * Was this rejection a cancel of ours? Matched on `name` rather than
 * `instanceof DOMException` because the abort can be raised in the worker realm
 * (decodeInWorker) as well as here.
 */
function isAbort(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

export function createController(deps: PipelineDeps): Controller {
  const instances = new Map<HTMLImageElement, Instance>();
  // In-flight loads. An entry leaves only through endLoad(), which also detaches
  // its listeners, so none outlive the load however it ends.
  const pending = new Map<HTMLImageElement, Load>();

  // DOM-removal watcher, lazily attached. The observer + popstate listener exist
  // ONLY while at least one player is live or loading: otherwise reconcile() has
  // nothing to do, so on the overwhelming majority of pages — where the user
  // never activates the extension — we install no MutationObserver and no
  // listener at all. Started with the first load, torn down with the last player
  // or load.
  let stopWatcher: (() => void) | null = null;
  const ensureWatching = (): void => {
    if (!stopWatcher) stopWatcher = startWatcher();
  };
  const stopWatchingIfIdle = (): void => {
    if (stopWatcher && instances.size === 0 && pending.size === 0) {
      stopWatcher();
      stopWatcher = null;
    }
  };

  async function processImage(img: HTMLImageElement, onStatus?: StatusFn): Promise<void> {
    if (instances.has(img) || pending.has(img)) return; // never double-process
    // Nothing to play over: the image left the page while the player bundle was
    // still on its way.
    if (!img.isConnected) {
      onStatus?.("cancelled");
      return;
    }
    onStatus?.("loading");
    await load(img, onStatus);
  }

  // Run the pipeline for the picture `img` has right now. If the page swaps that
  // picture before the player is up, this run is aborted and another one started
  // for the new picture, under the same status callback: the user asked for the
  // image they clicked, and still sees one continuous "Loading…". Settles once
  // the runs it was replaced by have as well.
  async function load(img: HTMLImageElement, onStatus: StatusFn | undefined): Promise<void> {
    const url = sourceUrl(img);
    const ac = new AbortController();
    let restarted: Promise<void> | undefined;
    const restart = (): void => {
      endLoad(img)?.ac.abort();
      restarted = load(img, onStatus);
    };
    const entry: Load = { ac, onStatus, stopSourceWatch: watchSource(img, url, restart) };
    pending.set(img, entry);
    ensureWatching();
    // Identity, not presence: a restart, or cancel-then-repick on the same <img>,
    // puts a second pipeline in the map before this one's abort rejection has
    // unwound, and asking "is anything pending for this img?" would then hand the
    // newer pipeline's entry to the older one — which would report the older
    // one's failure and delete the newer one's registration, losing both loads.
    const mine = (): boolean => pending.get(img) === entry;
    // Is this run's outcome no longer wanted? Asked before acting on any outcome,
    // because the events that normally end a run can lag behind the page: a
    // swapped-in picture fires `load` only once it has arrived, and a removal
    // inside a shadow root is out of the observer's sight.
    const outdated = (): boolean => {
      if (!mine()) return true;
      if (!img.isConnected) {
        cancelLoad(img);
        return true;
      }
      if (undecided(img) || sourceChanged(img, url)) {
        restart();
        return true;
      }
      return false;
    };
    try {
      // If the picture turns out not to be `url`, the source watch, which was
      // attached first, has already restarted the load by the time this settles.
      if (undecided(img)) await pictureArrived(img, ac.signal);
      // Whether the picture the load is for has been seen whole on the page.
      let shown = img.complete;
      const bytes = await deps.fetchBytes(url, ac.signal);
      shown ||= img.complete;
      const { format, frames, source, duration, repeat } = await deps.decode(bytes, ac.signal);

      // Firefox keeps showing the old picture, and giving its URL, until a new one
      // has arrived. All it says meanwhile is that the image isn't complete any more.
      // Whether that really is another picture is known once it is here; if so, the
      // source watch has started over by then, and aborted this.
      if (shown && !img.complete && !outdated()) {
        try {
          await pictureArrived(img, ac.signal);
        } catch (err) {
          source.close();
          throw err;
        }
      }

      // Cancelled, superseded, or no longer the picture on the page: drop the
      // frames without reporting anything about them.
      if (outdated()) {
        source.close();
        return;
      }
      // A single frame is nothing to control — same outcome the user cares about
      // as a non-animated sniff: report it as not-animated, not a loaded player.
      if (frames.length <= 1) {
        source.close();
        onStatus?.("not-animated");
        return;
      }

      // Mounting takes several steps, and any of them can throw. Each step that
      // succeeds pushes its own undo; until the instance is registered, a throw
      // runs them in reverse. Without this, a throw after the overlay is up
      // would leave the <img> hidden under a frozen canvas with no controls to
      // close it, keep the frame source's bitmaps alive, and — because nothing
      // was registered — leave teardown() with no way to reach any of it.
      const undo: Array<() => void> = [() => source.close()];
      try {
        const engine = deps.createEngine(frames, duration);
        // Seed the repeat count from the image so playback matches how it
        // normally plays: a one-shot GIF starts with looping off, and one that
        // says "play 3 times" stops after the third. The Loop toggle, whose
        // default reads back as "does it repeat at all", overrides it either way.
        engine.setRepeat(repeat);
        const overlay = deps.createOverlay(img, engine, source);
        undo.push(() => overlay.destroy());
        // The controls export frames straight out of the source that feeds the
        // overlay, so a saved frame is exactly the one on screen — and the
        // image's URL is what names the file. The format is only for the
        // readout's tooltip.
        const teardownControls = deps.mountControls(
          img,
          engine,
          () => teardown(img),
          createFrameExport(source, url),
          format,
        );
        undo.push(teardownControls);
        const stopSourceWatch = watchSource(img, url, () => teardown(img));
        undo.push(stopSourceWatch);
        instances.set(img, { engine, overlay, teardownControls, source, stopSourceWatch });
        undo.length = 0; // registered: teardown() owns the cleanup from here
      } finally {
        for (let i = undo.length - 1; i >= 0; i--) {
          try {
            undo[i]!();
          } catch (cleanupErr) {
            // Keep unwinding: one failed cleanup must not strand the rest.
            console.debug("[jiffy] cleanup failed", cleanupErr);
          }
        }
      }
      onStatus?.("ready");
    } catch (err) {
      // One bad GIF shouldn't break the rest. Distinguish "not an animated image"
      // (expected — the user can click any <img>, and most images are static) from
      // a genuine failure so the feedback can be specific. Stay silent if torn
      // down mid-flight.
      console.debug("[jiffy] skipping image", url, err);
      // An abort is our own doing, so it never gets a toast — checked
      // independently of the map so a pipeline whose entry was already replaced
      // still stays silent. A failure to load a picture the page has since
      // replaced says nothing about the one now there.
      if (!isAbort(err) && !outdated()) {
        const status: ProcessStatus =
          err instanceof NotAnimatedError
            ? "not-animated"
            : err instanceof DecodeBudgetError
              ? "too-large"
              : err instanceof UnsupportedFormatError
                ? "unsupported"
                : "error";
        // Size is only known when the decoder measured it before bailing.
        const detail =
          err instanceof DecodeBudgetError && err.bytes !== undefined
            ? `~${formatBytes(err.bytes)}`
            : err instanceof UnsupportedFormatError
              ? err.format
              : undefined;
        onStatus?.(status, detail);
      }
    } finally {
      if (mine()) endLoad(img);
      stopWatchingIfIdle(); // ended without a player → detach the watcher
    }
    await restarted;
  }

  // Take an image's load out of the registry and detach its listeners. The caller
  // decides whether the work needs aborting: a load that finished doesn't.
  function endLoad(img: HTMLImageElement): Load | undefined {
    const entry = pending.get(img);
    entry?.stopSourceWatch();
    pending.delete(img);
    return entry;
  }

  // Cancel a load on the page's account rather than the user's. The user's own
  // cancel takes its message down with it; here someone has to be told to.
  function cancelLoad(img: HTMLImageElement): void {
    const entry = pending.get(img);
    teardown(img);
    entry?.onStatus?.("cancelled");
  }

  function teardown(img: HTMLImageElement): void {
    // Abort first: if the image is still loading this cancels the fetch wait and
    // breaks the decode loop; if it's already a live instance there's no pending
    // load and this is a no-op.
    endLoad(img)?.ac.abort();
    const instance = instances.get(img);
    if (!instance) {
      stopWatchingIfIdle();
      return;
    }
    instance.stopSourceWatch();
    instance.overlay.destroy();
    instance.teardownControls();
    // Overlay has stopped drawing, so freeing the frame pixels is now safe.
    instance.source.close();
    instances.delete(img);
    stopWatchingIfIdle(); // last player gone → detach the watcher
  }

  function teardownAll(): void {
    for (const img of pending.keys()) cancelLoad(img);
    for (const instance of instances.values()) {
      instance.stopSourceWatch();
      instance.overlay.destroy();
      instance.teardownControls();
      instance.source.close();
    }
    instances.clear();
    stopWatchingIfIdle(); // registry emptied → detach the watcher
  }

  // Tear down players, and cancel loads, whose <img> is no longer in the
  // document. Cheap (O(live players + loads)) and idempotent, so it's safe to
  // call from a noisy observer. An element moved within one task is back in the
  // document by the time the observer reports it, and is left alone.
  function reconcile(): void {
    for (const img of pending.keys()) {
      if (!img.isConnected) cancelLoad(img);
    }
    for (const img of instances.keys()) {
      if (!img.isConnected) teardown(img);
    }
  }

  // Watch the <img> of one player or load for a change of source, and return a
  // stop fn.
  // reconcile() only catches an element leaving the document, but the element
  // commonly outlives the picture: carousels reuse one <img> and swap `src`,
  // lazy-loaders replace a placeholder with the real URL, `srcset` re-selects a
  // different candidate on resize, and SPAs rewrite `src` on a route change. The
  // overlay would go on painting the animation we decoded over a different image
  // while the page's own <img> stays hidden, so a live instance is torn down and
  // the page gets its picture back, and a load starts over on the new picture.
  //
  // `load`/`error` is the signal rather than a MutationObserver on `src`/`srcset`:
  // an attribute change fires before the browser has chosen a candidate, and
  // `currentSrc` — which is what a `<picture>` re-selection moves — is only
  // settled once the load has resolved. `error` counts too: a new source that
  // fails to load still means the old frames are the wrong picture. Both also fire
  // for the first picture of an image picked before it had finished loading, which
  // is why the URL is compared.
  function watchSource(img: HTMLImageElement, url: string, onChange: () => void): () => void {
    const onLoadEnd = (): void => {
      if (sourceChanged(img, url)) onChange();
    };
    img.addEventListener("load", onLoadEnd);
    img.addEventListener("error", onLoadEnd);
    return () => {
      img.removeEventListener("load", onLoadEnd);
      img.removeEventListener("error", onLoadEnd);
    };
  }

  // Attach the DOM-removal watcher and return a stop fn. Called lazily by
  // ensureWatching() once an image is picked — never on an idle page.
  function startWatcher(): () => void {
    // Coalesce a burst of mutations (infinite scroll, an SPA swapping a whole
    // subtree) into a single reconcile on the next microtask.
    let scheduled = false;
    const schedule = (): void => {
      if (scheduled) return;
      scheduled = true;
      queueMicrotask(() => {
        scheduled = false;
        reconcile();
      });
    };
    const observer =
      typeof MutationObserver !== "undefined" ? new MutationObserver(schedule) : null;
    observer?.observe(document, { childList: true, subtree: true });
    // SPA route changes can swap DOM via history navigation; reconcile then too.
    const onPopState = (): void => schedule();
    if (typeof window !== "undefined") {
      window.addEventListener("popstate", onPopState);
    }
    return () => {
      observer?.disconnect();
      if (typeof window !== "undefined") {
        window.removeEventListener("popstate", onPopState);
      }
    };
  }

  return { processImage, teardown, teardownAll, reconcile, instances };
}
