// Engine → UI binding hooks.
//
// Subscribe a component to the engine and return the latest EngineState
// snapshot (or a slice of it), re-rendering on change and unsubscribing on
// unmount. The UI never touches rAF — all timing lives in the engine; these
// just reflect it.
import { useEffect, useState } from "preact/hooks";

import type { Engine, EngineState } from "../engine/types";

/** The whole snapshot: re-renders on every engine notification, i.e. every frame. */
export function useEngineState(engine: Engine): EngineState {
  const [snapshot, setSnapshot] = useState<EngineState>(engine.state);
  useEffect(() => {
    // Resync in case state changed between initial render and effect, then
    // subscribe; the returned unsubscribe is the effect cleanup.
    setSnapshot(engine.state);
    return engine.subscribe(setSnapshot);
  }, [engine]);
  return snapshot;
}

/**
 * A slice of the snapshot: re-renders only when `same` says the slice changed,
 * so a component that doesn't show the clock can sit out the per-frame
 * notifications. `select` and `same` should be module-level functions; a new
 * one on every render would resubscribe every render.
 */
export function useEngineSelector<T>(
  engine: Engine,
  select: (state: EngineState) => T,
  same: (a: T, b: T) => boolean,
): T {
  const [slice, setSlice] = useState<T>(() => select(engine.state));
  useEffect(() => {
    // Handing back the previous value when nothing changed keeps it the same
    // object, and setting a state to what it already is doesn't re-render.
    const update = (state: EngineState): void =>
      setSlice((prev) => {
        const next = select(state);
        return same(prev, next) ? prev : next;
      });
    update(engine.state);
    return engine.subscribe(update);
  }, [engine, select, same]);
  return slice;
}
