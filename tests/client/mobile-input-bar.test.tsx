import { describe, expect, jest, test } from "bun:test";
import { act } from "react";
import { applyTerminalModifiers, controlCodeFromInput } from "@/routes/terminal/terminal-input-codes";
import { MobileInputBar } from "@/routes/terminal/MobileInputBar";
import { MODIFIER_DOUBLE_TAP_MS, useMobileTerminalModifiers } from "@/routes/terminal/useMobileTerminalModifiers";
import { fakeClock } from "../helpers/fake-clock.js";
import { mount } from "../helpers/mount.js";

function Harness({
  onSend,
  onExposeTransform
}: {
  onSend: (data: string) => void;
  onExposeTransform?: (fn: (data: string) => string) => void;
}) {
  const mods = useMobileTerminalModifiers();
  onExposeTransform?.(mods.transformInput);
  return (
    <MobileInputBar
      sendInput={onSend}
      focusTerminal={() => {}}
      ctrlState={mods.ctrlState}
      altState={mods.altState}
      shiftState={mods.shiftState}
      onToggleCtrl={mods.toggleCtrl}
      onToggleAlt={mods.toggleAlt}
      onToggleShift={mods.toggleShift}
      onConsumeOneshotModifiers={mods.consumeOneshot}
    />
  );
}

function pointerDown(el: HTMLElement, pointerId = 1, pointerType = "touch", button = 0) {
  const ev = new window.PointerEvent("pointerdown", { bubbles: true, cancelable: true, pointerId, pointerType, button });
  el.dispatchEvent(ev);
}

function pointerUp(pointerId = 1) {
  window.dispatchEvent(new window.PointerEvent("pointerup", { bubbles: true, cancelable: true, pointerId }));
}

describe("terminal-input-codes", () => {
  test("maps standard control letters and symbols", () => {
    expect(controlCodeFromInput("U")).toBe("\x15");
    expect(controlCodeFromInput("/")).toBe("\x1f");
    expect(controlCodeFromInput("[")).toBe("\x1b");
    expect(controlCodeFromInput("@")).toBe("\x00");
    expect(controlCodeFromInput("ab")).toBe(null);
  });

  test("applies Shift, Alt, Ctrl, and combined modifiers to special keys and letters", () => {
    const shift = { ctrl: false, alt: false, shift: true };
    const alt = { ctrl: false, alt: true, shift: false };
    const ctrl = { ctrl: true, alt: false, shift: false };
    const ctrlShift = { ctrl: true, alt: false, shift: true };

    expect(applyTerminalModifiers("\t", shift)).toBe("\x1b[Z");
    expect(applyTerminalModifiers("\t", alt)).toBe("\x1b\t");
    expect(applyTerminalModifiers("\t", ctrlShift)).toBe("\x1b[9;6u");

    expect(applyTerminalModifiers("\r", shift)).toBe("\x1b[13;2u");
    expect(applyTerminalModifiers("\r", alt)).toBe("\x1b\r");

    expect(applyTerminalModifiers("\x1b[A", shift)).toBe("\x1b[1;2A");
    expect(applyTerminalModifiers("\x1b[D", alt)).toBe("\x1bb");
    expect(applyTerminalModifiers("\x1b[C", alt)).toBe("\x1bf");
    expect(applyTerminalModifiers("\x1b[5~", shift)).toBe("\x1b[5;2~");
    expect(applyTerminalModifiers("\x1bOP", alt)).toBe("\x1b[1;3P");

    expect(applyTerminalModifiers("a", shift)).toBe("A");
    expect(applyTerminalModifiers("z", ctrlShift)).toBe("\x1b[122;6u");
    expect(applyTerminalModifiers("c", ctrl)).toBe("\x03");
    expect(applyTerminalModifiers("c", { ctrl: true, alt: true, shift: false })).toBe("\x1b\x03");
    expect(applyTerminalModifiers("\x1b", alt)).toBe("\x1b\x1b");
    expect(applyTerminalModifiers("\x1b", ctrl)).toBe("\x1b");

    // Passive terminal query replies and multi-character strings pass through unmangled.
    expect(applyTerminalModifiers("\x1b[?1;2c", ctrl)).toBe("\x1b[?1;2c");
    expect(applyTerminalModifiers("hello", alt)).toBe("hello");
  });
});

describe("MobileInputBar", () => {
  test("double-tapping a modifier locks it across multiple presses and single-tapping unlocks it", () => {
    fakeClock();
    const sent: string[] = [];
    const view = mount(<Harness onSend={(d) => sent.push(d)} />);
    const shiftBtn = () => view.host.querySelector<HTMLButtonElement>('button[aria-label="Shift modifier"]')!;
    const upBtn = () => view.host.querySelector<HTMLButtonElement>('button[aria-label="Cursor up"]')!;

    // Double-tap SHIFT within window -> locked.
    act(() => { pointerDown(shiftBtn()); });
    expect(shiftBtn().getAttribute("data-modifier-state")).toBe("oneshot");
    act(() => { jest.advanceTimersByTime(100); pointerDown(shiftBtn()); });
    expect(shiftBtn().getAttribute("data-modifier-state")).toBe("locked");
    expect(shiftBtn().className).toContain("bg-primary");
    expect(shiftBtn().className).toContain("text-primary-foreground");
    expect(shiftBtn().querySelector('[data-slot="modifier-lock-dot"]') !== null).toBe(true);

    // Multiple arrow taps keep SHIFT locked.
    act(() => { pointerDown(upBtn()); pointerUp(); });
    act(() => { pointerDown(upBtn()); pointerUp(); });
    expect(sent).toEqual(["\x1b[1;2A", "\x1b[1;2A"]);
    expect(shiftBtn().getAttribute("data-modifier-state")).toBe("locked");

    // Tapping again unlocks SHIFT.
    act(() => { pointerDown(shiftBtn()); });
    expect(shiftBtn().getAttribute("data-modifier-state")).toBe("off");

    // A slow second tap turns oneshot off instead of locking.
    act(() => { pointerDown(shiftBtn()); });
    expect(shiftBtn().getAttribute("data-modifier-state")).toBe("oneshot");
    act(() => { jest.advanceTimersByTime(MODIFIER_DOUBLE_TAP_MS + 30); pointerDown(shiftBtn()); });
    expect(shiftBtn().getAttribute("data-modifier-state")).toBe("off");
  });

  test("repeats navigation keys while held and stops on release; non-repeatable keys fire once", () => {
    fakeClock();
    const sent: string[] = [];
    const view = mount(<Harness onSend={(d) => sent.push(d)} />);
    const leftBtn = view.host.querySelector<HTMLButtonElement>('button[aria-label="Cursor left"]')!;
    const enterBtn = view.host.querySelector<HTMLButtonElement>('button[aria-label="Enter"]')!;

    act(() => { pointerDown(leftBtn, 7); });
    expect(sent).toEqual(["\x1b[D"]);
    // 350ms initial delay + 3 * 75ms repeat ticks = 4 total presses.
    act(() => { jest.advanceTimersByTime(350 + 75 * 3); });
    expect(sent).toEqual(["\x1b[D", "\x1b[D", "\x1b[D", "\x1b[D"]);

    // Releasing stops repeat immediately.
    act(() => { pointerUp(7); jest.advanceTimersByTime(300); });
    expect(sent.length).toBe(4);

    // Holding Enter must never repeat.
    const beforeEnter = sent.length;
    act(() => { pointerDown(enterBtn, 8); jest.advanceTimersByTime(1000); pointerUp(8); });
    expect(sent.slice(beforeEnter)).toEqual(["\r"]);
  });
});
