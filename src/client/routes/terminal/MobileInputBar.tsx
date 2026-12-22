import {
  forwardRef,
  useCallback,
  useEffect,
  useRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent
} from "react";
import { cn } from "@/lib/utils";
import { applyTerminalModifiers, type TerminalModifiers } from "@/routes/terminal/terminal-input-codes";
import type { ModifierState } from "@/routes/terminal/useMobileTerminalModifiers";

const KEY_REPEAT_DELAY_MS = 350;
const KEY_REPEAT_INTERVAL_MS = 75;

interface MobileInputBarProps {
  sendInput: (data: string) => void;
  focusTerminal: () => void;
  /** A desktop's: each key leaves the terminal focused, so the next key
   *  typed (a letter after Ctrl) goes to it. A phone's keeps the focus it
   *  had, so a key never opens the on-screen keyboard. */
  keepTerminalFocused?: boolean;
  ctrlState: ModifierState;
  altState: ModifierState;
  shiftState: ModifierState;
  onToggleCtrl: () => void;
  onToggleAlt: () => void;
  onToggleShift: () => void;
  onConsumeOneshotModifiers: () => void;
}

type Modifier = "ctrl" | "alt" | "shift";

interface ExtraKey {
  label: string;
  data?: string;
  /** Base CSI sequence to combine with modifiers when plain `data` uses a readline code (HOME/END). */
  modifiedBase?: string;
  modifier?: Modifier;
  repeat?: boolean;
  accent?: boolean;
  aria?: string;
}

const KEY_ROWS: ExtraKey[][] = [
  [
    { label: "ESC", data: "\x1b", aria: "Escape" },
    { label: "TAB", data: "\t", aria: "Tab" },
    { label: "HOME", data: "\x01", modifiedBase: "\x1b[H" },
    { label: "END", data: "\x05", modifiedBase: "\x1b[F" },
    { label: "↑", data: "\x1b[A", repeat: true, aria: "Cursor up" },
    { label: "PGUP", data: "\x1b[5~", repeat: true, aria: "Page up" },
    { label: "PGDN", data: "\x1b[6~", repeat: true, aria: "Page down" }
  ],
  [
    { label: "CTRL", modifier: "ctrl", aria: "Control modifier" },
    { label: "ALT", modifier: "alt", aria: "Alt modifier" },
    { label: "SHIFT", modifier: "shift", aria: "Shift modifier" },
    { label: "←", data: "\x1b[D", repeat: true, aria: "Cursor left" },
    { label: "↓", data: "\x1b[B", repeat: true, aria: "Cursor down" },
    { label: "→", data: "\x1b[C", repeat: true, aria: "Cursor right" },
    { label: "↵", data: "\r", accent: true, aria: "Enter" }
  ]
];

function encodeExtraKey(key: ExtraKey, mods: TerminalModifiers): string {
  const hasMod = mods.ctrl || mods.alt || mods.shift;
  if (!hasMod) return key.data ?? "";
  const base = key.modifiedBase ?? key.data ?? "";
  if (!base) return "";
  return applyTerminalModifiers(base, mods);
}

