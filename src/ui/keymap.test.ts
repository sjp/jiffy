// Headless unit test for the keyboard-shortcut map.
//
// handleControlKey is a pure function of (key, engine) — exactly so it can be
// tested without rendering. We drive it with a recording fake engine and assert
// the precise mapping (which engine method, which argument) plus the boolean
// "handled" contract the caller relies on to decide whether to preventDefault.
//
// Run: `npm test`.
import assert from "node:assert/strict";

import { test } from "vitest";

import type { Engine, EngineState } from "../engine/types.ts";
import { handleControlKey, SHORTCUTS, type BarKeys } from "./keymap.ts";
import type { Settings } from "./settings.ts";

// A recording fake engine: records every call so we can assert the exact
// mapping. `frameCount` is fixed so we can check that End seeks to the last frame.
const FRAME_COUNT = 3;
// Settings changes and the help toggle are recorded into the same list, as `change(id, value)`, so
// one assertion says both what was called and that nothing else was.
function makeEngine(settings: Settings = { loop: true, speed: 1 }) {
  const calls: string[] = [];
  const state: EngineState = {
    playing: false,
    index: 0,
    frameCount: FRAME_COUNT,
    currentTime: 0,
    duration: 200,
    loop: true,
    repeat: Infinity,
    speed: 1,
    reverse: false,
    pingpong: false,
  };
  // The whole interface, not just the calls a key can make: a keymap that
  // reached for a setter it shouldn't should show up as a recorded call, not as
  // a TypeError from a fake that never had the method.
  const engine: Engine = {
    state,
    play: () => void calls.push("play"),
    pause: () => void calls.push("pause"),
    toggle: () => void calls.push("toggle"),
    step: (d: 1 | -1) => void calls.push(`step(${d})`),
    seekToTime: (t: number) => void calls.push(`seekToTime(${t})`),
    seekToIndex: (i: number) => void calls.push(`seekToIndex(${i})`),
    setLoop: (on: boolean) => void calls.push(`setLoop(${on})`),
    setRepeat: (n: number) => void calls.push(`setRepeat(${n})`),
    setSpeed: (r: number) => void calls.push(`setSpeed(${r})`),
    setReverse: (on: boolean) => void calls.push(`setReverse(${on})`),
    setPingPong: (on: boolean) => void calls.push(`setPingPong(${on})`),
    subscribe: () => () => {},
  };
  const keys: BarKeys = {
    settings,
    change: (id, value) => void calls.push(`change(${id}, ${String(value)})`),
    toggleHelp: () => void calls.push("toggleHelp"),
  };
  return { engine, keys, calls };
}

// The handled keys, each with the one call it maps to. Later tests reuse them.
const cases: Array<[string, string]> = [
  [" ", "toggle"],
  ["Spacebar", "toggle"], // legacy key value for Space
  ["ArrowLeft", "step(-1)"],
  ["ArrowRight", "step(1)"],
  [",", "step(-1)"],
  [".", "step(1)"],
  ["Home", "seekToIndex(0)"],
  ["End", `seekToIndex(${FRAME_COUNT - 1})`],
  ["[", "change(speed, 0.5)"],
  ["]", "change(speed, 1.5)"],
  ["l", "change(loop, false)"],
  ["L", "change(loop, false)"], // Shift or Caps Lock
  ["?", "toggleHelp"], // Shift+/ on most layouts; Shift isn't a chord
];

test("each handled key maps to exactly one call", () => {
  for (const [key, expected] of cases) {
    const { engine, keys, calls } = makeEngine();
    const handled = handleControlKey({ key }, engine, keys);
    assert.equal(handled, true, `"${key}" is reported handled`);
    assert.deepEqual(calls, [expected], `"${key}" maps to exactly ${expected}`);
  }
});

test("unrelated keys are not handled and touch the engine not at all", () => {
  for (const key of ["a", "Enter", "Escape", "Tab", "ArrowUp", "ArrowDown", "<", ">"]) {
    const { engine, keys, calls } = makeEngine();
    const handled = handleControlKey({ key }, engine, keys);
    assert.equal(handled, false, `"${key}" is not handled`);
    assert.deepEqual(calls, [], `"${key}" leaves the engine untouched`);
  }
});

