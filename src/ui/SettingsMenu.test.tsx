// Component test for <SettingsMenu>. Driven with mock configs (options + toggle)
// so the component's behaviour is verified independently of the live
// SETTINGS_CONFIG. Same harness as the other UI tests: jsdom + preact
// render/act, plain node:assert.
import "../test/setup-dom.ts";
import assert from "node:assert/strict";

import { render } from "preact";
import { act } from "preact/test-utils";
import { afterAll, beforeAll, describe, test } from "vitest";

import type { Settings, SettingsEntry, SettingValue } from "./settings.ts";
import { SettingsMenu } from "./SettingsMenu.tsx";

const config: SettingsEntry[] = [
  {
    id: "speed",
    label: "Speed",
    kind: "options",
    default: 1,
    options: [
      { value: 0.5, label: "0.5×" },
      { value: 1, label: "Normal" },
      { value: 2, label: "2×" },
    ],
  },
];

let settings: Settings = { speed: 1 };
const changes: Array<[string, SettingValue]> = [];
const onChange = (id: string, value: SettingValue): void => {
  changes.push([id, value]);
  settings = { ...settings, [id]: value };
};

const container = document.createElement("div");
document.body.appendChild(container);

const renderMenu = async (): Promise<void> => {
  await act(() => {
    render(<SettingsMenu config={config} settings={settings} onChange={onChange} />, container);
  });
};

const rows = () => Array.from(container.querySelectorAll<HTMLElement>("button.menu-row"));
const text = () => container.textContent ?? "";
const radios = () => Array.from(container.querySelectorAll('[role="menuitemradio"]'));

// Each case builds on the panel and value the one before it left behind.
describe("an options entry opens a sub-panel and sets its value", () => {
  test("the main panel shows one row with the label and current value", async () => {
    await renderMenu();

    // Main panel: one row showing label + current value, marked as a menuitem.
    assert.equal(rows().length, 1, "one main-menu row");
    assert.equal(
      container.querySelector('[role="menu"]')?.getAttribute("aria-label"),
      "Settings",
      "main panel is a labelled menu",
    );
    assert.match(text(), /Speed/, "row shows the entry label");
    assert.match(text(), /Normal/, "row shows the current value");
    assert.equal(rows()[0]!.getAttribute("role"), "menuitem", "main row is menuitem");
  });

  test("the sub-panel lists the options with the current one checked", async () => {
    // Open the sub-panel.
    await act(() => rows()[0]!.click());
    assert.equal(radios().length, 3, "sub-panel lists the three options");
    const checked = radios().filter((r) => r.getAttribute("aria-checked") === "true");
    assert.equal(checked.length, 1, "exactly one option is checked");
    assert.match(checked[0]!.textContent ?? "", /Normal/, "Normal is checked");

    const menu = container.querySelector('[role="menu"]')!;
    assert.equal(menu.getAttribute("aria-label"), "Speed", "the sub-panel is named for its entry");
    assert.deepEqual(
      Array.from(menu.children, (row) => row.getAttribute("role")),
      ["menuitem", "menuitemradio", "menuitemradio", "menuitemradio"],
      "every row is a menu item, the back header included",
    );
  });

  test("choosing an option reports it and returns to the main panel", async () => {
    // Select a new option → onChange fires; the panel returns to the main list.
    const twoX = radios().find((r) => (r.textContent ?? "").includes("2×"))!;
    await act(() => (twoX as HTMLElement).click());
    assert.deepEqual(changes.at(-1), ["speed", 2], "onChange got the new value");

    // Re-render with the parent-owned value, as <Controls> would.
    await renderMenu();
    assert.equal(rows().length, 1, "returned to the main panel after choosing");
    assert.match(text(), /2×/, "main row reflects the new value");
  });

  test("the back header returns to main without making a change", async () => {
    await act(() => rows()[0]!.click());
    const back = container.querySelector("button.menu-back") as HTMLElement;
    assert.ok(back, "sub-panel has a back button");
    const before = changes.length;
    await act(() => back.click());
    assert.equal(rows().length, 1, "back returns to the main panel");
    assert.equal(changes.length, before, "back makes no changes");
  });
});

