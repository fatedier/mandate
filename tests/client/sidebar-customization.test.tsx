import { afterEach, expect, jest, test } from "bun:test";
import { act } from "react";
import { Sidebar } from "@/shell/Sidebar";
import { MobileNav } from "@/shell/MobileNav";
import {
  DEFAULT_DESK_TAB,
  DEFAULT_SIDEBAR_ORDER,
  DEFAULT_SIDEBAR_PINNED,
  sanitizeSidebarNavOrder,
  sanitizeSidebarNavPinned
} from "@/shell/sidebar-nav-config";
import { useUIStore } from "@/store/ui";
import { useManagerThreadsStore } from "@/store/manager-threads";
import { runCleanups } from "../helpers/cleanup.js";
import { mount, settle, settleUntil } from "../helpers/mount.js";
import { fakeClock, realClock } from "../helpers/fake-clock.js";
import { resetStickyNotesStore } from "../helpers/sticky-notes.js";
import { resetTaskBoardStore } from "../helpers/task-board.js";

afterEach(() => {
  runCleanups();
  act(() => {
    useUIStore.setState({
      sidebarCollapsed: false,
      sidebarNavOrder: [...DEFAULT_SIDEBAR_ORDER],
      sidebarNavPinned: [...DEFAULT_SIDEBAR_PINNED],
      lastDeskTab: DEFAULT_DESK_TAB
    });
    useManagerThreadsStore.setState({ threads: new Map(), loaded: false });
  });
  resetStickyNotesStore();
  resetTaskBoardStore();
  document.body.innerHTML = "";
});

const pinnedLabels = (scope: ParentNode) =>
  [...scope.querySelectorAll<HTMLButtonElement>('nav [data-slot$="-nav"], nav [data-slot="personal-agent"]')]
    .filter((el) => !el.closest('[data-slot="nav-more-list"]'))
    .map((el) => {
      const clone = el.cloneNode(true) as HTMLElement;
      clone.querySelector('[data-slot="personal-agent-new"]')?.remove();
      return clone.textContent?.trim();
    })
    .filter(Boolean);

test("sidebar defaults pin Personal agent, Tasks, Desk, On duty and group Threads, Terminals, Projects, Activity, Memory under More", async () => {
  const { host } = mount(<Sidebar />, { path: "/agent" });
  expect(pinnedLabels(host)).toEqual(["Personal agent", "Tasks", "Desk", "On duty"]);
  expect(host.querySelector('[data-slot="all-threads"]') === null).toBe(true);

  const moreBtn = host.querySelector<HTMLButtonElement>('[data-slot="nav-more-toggle"]')!;
  expect(moreBtn).not.toBeNull();
  expect(moreBtn.textContent?.trim()).toBe("More");

  act(() => { moreBtn.click(); });
  await settle();

  const popover = document.querySelector('[data-slot="nav-more-popover"]')!;
  expect(popover).not.toBeNull();
  const hiddenLabels = [...popover.querySelectorAll("button[data-nav-to]")].map((b) => b.textContent?.trim());
  expect(hiddenLabels).toEqual(["Threads", "Terminals", "Projects", "Activity", "Memory"]);

  // Pinning Threads from More promotes it into the sidebar and removes it from More.
  const pinThreads = popover.querySelector<HTMLButtonElement>('button[aria-label="Pin Threads to sidebar"]')!;
  act(() => { pinThreads.click(); });
  expect(pinnedLabels(host)).toEqual(["Personal agent", "Tasks", "Desk", "On duty", "Threads"]);
});

test("Threads nav entry matches /threads exactly without lighting up More on individual thread pages", () => {
  const onList = mount(<Sidebar />, { path: "/threads" });
  const listMore = onList.host.querySelector<HTMLButtonElement>('[data-slot="nav-more-toggle"]')!;
  expect(listMore.className.split(/\s+/)).toContain("active");
  expect(listMore.textContent).toContain("Threads");

  const onDetail = mount(<Sidebar />, { path: "/threads/thr_123" });
  const detailMore = onDetail.host.querySelector<HTMLButtonElement>('[data-slot="nav-more-toggle"]')!;
  expect(detailMore.className.split(/\s+/)).not.toContain("active");
  expect(detailMore.textContent?.trim()).toBe("More");
});

