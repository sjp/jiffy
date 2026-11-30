// The playback machinery every on-demand frame source shares: a small LRU of
// produced bitmaps, a queue that serialises renders onto one work canvas, and a
// closed flag that stops renders once the source is torn down.
//
// A source plugs in only what's its own — how a frame gets onto the canvas
// (replaying patches from a keyframe, asking a live decoder) and what else it
// has to release — so a fix to caching or ordering lands in one place.

import type { FrameSource } from "./frameSource";

/** Frames kept resident by default. */
const DEFAULT_CACHE_SIZE = 8;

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
}

/**
 * A `FrameSource` that produces frames on demand through `produce`, keeping the
 * most recently used `cacheSize` of them. `withBitmap` answers synchronously for
 * a resident frame or a cache hit, and otherwise queues a render.
 */
export function createCachedSource(opts: CachedSourceOptions): FrameSource {
  const { width, height, frameCount, canvas, produce, resident, onClose } = opts;
  const cacheSize = opts.cacheSize ?? DEFAULT_CACHE_SIZE;
  const closedMessage = opts.closedMessage ?? "source closed";

  const cache = new Map<number, ImageBitmap>(); // insertion-ordered → LRU
  let closed = false;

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

  const render = <R>(i: number, borrow: (bitmap: ImageBitmap) => R): Promise<R> => {
    const result = queue.then(async () => {
      if (closed) throw new Error(closedMessage);
      // The queue may have produced it while we were waiting our turn.
      let bitmap = cache.get(i);
      if (!bitmap) {
        await produce(i);
        const fresh = await createImageBitmap(canvas);
        if (closed) {
          fresh.close();
          throw new Error(closedMessage);
        }
        remember(i, fresh);
        bitmap = fresh;
      }
      // Hand the bitmap over inside this step, before anything else can run: a
      // later render resolving first could otherwise evict and close it in the
      // gap before the caller got to draw.
      return borrow(bitmap);
    });
    // The queue must survive a rejection, or one failure stalls every later frame.
    queue = result.catch(() => {});
    return result;
  };

  return {
    width,
    height,
    frameCount,
    withBitmap<R>(index: number, borrow: (bitmap: ImageBitmap) => R): R | Promise<R> {
      const i = Math.min(Math.max(Math.trunc(index), 0), frameCount - 1);
      const own = resident?.(i);
      if (own) return borrow(own);
      const hit = cache.get(i);
      if (hit) {
        cache.delete(i); // re-insert → most recently used
        cache.set(i, hit);
        return borrow(hit);
      }
      return render(i, borrow);
    },
    close(): void {
      closed = true;
      for (const bitmap of cache.values()) bitmap.close();
      cache.clear();
      onClose?.();
    },
  };
}
