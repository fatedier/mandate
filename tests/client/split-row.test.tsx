import { expect, test } from "bun:test";
import { act, useState } from "react";
import { SplitRow } from "@/components/SplitRow";
import { onCleanup } from "../helpers/cleanup.js";
import { mountAsync } from "../helpers/mount.js";
import { reducedMotion } from "../helpers/motion.js";

function measuredAs(rowWidth: number) {
  const proto = window.HTMLElement.prototype;
  const rect = Object.getOwnPropertyDescriptor(proto, "getBoundingClientRect");
  Object.defineProperty(proto, "getBoundingClientRect", {
    configurable: true, writable: true,
    value: () => ({ x: 0, y: 0, left: 0, top: 0, width: rowWidth, height: 600, right: rowWidth, bottom: 600, toJSON: () => ({}) }) as DOMRect
  });
  onCleanup(() => {
    if (rect) Object.defineProperty(proto, "getBoundingClientRect", rect); else delete (proto as unknown as Record<string, unknown>).getBoundingClientRect;
  });
}

interface Seen { narrow: boolean[]; ratios: number[] }

/** A row whose owner keeps its state as a store would. */
function Owner({ seen, initialOpen = true }: { seen: Seen; initialOpen?: boolean }) {
  const [open, setOpen] = useState(initialOpen);
  const [maximized, setMaximized] = useState(false);
  const [narrowView, setNarrowView] = useState<"chat" | "side">("chat");
  const [ratio, setRatio] = useState(0.5);
  return (
    <SplitRow
      open={open} maximized={maximized} narrowView={narrowView}
      onNarrow={(narrow) => { seen.narrow.push(narrow); }}
      onNarrowView={setNarrowView}
      onMaximized={setMaximized}
      onOpen={() => setOpen(true)}
      ratio={ratio}
      onRatio={(next) => { seen.ratios.push(next); setRatio(next); }}
      slots={{ chat: "page-chat", side: "page-pane" }}
      labels={{ side: "Page", resize: "Resize page", valueSuffix: "page" }}
      chat={<p>chat</p>}
      side={<p>page</p>}
    />
  );
}

const chatShown = (host: HTMLElement) => !host.querySelector('[data-slot="page-chat"]')!.className.split(/\s+/).includes("hidden");
const sideHasRow = (host: HTMLElement) => host.querySelector('[data-slot="page-pane"]')!.className.split(/\s+/).includes("flex-1");
const key = (init: KeyboardEventInit) => act(async () => { window.dispatchEvent(new window.KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init })); });

test("dragging reports a ratio, and the keys and a double click set it", async () => {
  measuredAs(1200);
  const seen: Seen = { narrow: [], ratios: [] };
  const { host } = await mountAsync(<Owner seen={seen} />);
  const separator = host.querySelector<HTMLElement>('[role="separator"]')!;
  expect([separator.getAttribute("aria-label"), separator.getAttribute("aria-valuetext")]).toEqual(["Resize page", "50% page"]);
  await act(async () => {
    separator.dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true, button: 0, clientX: 600, pointerId: 1 }));
    separator.dispatchEvent(new window.PointerEvent("pointermove", { bubbles: true, clientX: 540, pointerId: 1 }));
    separator.dispatchEvent(new window.PointerEvent("pointermove", { bubbles: true, clientX: 480, pointerId: 1 }));
    // Ratio is committed once on pointerup rather than on every drag pixel.
    expect(seen.ratios).toEqual([]);
    separator.dispatchEvent(new window.PointerEvent("pointerup", { bubbles: true, clientX: 480, pointerId: 1 }));
  });
  // Dragged left by 120 of 1200: the side grows from half to 60%.
  expect(seen.ratios).toHaveLength(1);
  expect(seen.ratios.at(-1)).toBeCloseTo(0.6, 5);
  await act(async () => { separator.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true })); });
  expect(seen.ratios.at(-1)!).toBeLessThan(0.6);
  await act(async () => { separator.dispatchEvent(new window.MouseEvent("dblclick", { bubbles: true })); });
  expect(seen.ratios.at(-1)).toBe(0.5);
});

test("unmounting the resize divider mid-drag via maximize shortcut clears dragging state and body styles", async () => {
  reducedMotion();
  measuredAs(1200);
  const seen: Seen = { narrow: [], ratios: [] };
  const { host } = await mountAsync(<Owner seen={seen} />);
  const separator = host.querySelector<HTMLElement>('[role="separator"]')!;
  await act(async () => {
    separator.dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true, button: 0, clientX: 600, pointerId: 1 }));
  });
  expect(host.querySelector('[data-slot="page-chat"]')!.className).toContain("pointer-events-none");
  expect(host.querySelector('[data-slot="split-side-body"]')!.className).toContain("pointer-events-none");
  expect(document.body.style.cursor).toBe("col-resize");

  // Maximize while pointer is still down: divider unmounts, drag state must reset cleanly.
  await key({ key: "Enter", shiftKey: true, metaKey: true });
  expect(sideHasRow(host)).toBe(true);
  expect(host.querySelector('[data-slot="split-side-body"]')!.className).not.toContain("pointer-events-none");
  expect(document.body.style.cursor).toBe("");
  expect(document.body.style.userSelect).toBe("");

  // Restoring split via Escape leaves both panes interactive.
  await key({ key: "Escape" });
  expect(chatShown(host)).toBe(true);
  expect(host.querySelector('[data-slot="page-chat"]')!.className).not.toContain("pointer-events-none");
  expect(host.querySelector('[data-slot="split-side-body"]')!.className).not.toContain("pointer-events-none");
});
