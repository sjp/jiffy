// <ShortcutsHelp> — the keyboard-shortcuts panel the bar shows on `?` (or from
// the ⚙ menu), listing SHORTCUTS from the keymap.
//
// A non-modal dialog: it takes the focus when it opens, so a screen reader
// announces it, but the bar's shortcuts keep working while it's up, and it
// closes itself as soon as the focus goes anywhere else. Escape and `?` close
// it from the bar's key handler, which also puts the focus back on the bar.
import { useEffect, useRef } from "preact/hooks";

import { SHORTCUTS } from "./keymap";

export interface ShortcutsHelpProps {
  /** The focus has left the panel; hide it without moving the focus again. */
  onDismiss: () => void;
}

export function ShortcutsHelp({ onDismiss }: ShortcutsHelpProps) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => ref.current?.focus(), []);

  return (
    <div
      class="help"
      role="dialog"
      aria-label="Keyboard shortcuts"
      tabIndex={-1}
      ref={ref}
      onFocusOut={(event) => {
        const next = event.relatedTarget;
        if (next instanceof Node && ref.current?.contains(next)) return;
        onDismiss();
      }}
    >
      <dl>
        {SHORTCUTS.map(({ keys, action }) => (
          <div class="help-row" key={keys.join(" ")}>
            <dt>
              {keys.map((k) => (
                <kbd key={k}>{k}</kbd>
              ))}
            </dt>
            <dd>{action}</dd>
          </div>
        ))}
      </dl>
      <p class="help-foot">
        <kbd>Esc</kbd> to close
      </p>
    </div>
  );
}
