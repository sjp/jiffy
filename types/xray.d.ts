/**
 * Firefox content scripts only: a structured clone of `value` that belongs to
 * `target`'s realm, so that the page's side may read it.
 */
declare function cloneInto<T>(value: T, target: object): T;
