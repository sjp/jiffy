// Component test for <Controls>, rendered in jsdom. `act` (from preact, no
// extra dep) flushes renders + effects so assertions see the updated DOM. The
// engine uses an injected clock so no real rAF runs.
import "../test/setup-dom.ts";
import assert from "node:assert/strict";

import { render } from "preact";
import { act } from "preact/test-utils";
import { afterAll, beforeAll, describe, test } from "vitest";

import { createEngine, type EngineClock } from "../engine/engine.ts";
import { Controls, type FrameActions } from "./Controls.tsx";

// Clock whose scheduled callback never fires: play() flips `playing` but the
// loop never advances, keeping the test deterministic.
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

const container = document.createElement("div");
document.body.appendChild(container);

// Each case builds on what the one before left behind: the engine state, the
// speed set from the keyboard, the menu left open or closed.
describe("the controls bar drives the engine", () => {
  const buttons = () => Array.from(container.querySelectorAll("button"));
  const text = () => container.textContent ?? "";
  let prev: HTMLButtonElement | undefined;
  let toggle: HTMLButtonElement | undefined;
  let next: HTMLButtonElement | undefined;
  let bar: HTMLElement;

  beforeAll(async () => {
    await act(() => {
      render(<Controls engine={engine} />, container);
    });
    [prev, toggle, next] = buttons();
    bar = container.querySelector(".bar") as HTMLElement;
  });
  afterAll(() => render(null, container));

  const press = async (key: string, init: KeyboardEventInit = {}, target: Element = bar) => {
    const event = new window.KeyboardEvent("keydown", {
      ...init,
      key,
      bubbles: true,
      cancelable: true,
    });
    await act(() => {
      target.dispatchEvent(event);
    });
    return event;
  };

  const help = () => container.querySelector<HTMLElement>('[role="dialog"]');
  const rowLabelled = (label: string) =>
    buttons().find((b) => (b.textContent ?? "").includes(label));
  const loopToggle = () => container.querySelector('[role="menuitemcheckbox"]') as HTMLElement;
  let cog: HTMLButtonElement;

  test("the buttons play, pause and step", async () => {
    assert.equal(buttons().length, 4, "prev / play-pause / next / settings cog");

    // Initial: paused, frame 1 of 3.
    assert.equal(toggle!.getAttribute("aria-label"), "Play", "starts paused");
    assert.match(text(), /1 \/ 3/, "readout shows 1 / 3");

    // Toggle → plays; icon/label reflects state via the subscription.
    await act(() => toggle!.click());
    assert.equal(engine.state.playing, true, "clicking toggle plays");
    assert.equal(toggle!.getAttribute("aria-label"), "Pause", "icon reflects playing");

    // Next → steps one frame and pauses (stepping is exact + paused).
    await act(() => next!.click());
    assert.equal(engine.state.index, 1, "next steps one frame");
    assert.equal(engine.state.playing, false, "stepping pauses");
    assert.match(text(), /2 \/ 3/, "readout updates to 2 / 3");

    // Prev → steps back.
    await act(() => prev!.click());
    assert.equal(engine.state.index, 0, "prev steps back");
    assert.match(text(), /1 \/ 3/, "readout back to 1 / 3");
  });

  // Shortcuts are scoped to the focusable bar (not document), so they only fire
  // when the controls have focus. Space toggles + preventDefaults (no page
  // scroll); arrows step. State starts paused on frame 1 after the steps above.
  test("keyboard shortcuts toggle and step", async () => {
    assert.equal(bar.tabIndex, 0, "controls bar is focusable");

    const space = await press(" ");
    assert.equal(engine.state.playing, true, "Space toggles play");
    assert.equal(space.defaultPrevented, true, "Space is preventDefault-ed (no page scroll)");

    await press("ArrowRight");
    assert.equal(engine.state.index, 1, "ArrowRight steps forward");
    assert.equal(engine.state.playing, false, "stepping pauses");

    await press("ArrowLeft");
    assert.equal(engine.state.index, 0, "ArrowLeft steps back");

    // Unrelated keys are left for the page/browser.
    const other = await press("a");
    assert.equal(other.defaultPrevented, false, "unrelated keys are not consumed");

    await press(".");
    assert.equal(engine.state.index, 1, ". steps forward");
    await press(",");
    assert.equal(engine.state.index, 0, ", steps back");
  });

  // jsdom doesn't turn Space into a click, so what can be checked here is that
  // the keydown is left alone, which is what lets a browser do it. The smoke
  // test presses the real key.
  test("Space is left to a focused button, and toggles from anywhere else", async () => {
    for (const button of buttons()) {
      const label = button.getAttribute("aria-label");
      const space = await press(" ", {}, button);
      assert.equal(space.defaultPrevented, false, `Space on ${label} is left to the browser`);
      assert.equal(engine.state.playing, false, `…and doesn't play from ${label} by itself`);
    }

    const scrubber = container.querySelector(".scrubber")!;
    const space = await press(" ", {}, scrubber);
    assert.equal(engine.state.playing, true, "Space on the scrubber toggles play");
    assert.equal(space.defaultPrevented, true, "…and doesn't scroll the page");

    // Only Space: the other shortcuts still work with a button focused.
    await press("ArrowRight", {}, next);
    assert.equal(engine.state.index, 1, "ArrowRight on a button steps forward");
    await press("ArrowLeft", {}, next);
    assert.equal(engine.state.index, 0, "ArrowLeft on a button steps back");
  });

  // Speed and loop keys change the settings the menu shows, and the bar says
  // what they became, since the menu is closed.
  test("speed and loop keys say what they changed", async () => {
    const status = () => container.querySelector('[role="status"]')?.textContent ?? "";
    assert.equal(status(), "", "no status until a setting changes");

    const faster = await press("]");
    assert.equal(faster.defaultPrevented, true, "] is consumed");
    assert.equal(engine.state.speed, 1.5, "] steps up to the next preset");
    assert.equal(status(), "Speed: 1.5×", "…and says so");
    await press("[");
    assert.equal(engine.state.speed, 1, "[ steps back down");
    assert.equal(status(), "Speed: Normal");

    await press("l");
    assert.equal(engine.state.loop, false, "L turns looping off");
    assert.equal(status(), "Loop off");
    await press("L");
    assert.equal(engine.state.loop, true, "…and Shift+L back on");
    assert.equal(status(), "Loop on");
  });

  // Chords are the browser's: Cmd+] is Forward on macOS, Ctrl+L the address bar.
  test("chords are left for the browser", async () => {
    for (const [key, init] of [
      ["]", { metaKey: true }],
      ["l", { ctrlKey: true }],
      [".", { altKey: true }],
    ] as const) {
      const chord = await press(key, init);
      assert.equal(chord.defaultPrevented, false, `${JSON.stringify(init)} + ${key} is left alone`);
    }
    assert.equal(engine.state.speed, 1, "a chord doesn't change speed");
    assert.equal(engine.state.loop, true, "…or loop");
    assert.equal(engine.state.index, 0, "…or step");
  });

  // `?` opens the shortcuts help as a dialog that takes the focus; the
  // shortcuts still work while it's up, and `?` or Escape put the focus back on
  // the bar.
  test("? opens the shortcuts help, which gives the focus back", async () => {
    assert.equal(help(), null, "no help until asked for");
    const question = await press("?", { shiftKey: true });
    assert.equal(question.defaultPrevented, true, "? is consumed");
    assert.ok(help(), "? opens the help");
    assert.equal(help()!.getAttribute("aria-label"), "Keyboard shortcuts", "…a named dialog");
    assert.equal(document.activeElement, help(), "…which takes the focus");
    assert.match(help()!.textContent ?? "", /Loop on \/ off/, "…and lists the shortcuts");

    const fromHelp = new window.KeyboardEvent("keydown", { key: ".", bubbles: true });
    await act(() => {
      help()!.dispatchEvent(fromHelp);
    });
    assert.equal(engine.state.index, 1, "shortcuts still work with the help focused");
    await act(() => engine.seekToIndex(0));

    await act(() => {
      help()!.dispatchEvent(new window.KeyboardEvent("keydown", { key: "?", bubbles: true }));
    });
    assert.equal(help(), null, "? again closes it");
    assert.equal(document.activeElement, bar, "…and the focus goes back to the bar");

    await press("?");
    await act(() => {
      help()!.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    assert.equal(help(), null, "Escape closes it too");
    assert.equal(document.activeElement, bar, "…back to the bar");

    await press("?");
    await act(() => buttons()[0]!.focus());
    assert.equal(help(), null, "focus moving elsewhere dismisses it");
    assert.equal(document.activeElement, buttons()[0], "…without pulling the focus back");
  });

  test("the buttons advertise the keys that do what they do", async () => {
    assert.equal(prev!.getAttribute("aria-keyshortcuts"), "ArrowLeft ,");
    assert.equal(toggle!.getAttribute("aria-keyshortcuts"), "Space");
    assert.equal(next!.getAttribute("aria-keyshortcuts"), "ArrowRight .");
    assert.equal(bar.getAttribute("aria-keyshortcuts"), "?");
  });

  // The cog is always present; clicking it opens a popover menu, Escape closes it.
  test("the cog opens the settings menu", async () => {
    // Leave a speed set from the keyboard, to check the menu shows it.
    await press("]");

    cog = buttons().find((b) => b.getAttribute("aria-label") === "Settings")!;
    assert.ok(cog, "settings cog button exists");
    assert.equal(cog.getAttribute("aria-haspopup"), "menu", "cog advertises a menu");
    assert.equal(cog.getAttribute("aria-expanded"), "false", "menu starts closed");
    assert.equal(container.querySelector('[role="menu"]'), null, "no popover while closed");

    await act(() => cog.click());
    assert.equal(cog.getAttribute("aria-expanded"), "true", "cog click opens menu");
    assert.ok(container.querySelector('[role="menu"]'), "popover appears");

    // The menu shows what the keys left behind.
    assert.ok(
      buttons().some((b) => /Speed\s*1\.5×/.test(b.textContent ?? "")),
      "the menu's Speed row matches the keyboard's last change",
    );
  });

  // The Loop toggle drives the engine. It starts on (engine loops by default);
  // clicking it turns looping off, clicking again turns it back on.
  test("the Loop toggle drives the engine", async () => {
    assert.ok(loopToggle(), "menu has a Loop toggle");
    assert.equal(engine.state.loop, true, "engine loops by default");
    assert.equal(loopToggle().getAttribute("aria-checked"), "true", "toggle is on");

    await act(() => loopToggle().click());
    assert.equal(engine.state.loop, false, "toggling Loop off disables engine loop");
    assert.equal(loopToggle().getAttribute("aria-checked"), "false", "toggle is off");

    await act(() => loopToggle().click());
    assert.equal(engine.state.loop, true, "toggling Loop on re-enables engine loop");
  });

  // The Speed entry opens a sub-panel of rates and drives engine.setSpeed. It
  // is at 1.5×, from the keyboard above; picking 2× updates the engine and returns to the main
  // panel.
  test("the Speed sub-panel drives the engine", async () => {
    const speedRow = buttons().find((b) => (b.textContent ?? "").includes("Speed")) as HTMLElement;
    assert.ok(speedRow, "menu has a Speed row");
    assert.equal(engine.state.speed, 1.5, "engine speed is the keyboard's 1.5×");

    await act(() => speedRow.click());
    const twoX = Array.from(container.querySelectorAll('[role="menuitemradio"]')).find((r) =>
      (r.textContent ?? "").includes("2×"),
    ) as HTMLElement;
    assert.ok(twoX, "sub-panel lists a 2× option");

    await act(() => twoX.click());
    assert.equal(engine.state.speed, 2, "selecting 2× sets engine speed");
    assert.ok(loopToggle(), "returned to the main panel after choosing a speed");
  });

  // Changing panels removes the row that was used. Chromium reports a removed
  // element that has the focus as losing it to nowhere, other browsers may report
  // nothing, and jsdom is one of those, so the report is made here.
  test("stays open, with the focus, while its panels change", async () => {
    const menu = () => container.querySelector<HTMLElement>('[role="menu"]');
    const focusedText = () => document.activeElement?.textContent ?? "";
    const row = (label: string) => rowLabelled(label)!;
    const proto = window.Element.prototype;
    const realRemove = Object.getOwnPropertyDescriptor(proto, "remove")!;
    const removedWithFocus: string[] = [];
    proto.remove = function (this: Element) {
      const active = document.activeElement;
      if (active && this.contains(active)) {
        removedWithFocus.push(active.textContent ?? "");
        active.dispatchEvent(new window.FocusEvent("focusout", { bubbles: true }));
      }
      (realRemove.value as () => void).call(this);
    };
    try {
      await act(() => row("Speed").focus());
      await act(() => row("Speed").click());
      assert.equal(menu()?.getAttribute("aria-label"), "Speed", "Speed shows the speeds");
      assert.equal(focusedText(), "2×", "…on the current one");

      await act(() => row("4×").focus());
      await act(() => row("4×").click());
      assert.equal(menu()?.getAttribute("aria-label"), "Settings", "choosing goes back");
      assert.equal(focusedText(), "Speed4×", "…to the row that now says so");
      assert.equal(engine.state.speed, 4);

      await press("ArrowRight", {}, document.activeElement!);
      assert.equal(menu()?.getAttribute("aria-label"), "Speed", "ArrowRight opens it");
      await press("ArrowLeft", {}, document.activeElement!);
      assert.equal(menu()?.getAttribute("aria-label"), "Settings", "ArrowLeft goes back");

      await act(() => row("Speed").click());
      const back = container.querySelector<HTMLElement>(".menu-back")!;
      await act(() => back.focus());
      await act(() => back.click());
      assert.equal(menu()?.getAttribute("aria-label"), "Settings", "so does the header");
      assert.equal(focusedText(), "Speed4×");
      assert.deepEqual(removedWithFocus, [], "the focus was never on a row that went away");
    } finally {
      Object.defineProperty(proto, "remove", realRemove);
    }
  });

  // Reverse and Ping Pong are mutually-exclusive toggles that drive the engine.
  test("Reverse and Ping Pong are mutually exclusive", async () => {
    const checkboxes = () =>
      Array.from(container.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]'));
    const findToggle = (label: string): HTMLElement =>
      checkboxes().find((b) => (b.textContent ?? "").includes(label))!;
    const reverseToggle = () => findToggle("Reverse");
    const pingpongToggle = () => findToggle("Ping Pong");

    assert.ok(reverseToggle(), "menu has a Reverse toggle");
    assert.ok(pingpongToggle(), "menu has a Ping Pong toggle");
    assert.equal(engine.state.reverse, false, "reverse off by default");
    assert.equal(engine.state.pingpong, false, "ping-pong off by default");

    await act(() => reverseToggle().click());
    assert.equal(engine.state.reverse, true, "toggling Reverse drives the engine");

    // Turning on Ping Pong clears Reverse (mutual exclusivity).
    await act(() => pingpongToggle().click());
    assert.equal(engine.state.pingpong, true, "Ping Pong enabled");
    assert.equal(engine.state.reverse, false, "enabling Ping Pong clears Reverse");
    assert.equal(
      reverseToggle().getAttribute("aria-checked"),
      "false",
      "Reverse shows off after Ping Pong wins",
    );

    // …and vice versa.
    await act(() => reverseToggle().click());
    assert.equal(engine.state.reverse, true, "Reverse re-enabled");
    assert.equal(engine.state.pingpong, false, "enabling Reverse clears Ping Pong");
  });

  test("Escape closes the menu", async () => {
    await press("Escape");
    assert.equal(cog.getAttribute("aria-expanded"), "false", "Escape closes menu");
    assert.equal(container.querySelector('[role="menu"]'), null, "popover removed after Escape");
  });

  test("Shift+Tab out of the menu closes it, back to the cog", async () => {
    await act(() => cog.click());
    const forward = await press("Tab", {}, document.activeElement!);
    assert.equal(forward.defaultPrevented, false, "Tab is left to the browser");
    await press("Tab", { shiftKey: true }, document.activeElement!);
    assert.equal(container.querySelector('[role="menu"]'), null, "Shift+Tab closes the menu");
    assert.equal(document.activeElement, cog, "…and goes to the control before it");
  });

  test("the menu offers the shortcuts help", async () => {
    await act(() => cog.click());
    assert.equal(rowLabelled("Copy frame"), undefined, "no export rows without an exporter");
    assert.equal(
      rowLabelled("Keyboard shortcuts")?.getAttribute("aria-keyshortcuts"),
      "?",
      "the menu offers the shortcuts help, and names its key",
    );
    await act(() => rowLabelled("Keyboard shortcuts")!.click());
    assert.equal(cog.getAttribute("aria-expanded"), "false", "picking it closes the menu");
    assert.ok(help(), "…and opens the help");
    await act(() => {
      help()!.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
  });

  // Copy/save are menu rows rather than buttons in the bar, and they act on the
  // frame that's on screen at the moment they're picked.
  test("copy and save act on the frame on screen", async () => {
    const exported: Array<[string, number]> = [];
    const rerender = async (isUserEvent?: () => boolean): Promise<void> => {
      await act(() => {
        render(
          <Controls
            engine={engine}
            frameActions={{
              copy: (i) => exported.push(["copy", i]),
              save: (i) => exported.push(["save", i]),
            }}
            isUserEvent={isUserEvent}
          />,
          container,
        );
      });
    };

    // A scripted click is untrusted, and by default does nothing at all.
    await rerender();
    await act(() => cog.click());
    await act(() => rowLabelled("Copy frame")!.click());
    await act(() => rowLabelled("Save frame…")!.click());
    assert.deepEqual(exported, [], "a scripted click exports nothing");
    assert.equal(cog.getAttribute("aria-expanded"), "true", "and leaves the menu as it was");
    await act(() => cog.click());

    await rerender(() => true); // stand in for the user's clicks
    await act(() => engine.seekToIndex(2));

    await act(() => cog.click());
    await act(() => rowLabelled("Copy frame")!.click());
    assert.deepEqual(exported.at(-1), ["copy", 2], "copy acts on the frame on screen");
    assert.equal(cog.getAttribute("aria-expanded"), "false", "the menu closes after an action");

    await act(() => cog.click());
    await act(() => engine.seekToIndex(0));
    await act(() => rowLabelled("Save frame…")!.click());
    assert.deepEqual(exported.at(-1), ["save", 0], "save acts on the frame on screen");
  });

  // It opens upwards, but not off the top of the screen: near the top it opens
  // downwards, and either way it is held to the room it has. jsdom has no
  // layout, so the menu's anchor and its natural height are handed in.
  test("the menu stays on screen", async () => {
    const settingsBox = container.querySelector<HTMLElement>(".settings")!;
    const realScrollHeight = Object.getOwnPropertyDescriptor(
      window.Element.prototype,
      "scrollHeight",
    );
    let anchorTop = 0;
    settingsBox.getBoundingClientRect = () =>
      ({ top: anchorTop, bottom: anchorTop + 44, height: 44 }) as DOMRect;
    Object.defineProperty(window.Element.prototype, "scrollHeight", {
      configurable: true,
      get: () => 300,
    });
    try {
      const menu = () => container.querySelector<HTMLElement>(".menu")!;

      // jsdom's innerHeight is 768. 40px down: 24px of room above, 692 below.
      anchorTop = 40;
      await act(() => cog.click());
      assert.ok(menu().classList.contains("below"), "near the top, the menu opens downwards");
      assert.equal(menu().style.maxHeight, "min(60vh, 668px)", "…held to the room below");
      await press("Escape");

      anchorTop = 500;
      await act(() => cog.click());
      assert.ok(!menu().classList.contains("below"), "with room above, it opens upwards");
      assert.equal(menu().style.maxHeight, "min(60vh, 484px)", "…held to the room above");
      await press("Escape");
    } finally {
      delete (settingsBox as unknown as Record<string, unknown>).getBoundingClientRect;
      Object.defineProperty(window.Element.prototype, "scrollHeight", realScrollHeight!);
    }
  });
});

// The grip advertises itself as a button, so it has to be operable as one: it
// takes focus, the arrows nudge the bar (Shift for a single pixel) and
// Enter/Space snaps it back, all without leaking through to the bar's own
// shortcuts behind it. It shares the engine with the cases above but checks
// only what its own keys do to it.
test("the move handle is reachable from the keyboard", async () => {
  const nudges: Array<[number, number]> = [];
  let resets = 0;
  const gripBox = document.createElement("div");
  document.body.appendChild(gripBox);
  await act(() => {
    render(
      <Controls
        engine={engine}
        onDragStart={() => {}}
        onResetPosition={() => resets++}
        onNudge={(dx, dy) => nudges.push([dx, dy])}
      />,
      gripBox,
    );
  });

  const grip = gripBox.querySelector(".grip") as HTMLElement;
  assert.ok(grip, "the grip renders when a drag handler is supplied");
  assert.equal(grip.getAttribute("role"), "button", "it announces as a button");
  assert.equal(grip.tabIndex, 0, "…and, unlike before, it can actually be focused");

  const gripKey = async (name: string, shiftKey = false) => {
    const event = new window.KeyboardEvent("keydown", {
      key: name,
      shiftKey,
      bubbles: true,
      cancelable: true,
    });
    await act(() => {
      grip.dispatchEvent(event);
    });
    return event;
  };

  const gripBar = gripBox.querySelector(".bar") as HTMLElement;
  assert.equal(gripBar.getAttribute("role"), "group", "the bar is a named group");
  assert.ok(gripBar.getAttribute("aria-label"), "…so it doesn't announce as an unnamed one");

  const before = { index: engine.state.index, playing: engine.state.playing };
  const arrow = await gripKey("ArrowRight");
  assert.deepEqual(nudges.at(-1), [8, 0], "ArrowRight nudges the bar right");
  assert.equal(arrow.defaultPrevented, true, "the key is consumed");
  assert.equal(engine.state.index, before.index, "…and never reaches the frame-step shortcut");

  await gripKey("ArrowLeft");
  assert.deepEqual(nudges.at(-1), [-8, 0], "ArrowLeft nudges left");
  await gripKey("ArrowUp");
  assert.deepEqual(nudges.at(-1), [0, -8], "ArrowUp nudges up");
  await gripKey("ArrowDown", true);
  assert.deepEqual(nudges.at(-1), [0, 1], "Shift asks for a single-pixel step");

  await gripKey("Enter");
  assert.equal(resets, 1, "Enter resets the position, as a double-click does");
  await gripKey(" ");
  assert.equal(resets, 2, "Space does too");
  assert.equal(engine.state.playing, before.playing, "…and does not also toggle playback");

  // Anything the grip has no use for is left for the bar behind it.
  await gripKey("End");
  assert.equal(engine.state.index, 2, "a key the grip ignores still reaches the bar's shortcuts");
  const passed = await gripKey("q");
  assert.equal(passed.defaultPrevented, false, "and one neither wants is left for the page");

  render(null, gripBox);
  gripBox.remove();
});

// The engine notifies on every frame. The scrubber and the readout follow it,
// but the rest of the bar (its buttons, icons and menu rows) has nothing new
// to show and shouldn't be rebuilt. The export rows are built from
// `frameActions` on each render of the bar, so counting reads of it counts
// those renders.
test("only the clock re-renders per frame", async () => {
  let barRenders = 0;
  const counted: FrameActions = {
    get copy() {
      barRenders++;
      return () => {};
    },
    save: () => {},
  };
  const perFrame = document.createElement("div");
  document.body.appendChild(perFrame);
  engine.seekToIndex(0);
  await act(() => render(<Controls engine={engine} frameActions={counted} />, perFrame));
  const rendersAtStart = barRenders;
  const slider = perFrame.querySelector<HTMLInputElement>("input[type=range]")!;
  const frameText = () =>
    (perFrame.querySelector(".readout")?.textContent ?? "").replace(/\s+/g, " ");

  for (const t of [50, 120, 180, 250]) await act(() => engine.seekToTime(t));
  assert.equal(slider.value, "250", "the scrubber follows the clock");
  assert.match(frameText(), /3 \/ 3/, "the readout follows the clock");
  assert.equal(barRenders, rendersAtStart, "the rest of the bar doesn't re-render per frame");

  // What the bar does draw still updates: the play button follows `playing`.
  await act(() => engine.play());
  const playButton = perFrame.querySelector<HTMLButtonElement>('button[aria-label="Pause"]')!;
  assert.ok(playButton, "the play button follows playing");
  assert.equal(playButton.hasAttribute("aria-pressed"), false, "its label alone says the state");
  await act(() => engine.pause());
  assert.equal(playButton.getAttribute("aria-label"), "Play");

  render(null, perFrame);
  perFrame.remove();
});
