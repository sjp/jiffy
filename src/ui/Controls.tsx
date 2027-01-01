// <Controls> — the control bar. This module is the ONLY place that talks to the
// engine: it subscribes and dispatches engine commands; the children it hands
// state to (Scrubber, Readout, SettingsMenu) are pure props+callbacks.
//
// The engine notifies on every frame, but only the scrubber and the readout
// show anything that changes that often. So the bar itself subscribes to the
// few fields it draws (playing, frame count) and the per-frame clock goes to
// <Position> alone; with several players running, each frame re-renders two
// small components instead of the whole bar, its menu rows and its icons.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";

import type { Engine, EngineState, ImageFormat } from "../engine/types";
import {
  CloseIcon,
  CogIcon,
  CopyIcon,
  DownloadIcon,
  GripIcon,
  PauseIcon,
  PlayIcon,
  StepBackIcon,
  StepForwardIcon,
} from "./icons";
import { handleControlKey } from "./keymap";
import { memo } from "./memo";
import { Readout } from "./Readout";
import { Scrubber } from "./Scrubber";
import {
  applySettings,
  changeSetting,
  describeSetting,
  initialSettings,
  SETTINGS_CONFIG,
} from "./settings";
import type { Settings, SettingValue } from "./settings";
import type { MenuAction } from "./SettingsMenu";
import { SettingsMenu } from "./SettingsMenu";
import { ShortcutsHelp } from "./ShortcutsHelp";
import { useEngineSelector, useEngineState } from "./useEngineState";

/**
 * Getting the frame on screen out of the player. Both take the frame index so
 * the caller doesn't have to track playback itself; the results (a toast, an
 * error) are the caller's business, so nothing is returned here. Properties
 * rather than methods, because the menu rows pass them along as bare callbacks.
 */
export interface FrameActions {
  /** Put the frame at `index` on the clipboard. */
  copy: (index: number) => void;
  /** Download the frame at `index`. */
  save: (index: number) => void;
}

/** Props for the top-level controls component. */
export interface ControlsProps {
  engine: Engine;
  /**
   * Called when a pointer drag begins on the move handle. Positioning the bar
   * is the host's job (it owns the page-realm element the shadow tree lives in),
   * so the actual move math lives in the mount layer (mount.tsx). When omitted
   * — e.g. in component tests — the grip is not rendered.
   */
  onDragStart?: (event: PointerEvent) => void;
  /** Double-click the move handle to snap the bar back to its default position. */
  onResetPosition?: () => void;
  /**
   * Move the bar by `dx`/`dy` viewport pixels. The keyboard counterpart to
   * `onDragStart`: a pointer is not the only way a user may need the bar off the
   * part of the image they are looking at. Same owner as the drag — the host
   * does the positioning — so it arrives the same way.
   */
  onNudge?: (dx: number, dy: number) => void;
  /** Called when the user clicks the close button; tears down the player. */
  onClose?: () => void;
  /**
   * Export the frame currently on screen. Surfaced as rows in the settings
   * menu rather than buttons in the bar, which keeps the bar compact. Omitted
   * — e.g. in component tests — means no export rows at all.
   */
  frameActions?: FrameActions;
  /**
   * Whether a click on an export row came from the user; the row does nothing
   * otherwise. By default, the browser's own word for it (`isTrusted`), which a
   * script can't forge. A prop because a unit test's clicks are all scripted.
   */
  isUserEvent?: (event: Event) => boolean;
  /**
   * The container being played, for the readout's tooltip. Omitted — e.g. in
   * component tests — means no tooltip.
   */
  format?: ImageFormat;
}

// The gap between the bar and its menu, and the least it keeps from the
// viewport's edge.
const MENU_GAP_PX = 8;

/** Which way the ⚙ menu opens, and how tall it may be to stay on screen. */
interface MenuFit {
  below: boolean;
  maxHeight: number;
}

/**
 * Where the menu fits. It opens upwards, but a bar near the top of the screen
 * (dragged there, or under an image at the top of the page) would push its
 * first rows off it, out of reach of a tap — and a phone's 44px rows make that
 * likely. So it opens downwards when it doesn't fit above and there is more
 * room below, and either way it is held to the room it has, scrolling past it.
 * Null with no layout to measure (jsdom).
 */
function fitMenu(menu: HTMLElement): MenuFit | null {
  const anchor = (menu.offsetParent ?? menu.parentElement)?.getBoundingClientRect();
  if (!anchor || anchor.height === 0) return null;
  const viewport = document.scrollingElement?.clientHeight || window.innerHeight;
  const above = anchor.top - 2 * MENU_GAP_PX;
  const below = viewport - anchor.bottom - 2 * MENU_GAP_PX;
  const down = menu.scrollHeight > above && below > above;
  return { below: down, maxHeight: Math.max(down ? below : above, 0) };
}

