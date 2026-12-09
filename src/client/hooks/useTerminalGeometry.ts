import { useCallback, useEffect, useMemo, useRef } from "react";
import type { FitAddon } from "@xterm/addon-fit";
import type { Terminal } from "@xterm/xterm";
import type { SnapshotPane } from "@/lib/snapshot-types";
import {
  TERMINAL_FONT_SIZE,
  MOBILE_WEB_FIT_WIDTH_COLS,
  paneTerminalGeometry,
  terminalDimension,
  terminalBrowserFitGeometry,
  terminalMeasuredFitGeometry,
  terminalFitWidthFontSize,
  isMobileTerminalViewport,
  type TerminalGeometry
} from "@/lib/terminal-helpers";

const MOBILE_WEB_FIT_RESIZE_SETTLE_MS = 180;

interface UseTerminalGeometryOptions {
  pane: SnapshotPane | null | undefined;
  fitWidth: boolean;
  fitBrowser: boolean;
  /** Keep xterm's local grid frozen at its retained leased geometry while a
   *  fitted tab is hidden, so container resizes cannot drift xterm away from
   *  tmux before the tab is shown again. */
  freeze?: boolean;
  mobileKeyboardOpen?: boolean;
  containerRef: React.RefObject<HTMLDivElement | null>;
  terminalRef: React.RefObject<Terminal | null>;
  fitAddonRef: React.RefObject<FitAddon | null>;
  onResize?: (geometry: TerminalGeometry) => void;
}

