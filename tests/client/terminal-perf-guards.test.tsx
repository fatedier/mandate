import { expect, test } from "bun:test";
import { act, useRef } from "react";
import type { Terminal } from "@xterm/xterm";
import { useVisualViewport } from "@/hooks/useVisualViewport";
import { useSelectionPlacement } from "@/routes/terminal/useSelectionPlacement";
import { TerminalTab } from "@/routes/terminals/TerminalTab";
import { useUIStore } from "@/store/ui";
import { mockFetch } from "../helpers/fetch.js";
import { mount, mountAsync, settleUntil } from "../helpers/mount.js";
import { onCleanup } from "../helpers/cleanup.js";

function installFakeVisualViewport(initial: { width: number; height: number; offsetTop?: number }) {
  const listeners = new Map<string, Set<() => void>>();
  const state = { width: initial.width, height: initial.height, offsetTop: initial.offsetTop ?? 0 };
  const fake = {
    get width() { return state.width; },
    get height() { return state.height; },
    get offsetTop() { return state.offsetTop; },
    addEventListener(type: string, fn: () => void) {
      let set = listeners.get(type);
      if (!set) { set = new Set(); listeners.set(type, set); }
      set.add(fn);
    },
    removeEventListener(type: string, fn: () => void) {
      listeners.get(type)?.delete(fn);
    }
  };
  const original = Object.getOwnPropertyDescriptor(window, "visualViewport");
  Object.defineProperty(window, "visualViewport", { configurable: true, value: fake });
  onCleanup(() => {
    if (original) Object.defineProperty(window, "visualViewport", original);
    else delete (window as unknown as { visualViewport?: unknown }).visualViewport;
  });
  return {
    state,
    listenerCount: () => [...listeners.values()].reduce((sum, set) => sum + set.size, 0),
    emit: (type: "resize" | "scroll") => {
      for (const fn of [...(listeners.get(type) ?? [])]) fn();
    }
  };
}

test("useVisualViewport attaches no listeners when disabled, deduplicates identical updates, and resets baseline on orientation change", () => {
  const originalInnerHeight = Object.getOwnPropertyDescriptor(window, "innerHeight");
  let innerHeight = 844;
  Object.defineProperty(window, "innerHeight", { configurable: true, get: () => innerHeight });
  onCleanup(() => {
    if (originalInnerHeight) Object.defineProperty(window, "innerHeight", originalInnerHeight);
  });

  const vv = installFakeVisualViewport({ width: 390, height: 844 });
  let renders = 0;
  let latest = { keyboardOffset: -1, keyboardHeight: -1 };
  function Probe({ enabled }: { enabled: boolean }) {
    renders += 1;
    latest = useVisualViewport(enabled);
    return null;
  }

  // Disabled: zero listeners attached, zeroed metrics returned.
  const view = mount(<Probe enabled={false} />);
  expect(vv.listenerCount()).toBe(0);
  expect(latest).toEqual({ keyboardOffset: 0, keyboardHeight: 0 });

  // Enabled: attaches resize + scroll listeners and ignores no-op updates.
  act(() => { view.rerender(<Probe enabled />); });
  expect(vv.listenerCount()).toBe(2);
  const rendersAfterEnable = renders;
  act(() => { vv.emit("scroll"); vv.emit("resize"); });
  expect(renders).toBe(rendersAfterEnable);

  // Soft keyboard opens (height shrinks with same width).
  vv.state.height = 544;
  act(() => { vv.emit("resize"); });
  expect(latest).toEqual({ keyboardOffset: 300, keyboardHeight: 300 });

  // Soft keyboard closes.
  vv.state.height = 844;
  act(() => { vv.emit("resize"); });
  expect(latest).toEqual({ keyboardOffset: 0, keyboardHeight: 0 });

  // Rotate portrait (390x844) -> landscape (844x390): baseline resets so
  // keyboardHeight does not latch to 454.
  innerHeight = 390;
  vv.state.width = 844;
  vv.state.height = 390;
  act(() => { vv.emit("resize"); });
  expect(latest).toEqual({ keyboardOffset: 0, keyboardHeight: 0 });

  // Disabling detaches listeners again.
  act(() => { view.rerender(<Probe enabled={false} />); });
  expect(vv.listenerCount()).toBe(0);
});