/**
 * Whether this is Space on a focused button, which presses that button, as
 * everywhere else on the web; people who work by keyboard, switch or screen
 * reader count on it. The browser clicks the button when the key comes up, but
 * only if nothing cancelled the keydown, and it doesn't scroll the page either.
 * So the bar has to leave the event alone altogether, Play included: that one
 * toggles through its own click, and would toggle twice if the key did it too.
 */
const pressesButton = ({ key, target }: KeyboardEvent): boolean =>
  key === " " && target instanceof Element && target.closest("button") !== null;

const isTrusted = (event: Event): boolean => event.isTrusted;

// How long a keyboard change's confirmation ("Speed: 2×") stays up.
const STATUS_MS = 1500;

// How far one arrow key moves the bar, and the finer step Shift asks for.
const NUDGE_PX = 8;
const FINE_NUDGE_PX = 1;

/** Unit direction for each arrow key the grip nudges with. */
const NUDGE_KEYS: Record<string, { x: number; y: number }> = {
  ArrowLeft: { x: -1, y: 0 },
  ArrowRight: { x: 1, y: 0 },
  ArrowUp: { x: 0, y: -1 },
  ArrowDown: { x: 0, y: 1 },
};

/** The fields the bar itself draws. Everything per-frame is left to <Position>. */
interface BarState {
  playing: boolean;
  frameCount: number;
}
const selectBar = ({ playing, frameCount }: EngineState): BarState => ({ playing, frameCount });
const sameBar = (a: BarState, b: BarState): boolean =>
  a.playing === b.playing && a.frameCount === b.frameCount;

/**
 * The scrubber and the readout: the part of the bar that follows the clock, and
 * so the only part that re-renders every frame.
 */
const Position = memo(function Position({
  engine,
  format,
}: {
  engine: Engine;
  format: ImageFormat | undefined;
}) {
  const { index, frameCount, currentTime, duration } = useEngineState(engine);

  // Stable across frames, so the memoised Scrubber isn't handed new callbacks
  // every render. Whether playback was running when a scrub began is kept here
  // too, to resume on release.
  const scrub = useMemo(() => {
    let resume = false;
    return {
      seek: (t: number) => engine.seekToTime(t),
      start: () => {
        // Read live state (avoids stale closure) and pause while dragging.
        resume = engine.state.playing;
        engine.pause();
      },
      end: () => {
        if (resume) engine.play();
      },
    };
  }, [engine]);

  return (
    <>
      <Scrubber
        time={currentTime}
        duration={duration}
        onSeek={scrub.seek}
        onScrubStart={scrub.start}
        onScrubEnd={scrub.end}
      />
      <Readout
        index={index}
        frameCount={frameCount}
        time={currentTime}
        duration={duration}
        format={format}
      />
    </>
  );
});

