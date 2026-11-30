// `memo` for Preact without `preact/compat`. The compat entry point installs
// global option hooks that rewrite how events and props are handled (it maps an
// input's `onChange` to `onInput`, for one) for the React code it exists to
// host; Jiffy is written for Preact itself, and is loaded into other people's
// pages, so it takes the one helper it needs rather than the whole layer.
import { Component, createElement, type FunctionComponent } from "preact";

/** Whether any prop differs by identity between two renders. */
function propsDiffer(a: object, b: object): boolean {
  const prev = a as Record<string, unknown>;
  const next = b as Record<string, unknown>;
  for (const key in prev) if (!(key in next)) return true;
  for (const key in next) if (prev[key] !== next[key]) return true;
  return false;
}

/** Wrap `render` so it re-renders only when one of its props has changed. */
export function memo<P extends object>(render: FunctionComponent<P>): FunctionComponent<P> {
  class Memo extends Component<P> {
    static displayName = `Memo(${render.displayName ?? render.name})`;
    override shouldComponentUpdate(next: P): boolean {
      return propsDiffer(this.props, next);
    }
    override render(props: P) {
      return createElement(render, props);
    }
  }
  // A class component stands in for a function one at every call site.
  return Memo as unknown as FunctionComponent<P>;
}
