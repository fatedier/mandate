import { useCallback, useRef, useState } from "react";
import { applyTerminalModifiers, isPassiveTerminalReply, type TerminalModifiers } from "./terminal-input-codes";

export type ModifierState = "off" | "oneshot" | "locked";

/** Window in ms for double-tapping a modifier key to lock it. */
export const MODIFIER_DOUBLE_TAP_MS = 380;

export function useMobileTerminalModifiers() {
  const [ctrlState, setCtrlState] = useState<ModifierState>("off");
  const [altState, setAltState] = useState<ModifierState>("off");
  const [shiftState, setShiftState] = useState<ModifierState>("off");
  const ctrlStateRef = useRef<ModifierState>("off");
  const altStateRef = useRef<ModifierState>("off");
  const shiftStateRef = useRef<ModifierState>("off");
  const lastTapRef = useRef<{ ctrl: number; alt: number; shift: number }>({
    ctrl: 0,
    alt: 0,
    shift: 0
  });

  const clear = useCallback(() => {
    ctrlStateRef.current = "off";
    altStateRef.current = "off";
    shiftStateRef.current = "off";
    lastTapRef.current = { ctrl: 0, alt: 0, shift: 0 };
    setCtrlState("off");
    setAltState("off");
    setShiftState("off");
  }, []);

  const consumeOneshot = useCallback(() => {
    if (ctrlStateRef.current === "oneshot") {
      ctrlStateRef.current = "off";
      setCtrlState("off");
    }
    if (altStateRef.current === "oneshot") {
      altStateRef.current = "off";
      setAltState("off");
    }
    if (shiftStateRef.current === "oneshot") {
      shiftStateRef.current = "off";
      setShiftState("off");
    }
  }, []);

  const cycleModifier = useCallback(
    (
      key: "ctrl" | "alt" | "shift",
      stateRef: React.MutableRefObject<ModifierState>,
      setState: React.Dispatch<React.SetStateAction<ModifierState>>
    ) => {
      const now = Date.now();
      const current = stateRef.current;
      let next: ModifierState;
      if (current === "off") {
        next = "oneshot";
      } else if (current === "oneshot" && now - lastTapRef.current[key] <= MODIFIER_DOUBLE_TAP_MS) {
        next = "locked";
      } else {
        next = "off";
      }
      lastTapRef.current[key] = next === "oneshot" ? now : 0;
      stateRef.current = next;
      setState(next);
    },
    []
  );

  const toggleCtrl = useCallback(() => {
    cycleModifier("ctrl", ctrlStateRef, setCtrlState);
  }, [cycleModifier]);

  const toggleAlt = useCallback(() => {
    cycleModifier("alt", altStateRef, setAltState);
  }, [cycleModifier]);

  const toggleShift = useCallback(() => {
    cycleModifier("shift", shiftStateRef, setShiftState);
  }, [cycleModifier]);

  const transformInput = useCallback((data: string) => {
    const mods: TerminalModifiers = {
      ctrl: ctrlStateRef.current !== "off",
      alt: altStateRef.current !== "off",
      shift: shiftStateRef.current !== "off"
    };
    if (!mods.ctrl && !mods.alt && !mods.shift) return data;
    const outgoing = applyTerminalModifiers(data, mods);
    // Do not let automatic xterm query replies (DA/CPR/DSR/DECRPM/OSC/DCS) consume an armed one-shot modifier.
    if (!isPassiveTerminalReply(data)) {
      consumeOneshot();
    }
    return outgoing;
  }, [consumeOneshot]);

  return {
    ctrlState,
    altState,
    shiftState,
    clear,
    consumeOneshot,
    toggleCtrl,
    toggleAlt,
    toggleShift,
    transformInput
  };
}
