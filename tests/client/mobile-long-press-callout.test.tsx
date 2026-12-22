import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { MemoryRouter } from "react-router";
import type { TaskDto } from "@shared/api/task-board";
import { NO_NATIVE_CALLOUT_CLASS } from "@/lib/touch-callout-guard";
import { TaskCard } from "@/routes/task-board/TaskCard";
import { TaskRow } from "@/routes/task-board/TaskRow";
import { onCleanup, runCleanups } from "../helpers/cleanup.js";
import { taskDto } from "../helpers/client-builders.js";
import { mount, settle } from "../helpers/mount.js";
import { resetTaskBoardStore } from "../helpers/task-board.js";

afterEach(() => {
  runCleanups();
  resetTaskBoardStore();
});

function spySelectionRemoveAll(): () => number {
  let removed = 0;
  const prev = window.getSelection;
  window.getSelection = (() => ({
    rangeCount: 1,
    removeAllRanges() { removed += 1; }
  })) as unknown as typeof window.getSelection;
  onCleanup(() => { window.getSelection = prev; });
  return () => removed;
}

const SAMPLE_TASK: TaskDto = taskDto("tsk_demo", {
  title: "Fix mobile long-press selection conflict"
});

test("TaskCard and TaskRow block native callouts/selection on touch long-press while preserving desktop right-click menu", async () => {
  const removed = spySelectionRemoveAll();
  const { host } = mount(
    <MemoryRouter>
      <div>
        <TaskCard task={SAMPLE_TASK} agentName="Mandate" now={Date.now()} selected={false} onOpen={() => {}} onDragStart={() => {}} />
        <TaskRow task={SAMPLE_TASK} agentName="Mandate" now={Date.now()} selected={false} onOpen={() => {}} />
      </div>
    </MemoryRouter>
  );

  for (const selector of ['[data-slot="task-card"]', '[data-slot="task-row"]'] as const) {
    const el = host.querySelector<HTMLElement>(selector)!;
    for (const token of NO_NATIVE_CALLOUT_CLASS.split(" ")) {
      expect(el.className.split(/\s+/)).toContain(token);
    }

    // Touch long-press: blocks selectstart, suppresses contextmenu without popping TaskActions menu.
    act(() => {
      el.dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true, pointerType: "touch" }));
    });
    const selEvt = new window.Event("selectstart", { bubbles: true, cancelable: true });
    el.dispatchEvent(selEvt);
    expect(selEvt.defaultPrevented).toBe(true);

    const touchCtx = new window.MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    act(() => { el.dispatchEvent(touchCtx); });
    await settle();
    expect(touchCtx.defaultPrevented).toBe(true);
    expect(document.querySelector('[role="menu"]') === null).toBe(true);
    expect(removed()).toBeGreaterThanOrEqual(1);

    act(() => {
      window.dispatchEvent(new window.PointerEvent("pointerup", { bubbles: true, pointerType: "touch" }));
    });

    // Desktop mouse right-click still opens the task actions dropdown.
    act(() => {
      el.dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse" }));
    });
    const mouseCtx = new window.MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    act(() => { el.dispatchEvent(mouseCtx); });
    await settle();
    expect(mouseCtx.defaultPrevented).toBe(true);
    expect(document.querySelector('[role="menu"]') !== null).toBe(true);

    // Close menu via Escape before checking next element.
    act(() => {
      document.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await settle();

    // After a canceled touch/pen interaction (e.g., scroll), keyboard Shift+F10 contextmenu still opens the menu.
    for (const pointerType of ["touch", "pen"] as const) {
      act(() => {
        el.dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true, pointerType }));
        el.dispatchEvent(new window.PointerEvent("pointercancel", { bubbles: true, pointerType }));
      });
      el.focus();
      const kbCtx = new window.MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 0 });
      act(() => {
        el.dispatchEvent(new window.KeyboardEvent("keydown", { key: "F10", shiftKey: true, bubbles: true }));
        el.dispatchEvent(kbCtx);
      });
      await settle();
      expect(kbCtx.defaultPrevented).toBe(true);
      expect(document.querySelector('[role="menu"]') !== null).toBe(true);
      act(() => {
        document.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });
      await settle();
    }
  }
});