// Held down, Space repeats. Its repeats are consumed, so they don't scroll the
// page, but only the press itself toggles. Holding an arrow keeps stepping.
test("holding Space toggles once, and holding an arrow keeps stepping", () => {
  const { engine, keys, calls } = makeEngine();
  for (const key of [" ", "ArrowRight"]) {
    for (const repeat of [false, true, true]) {
      assert.equal(handleControlKey({ key, repeat }, engine, keys), true, `"${key}" is handled`);
    }
  }
  assert.deepEqual(calls, ["toggle", "step(1)", "step(1)", "step(1)"]);
});

// Cmd+[ / Alt+← go back a page, Ctrl+Space switches input method and so on: a
// chord is never ours, whatever key it carries, and must not be preventDefaulted.
test("Ctrl, Cmd and Alt chords belong to the browser", () => {
  for (const modifier of ["ctrlKey", "metaKey", "altKey"] as const) {
    for (const [key] of cases) {
      const { engine, keys, calls } = makeEngine();
      const handled = handleControlKey({ key, [modifier]: true }, engine, keys);
      assert.equal(handled, false, `${modifier} + "${key}" is not handled`);
      assert.deepEqual(calls, [], `${modifier} + "${key}" leaves the engine untouched`);
    }
  }
});

// Windows reports AltGr as Ctrl+Alt; `key` is still the character typed.
test("AltGr is how some layouts type a key, not a chord", () => {
  const { engine, keys, calls } = makeEngine();
  const altGr = (k: string) => k === "AltGraph";
  const handled = handleControlKey(
    { key: "]", ctrlKey: true, altKey: true, getModifierState: altGr },
    engine,
    keys,
  );
  assert.equal(handled, true, "an AltGr-typed key is handled");
  assert.deepEqual(calls, ["change(speed, 1.5)"]);
});

test("Shift alone doesn't stop a shortcut", () => {
  const { engine, keys, calls } = makeEngine();
  const shifted = { key: "ArrowRight", shiftKey: true };
  assert.equal(handleControlKey(shifted, engine, keys), true, "Shift+ArrowRight is handled");
  assert.deepEqual(calls, ["step(1)"], "Shift+ArrowRight still steps");
});

// Regression guard: End must seek to whatever the engine currently reports as
// its last frame, not a captured constant.
test("End reads the live frame count off the engine", () => {
  const { engine, keys, calls } = makeEngine();
  engine.state.frameCount = 1234;
  handleControlKey({ key: "End" }, engine, keys);
  assert.deepEqual(calls, ["seekToIndex(1233)"], "End uses the live frame count");
});

// Presets: 0.25, 0.5, 1, 1.5, 2, 4. A rate between two (not one the menu can
// set, but the keymap shouldn't depend on that) moves to the next preset in
// the direction pressed.
test("[ and ] walk the menu's speed presets and stop at the ends", () => {
  const speedCases: Array<[number, string, number]> = [
    [1, "]", 1.5],
    [2, "]", 4],
    [4, "]", 4], // already fastest: stays, but the key is still consumed
    [1, "[", 0.5],
    [0.5, "[", 0.25],
    [0.25, "[", 0.25], // already slowest
    [1.2, "]", 1.5],
    [1.2, "[", 1],
  ];
  for (const [speed, key, expected] of speedCases) {
    const { engine, keys, calls } = makeEngine({ loop: true, speed });
    assert.equal(handleControlKey({ key }, engine, keys), true, `"${key}" at ${speed}× is handled`);
    assert.deepEqual(calls, [`change(speed, ${expected})`], `"${key}" at ${speed}× → ${expected}×`);
  }
});

test("L flips the Loop setting from whatever it is", () => {
  const { engine, keys, calls } = makeEngine({ loop: false, speed: 1 });
  handleControlKey({ key: "l" }, engine, keys);
  assert.deepEqual(calls, ["change(loop, true)"], "L turns a stopped loop back on");
});

// The arrow glyphs and "Space" are how the help spells key values.
test("every key the map handles is in the help, and the reverse", () => {
  const spelled: Record<string, string> = { "←": "ArrowLeft", "→": "ArrowRight", Space: " " };
  const listed = SHORTCUTS.flatMap((s) => s.keys).map((k) => spelled[k] ?? k);
  const handled = cases.map(([key]) => key).filter((k) => k !== "Spacebar" && k !== "l");
  assert.deepEqual(
    listed.toSorted(),
    handled.toSorted(),
    "the help lists exactly the handled keys",
  );
});
