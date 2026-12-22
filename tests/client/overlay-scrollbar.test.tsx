import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { OverlayScrollbar } from "@/shell/OverlayScrollbar";
import { mount } from "../helpers/mount.js";
import { runCleanups } from "../helpers/cleanup.js";

afterEach(() => {
  runCleanups();
});

function makeScrollable(
  el: HTMLElement,
  opts: { top: number; bottom: number; left?: number; right: number; clientHeight: number; scrollHeight: number; scrollTop?: number }
) {
  el.style.overflowY = "auto";
  Object.defineProperty(el, "clientHeight", { configurable: true, value: opts.clientHeight });
  Object.defineProperty(el, "scrollHeight", { configurable: true, value: opts.scrollHeight });
  el.scrollTop = opts.scrollTop ?? 0;
  el.getBoundingClientRect = () => ({
    top: opts.top,
    bottom: opts.bottom,
    left: opts.left ?? 0,
    right: opts.right,
    width: opts.right - (opts.left ?? 0),
    height: opts.bottom - opts.top,
    x: opts.left ?? 0,
    y: opts.top,
    toJSON: () => ({})
  });
}

const getThumb = () => document.body.querySelector<HTMLElement>('[data-slot="overlay-scrollbar-thumb"]');

test("right-edge hover reveals the thumb and skips interactive buttons near the edge; dragging scrolls the pane", () => {
  const { host } = mount(
    <>
      <div data-testid="pane" style={{ overflowY: "auto" }}>
        <button type="button" data-testid="edge-btn">Action</button>
      </div>
      <OverlayScrollbar />
    </>
  );
  const pane = host.querySelector<HTMLElement>('[data-testid="pane"]')!;
  const btn = host.querySelector<HTMLElement>('[data-testid="edge-btn"]')!;
  makeScrollable(pane, { top: 0, bottom: 500, right: 800, clientHeight: 500, scrollHeight: 2000, scrollTop: 0 });

  // Hovering an interactive button near the right edge must not pop the scrollbar over it.
  act(() => {
    btn.dispatchEvent(new window.PointerEvent("pointermove", { bubbles: true, clientX: 794, clientY: 100, pointerType: "mouse" }));
  });
  expect(getThumb()?.dataset.visible).toBe("false");

  // Hovering the scroller's right edge reveals the thumb.
  act(() => {
    pane.dispatchEvent(new window.PointerEvent("pointermove", { bubbles: true, clientX: 794, clientY: 200, pointerType: "mouse" }));
  });
  const thumb = getThumb()!;
  expect(thumb.dataset.visible).toBe("true");

  // Dragging the thumb scrolls the underlying pane proportionally.
  // trackHeight = 492, thumbHeight = round(500/2000 * 492) = 123, maxTravel = 369, maxScroll = 1500
  act(() => {
    thumb.dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true, button: 0, clientY: 50, pointerId: 1 }));
    thumb.dispatchEvent(new window.PointerEvent("pointermove", { bubbles: true, clientY: 50 + 184.5, pointerId: 1 }));
  });
  expect(thumb.dataset.dragging).toBe("true");
  expect(Math.round(pane.scrollTop)).toBe(750);

  act(() => {
    thumb.dispatchEvent(new window.PointerEvent("pointerup", { bubbles: true, pointerId: 1 }));
  });
  expect(thumb.dataset.dragging).toBe("false");
});

test("leaving edge hover after a scroll still re-arms the hide timer", async () => {
  const { host } = mount(
    <>
      <div data-testid="pane" style={{ overflowY: "auto" }} />
      <OverlayScrollbar />
    </>
  );
  const pane = host.querySelector<HTMLElement>('[data-testid="pane"]')!;
  makeScrollable(pane, { top: 0, bottom: 500, right: 800, clientHeight: 500, scrollHeight: 2000, scrollTop: 50 });

  // Scroll first, then hover the right edge, then move pointer back into the pane body.
  act(() => {
    pane.dispatchEvent(new window.WheelEvent("wheel", { deltaY: 40, bubbles: true }));
    pane.dispatchEvent(new window.Event("scroll", { bubbles: false }));
    pane.dispatchEvent(new window.PointerEvent("pointermove", { bubbles: true, clientX: 794, clientY: 200, pointerType: "mouse" }));
  });
  expect(getThumb()?.dataset.visible).toBe("true");

  act(() => {
    pane.dispatchEvent(new window.PointerEvent("pointermove", { bubbles: true, clientX: 400, clientY: 200, pointerType: "mouse" }));
  });

  await new Promise((r) => setTimeout(r, 420));
  expect(getThumb()?.dataset.visible).toBe("false");
});