export function useTerminalGeometry({
  pane,
  fitWidth,
  fitBrowser,
  freeze = false,
  mobileKeyboardOpen = false,
  containerRef,
  terminalRef,
  fitAddonRef,
  onResize
}: UseTerminalGeometryOptions) {
  const paneWidth = pane?.paneWidth;
  const paneHeight = pane?.paneHeight;
  // Geometry only depends on the pane's cell dimensions, not metadata/process
  // refreshes that hand down a new pane object every few seconds.
  const paneSize = useMemo<SnapshotPane | null>(
    () => (paneWidth === undefined && paneHeight === undefined ? null : { paneWidth, paneHeight }),
    [paneWidth, paneHeight]
  );
  const geometryRef = useRef<TerminalGeometry>(paneTerminalGeometry(paneSize));
  const fitBrowserRef = useRef(fitBrowser);
  const mobileKeyboardOpenRef = useRef(mobileKeyboardOpen);
  const onResizeRef = useRef(onResize);

  useEffect(() => {
    mobileKeyboardOpenRef.current = mobileKeyboardOpen;
  }, [mobileKeyboardOpen]);

  useEffect(() => {
    onResizeRef.current = onResize;
  }, [onResize]);

  // xterm's grid (cols × rows) MUST match the tmux pane's actual size.
  // Programs running inside the pane (Claude Code, vim, htop, etc.) emit
  // bytes positioned for tmux's pane geometry — if xterm is bigger, the
  // status bar / input box land in the middle of the screen with empty
  // rows below; if smaller, content gets cropped. In fitBrowser mode the
  // browser becomes the source of truth and the server resizes tmux to
  // this computed grid; otherwise the pane's existing tmux geometry wins.
  // On mobile Web fit uses the real browser width by default. The user can
  // additionally enable fitWidth to keep an 80-column layout squeezed into
  // the device width.
  const apply = useCallback((): TerminalGeometry => {
    const terminal = terminalRef.current;
    const paneTarget = paneTerminalGeometry(paneSize);
    if (!terminal) return paneTarget;

    const mobile = isMobileTerminalViewport();
    if (fitBrowser) {
      terminal.options.fontSize = mobile && fitWidth
        ? terminalFitWidthFontSize(containerRef.current, MOBILE_WEB_FIT_WIDTH_COLS)
        : TERMINAL_FONT_SIZE;
    } else if (mobile && fitWidth) {
      terminal.options.fontSize = terminalFitWidthFontSize(containerRef.current, paneTarget.cols);
    } else {
      terminal.options.fontSize = TERMINAL_FONT_SIZE;
    }

    const proposed = fitBrowser
      ? (terminalMeasuredFitGeometry(terminal, fitAddonRef.current, containerRef.current, paneSize, { fitWidth })
        ?? terminalBrowserFitGeometry(containerRef.current, paneSize, { fitWidth }))
      : undefined;
    const minCols = fitBrowser && mobile && fitWidth ? MOBILE_WEB_FIT_WIDTH_COLS : 20;
    const target = proposed
      ? {
          cols: terminalDimension(proposed.cols, paneTarget.cols, minCols, 300),
          rows: terminalDimension(proposed.rows, paneTarget.rows, 8, 200)
        }
      : paneTarget;
    // The keyboard's open: the fitted grid it had stays (each step of the
    // keyboard's motion would resize tmux). Not when it only now comes to
    // be fitted (the grid it had was the pane's size, not this screen's).
    const stableTarget = fitBrowser && mobile && mobileKeyboardOpenRef.current && fitBrowserRef.current === fitBrowser
      ? geometryRef.current
      : target;

    if (!fitBrowser && mobile && fitWidth) {
      terminal.options.fontSize = terminalFitWidthFontSize(containerRef.current, stableTarget.cols);
    }
    if (terminal.cols !== stableTarget.cols || terminal.rows !== stableTarget.rows) {
      terminal.resize(stableTarget.cols, stableTarget.rows);
    }
    return stableTarget;
  }, [paneSize, fitWidth, fitBrowser, containerRef, terminalRef, fitAddonRef]);

  // Schedule resize on container changes via ResizeObserver — only the
  // font may need rescaling for fitWidth unless fitBrowser is active.
  useEffect(() => {
    const container = containerRef.current;
    if (!container || freeze) return undefined;
    let frame: number | null = null;
    let timer: number | null = null;

    const clearFrame = () => {
      if (frame !== null) cancelAnimationFrame(frame);
      frame = null;
    };
    const clearTimer = () => {
      if (timer !== null) window.clearTimeout(timer);
      timer = null;
    };
    const run = () => {
      frame = null;
      timer = null;
      const next = apply();
      const prev = geometryRef.current;
      if (next.cols !== prev.cols || next.rows !== prev.rows) {
        geometryRef.current = next;
        onResizeRef.current?.(next);
      }
    };
    const scheduleFrame = () => {
      clearFrame();
      frame = requestAnimationFrame(() => {
        run();
      });
    };
    const schedule = () => {
      // Mobile soft-keyboard open/close emits a burst of visualViewport and
      // ResizeObserver updates while the browser animates the content area.
      // In Web fit, every intermediate grid would resize tmux and force TUIs
      // to redraw. Wait for the viewport to settle and send one final size.
      if (fitBrowser && isMobileTerminalViewport()) {
        clearFrame();
        clearTimer();
        timer = window.setTimeout(scheduleFrame, MOBILE_WEB_FIT_RESIZE_SETTLE_MS);
        return;
      }
      clearTimer();
      scheduleFrame();
    };
    const observer = new ResizeObserver(() => {
      schedule();
    });
    observer.observe(container);
    const viewport = fitBrowser ? window.visualViewport : null;
    viewport?.addEventListener("resize", schedule);
    viewport?.addEventListener("scroll", schedule);
    return () => {
      observer.disconnect();
      viewport?.removeEventListener("resize", schedule);
      viewport?.removeEventListener("scroll", schedule);
      clearFrame();
      clearTimer();
    };
  }, [apply, containerRef, fitBrowser, freeze]);

  // Re-apply when fitWidth, pane, or frozen state changes
  const wasFrozenRef = useRef(freeze);
  useEffect(() => {
    const wasFrozen = wasFrozenRef.current;
    wasFrozenRef.current = freeze;
    if (freeze) return;
    const next = apply();
    const prev = geometryRef.current;
    const modeChanged = fitBrowserRef.current !== fitBrowser;
    fitBrowserRef.current = fitBrowser;
    if (modeChanged || next.cols !== prev.cols || next.rows !== prev.rows) {
      geometryRef.current = next;
      // When unfreezing on tab return, LiveTerminal's `shown` effect sends the
      // single fit confirmation using the updated `geometry.current`.
      if (!wasFrozen || modeChanged) onResizeRef.current?.(next);
    }
  }, [apply, fitBrowser, freeze]);

  return {
    geometry: geometryRef,
    apply
  };
}
