// Component test for <Readout>: props-driven frame/time text.
import "../test/setup-dom.ts";
import assert from "node:assert/strict";

import { render } from "preact";
import { act } from "preact/test-utils";

import { Readout } from "./Readout.tsx";

const mount = () => {
  const el = document.createElement("div");
  document.body.appendChild(el);
  return el;
};
const norm = (s: string | null) => (s ?? "").replace(/\s+/g, " ").trim();

// Sub-minute: 1-based frame index + seconds with one decimal.
const a = mount();
await act(() => render(<Readout index={11} frameCount={48} time={1200} duration={3000} />, a));
assert.match(norm(a.textContent), /12 \/ 48/, "1-based frame / count");
assert.match(norm(a.textContent), /1\.2s \/ 3\.0s/, "seconds with one decimal");

// Over a minute: m:ss formatting.
const b = mount();
await act(() => render(<Readout index={0} frameCount={5} time={65000} duration={125000} />, b));
assert.match(norm(b.textContent), /1:05 \/ 2:05/, "m:ss for >= 60s");

// Zero duration hides the time portion.
const c = mount();
await act(() => render(<Readout index={0} frameCount={1} time={0} duration={0} />, c));
assert.match(norm(c.textContent), /1 \/ 1/, "frame / count still shown");
assert.doesNotMatch(norm(c.textContent), /s \//, "no time when duration is 0");

// A duration that rounds up to a minute prints as `1:00`, but the elapsed time
// still passes through `59.9s`: the reserved width must fit the wider one.
const d = mount();
await act(() => render(<Readout index={0} frameCount={1} time={59_900} duration={59_960} />, d));
assert.match(norm(d.textContent), /59\.9s \/ 1:00/, "sub-minute elapsed, m:ss total");
const elapsed = d.querySelectorAll<HTMLElement>(".time .num")[0]!;
assert.equal(elapsed.style.minWidth, "5ch", "reserves room for 59.9s");

console.log("Readout.test: OK");