/** Top-level controls bar. */
export function Controls({
  engine,
  onDragStart,
  onResetPosition,
  onNudge,
  onClose,
  frameActions,
  isUserEvent = isTrusted,
  format,
}: ControlsProps) {
  const { playing, frameCount } = useEngineSelector(engine, selectBar, sameBar);

  // With a single frame there's nothing to play or step through. At the ends we
  // let the engine clamp rather than disabling the buttons, so they don't
  // flicker disabled on every loop during playback.
  const steppable = frameCount > 1;

  // Playback settings. Held locally (not persisted) and seeded from the source
  // (via the engine) so they reset to the source's own defaults every time the
  // controls are re-mounted — i.e. when the overlay disappears.
  const [settings, setSettings] = useState<Settings>(() => initialSettings(engine));
  // Single seam where settings drive the engine; re-applies on engine swap so a
  // fresh player starts from defaults.
  useEffect(() => {
    applySettings(engine, settings);
  }, [engine, settings]);

  // A setting changed from the keyboard happens with the menu closed, so the
  // bar says what it became for a moment. `n` makes a repeat of the same text
  // (`]` at the top speed) a new message, restarting the timer.
  const [status, setStatus] = useState<{ text: string; n: number } | null>(null);
  useEffect(() => {
    if (!status) return undefined;
    const timer = setTimeout(() => setStatus(null), STATUS_MS);
    return () => clearTimeout(timer);
  }, [status]);
  const changeFromKey = (id: string, value: SettingValue): void => {
    setSettings((prev) => changeSetting(SETTINGS_CONFIG, prev, id, value));
    const entry = SETTINGS_CONFIG.find((e) => e.id === id);
    if (entry)
      setStatus((prev) => ({ text: describeSetting(entry, value), n: (prev?.n ?? 0) + 1 }));
  };

  // Settings cog popover open/close. Refs let us anchor focus and detect
  // outside clicks across the shadow boundary.
  const [menuOpen, setMenuOpen] = useState(false);
  const settingsRef = useRef<HTMLDivElement>(null);
  const cogRef = useRef<HTMLButtonElement>(null);

  // Close on a click outside the cog/popover. The bar's shadow root is closed, so
  // from the document a press anywhere in the bar looks like a press on its host,
  // and composedPath() won't say more. Those presses are left to a second
  // listener on the root itself, which sees what was really pressed.
  useEffect(() => {
    // `undefined` rather than a bare `return`: the other path hands back a
    // cleanup, and an effect that returns a value on one path and nothing on
    // the other is the shape `consistent-return` is there to catch.
    const wrapper = settingsRef.current;
    if (!menuOpen || !wrapper) return undefined;
    // The document itself when there is no shadow root, e.g. in component tests.
    const root = wrapper.getRootNode();
    const onPointerDown = (event: Event): void => {
      const target = event.target;
      if (root instanceof ShadowRoot && target === root.host) return;
      if (target instanceof Node && wrapper.contains(target)) return;
      setMenuOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    root.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      root.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [menuOpen]);

  // Measured once the menu is in the DOM and before it is painted, so it never
  // shows in the wrong place. A layout effect also runs before the menu's own
  // effect focuses its first row, which would otherwise scroll the page to a
  // row stranded off the top of the screen.
  const menuRef = useRef<HTMLDivElement>(null);
  const [menuFit, setMenuFit] = useState<MenuFit | null>(null);
  useLayoutEffect(() => {
    if (menuOpen && menuRef.current) setMenuFit(fitMenu(menuRef.current));
  }, [menuOpen]);

  const closeMenu = (): void => {
    setMenuOpen(false);
    cogRef.current?.focus();
  };

  // The keyboard-shortcuts panel. Closed from the keyboard (Escape, `?`), the
  // focus it took goes back to the bar, where the shortcuts work.
  const [helpOpen, setHelpOpen] = useState(false);
  const barRef = useRef<HTMLDivElement>(null);
  const closeHelp = (): void => {
    setHelpOpen(false);
    barRef.current?.focus();
  };

  // Keyboard equivalent of dragging the grip: arrows nudge (Shift for a single
  // pixel), Enter/Space snaps back to the default spot the way a double-click
  // does. Handled on the grip itself and stopped there, so the arrows don't also
  // step frames and Space doesn't also toggle playback on the bar behind it.
  const onGripKeyDown = (event: KeyboardEvent): void => {
    const direction = NUDGE_KEYS[event.key];
    const step = event.shiftKey ? FINE_NUDGE_PX : NUDGE_PX;
    if (direction && onNudge) {
      onNudge(direction.x * step, direction.y * step);
    } else if ((event.key === "Enter" || event.key === " ") && onResetPosition) {
      onResetPosition();
    } else {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
  };

  // Export rows for the menu. The action runs BEFORE the menu closes so the
  // clipboard write starts inside this click, while its user activation is
  // still live (see content/exportFrame). The bar doesn't re-render per frame,
  // so the frame on screen is read from the engine when the row is picked.
  //
  // Only for a real click or key press: an export writes to the user's clipboard
  // or disk, and may hold pixels the page isn't allowed to read, so a script
  // must not be able to set one off.
  const runAction =
    (action: (index: number) => void) =>
    (event: MouseEvent): void => {
      if (!isUserEvent(event)) return;
      action(engine.state.index);
      closeMenu();
    };
  const menuActions: MenuAction[] = [
    ...(frameActions
      ? [
          {
            id: "copy-frame",
            label: "Copy frame",
            icon: <CopyIcon />,
            run: runAction(frameActions.copy),
          },
          {
            id: "save-frame",
            label: "Save frame…",
            icon: <DownloadIcon />,
            run: runAction(frameActions.save),
          },
        ]
      : []),
    {
      id: "shortcuts",
      label: "Keyboard shortcuts",
      shortcuts: "?",
      run: () => {
        setMenuOpen(false);
        setHelpOpen(true);
      },
    },
  ];

  return (
    // Focus-scoped keyboard shortcuts: the bar is focusable so
    // Space/arrows only drive *this* GIF when its controls have focus — no
    // document-level capture, so two GIFs never react to one keypress and page
    // text inputs keep their keys.
    <div
      class="bar"
      // A focusable element with no accessible name announces as just "group";
      // there may be two of these on a page, so say which one this is.
      role="group"
      aria-label="Jiffy playback controls"
      aria-keyshortcuts="?"
      tabIndex={0}
      ref={barRef}
      onFocusOut={(event) => {
        // Tab out of the roving-tabindex menu (or a click that lands elsewhere)
        // leaves it open behind the focus. Close it, but don't pull focus back
        // to the cog — the user asked to be somewhere else.
        const wrapper = settingsRef.current;
        const next = event.relatedTarget;
        if (!menuOpen || !wrapper) return;
        if (next instanceof Node && wrapper.contains(next)) return;
        setMenuOpen(false);
      }}
      onKeyDown={(event) => {
        // While the settings menu is open it owns keyboard input: Escape closes
        // it (and returns focus to the cog); other keys are left for the menu
        // rather than driving playback. Shift+Tab out of the menu goes to the cog
        // as well, as the control before it, but onFocusOut can't close it then:
        // a press on the cog moves the focus there too, and its click would open
        // the menu again.
        if (menuOpen) {
          const inMenu = event.target instanceof Node && menuRef.current?.contains(event.target);
          if (event.key === "Escape" || (event.key === "Tab" && event.shiftKey && inMenu)) {
            closeMenu();
            event.preventDefault();
          }
          return;
        }
        if (helpOpen && event.key === "Escape") {
          closeHelp();
          event.preventDefault();
          return;
        }
        if (pressesButton(event)) return;
        const keys = {
          settings,
          change: changeFromKey,
          toggleHelp: () => (helpOpen ? closeHelp() : setHelpOpen(true)),
        };
        if (handleControlKey(event, engine, keys)) event.preventDefault();
      }}
    >
      {/* Always in the tree, so assistive tech is already watching it when the
          text arrives; empty, it takes no space and draws nothing. */}
      <div class="status" role="status">
        {status?.text}
      </div>

      {onDragStart && (
        // Move handle. Focusable and arrow-nudgeable, not pointer-only: it
        // carries a button role and label, and a control that announces itself
        // and then can't be operated is worse than none. A <div> rather than a
        // <button> so Space and the arrows reach onGripKeyDown intact instead of
        // being spent on native activation.
        <div
          class="grip"
          role="button"
          tabIndex={0}
          aria-label="Move controls"
          aria-keyshortcuts="ArrowUp ArrowDown ArrowLeft ArrowRight Enter"
          title="Drag or arrow-key to move · double-click or Enter to reset"
          onPointerDown={(event) => onDragStart(event)}
          onDblClick={() => onResetPosition?.()}
          onKeyDown={onGripKeyDown}
        >
          <GripIcon />
        </div>
      )}

      <button
        type="button"
        class="icon"
        aria-label="Previous frame"
        aria-keyshortcuts="ArrowLeft ,"
        disabled={!steppable}
        onClick={() => engine.step(-1)}
      >
        <StepBackIcon />
      </button>

      {/* The label alone says the state. With `aria-pressed` as well it would read
          "Pause, pressed" while playing, which sounds paused. */}
      <button
        type="button"
        class="icon"
        aria-label={playing ? "Pause" : "Play"}
        aria-keyshortcuts="Space"
        disabled={!steppable}
        onClick={() => engine.toggle()}
      >
        {playing ? <PauseIcon /> : <PlayIcon />}
      </button>

      <button
        type="button"
        class="icon"
        aria-label="Next frame"
        aria-keyshortcuts="ArrowRight ."
        disabled={!steppable}
        onClick={() => engine.step(1)}
      >
        <StepForwardIcon />
      </button>

      <Position engine={engine} format={format} />

      <div class="settings" ref={settingsRef}>
        <button
          type="button"
          class="icon"
          ref={cogRef}
          aria-label="Settings"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          onClick={() => setMenuOpen((open) => !open)}
        >
          <CogIcon />
        </button>
        {menuOpen && (
          <div
            class={menuFit?.below ? "menu below" : "menu"}
            ref={menuRef}
            style={menuFit ? { maxHeight: `min(60vh, ${menuFit.maxHeight}px)` } : undefined}
          >
            <SettingsMenu
              config={SETTINGS_CONFIG}
              settings={settings}
              onChange={(id, value) =>
                setSettings((prev) => changeSetting(SETTINGS_CONFIG, prev, id, value))
              }
              actions={menuActions}
            />
          </div>
        )}
      </div>

      {helpOpen && <ShortcutsHelp onDismiss={() => setHelpOpen(false)} />}

      {onClose && (
        <button type="button" class="icon" aria-label="Close" onClick={() => onClose()}>
          <CloseIcon />
        </button>
      )}
    </div>
  );
}
