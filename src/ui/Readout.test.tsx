// Component test for <Readout>: props-driven frame/time text.
import "../test/setup-dom.ts";
import assert from "node:assert/strict";

import { render } from "preact";
import { act } from "preact/test-utils";

import { describeAnimation, Readout } from "./Readout.tsx";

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

// The tooltip: format, frame count, and the total in the readout's own clock.
assert.equal(describeAnimation("GIF", 48, 4200), "GIF · 48 frames · 4.2s");
assert.equal(describeAnimation("APNG", 4, 500), "APNG · 4 frames · 0.5s");
assert.equal(
  describeAnimation("WebP", 12, 59_960),
  "WebP · 12 frames · 1:00",
  "m:ss as the readout",
);
assert.equal(describeAnimation("AVIF", 300, 125_000), "AVIF · 300 frames · 2:05");
assert.equal(describeAnimation("GIF", 1, 100), "GIF · 1 frame · 0.1s", "one frame, singular");
assert.equal(describeAnimation("GIF", 2, 0), "GIF · 2 frames", "no duration, no time");

// On the readout: a hover title, and the same words as hidden text for
// assistive tech. Without a format there is neither.
const e = mount();
await act(() =>
  render(<Readout index={0} frameCount={48} time={0} duration={4200} format="GIF" />, e),
);
const readout = e.querySelector<HTMLElement>(".readout")!;
assert.equal(readout.title, "GIF · 48 frames · 4.2s", "title tooltip");
assert.equal(
  norm(readout.querySelector(".visually-hidden")!.textContent),
  "GIF · 48 frames · 4.2s",
  "the same text for screen readers",
);
assert.equal(c.querySelector(".readout")!.hasAttribute("title"), false, "no format, no title");
assert.equal(c.querySelector(".visually-hidden"), null, "no format, no hidden text");

// Static per player: the clock advancing leaves the tooltip's nodes alone.
const hidden = readout.querySelector(".visually-hidden")!;
const observer = new MutationObserver(() => {});
observer.observe(readout, { attributes: true, attributeFilter: ["title"] });
observer.observe(hidden, { characterData: true, childList: true, subtree: true });
await act(() =>
  render(<Readout index={20} frameCount={48} time={2100} duration={4200} format="GIF" />, e),
);
assert.match(norm(readout.textContent), /21 \/ 48/, "the readout itself moved on");
assert.deepEqual(observer.takeRecords(), [], "title and hidden text untouched by a tick");
observer.disconnect();

console.log("Readout.test: OK");