test("opening a modal dialog hides a background scroller's visible thumb", async () => {
  const { host } = mount(
    <>
      <div data-testid="pane" style={{ overflowY: "auto" }} />
      <OverlayScrollbar />
    </>
  );
  const pane = host.querySelector<HTMLElement>('[data-testid="pane"]')!;
  makeScrollable(pane, { top: 0, bottom: 500, right: 800, clientHeight: 500, scrollHeight: 2000, scrollTop: 50 });

  act(() => {
    pane.dispatchEvent(new window.PointerEvent("pointermove", { bubbles: true, clientX: 794, clientY: 200, pointerType: "mouse" }));
  });
  expect(getThumb()?.dataset.visible).toBe("true");

  const modal = document.createElement("div");
  modal.setAttribute("role", "dialog");
  modal.setAttribute("aria-modal", "true");
  document.body.appendChild(modal);
  try {
    await new Promise((r) => setTimeout(r, 10));
    expect(getThumb()?.dataset.visible).toBe("false");
  } finally {
    modal.remove();
  }
});

test("edge hover works on overflowing textareas, thumb wheel notifies receiver wheel listeners, and horizontal wheel chains to ancestor board", () => {
  let receivedWheelDeltaY = 0;
  const { host } = mount(
    <>
      <div data-testid="board" className="scrollbar-drag" style={{ overflowX: "auto", overflowY: "hidden" }}>
        <textarea data-testid="draft" style={{ overflowY: "auto" }} onWheel={(e) => { receivedWheelDeltaY = e.deltaY; }} />
      </div>
      <OverlayScrollbar />
    </>
  );
  const board = host.querySelector<HTMLElement>('[data-testid="board"]')!;
  const draft = host.querySelector<HTMLElement>('[data-testid="draft"]')!;
  Object.defineProperty(board, "clientWidth", { configurable: true, value: 600 });
  Object.defineProperty(board, "scrollWidth", { configurable: true, value: 1400 });
  board.scrollLeft = 0;
  board.getBoundingClientRect = () => ({
    top: 0, bottom: 500, left: 0, right: 600, width: 600, height: 500, x: 0, y: 0, toJSON: () => ({})
  });
  makeScrollable(draft, { top: 20, bottom: 220, left: 0, right: 500, clientHeight: 200, scrollHeight: 800, scrollTop: 100 });

  // Edge hover directly on an overflowing textarea reveals its overlay thumb.
  act(() => {
    draft.dispatchEvent(new window.PointerEvent("pointermove", { bubbles: true, clientX: 494, clientY: 120, pointerType: "mouse" }));
  });
  const thumb = getThumb()!;
  expect(thumb.dataset.visible).toBe("true");

  // Upward wheel over the thumb notifies the scroller's own onWheel listener (transcript auto-follow detach).
  act(() => {
    thumb.dispatchEvent(new window.WheelEvent("wheel", { deltaY: -12, bubbles: true, cancelable: true }));
  });
  expect(receivedWheelDeltaY).toBe(-12);
  expect(draft.scrollTop).toBe(88);

  // Horizontal wheel over the thumb chains to the enclosing horizontal board.
  act(() => {
    thumb.dispatchEvent(new window.WheelEvent("wheel", { deltaX: 90, bubbles: true, cancelable: true }));
  });
  expect(board.scrollLeft).toBe(90);
});

test("programmatic scroll while idle skips style reads and repeated pointermove reuses hover geometry cache", () => {
  const { host } = mount(
    <>
      <div data-testid="pane" style={{ overflowY: "auto" }} />
      <OverlayScrollbar />
    </>
  );
  const pane = host.querySelector<HTMLElement>('[data-testid="pane"]')!;
  makeScrollable(pane, { top: 0, bottom: 500, right: 800, clientHeight: 500, scrollHeight: 2000, scrollTop: 0 });

  const originalGetComputedStyle = globalThis.getComputedStyle;
  let styleReads = 0;
  globalThis.getComputedStyle = ((...args: Parameters<typeof globalThis.getComputedStyle>) => {
    styleReads += 1;
    return originalGetComputedStyle.apply(globalThis, args);
  }) as typeof globalThis.getComputedStyle;
  try {
    // Programmatic scroll (e.g. chat auto-follow) while idle performs zero style reads.
    act(() => {
      pane.scrollTop = 100;
      pane.dispatchEvent(new window.Event("scroll", { bubbles: false }));
    });
    expect(styleReads).toBe(0);

    // First pointermove populates cache; subsequent moves over the same element reuse it.
    act(() => {
      pane.dispatchEvent(new window.PointerEvent("pointermove", { bubbles: true, clientX: 200, clientY: 100, pointerType: "mouse" }));
    });
    const readsAfterFirst = styleReads;
    expect(readsAfterFirst).toBeGreaterThan(0);

    act(() => {
      pane.dispatchEvent(new window.PointerEvent("pointermove", { bubbles: true, clientX: 220, clientY: 120, pointerType: "mouse" }));
      pane.dispatchEvent(new window.PointerEvent("pointermove", { bubbles: true, clientX: 250, clientY: 150, pointerType: "mouse" }));
    });
    expect(styleReads).toBe(readsAfterFirst);
  } finally {
    globalThis.getComputedStyle = originalGetComputedStyle;
  }
});