export const MobileInputBar = forwardRef<HTMLDivElement, MobileInputBarProps>(function MobileInputBar(
  {
    sendInput,
    focusTerminal,
    keepTerminalFocused = false,
    ctrlState,
    altState,
    shiftState,
    onToggleCtrl,
    onToggleAlt,
    onToggleShift,
    onConsumeOneshotModifiers
  },
  ref
) {
  const sendInputRef = useRef(sendInput);
  useEffect(() => {
    sendInputRef.current = sendInput;
  }, [sendInput]);

  const repeatTimeoutRef = useRef<number | null>(null);
  const repeatIntervalRef = useRef<number | null>(null);
  const repeatPointerIdRef = useRef<number | null>(null);

  const stopRepeat = useCallback(() => {
    repeatPointerIdRef.current = null;
    if (repeatTimeoutRef.current !== null) {
      window.clearTimeout(repeatTimeoutRef.current);
      repeatTimeoutRef.current = null;
    }
    if (repeatIntervalRef.current !== null) {
      window.clearInterval(repeatIntervalRef.current);
      repeatIntervalRef.current = null;
    }
  }, []);

  useEffect(() => {
    const onPointerEnd = (event: PointerEvent) => {
      if (repeatPointerIdRef.current !== null && event.pointerId !== repeatPointerIdRef.current) return;
      stopRepeat();
    };
    window.addEventListener("pointerup", onPointerEnd);
    window.addEventListener("pointercancel", onPointerEnd);
    window.addEventListener("blur", stopRepeat);
    return () => {
      window.removeEventListener("pointerup", onPointerEnd);
      window.removeEventListener("pointercancel", onPointerEnd);
      window.removeEventListener("blur", stopRepeat);
      stopRepeat();
    };
  }, [stopRepeat]);

  const currentModifiers = (): TerminalModifiers => ({
    ctrl: ctrlState !== "off",
    alt: altState !== "off",
    shift: shiftState !== "off"
  });

  const handleKey = (key: ExtraKey, mods: TerminalModifiers): string | null => {
    if (key.modifier === "ctrl") {
      onToggleCtrl();
      return null;
    }
    if (key.modifier === "alt") {
      onToggleAlt();
      return null;
    }
    if (key.modifier === "shift") {
      onToggleShift();
      return null;
    }

    const data = encodeExtraKey(key, mods);
    if (data) sendInputRef.current(data);
    onConsumeOneshotModifiers();
    return data || null;
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLButtonElement>, key: ExtraKey) => {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    stopRepeat();
    const restoreTerminalFocus = keepTerminalFocused || (document.activeElement instanceof HTMLTextAreaElement &&
      document.activeElement.classList.contains("xterm-helper-textarea"));
    event.preventDefault();
    const mods = currentModifiers();
    const sent = handleKey(key, mods);
    if (key.repeat && sent) {
      repeatPointerIdRef.current = event.pointerId;
      repeatTimeoutRef.current = window.setTimeout(() => {
        repeatTimeoutRef.current = null;
        repeatIntervalRef.current = window.setInterval(() => {
          sendInputRef.current(sent);
        }, KEY_REPEAT_INTERVAL_MS);
      }, KEY_REPEAT_DELAY_MS);
    }
    if (restoreTerminalFocus) requestAnimationFrame(focusTerminal);
  };

  const handleButtonKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>, key: ExtraKey) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    handleKey(key, currentModifiers());
    if (keepTerminalFocused) requestAnimationFrame(focusTerminal);
  };

  const modifierStateFor = (modifier: Modifier | undefined): ModifierState => {
    if (modifier === "ctrl") return ctrlState;
    if (modifier === "alt") return altState;
    if (modifier === "shift") return shiftState;
    return "off";
  };

  return (
    <div
      ref={ref}
      className="grid grid-cols-7 gap-1.5 p-1.5 bg-panel border-t border-border-soft select-none [-webkit-touch-callout:none]"
    >
      {KEY_ROWS.flat().map((key) => {
        const modState = modifierStateFor(key.modifier);
        const active = modState !== "off";
        const locked = modState === "locked";
        return (
          <button
            key={key.label}
            type="button"
            aria-label={key.aria ?? key.label}
            aria-pressed={key.modifier ? active : undefined}
            data-modifier-state={key.modifier ? modState : undefined}
            onPointerDown={(event) => handlePointerDown(event, key)}
            onPointerLeave={(event) => {
              if (repeatPointerIdRef.current === event.pointerId) stopRepeat();
            }}
            onContextMenu={(event) => event.preventDefault()}
            onKeyDown={(event) => handleButtonKeyDown(event, key)}
            className={cn(
              // 44px tall on a touch screen: keys sit 6px apart, too close for
              // a touch area to reach past them above and below. Across, a
              // 320px phone's 39px key reaches 2.5px into each 6px gap.
              "hit relative h-8 min-w-0 touch-manipulation rounded-md border px-1 text-2xs font-semibold transition-colors pointer-coarse:h-9",
              "font-mono tabular-nums",
              !active && !key.accent && "border-border-soft bg-muted text-foreground hover:bg-muted/70",
              !active && key.accent && "border-border bg-pick text-foreground hover:bg-sel",
              active && !locked && "border-primary bg-primary/20 text-primary-soft ring-1 ring-primary/40 hover:bg-primary/25",
              locked && "border-primary bg-primary text-primary-foreground ring-1 ring-primary/50 hover:bg-primary/90"
            )}
          >
            {key.label}
            {locked ? (
              <span
                aria-hidden
                data-slot="modifier-lock-dot"
                className="pointer-events-none absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-primary-foreground"
              />
            ) : null}
          </button>
        );
      })}
    </div>
  );
});
