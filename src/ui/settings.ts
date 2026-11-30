// Playback settings: the data-driven model behind the settings cog menu.
//
// The menu is described by data, not hand-written JSX: each feature is one entry
// in SETTINGS_CONFIG plus its behaviour in applySettings — <SettingsMenu> renders
// whatever entries it's given.
//
// Settings are intentionally NOT persisted. They live in <Controls> local state
// (seeded by initialSettings); the controls are re-created per image and unmounted
// when the player is torn down, so values reset to their defaults every time the
// overlay disappears. Defaults can be source-derived (see `deriveDefault`).
import type { Engine } from "../engine/types";

/** A single setting's value. Discrete choices (and toggles) cover the menu UI. */
export type SettingValue = string | number | boolean;

/** One selectable choice shown inside an entry's sub-panel. */
export interface SettingsOption {
  value: SettingValue;
  label: string;
}

/**
 * One menu entry.
 * - `toggle`: an inline on/off row (boolean value); no sub-panel.
 * - `options`: a row that opens a sub-panel of {@link SettingsOption} choices.
 */
export interface SettingsEntry {
  /** Stable key; also the field name under which the value is stored. */
  id: string;
  /** Row label, e.g. "Loop" or "Playback speed". */
  label: string;
  kind: "toggle" | "options";
  /** Default value when no per-source default applies. */
  default: SettingValue;
  /** Choices for `kind: "options"` (ignored for toggles). */
  options?: SettingsOption[];
  /**
   * Optional radio-like grouping: turning one toggle in a group ON clears the
   * other toggles sharing the same group id (see {@link changeSetting}).
   */
  exclusiveGroup?: string;
  /**
   * Optional per-source default, computed from the engine at mount time (e.g.
   * loop derived from the image's own loop setting). Falls back to `default`.
   */
  deriveDefault?: (engine: Engine) => SettingValue;
  /** The bar's keyboard shortcut for this setting, for `aria-keyshortcuts`. */
  shortcuts?: string;
}

/** Current values, keyed by entry id. */
export type Settings = Record<string, SettingValue>;

/** The menu definition. Append an entry here to surface a new setting. */
export const SETTINGS_CONFIG: SettingsEntry[] = [
  {
    id: "loop",
    label: "Loop",
    kind: "toggle",
    default: true,
    // The engine is seeded with the image's own repeat count (content pipeline),
    // so the toggle starts matching how the image normally plays: on when it
    // repeats at all. It is an override, not a mirror — a GIF that says "play 3
    // times" shows Loop on and stops after the third, and turning the toggle off
    // and back on trades the declared count for forever.
    deriveDefault: (engine) => engine.state.loop,
    shortcuts: "L",
  },
  {
    id: "reverse",
    label: "Reverse",
    kind: "toggle",
    default: false,
    exclusiveGroup: "direction",
  },
  {
    id: "pingpong",
    label: "Ping Pong",
    kind: "toggle",
    default: false,
    exclusiveGroup: "direction",
  },
  {
    id: "speed",
    label: "Speed",
    kind: "options",
    default: 1,
    shortcuts: "[ ]",
    options: [
      { value: 0.25, label: "0.25×" },
      { value: 0.5, label: "0.5×" },
      { value: 1, label: "Normal" },
      { value: 1.5, label: "1.5×" },
      { value: 2, label: "2×" },
      { value: 4, label: "4×" },
    ],
  },
];

/** Build the initial settings for a freshly-mounted player. */
export function initialSettings(engine: Engine): Settings {
  return Object.fromEntries(
    SETTINGS_CONFIG.map((entry) => [
      entry.id,
      entry.deriveDefault ? entry.deriveDefault(engine) : entry.default,
    ]),
  );
}

/**
 * Produce the next settings after a single change, applying any radio-like
 * exclusivity. Turning an `exclusiveGroup` toggle ON clears the other toggles in
 * its group (e.g. Reverse and Ping Pong can't both be on). Pure: returns a new
 * object, so it slots straight into a `setSettings` updater.
 */
export function changeSetting(
  config: SettingsEntry[],
  settings: Settings,
  id: string,
  value: SettingValue,
): Settings {
  const next: Settings = { ...settings, [id]: value };
  const entry = config.find((e) => e.id === id);
  if (entry?.exclusiveGroup && value === true) {
    for (const other of config) {
      if (other.id !== id && other.exclusiveGroup === entry.exclusiveGroup) {
        next[other.id] = false;
      }
    }
  }
  return next;
}

/** Human-readable text for an entry's current value (the matching option label). */
export function valueLabel(entry: SettingsEntry, value: SettingValue | undefined): string {
  const option = entry.options?.find((o) => o.value === value);
  if (option) return option.label;
  return value === undefined ? "" : String(value);
}

/**
 * Apply settings to the engine — the single seam where settings drive playback.
 * Each feature reads its value and drives the engine here.
 */
export function applySettings(engine: Engine, settings: Settings): void {
  engine.setLoop(settings.loop === true);
  engine.setSpeed(typeof settings.speed === "number" ? settings.speed : 1);
  engine.setReverse(settings.reverse === true);
  engine.setPingPong(settings.pingpong === true);
}

/**
 * The speed one preset up (`direction` 1) or down (-1) from `current`, for the
 * keyboard's `[` and `]`. It walks the same presets the Speed sub-panel offers,
 * so a key never lands on a rate the menu can't show, and stops at either end
 * rather than wrapping: a slow-motion user tapping `[` once too often should
 * stay at the slowest rate, not jump to the fastest. A rate between presets
 * moves to the nearest one in that direction.
 */
export function stepSpeed(current: SettingValue | undefined, direction: 1 | -1): number {
  // In ascending order, as the sub-panel lists them.
  const rates = (SETTINGS_CONFIG.find((e) => e.id === "speed")?.options ?? [])
    .map((o) => o.value)
    .filter((v): v is number => typeof v === "number");
  const rate = typeof current === "number" ? current : 1;
  if (direction === 1) return rates.find((r) => r > rate) ?? rates.at(-1) ?? rate;
  // The first preset at or above the rate; the one before it is the next down.
  const atOrAbove = rates.findIndex((r) => r >= rate);
  const below = atOrAbove === -1 ? rates.length - 1 : Math.max(atOrAbove - 1, 0);
  return rates[below] ?? rate;
}

/**
 * A short description of a setting's value, e.g. "Loop off" or "Speed: 1.5×",
 * for the bar to confirm a change made from the keyboard, where the menu that
 * would otherwise show it is closed.
 */
export function describeSetting(entry: SettingsEntry, value: SettingValue | undefined): string {
  if (entry.kind === "toggle") return `${entry.label} ${value === true ? "on" : "off"}`;
  return `${entry.label}: ${valueLabel(entry, value)}`;
}
