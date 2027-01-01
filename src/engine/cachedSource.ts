// The playback machinery every on-demand frame source shares: a small LRU of
// produced bitmaps, a queue that serialises renders onto one work canvas, and a
// closed flag that stops renders once the source is torn down.
//
// A source plugs in only what's its own — how a frame gets onto the canvas
// (replaying patches from a keyframe, asking a live decoder) and what else it
// has to release — so a fix to caching or ordering lands in one place.

import type { FrameSource } from "./frameSource";
import { CACHE_SIZE } from "./types";

export interface CachedSourceOptions {
  width: number;
  height: number;
  frameCount: number;
  /** The work canvas `produce` draws onto; each frame is snapshotted from it. */
  canvas: OffscreenCanvas;
  /** Bring `canvas` to frame `i`. Calls never overlap. */
  produce: (i: number) => Promise<void>;
  /**
   * A bitmap the source already holds for frame `i` (a keyframe), returned
   * as-is without going through the cache or the queue.
   */
  resident?: (i: number) => ImageBitmap | undefined;
  /** Release whatever else the source owns. Runs once the cache is emptied. */
  onClose?: () => void;
  /** Message a render rejects with once the source is closed. */
  closedMessage?: string;
  cacheSize?: number;
  /**
   * How many frames forward of the previous request still count as playing on
   * (default 1, the very next frame). Raise it when a frame passed over on the
   * way is cheap to produce again.
   */
  forwardReach?: number;
}

/**
 * A `FrameSource` that produces frames on demand through `produce`, keeping the
 * most recently used `cacheSize` of them. `withBitmap` and `withImage` answer
 * synchronously for a resident frame or a cache hit, and otherwise queue a
 * render.
 *
 * `withImage` lends the work canvas itself once the frame is on it, so playing
 * forwards costs the caller's one draw and nothing else. Snapshotting each frame
 * into a bitmap as well would copy the whole canvas a second time and allocate
 * on every frame, only to fill the cache with frames playback has already moved
 * past. So a frame is cached only when it isn't a step forwards from the previous
 * request: a seek, a scrub back or reverse play, where coming back to it is
 * likely. Playback that runs fast or falls behind skips frames, and the copies
 * would cost it most just then, so a step can be up to `forwardReach` frames.
 */
export function createCachedSource(opts: CachedSourceOptions): FrameSource {
  const { width, height, frameCount, canvas, produce, resident, onClose } = opts;
  const cacheSize = opts.cacheSize ?? CACHE_SIZE;
  const forwardReach = opts.forwardReach ?? 1;
  const closedMessage = opts.closedMessage ?? "source closed";

  const cache = new Map<number, ImageBitmap>(); // insertion-ordered → LRU
  let closed = false;
  /**
   * Index of the previous request, so a step forwards can be told from a seek.
   * The first request is a seek, wherever it lands.
   */
  let previous = -Infinity;

  const remember = (i: number, bitmap: ImageBitmap): void => {
    cache.set(i, bitmap);
    while (cache.size > cacheSize) {
      const oldest = cache.keys().next().value as number;
      cache.get(oldest)!.close();
      cache.delete(oldest);
    }
  };

  // Every render shares the one work canvas, so they must not interleave.
  // Chaining them onto a queue keeps a burst of seeks correct (and in order)
  // without any locking.
  let queue: Promise<unknown> = Promise.resolve();

  /**
   * Queue frame `i` to be produced and lent: the work canvas itself with
   * `lendCanvas`, otherwise a bitmap of it. `keep` caches a bitmap of the
   * frame, and has to be set when that bitmap is what's lent.
   */
  const render = <R>(
    i: number,
    borrow: (image: ImageBitmap | OffscreenCanvas) => R,
    lendCanvas: boolean,
    keep: boolean,
  ): Promise<R> => {
    const result = queue.then(async () => {
      if (closed) throw new Error(closedMessage);
      // The queue may have produced it while we were waiting our turn.
      const hit = cache.get(i);
      if (hit) return borrow(hit);
      await produce(i);
      if (closed) throw new Error(closedMessage);
      if (!keep) return borrow(canvas);
      const fresh = await createImageBitmap(canvas);
      if (closed) {
        fresh.close();
        throw new Error(closedMessage);
      }
      remember(i, fresh);
      // Hand the frame over inside this step, before anything else can run: a
      // later render resolving first could otherwise evict and close the
      // bitmap, or draw another frame onto the canvas, in the gap before the
      // caller got to draw.
      return borrow(lendCanvas ? canvas : fresh);
    });
    // The queue must survive a rejection, or one failure stalls every later frame.
    queue = result.catch(() => {});
    return result;
  };

  const clampIndex = (index: number): number =>
    Math.min(Math.max(Math.trunc(index), 0), frameCount - 1);

  /** Lend frame `index` from wherever it already is, or queue a render. */
  const lend = <R>(
    index: number,
    borrow: (image: ImageBitmap | OffscreenCanvas) => R,
    lendCanvas: boolean,
  ): R | Promise<R> => {
    const i = clampIndex(index);
    const forwards = i > previous && i - previous <= forwardReach;
    previous = i;
    const own = resident?.(i);
    if (own) return borrow(own);
    const hit = cache.get(i);
    if (hit) {
      cache.delete(i); // re-insert → most recently used
      cache.set(i, hit);
      return borrow(hit);
    }
    return render(i, borrow, lendCanvas, !lendCanvas || !forwards);
  };

  return {
    width,
    height,
    frameCount,
    withBitmap<R>(index: number, borrow: (bitmap: ImageBitmap) => R): R | Promise<R> {
      return lend(index, borrow as (image: ImageBitmap | OffscreenCanvas) => R, false);
    },
    withImage<R>(
      index: number,
      paint: (image: ImageBitmap | OffscreenCanvas) => R,
    ): R | Promise<R> {
      return lend(index, paint, true);
    },
    isResident(index: number): boolean {
      const i = clampIndex(index);
      return resident?.(i) !== undefined || cache.has(i);
    },
    close(): void {
      closed = true;
      for (const bitmap of cache.values()) bitmap.close();
      cache.clear();
      onClose?.();
    },
  };
}