test("desktop right-click on a pinned row opens Move to More and Customize sidebar…", async () => {
  const { host } = mount(<Sidebar />, { path: "/agent" });
  const dutyBtn = host.querySelector<HTMLButtonElement>('[data-slot="on-duty-nav"]')!;

  act(() => {
    dutyBtn.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 80, clientY: 160 }));
  });
  await settle();

  const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
  expect(items.map((el) => el.textContent?.trim())).toEqual(["Move to More", "Customize sidebar…"]);

  act(() => { items[0]!.click(); });
  await settle();

  expect(pinnedLabels(host)).toEqual(["Personal agent", "Tasks", "Desk"]);
  expect(useUIStore.getState().sidebarNavPinned).toEqual(["tasks", "desk"]);
});

test("mobile drawer expands More inline, supports long-press Move to More, and opens Customize sidebar dialog", async () => {
  fakeClock();
  const { host } = mount(<MobileNav />, { path: "/agent" });
  act(() => { host.querySelector<HTMLElement>('[aria-label="Open navigation"]')!.click(); });
  const drawer = document.querySelector('[role="dialog"]')!;
  expect(pinnedLabels(drawer)).toEqual(["Personal agent", "Tasks", "Desk", "On duty"]);

  // Expand More inline inside the mobile drawer.
  const moreToggle = drawer.querySelector<HTMLButtonElement>('[data-slot="nav-more-toggle"]')!;
  act(() => { moreToggle.click(); });
  const moreList = drawer.querySelector('[data-slot="nav-more-list"]')!;
  expect([...moreList.querySelectorAll("button[data-nav-to]")].map((b) => b.textContent?.trim()))
    .toEqual(["Threads", "Terminals", "Projects", "Activity", "Memory"]);

  // Long-pressing On duty opens its context menu without navigating.
  const dutyBtn = drawer.querySelector<HTMLButtonElement>('[data-slot="on-duty-nav"]')!;
  act(() => {
    dutyBtn.dispatchEvent(new window.PointerEvent("pointerdown", {
      bubbles: true,
      pointerId: 1,
      pointerType: "touch",
      clientX: 60,
      clientY: 140
    }));
  });
  act(() => { jest.advanceTimersByTime(500); });
  const moveItem = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) => el.textContent?.includes("Move to More"));
  expect(moveItem).toBeDefined();
  act(() => { moveItem!.click(); });
  expect(useUIStore.getState().sidebarNavPinned).toEqual(["tasks", "desk"]);

  // Opening Customize sidebar… from inline More mounts the dialog cleanly after the drawer closes,
  // and closing the dialog restores focus to the durable Open navigation trigger.
  const customizeBtn = drawer.querySelector<HTMLButtonElement>('[data-slot="nav-customize-trigger"]')!;
  act(() => { customizeBtn.click(); });
  realClock();
  await settleUntil(() => document.querySelector('[data-slot="customize-sidebar-dialog"]') !== null, "customize dialog mounted");
  fakeClock();
  const dialog = document.querySelector('[data-slot="customize-sidebar-dialog"]')!;
  expect(dialog).not.toBeNull();
  const doneBtn = [...dialog.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === "Done")!;
  act(() => { doneBtn.click(); });
  act(() => { jest.advanceTimersByTime(0); });
  expect(document.activeElement === host.querySelector('[aria-label="Open navigation"]')).toBe(true);
});

function mockCustomizeRowRects(dialog: Element) {
  const rows = [...dialog.querySelectorAll<HTMLElement>('[data-slot="customize-sidebar-row"]')];
  rows.forEach((row, idx) => {
    const top = idx * 44;
    row.getBoundingClientRect = () => ({
      x: 0,
      y: top,
      top,
      left: 0,
      bottom: top + 44,
      right: 320,
      width: 320,
      height: 44,
      toJSON: () => ({})
    });
  });
  return rows;
}