const toggleConfig: SettingsEntry[] = [
  { id: "loop", label: "Loop", kind: "toggle", default: true },
];
let toggleSettings: Settings = { loop: true };
const toggleChanges: Array<[string, SettingValue]> = [];
const renderToggle = async (): Promise<void> => {
  await act(() => {
    render(
      <SettingsMenu
        config={toggleConfig}
        settings={toggleSettings}
        onChange={(id, value) => {
          toggleChanges.push([id, value]);
          toggleSettings = { ...toggleSettings, [id]: value };
        }}
      />,
      container,
    );
  });
};

const toggleRow = () => container.querySelector('[role="menuitemcheckbox"]') as HTMLElement;

test("toggle entries flip in place (no sub-panel)", async () => {
  await renderToggle();
  assert.ok(toggleRow(), "toggle renders as a menuitemcheckbox (no sub-panel)");
  assert.equal(toggleRow().getAttribute("aria-checked"), "true", "starts checked");

  await act(() => toggleRow().click());
  assert.deepEqual(toggleChanges.at(-1), ["loop", false], "click flips to false");
  await renderToggle();
  assert.equal(toggleRow().getAttribute("aria-checked"), "false", "now unchecked");
});

const ran: string[] = [];
const renderWithActions = async (entries: SettingsEntry[]): Promise<void> => {
  await act(() => {
    render(
      <SettingsMenu
        config={entries}
        settings={{ loop: true }}
        onChange={() => {}}
        actions={[
          { id: "copy", label: "Copy frame", run: () => ran.push("copy") },
          { id: "save", label: "Save frame…", run: () => ran.push("save") },
        ]}
      />,
      container,
    );
  });
};

const actionRow = (label: string) =>
  rows().find((r) => (r.textContent ?? "").includes(label)) as HTMLElement;

// Actions are one-shot rows below the settings, separated by a rule so the two
// kinds of row don't read as one list.
test("action rows sit below a rule and run when picked", async () => {
  await renderWithActions(toggleConfig);
  assert.equal(rows().length, 3, "the toggle plus the two actions");
  assert.ok(container.querySelector('[role="separator"]'), "a rule divides settings from actions");
  assert.equal(actionRow("Copy frame").getAttribute("role"), "menuitem", "actions are menuitems");
  assert.equal(
    actionRow("Copy frame").getAttribute("aria-checked"),
    null,
    "an action holds no value, so it is not checkable",
  );

  await act(() => actionRow("Save frame…").click());
  assert.deepEqual(ran, ["save"], "picking a row runs that action");
});

// The "No settings" placeholder is for a genuinely empty menu, and no rule is
// drawn with nothing above it.
test("actions alone still make a menu", async () => {
  await renderWithActions([]);
  assert.equal(rows().length, 2, "just the actions");
  assert.equal(container.querySelector(".menu-empty"), null, "not treated as empty");
  assert.equal(
    container.querySelector('[role="separator"]'),
    null,
    "no rule with nothing above it",
  );
});

// Menu keyboard semantics:
// `role="menu"` promises Up/Down/Home/End between rows and Right/Left in and out
// of a sub-panel, plus roving tabindex so Tab leaves rather than walks the menu.
// A fresh container, because the menu focuses its first row on MOUNT — which is
// what opening it is, and re-rendering into `container` would only diff the
// instance that is already there.
const navBox = document.createElement("div");
document.body.appendChild(navBox);

const navConfig: SettingsEntry[] = [
  { id: "loop", label: "Loop", kind: "toggle", default: true },
  ...config, // "speed", which owns a sub-panel
];
let navSettings: Settings = { loop: true, speed: 1 };
const renderNav = async (): Promise<void> => {
  await act(() => {
    render(
      <SettingsMenu
        config={navConfig}
        settings={navSettings}
        onChange={(id, value) => {
          navSettings = { ...navSettings, [id]: value };
          // Re-entrant, from inside the `act()` this very call is running in,
          // and `onChange` is synchronous — so this is the one render that
          // can't be awaited. `act()` has already flushed by the time it
          // returns, so the discarded promise carries nothing.
          void renderNav();
        }}
        actions={[{ id: "copy", label: "Copy frame", run: () => {} }]}
      />,
      navBox,
    );
  });
};

