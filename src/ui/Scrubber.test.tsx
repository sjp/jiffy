// Tests for the Scrubber: time-driven seek + pause-while-dragging.
// Part A exercises the Scrubber's props/callbacks in isolation; Part B drives it
// through <Controls> to verify pause-on-drag + resume-on-release against a real
// engine. jsdom's PointerEvent is patchy, so we dispatch plain `window.Event`s of
// the right type — the handlers don't read event coordinates.
import "../test/setup-dom.ts";
import assert from "node:assert/strict";
import { test } from "node:test";

import { render } from "preact";
import { act } from "preact/test-utils";

import { createEngine, type EngineClock } from "../engine/engine.ts";
import { Controls } from "./Controls.tsx";
import { Scrubber } from "./Scrubber.tsx";

const ev = (type: string) => new window.Event(type, { bubbles: true });

// Part A: isolated Scrubber.
let seeked = -1;
let starts = 0;
let ends = 0;

const a = document.createElement("div");
document.body.appendChild(a);
await act(() => {
  render(
    <Scrubber
      time={50}
      duration={300}
      onSeek={(t) => (seeked = t)}
      onScrubStart={() => starts++}
      onScrubEnd={() => ends++}
    />,
    a,
  );
});

const range = a.querySelector("input")!;

// Each case drives the same input on from where the one before left it, and
// the counters carry over.
await test("the scrubber in isolation", async (t) => {
  await t.test("the range reflects time and duration", () => {
    assert.equal(range.type, "range", "is a range input");
    assert.equal(range.max, "300", "max = duration");
    assert.equal(range.value, "50", "value = time");
    // The value the input carries is milliseconds; aria-valuetext is what a screen
    // reader actually reads, so it has to be the human clock, not "fifty".
    assert.equal(
      range.getAttribute("aria-valuetext"),
      "0.1s of 0.3s",
      "aria-valuetext speaks elapsed / total, not raw milliseconds",
    );
  });

  await t.test("dragging seeks to the dragged time", async () => {
    await act(() => {
      range.value = "150";
      range.dispatchEvent(ev("input"));
    });
    assert.equal(seeked, 150, "onSeek gets the dragged time");
  });

  await t.test("a press and release start and end the drag once", async () => {
    await act(() => void range.dispatchEvent(ev("pointerdown")));
    assert.equal(starts, 1, "pointerdown → onScrubStart");
    await act(() => void range.dispatchEvent(ev("pointerup")));
    assert.equal(ends, 1, "pointerup → onScrubEnd");
    // The release also brings `lostpointercapture` and `change`; the drag is over.
    await act(() => void range.dispatchEvent(ev("lostpointercapture")));
    await act(() => void range.dispatchEvent(ev("change")));
    assert.equal(ends, 1, "one release ends the drag once");
  });

  await t.test("losing the pointer capture ends a drag released outside the input", async () => {
    // Released outside the input: no `pointerup` reaches it, but losing the
    // pointer capture still ends the drag.
    await act(() => void range.dispatchEvent(ev("pointerdown")));
    assert.equal(starts, 2, "second drag starts");
    await act(() => void range.dispatchEvent(ev("lostpointercapture")));
    assert.equal(ends, 2, "lostpointercapture → onScrubEnd");
  });

  await t.test("a keyboard change outside a drag does nothing", async () => {
    // A keyboard change with no drag in progress is not a drag end.
    await act(() => void range.dispatchEvent(ev("change")));
    assert.equal(ends, 2, "change outside a drag does nothing");
  });

  await t.test("pointerdown captures the pointer on the input", async () => {
    // Capture is requested on the input, so the release comes back to it.
    let captured: number | undefined;
    range.setPointerCapture = (id: number) => void (captured = id);
    const down = new window.Event("pointerdown", { bubbles: true }) as Event & {
      pointerId: number;
    };
    Object.defineProperty(down, "pointerId", { value: 7 });
    await act(() => void range.dispatchEvent(down));
    assert.equal(captured, 7, "pointerdown captures the pointer");
    await act(() => void range.dispatchEvent(ev("pointerup")));
    assert.equal(ends, 3, "and its release ends the drag");
  });
});

render(null, a);

// Part B: pause-while-dragging through <Controls>.
const clock: EngineClock = {
  now: () => 0,
  schedule: () => 1,
  cancel: () => {},
};
const frames = [
  { time: 100, delay: 100 },
  { time: 200, delay: 100 },
  { time: 300, delay: 100 },
] as never;
const engine = createEngine(frames, 300, clock);
engine.play(); // playing (the scheduled tick never fires with this clock)

const b = document.createElement("div");
document.body.appendChild(b);
await act(() => render(<Controls engine={engine} />, b));

const slider = b.querySelector<HTMLInputElement>("input[type=range]")!;

// Each case drives the same engine on from where the one before left it.
await test("dragging through <Controls> pauses and resumes playback", async (t) => {
  await t.test("pressing the slider pauses playback", async () => {
    await act(() => void slider.dispatchEvent(ev("pointerdown")));
    assert.equal(engine.state.playing, false, "pauses while dragging");
  });

  await t.test("dragging seeks the engine to the time", async () => {
    await act(() => {
      slider.value = "150";
      slider.dispatchEvent(ev("input"));
    });
    assert.equal(Math.round(engine.state.currentTime), 150, "drag seeks to time");
    assert.equal(engine.state.index, 1, "time 150 maps to frame 2");
  });

  await t.test("releasing resumes playback", async () => {
    await act(() => void slider.dispatchEvent(ev("pointerup")));
    assert.equal(engine.state.playing, true, "resumes playback after release");
  });

  await t.test(
    "losing the capture resumes playback after a release outside the slider",
    async () => {
      // Released outside the slider: only the capture loss arrives, and playback
      // must still resume.
      await act(() => void slider.dispatchEvent(ev("pointerdown")));
      assert.equal(engine.state.playing, false, "pauses on the second drag");
      await act(() => void slider.dispatchEvent(ev("lostpointercapture")));
      assert.equal(engine.state.playing, true, "resumes when the capture is lost");
    },
  );
});

render(null, b);