function dispatchTouch(target: EventTarget, type: "touchstart" | "touchmove" | "touchend" | "touchcancel", x: number, y: number) {
  const event = new window.Event(type, { bubbles: true, cancelable: true });
  const point = { clientX: x, clientY: y, pageX: x, pageY: y, identifier: 1 };
  const list = type === "touchend" || type === "touchcancel" ? [] : [point];
  Object.defineProperty(event, "touches", { configurable: true, value: list });
  Object.defineProperty(event, "targetTouches", { configurable: true, value: list });
  Object.defineProperty(event, "changedTouches", { configurable: true, value: [point] });
  target.dispatchEvent(event);
}

test("Customize sidebar dialog reorders items via drag-and-drop and keyboard, toggles visibility, and resets to defaults", async () => {
  const { host } = mount(<Sidebar />, { path: "/agent" });
  act(() => { host.querySelector<HTMLButtonElement>('[data-slot="nav-more-toggle"]')!.click(); });
  await settle();
  act(() => { document.querySelector<HTMLButtonElement>('[data-slot="nav-customize-trigger"]')!.click(); });
  await settle();

  const dialog = document.querySelector('[data-slot="customize-sidebar-dialog"]')!;
  expect(dialog).not.toBeNull();

  // Keyboard ArrowUp on the Desk drag handle moves Desk above Tasks.
  const deskHandle = dialog.querySelector<HTMLButtonElement>('button[aria-label="Reorder Desk"]')!;
  act(() => {
    deskHandle.focus();
    deskHandle.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true }));
  });
  expect(pinnedLabels(host)).toEqual(["Personal agent", "Desk", "Tasks", "On duty"]);

  // Dragging On duty up to Desk's slot reorders via pointer drag-and-drop.
  mockCustomizeRowRects(dialog);
  const dutyHandle = dialog.querySelector<HTMLButtonElement>('button[aria-label="Reorder On duty"]')!;
  await act(async () => {
    dutyHandle.dispatchEvent(new window.MouseEvent("mousedown", { bubbles: true, button: 0, clientX: 20, clientY: 110 }));
    document.dispatchEvent(new window.MouseEvent("mousemove", { bubbles: true, clientX: 20, clientY: 100 }));
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
  await act(async () => {
    document.dispatchEvent(new window.MouseEvent("mousemove", { bubbles: true, clientX: 20, clientY: 16 }));
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
  await act(async () => {
    document.dispatchEvent(new window.MouseEvent("mouseup", { bubbles: true, clientX: 20, clientY: 16 }));
    // dnd-kit swallows document clicks for 50ms after drag end.
    await new Promise((resolve) => setTimeout(resolve, 80));
  });
  expect(pinnedLabels(host)).toEqual(["Personal agent", "On duty", "Desk", "Tasks"]);

  // A fast single-move drag (one mousemove directly onto the target slot) still reorders.
  mockCustomizeRowRects(dialog);
  const tasksHandle = dialog.querySelector<HTMLButtonElement>('button[aria-label="Reorder Tasks"]')!;
  act(() => {
    tasksHandle.dispatchEvent(new window.MouseEvent("mousedown", { bubbles: true, button: 0, clientX: 20, clientY: 110 }));
    document.dispatchEvent(new window.MouseEvent("mousemove", { bubbles: true, clientX: 20, clientY: 16 }));
  });
  act(() => {
    document.dispatchEvent(new window.MouseEvent("mouseup", { bubbles: true, clientX: 20, clientY: 16 }));
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 80));
  });
  expect(pinnedLabels(host)).toEqual(["Personal agent", "Tasks", "On duty", "Desk"]);

  // Touch drag on the grip handle activates immediately without waiting for the hold delay,
  // whereas a quick touch swipe on the row body cancels without reordering.
  mockCustomizeRowRects(dialog);
  const firstRowLabel = dialog.querySelector('[data-nav-id="tasks"] .truncate')!;
  act(() => {
    dispatchTouch(firstRowLabel, "touchstart", 80, 20);
    dispatchTouch(document, "touchmove", 80, 110);
    dispatchTouch(document, "touchend", 80, 110);
  });
  expect(pinnedLabels(host)).toEqual(["Personal agent", "Tasks", "On duty", "Desk"]);

  mockCustomizeRowRects(dialog);
  const deskTouchHandle = dialog.querySelector<HTMLButtonElement>('button[aria-label="Reorder Desk"]')!;
  act(() => {
    dispatchTouch(deskTouchHandle, "touchstart", 20, 110);
    dispatchTouch(document, "touchmove", 20, 16);
  });
  act(() => {
    dispatchTouch(document, "touchend", 20, 16);
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 80));
  });
  expect(pinnedLabels(host)).toEqual(["Personal agent", "Desk", "Tasks", "On duty"]);

  // Pressing Escape mid-drag cancels the drag without dismissing the dialog or reordering.
  mockCustomizeRowRects(dialog);
  const dutyDragHandle = dialog.querySelector<HTMLButtonElement>('button[aria-label="Reorder On duty"]')!;
  act(() => {
    dutyDragHandle.dispatchEvent(new window.MouseEvent("mousedown", { bubbles: true, button: 0, clientX: 20, clientY: 110 }));
    document.dispatchEvent(new window.MouseEvent("mousemove", { bubbles: true, clientX: 20, clientY: 16 }));
  });
  expect(dialog.querySelectorAll('[data-dragging="true"]')).toHaveLength(1);
  act(() => {
    document.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true, cancelable: true }));
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 80));
  });
  expect(dialog.querySelectorAll('[data-dragging="true"]')).toHaveLength(0);
  expect(document.querySelector('[data-slot="customize-sidebar-dialog"]') === null).toBe(false);
  expect(pinnedLabels(host)).toEqual(["Personal agent", "Desk", "Tasks", "On duty"]);

  // Toggle Memory into the sidebar.
  const memorySwitch = dialog.querySelector<HTMLButtonElement>('button[aria-label="Show Memory in sidebar"]')!;
  act(() => { memorySwitch.click(); });
  expect(pinnedLabels(host)).toEqual(["Personal agent", "Desk", "Tasks", "On duty", "Memory"]);

  // Reset restores defaults.
  const resetBtn = [...dialog.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.includes("Reset to defaults"))!;
  act(() => { resetBtn.click(); });
  expect(pinnedLabels(host)).toEqual(["Personal agent", "Tasks", "Desk", "On duty"]);
});

test("collapsed desktop sidebar More popover opens cleanly", async () => {
  act(() => { useUIStore.setState({ sidebarCollapsed: true }); });
  const { host } = mount(<Sidebar />, { path: "/agent" });
  const moreBtn = host.querySelector<HTMLButtonElement>('[data-slot="nav-more-toggle"]')!;
  expect(moreBtn.getAttribute("aria-label")).toBe("More destinations");
  act(() => { moreBtn.click(); });
  await settle();
  expect(document.querySelector('[data-slot="nav-more-popover"]')).not.toBeNull();
});

test("sidebar config sanitizers handle malformed persisted data and preserve newly added destinations", () => {
  expect(sanitizeSidebarNavOrder(["memory", "bogus", "tasks", "memory"])).toEqual([
    "memory",
    "tasks",
    "desk",
    "duty",
    "threads",
    "terminals",
    "projects",
    "activity"
  ]);
  expect(sanitizeSidebarNavPinned(null)).toEqual([...DEFAULT_SIDEBAR_PINNED]);
  expect(sanitizeSidebarNavPinned([])).toEqual([]);
  expect(sanitizeSidebarNavPinned(["projects", "invalid", "projects"])).toEqual(["projects"]);
});