const navRows = () => Array.from(navBox.querySelectorAll<HTMLElement>("button.menu-row"));
/** The row that currently holds focus, by identity — not by matching text. */
const focused = () => navRows().find((r) => r === document.activeElement);
const focusedText = () => focused()?.textContent ?? "(nothing focused)";
/** Rows in the tab order; roving tabindex keeps this to exactly one. */
const tabStops = () => navRows().filter((r) => r.tabIndex === 0);

/** Press `key` on whichever row holds focus. */
const key = async (name: string) => {
  const event = new window.KeyboardEvent("keydown", {
    key: name,
    bubbles: true,
    cancelable: true,
  });
  await act(() => void (focused() ?? navBox).dispatchEvent(event));
  return event;
};

// Each case builds on where the one before it left focus.
describe("the menu follows menu keyboard semantics", () => {
  beforeAll(() => render(null, container));
  afterAll(() => {
    render(null, navBox);
    navBox.remove();
  });

  test("focus starts on the first row, the only tab stop", async () => {
    await renderNav();
    // Opening the menu is this component mounting, so it focuses its own first row —
    // <Controls> no longer has to reach in and do it.
    assert.equal(navRows().length, 3, "two settings plus one action");
    assert.match(focusedText(), /Loop/, "focus starts on the first row");
    assert.deepEqual(tabStops(), [focused()], "the focused row is the only tab stop");
  });

  test("arrow keys, Home and End move between rows", async () => {
    const down = await key("ArrowDown");
    assert.match(focusedText(), /Speed/, "ArrowDown moves to the next row");
    assert.equal(down.defaultPrevented, true, "and is consumed, so the page can't scroll");

    await key("ArrowDown");
    assert.match(focusedText(), /Copy frame/, "ArrowDown reaches the action rows");
    await key("ArrowDown");
    assert.match(focusedText(), /Loop/, "ArrowDown wraps at the end");
    await key("ArrowUp");
    assert.match(focusedText(), /Copy frame/, "ArrowUp wraps at the start");
    await key("Home");
    assert.match(focusedText(), /Loop/, "Home goes to the first row");
    await key("End");
    assert.match(focusedText(), /Copy frame/, "End goes to the last row");
    assert.deepEqual(tabStops(), [focused()], "still exactly one tab stop after moving");
  });

  // Right enters the sub-panel of the row that owns one and lands on the current
  // choice; Left comes back out, onto the row it was opened from.
  test("ArrowRight enters a sub-panel and ArrowLeft leaves it", async () => {
    await key("Home");
    await key("ArrowDown"); // Speed
    const right = await key("ArrowRight");
    assert.equal(right.defaultPrevented, true, "ArrowRight is consumed");
    assert.equal(navBox.querySelectorAll('[role="menuitemradio"]').length, 3, "sub-panel opened");
    assert.match(focusedText(), /Normal/, "focus lands on the current choice");
    await key("ArrowLeft");
    assert.equal(navBox.querySelector('[role="menuitemradio"]'), null, "ArrowLeft returns to main");
    assert.match(focusedText(), /Speed/, "…onto the row the sub-panel was opened from");
  });

  test("the back header is a row like the others", async () => {
    await key("ArrowRight"); // from Speed
    await key("Home");
    const back = focused();
    assert.equal(back?.getAttribute("aria-label"), "Back", "Home goes to the back header");
    assert.deepEqual(tabStops(), [back], "which is then the only tab stop");
    await key("ArrowUp");
    assert.match(focusedText(), /2×/, "ArrowUp wraps from it to the last choice");
    await key("ArrowDown");
    assert.equal(focused(), back, "and ArrowDown back to it");
    await act(() => back.click());
    assert.match(focusedText(), /Speed/, "picking it lands on the row that opened the sub-panel");
  });

  // A row with no sub-panel has nothing to enter, so the key is left alone.
  test("ArrowRight on a row with no sub-panel is left alone", async () => {
    await key("Home"); // Loop
    const noPanel = await key("ArrowRight");
    assert.equal(
      navBox.querySelector('[role="menuitemradio"]'),
      null,
      "ArrowRight on a toggle opens nothing",
    );
    assert.equal(noPanel.defaultPrevented, false, "and is not consumed");
  });
});
