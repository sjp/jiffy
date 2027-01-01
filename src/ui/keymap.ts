// Keyboard shortcuts. Kept as a pure-ish function of (key, engine, settings) so
// it can be unit-tested without rendering and reused by the controls container.
//
// Most keys drive the engine directly. Speed and loop don't: they are settings
// the ⚙ menu shows, held by <Controls>, so their keys change the setting the
// way the menu does and let applySettings carry it to the engine. Driving the
// engine directly would leave the menu showing a stale value.
//
// Scoped to focus by design: the only caller attaches this to the controls'
// `onKeyDown`, never to `window`/`document`, so two controlled GIFs on a page
// don't both respond to one keypress and normal typing in inputs is unaffected.
import type { Engine } from "../engine/types";
import type { Settings, SettingValue } from "./settings";
import { stepSpeed } from "./settings";

/**
 * The parts of a keydown the map reads. A real `KeyboardEvent` is one; tests
 * pass plain objects.
 */
export interface KeyInput {
  key: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  /** Sent again by a key held down, rather than by a new press. */
  repeat?: boolean;
  getModifierState?: (key: string) => boolean;
}

/** What the bar lends the keys that don't drive the engine. */
export interface BarKeys {
  /** Current playback settings, keyed by entry id. */
  settings: Settings;
  /** Commit a new setting value, as picking it in the menu does. */
  change: (id: string, value: SettingValue) => void;
  /** Show or hide the keyboard-shortcuts help. */
  toggleHelp: () => void;
}

/**
 * The shortcuts as the help panel lists them, one row per action. Kept next to
 * the switch below so a new key gets its row in the same edit.
 */
export const SHORTCUTS: ReadonlyArray<{ keys: string[]; action: string }> = [
  { keys: ["Space"], action: "Play / pause" },
  { keys: ["←", "→"], action: "Previous / next frame" },
  { keys: [",", "."], action: "Previous / next frame" },
  { keys: ["Home", "End"], action: "First / last frame" },
  { keys: ["[", "]"], action: "Slower / faster" },
  { keys: ["L"], action: "Loop on / off" },
  { keys: ["?"], action: "Show / hide this help" },
];

/**
 * Whether a Ctrl, Cmd or Alt chord is held, which belongs to the browser or the
 * OS (Cmd+[ and Alt+← go back a page, Ctrl+. and friends are taken too) and is
 * never one of ours. AltGr is the exception: on Windows it reports as Ctrl+Alt,
 * and it is how many layouts type `[`, `]` or `?` at all, so `key` already
 * holds the character the user meant. Shift is allowed, since it is how `?`
 * and `L` get typed.
 */
function isChord(input: KeyInput): boolean {
  if (input.metaKey) return true;
  if (!input.ctrlKey && !input.altKey) return false;
  return input.getModifierState?.("AltGraph") !== true;
}

/**
 * Handle one keydown for a controlled GIF. Returns true if the key was handled
 * (the caller should `preventDefault` to stop e.g. Space scrolling the page).
 * `engine.step` pauses playback itself, so the arrow keys behave exactly like
 * the step buttons without pausing here first.
 */
export function handleControlKey(input: KeyInput, engine: Engine, keys: BarKeys): boolean {
  if (isChord(input)) return false;
  switch (input.key) {
    case " ":
    case "Spacebar": // legacy key value for Space
      // Once per press: a held key would flicker between playing and paused, and
      // stop on either. The repeats still count as handled, or they would scroll
      // the page. The other keys repeat usefully, as stepping does.
      if (!input.repeat) engine.toggle();
      return true;
    case "ArrowLeft":
    case ",": // the video-player convention for a frame back
      engine.step(-1);
      return true;
    case "ArrowRight":
    case ".":
      engine.step(1);
      return true;
    case "Home":
      engine.seekToIndex(0);
      return true;
    case "End":
      engine.seekToIndex(engine.state.frameCount - 1);
      return true;
    case "[":
      keys.change("speed", stepSpeed(keys.settings.speed, -1));
      return true;
    case "]":
      keys.change("speed", stepSpeed(keys.settings.speed, 1));
      return true;
    case "l":
    case "L": // with Shift or Caps Lock
      // Exactly the menu's Loop toggle: on means forever, off means play once.
      keys.change("loop", keys.settings.loop !== true);
      return true;
    case "?":
      keys.toggleHelp();
      return true;
    default:
      return false;
  }
}
