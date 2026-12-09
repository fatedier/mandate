import { expect, test } from "bun:test";
import { act, useRef } from "react";
import type { FitAddon } from "@xterm/addon-fit";
import type { Terminal } from "@xterm/xterm";
import { useTerminalGeometry } from "@/hooks/useTerminalGeometry";
import type { TerminalGeometry } from "@/lib/terminal-helpers";
import { mount } from "../helpers/mount.js";
import { onCleanup } from "../helpers/cleanup.js";

/** A phone's screen, for the hook's mobile branches. */
function onAPhone() {
  const real = { window: window.matchMedia, global: globalThis.matchMedia };
  const phone = ((query: string) => ({ matches: query.includes("max-width"), media: query, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {}, onchange: null, dispatchEvent: () => false })) as typeof window.matchMedia;
  window.matchMedia = phone;
  globalThis.matchMedia = phone;
  onCleanup(() => { window.matchMedia = real.window; globalThis.matchMedia = real.global; });
}

const grid = { options: {}, cols: 80, rows: 24, resize(cols: number, rows: number) { grid.cols = cols; grid.rows = rows; } };
const terminal = grid as unknown as Terminal;
/** The phone's own size, as the fit addon measures it. */
const fitAddon = { proposeDimensions: () => ({ cols: 47, rows: 30 }) } as unknown as FitAddon;

function Probe({ fitBrowser, keyboardOpen, pane, sent }: { fitBrowser: boolean; keyboardOpen: boolean; pane: { paneId: string; paneWidth: number; paneHeight: number }; sent: TerminalGeometry[] }) {
  const containerRef = useRef<HTMLDivElement | null>(document.createElement("div"));
  const terminalRef = useRef<Terminal | null>(terminal);
  const fitAddonRef = useRef<FitAddon | null>(fitAddon);
  useTerminalGeometry({ pane: pane as never, fitWidth: false, fitBrowser, mobileKeyboardOpen: keyboardOpen, containerRef, terminalRef, fitAddonRef, onResize: (g) => { sent.push(g); } });
  return null;
}

test("on a phone with its keyboard open, fitted again after showing the pane's size, it takes the phone's size, not the pane's it showed", () => {
  onAPhone();
  const sent: TerminalGeometry[] = [];
  const view = mount(<Probe fitBrowser keyboardOpen={false} pane={{ paneId: "%3", paneWidth: 80, paneHeight: 24 }} sent={sent} />);
  expect(sent.at(-1)).toEqual({ cols: 47, rows: 30 });
  // Given back: the pane's own size.
  act(() => { view.rerender(<Probe fitBrowser={false} keyboardOpen pane={{ paneId: "%3", paneWidth: 120, paneHeight: 40 }} sent={sent} />); });
  expect(sent.at(-1)).toEqual({ cols: 120, rows: 40 });
  // Used again with the keyboard still open: the phone's size again.
  act(() => { view.rerender(<Probe fitBrowser keyboardOpen pane={{ paneId: "%3", paneWidth: 120, paneHeight: 40 }} sent={sent} />); });
  expect(sent.at(-1)).toEqual({ cols: 47, rows: 30 });
});

test("updating pane metadata with unchanged dimensions does not re-create the ResizeObserver", () => {
  const realResizeObserver = globalThis.ResizeObserver;
  let observes = 0;
  let disconnects = 0;
  class CountingResizeObserver {
    observe() { observes += 1; }
    unobserve() {}
    disconnect() { disconnects += 1; }
  }
  globalThis.ResizeObserver = CountingResizeObserver as unknown as typeof ResizeObserver;
  onCleanup(() => { globalThis.ResizeObserver = realResizeObserver; });

  const sent: TerminalGeometry[] = [];
  const paneA = { paneId: "%3", paneWidth: 80, paneHeight: 24, currentCommand: "zsh" };
  const paneB = { paneId: "%3", paneWidth: 80, paneHeight: 24, currentCommand: "vim" };
  const paneC = { paneId: "%3", paneWidth: 100, paneHeight: 30, currentCommand: "vim" };
  const view = mount(<Probe fitBrowser={false} keyboardOpen={false} pane={paneA} sent={sent} />);
  expect(observes).toBe(1);
  expect(disconnects).toBe(0);

  act(() => { view.rerender(<Probe fitBrowser={false} keyboardOpen={false} pane={paneB} sent={sent} />); });
  expect(observes).toBe(1);
  expect(disconnects).toBe(0);

  act(() => { view.rerender(<Probe fitBrowser={false} keyboardOpen={false} pane={paneC} sent={sent} />); });
  expect(sent.at(-1)).toEqual({ cols: 100, rows: 30 });
});

test("freezing geometry while hidden prevents container resizes from shrinking xterm away from its retained lease", () => {
  const realResizeObserver = globalThis.ResizeObserver;
  let activeCallback: ResizeObserverCallback | null = null;
  class ManualResizeObserver {
    constructor(cb: ResizeObserverCallback) { activeCallback = cb; }
    observe() {}
    unobserve() {}
    disconnect() { activeCallback = null; }
  }
  globalThis.ResizeObserver = ManualResizeObserver as unknown as typeof ResizeObserver;
  onCleanup(() => { globalThis.ResizeObserver = realResizeObserver; });

  let proposed = { cols: 80, rows: 24 };
  const localGrid = { options: {}, cols: 80, rows: 24, resize(cols: number, rows: number) { localGrid.cols = cols; localGrid.rows = rows; } };
  const localFit = { proposeDimensions: () => proposed } as unknown as FitAddon;
  const sent: TerminalGeometry[] = [];
  function FreezeProbe({ freeze }: { freeze: boolean }) {
    const containerRef = useRef<HTMLDivElement | null>(document.createElement("div"));
    const terminalRef = useRef<Terminal | null>(localGrid as unknown as Terminal);
    const fitAddonRef = useRef<FitAddon | null>(localFit);
    useTerminalGeometry({
      pane: { paneId: "%3", paneWidth: 80, paneHeight: 24 } as never,
      fitWidth: false,
      fitBrowser: true,
      freeze,
      containerRef,
      terminalRef,
      fitAddonRef,
      onResize: (g) => { sent.push(g); }
    });
    return null;
  }

  const view = mount(<FreezeProbe freeze={false} />);
  expect([localGrid.cols, localGrid.rows]).toEqual([80, 24]);
  expect(activeCallback).not.toBeNull();

  // Hide/freeze: ResizeObserver detaches and shrinking the container does NOT resize xterm.
  act(() => { view.rerender(<FreezeProbe freeze />); });
  expect(activeCallback).toBeNull();
  proposed = { cols: 20, rows: 8 };
  act(() => { view.rerender(<FreezeProbe freeze />); });
  expect([localGrid.cols, localGrid.rows]).toEqual([80, 24]);

  // Container returns to 80x24 before unfreezing: xterm stayed aligned at 80x24 throughout.
  proposed = { cols: 80, rows: 24 };
  const sentBefore = sent.length;
  act(() => { view.rerender(<FreezeProbe freeze={false} />); });
  expect([localGrid.cols, localGrid.rows]).toEqual([80, 24]);
  expect(sent.length).toBe(sentBefore);
});