test("useSelectionPlacement flushes a pending handle move when pointerup arrives before the next animation frame", () => {
  const selections: Array<{ col: number; row: number; length: number }> = [];
  let range = { start: { x: 1, y: 1 }, end: { x: 5, y: 1 } };
  const fakeScreen = document.createElement("div");
  fakeScreen.className = "xterm-screen";
  fakeScreen.getBoundingClientRect = () => ({ left: 0, top: 0, width: 800, height: 240, right: 800, bottom: 240, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
  const fakeEl = document.createElement("div");
  fakeEl.appendChild(fakeScreen);
  const fakeTerminal = {
    cols: 80,
    rows: 24,
    buffer: { active: { viewportY: 0 } },
    element: fakeEl,
    hasSelection: () => true,
    getSelectionPosition: () => range,
    select: (col: number, row: number, length: number) => {
      selections.push({ col, row, length });
      range = { start: { x: col, y: row }, end: { x: col + length, y: row } };
    },
    blur: () => {},
    onScroll: () => ({ dispose: () => {} })
  } as unknown as Terminal;

  let latest!: ReturnType<typeof useSelectionPlacement>;
  function Probe() {
    const shellRef = useRef<HTMLDivElement | null>(null);
    const viewportRef = useRef<HTMLDivElement | null>(null);
    const containerRef = useRef<HTMLDivElement | null>(null);
    const selectionBarRef = useRef<HTMLDivElement | null>(null);
    const loupeRef = useRef<HTMLDivElement | null>(null);
    const barRef = useRef<HTMLDivElement | null>(null);
    const terminalRef = useRef<Terminal | null>(fakeTerminal);
    latest = useSelectionPlacement({
      isMobile: true,
      terminalRef,
      selectionPosition: range,
      hasSelection: true,
      terminalShellRef: shellRef,
      terminalViewportRef: viewportRef,
      terminalContainerRef: containerRef,
      selectionBarRef,
      loupeRef,
      mobileInputBarRef: barRef,
      layout: { fitBrowser: false, fitWidth: false, keyboardOpen: false, keysVisible: false, lift: 0, nextExpandLabel: null }
    });
    return (
      <div ref={shellRef}>
        <div ref={viewportRef}><div ref={containerRef} /></div>
        <div ref={selectionBarRef}><button type="button">Copy</button></div>
        <div ref={loupeRef} />
        <div ref={barRef} />
      </div>
    );
  }

  mount(<Probe />);
  const origRaf = window.requestAnimationFrame;
  const origCancel = window.cancelAnimationFrame;
  const pending = new Map<number, FrameRequestCallback>();
  let nextId = 0;
  window.requestAnimationFrame = (cb) => { const id = ++nextId; pending.set(id, cb); return id; };
  window.cancelAnimationFrame = (id) => { pending.delete(id); };
  try {
    act(() => {
      latest.beginSelectionHandleDrag("end", { clientX: 50, clientY: 25, preventDefault() {}, stopPropagation() {} } as unknown as React.PointerEvent<HTMLButtonElement>);
    });
    act(() => {
      document.dispatchEvent(new window.PointerEvent("pointermove", { bubbles: true, cancelable: true, clientX: 100, clientY: 25 }));
    });
    expect(pending.size).toBe(1);
    act(() => {
      document.dispatchEvent(new window.PointerEvent("pointerup", { bubbles: true, clientX: 100, clientY: 25 }));
    });
    expect(pending.size).toBe(0);
    expect(selections.at(-1)).toEqual({ col: 1, row: 1, length: 9 });
  } finally {
    window.requestAnimationFrame = origRaf;
    window.cancelAnimationFrame = origCancel;
  }
});

test("in Pane's size mode, resuming a hidden TerminalTab resizes xterm to fresh bounds and requests an authoritative refresh", async () => {
  const previousDisplay = useUIStore.getState().terminalDisplay;
  useUIStore.setState({ terminalDisplay: "pane" });
  onCleanup(() => { useUIStore.setState({ terminalDisplay: previousDisplay }); });

  let paneHeight = 24;
  mockFetch(() => Response.json({
    paneId: "%3",
    sessionName: "work",
    windowName: "main",
    windowId: "@1",
    windowIndex: 0,
    paneIndex: 0,
    active: true,
    currentCommand: "vim",
    currentPath: "/tmp",
    pid: 333,
    paneWidth: 80,
    paneHeight,
    projectId: null,
    foregroundProcesses: [{ command: "vim" }]
  }));

  const sockets: Array<{ sent: string[]; open: () => void; deliver: (data: string) => void }> = [];
  const realSocket = globalThis.WebSocket;
  globalThis.WebSocket = class {
    static OPEN = 1;
    readyState = 0;
    binaryType = "";
    onopen: ((e: Event) => void) | null = null;
    onclose = null;
    onerror = null;
    onmessage: ((e: MessageEvent) => void) | null = null;
    sent: string[] = [];
    constructor() {
      sockets.push({
        sent: this.sent,
        open: () => { this.readyState = 1; this.onopen?.({} as Event); },
        deliver: (data) => { this.onmessage?.({ data } as MessageEvent); }
      });
    }
    send(data: string) { this.sent.push(data); }
    close() { this.readyState = 3; }
  } as unknown as typeof WebSocket;
  onCleanup(() => { globalThis.WebSocket = realSocket; });

  const view = await mountAsync(<TerminalTab paneId="%3" pid={333} shown />);
  await settleUntil(() => sockets.length === 1, "initial socket opened");
  act(() => { sockets[0]!.open(); });
  expect(view.host.querySelector(".xterm-rows")!.children.length).toBe(24);

  // Hide the tab: pane lookup pauses while tmux grows to 40 rows and writes below row 24.
  act(() => { view.rerender(<TerminalTab paneId="%3" pid={333} shown={false} />); });
  paneHeight = 40;
  act(() => { sockets[0]!.deliver("\u001b[30;1HROW_30\u001b[40;1HROW_40"); });

  // Returning to the tab fetches the new 40-row geometry, resizes xterm, and requests a refresh.
  const beforeShow = sockets[0]!.sent.length;
  act(() => { view.rerender(<TerminalTab paneId="%3" pid={333} shown />); });
  await settleUntil(() => {
    const messages = sockets[0]!.sent.slice(beforeShow).map((raw) => JSON.parse(raw) as { type: string });
    return messages.some((m) => m.type === "refresh");
  }, "refresh requested after resume");

  const afterShow = sockets[0]!.sent.slice(beforeShow).map((raw) => JSON.parse(raw) as { type: string; cols?: number; rows?: number });
  const resizeIdx = afterShow.findIndex((m) => m.type === "resize" && m.cols === 80 && m.rows === 40);
  const refreshIdx = afterShow.findIndex((m) => m.type === "refresh");
  expect(resizeIdx).toBeGreaterThanOrEqual(0);
  expect(refreshIdx).toBeGreaterThan(resizeIdx);
  expect(view.host.querySelector(".xterm-rows")!.children.length).toBe(40);
});
