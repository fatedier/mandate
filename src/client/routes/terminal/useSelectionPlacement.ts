import { useCallback, useEffect, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from "react";
import type { Terminal } from "@xterm/xterm";
import type { TerminalSelectionRange } from "@/hooks/useTerminalSession";
import { readLoupeSlice, type LoupeSlice } from "@/hooks/terminal/terminal-smart-selection";
import { readTerminalBlockSelection } from "@/lib/terminal-helpers";
import {
  clientToSelectionBoundary,
  copyButtonPlace,
  rangeBoundary,
  selectBetweenBoundaries,
  selectionHandleGeometry,
  type SelectionHandleGeometry,
  type SelectionHandleKind
} from "./terminal-helpers";

/** A phone's end handle reaches this far under the selection's last line. */
const END_HANDLE_REACH = 44;
const LOUPE_WIDTH = 196;
const LOUPE_HEIGHT = 40;
const LOUPE_LIFT_ABOVE_FINGER = 48;

/** What goes with a terminal selection, kept on it as the terminal scrolls,
 *  resizes or refits: a phone's two handles at its ends, dragged to move
 *  either end (a desktop has none), and at every width its Copy button,
 *  beside it as a phone's own copy menu is, out of sight while a pointer
 *  makes or moves the selection. */
export function useSelectionPlacement(input: {
  isMobile: boolean;
  terminalRef: RefObject<Terminal | null>;
  selectionPosition: TerminalSelectionRange | null;
  hasSelection: boolean;
  /** Buffer cell for a stationary blank-space touch long-press Paste popover. */
  pasteAnchor?: { col: number; row: number } | null;
  terminalShellRef: RefObject<HTMLDivElement | null>;
  terminalViewportRef: RefObject<HTMLDivElement | null>;
  terminalContainerRef: RefObject<HTMLDivElement | null>;
  /** The floating selection toolbar, measured to place it. */
  selectionBarRef: RefObject<HTMLDivElement | null>;
  /** The mobile handle-drag magnifier loupe, positioned directly via GPU transform. */
  loupeRef: RefObject<HTMLDivElement | null>;
  /** A phone's key bar, over the terminal's foot while shown. */
  mobileInputBarRef: RefObject<HTMLDivElement | null>;
  /** Layout that moves the grid or changes the floating bar's width. */
  layout: {
    fitBrowser: boolean;
    fitWidth: boolean;
    keyboardOpen: boolean;
    keysVisible: boolean;
    lift: number;
    nextExpandLabel: string | null;
    showPaste?: boolean;
  };
}) {
  const { isMobile, terminalRef, selectionPosition, pasteAnchor = null, terminalShellRef, terminalViewportRef, terminalContainerRef, selectionBarRef, loupeRef, mobileInputBarRef } = input;
  const [selectionHandles, setSelectionHandles] = useState<SelectionHandleGeometry | null>(null);
  const [copyPlace, setCopyPlace] = useState<{ left: number; top: number } | null>(null);
  const [loupeSlice, setLoupeSlice] = useState<LoupeSlice | null>(null);
  // Read by the placing, which a handle's drag calls as it was when the
  // drag began; the state places again when it lifts.
  const pointerDownRef = useRef(false);
  const [pointerDown, setPointerDownState] = useState(false);
  const setPointerDown = useCallback((down: boolean) => {
    pointerDownRef.current = down;
    setPointerDownState(down);
  }, []);
  const selectionDragCleanupRef = useRef<(() => void) | null>(null);

  const { fitBrowser, fitWidth, keyboardOpen, keysVisible, lift, nextExpandLabel, showPaste = false } = input.layout;
  const updateSelectionHandles = useCallback(() => {
    const terminal = terminalRef.current;
    const hasActiveSelection = Boolean(terminal?.hasSelection());
    if (!hasActiveSelection && !pasteAnchor) {
      setSelectionHandles((prev) => (prev === null ? prev : null));
      setCopyPlace((prev) => (prev === null ? prev : null));
      return;
    }
    const shell = terminalShellRef.current;
    const viewport = terminalViewportRef.current;
    const range = hasActiveSelection
      ? (terminal?.getSelectionPosition() ?? selectionPosition)
      : (pasteAnchor ? { start: { x: pasteAnchor.col, y: pasteAnchor.row }, end: { x: pasteAnchor.col + 1, y: pasteAnchor.row } } : null);
    const grid = terminal?.element?.querySelector<HTMLElement>(".xterm-screen") ?? terminal?.element;
    const gridRect = grid?.getBoundingClientRect();
    if (!terminal || !range || !shell || !viewport || !gridRect) {
      setSelectionHandles((prev) => (prev === null ? prev : null));
      setCopyPlace((prev) => (prev === null ? prev : null));
      return;
    }

    const shellRect = shell.getBoundingClientRect();
    const viewportRect = viewport.getBoundingClientRect();
    const placed = { range, grid: gridRect, shell: shellRect, cols: terminal.cols, rows: terminal.rows, viewportY: terminal.buffer.active.viewportY };
    setSelectionHandles(hasActiveSelection && isMobile ? selectionHandleGeometry({ ...placed, viewport: viewportRect }) : null);

    const button = selectionBarRef.current;
    if (!button || pointerDownRef.current) {
      setCopyPlace(null);
      return;
    }
    // A phone's key bar lies over the terminal's foot: the room ends above it.
    const bar = isMobile && keysVisible ? mobileInputBarRef.current?.getBoundingClientRect() : null;
    const bottom = bar ? Math.min(viewportRect.bottom, bar.top) : viewportRect.bottom;
    const room = { left: viewportRect.left, right: viewportRect.right, width: viewportRect.width, top: viewportRect.top, bottom, height: bottom - viewportRect.top };
    const next = copyButtonPlace({
      ...placed,
      room,
      size: { width: button.offsetWidth, height: button.offsetHeight },
      clearBelow: hasActiveSelection && isMobile ? END_HANDLE_REACH : 0,
      block: hasActiveSelection ? readTerminalBlockSelection(terminal) : false
    });
    setCopyPlace((prev) => prev && next && prev.left === next.left && prev.top === next.top ? prev : next);
  }, [isMobile, keysVisible, selectionPosition, pasteAnchor, terminalRef, terminalShellRef, terminalViewportRef, selectionBarRef, mobileInputBarRef]);

  useLayoutEffect(() => {
    updateSelectionHandles();
  }, [updateSelectionHandles, fitBrowser, fitWidth, keyboardOpen, keysVisible, lift, nextExpandLabel, showPaste, input.hasSelection, pasteAnchor, pointerDown]);

  useEffect(() => {
    // No selection or paste popover: leave streaming output scroll/resize events untouched.
    if (!input.hasSelection && !pasteAnchor) return;
    const viewport = terminalViewportRef.current;
    // The same terminal while this is mounted: a new one comes with a new
    // mount (LiveTerminal keys it by pane and process).
    const terminal = terminalRef.current;
    if (!viewport) return;
    const update = () => updateSelectionHandles();
    viewport.addEventListener("scroll", update, { passive: true });
    window.addEventListener("resize", update);
    window.visualViewport?.addEventListener("resize", update);
    // The terminal's own scroll: its history, or output moving the screen up.
    const scrolled = terminal?.onScroll(update);
    // The grid's own size, a refit (a new font, rows or columns) applied
    // after this places; and the room it shows in, which a panel or the
    // sidebar resizes with no window resize.
    const screen = terminal?.element?.querySelector(".xterm-screen");
    const resized = new ResizeObserver(update);
    if (screen) resized.observe(screen);
    resized.observe(viewport);
    return () => {
      viewport.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
      window.visualViewport?.removeEventListener("resize", update);
      scrolled?.dispose();
      resized.disconnect();
    };
  }, [input.hasSelection, pasteAnchor, terminalRef, terminalViewportRef, updateSelectionHandles]);

  // A pointer down on the terminal makes a selection (a mouse's drag, a
  // phone's long press) or scrolls it: the Copy button waits for it to lift.
  useEffect(() => {
    const container = terminalContainerRef.current;
    if (!container) return;
    const down = (event: PointerEvent) => {
      if (event.button === 0) setPointerDown(true);
    };
    const up = () => setPointerDown(false);
    container.addEventListener("pointerdown", down, true);
    document.addEventListener("pointerup", up, true);
    document.addEventListener("pointercancel", up, true);
    document.addEventListener("touchend", up, true);
    document.addEventListener("touchcancel", up, true);
    return () => {
      container.removeEventListener("pointerdown", down, true);
      document.removeEventListener("pointerup", up, true);
      document.removeEventListener("pointercancel", up, true);
      document.removeEventListener("touchend", up, true);
      document.removeEventListener("touchcancel", up, true);
    };
  }, [terminalContainerRef, setPointerDown]);

  useEffect(() => () => {
    selectionDragCleanupRef.current?.();
    selectionDragCleanupRef.current = null;
  }, []);

  const beginSelectionHandleDrag = (
    kind: SelectionHandleKind,
    event: ReactPointerEvent<HTMLButtonElement>
  ) => {
    const terminal = terminalRef.current;
    const range = terminal?.getSelectionPosition() ?? selectionPosition;
    if (!terminal || !range) return;
    event.preventDefault();
    event.stopPropagation();
    terminal.blur();

    selectionDragCleanupRef.current?.();
    setPointerDown(true);
    const fixed = rangeBoundary(range, kind === "start" ? "end" : "start");
    let lastMoving = rangeBoundary(range, kind);

    // Measure shell & cell height once on drag start so pointermove stays layout-free.
    const shellRect = terminalShellRef.current?.getBoundingClientRect() ?? null;
    const gridEl = terminal.element?.querySelector<HTMLElement>(".xterm-screen") ?? terminal.element;
    const gridRect = gridEl?.getBoundingClientRect() ?? null;
    const cellHeight = gridRect && terminal.rows > 0 ? gridRect.height / terminal.rows : 18;
    const grabOffsetY = -Math.min(18, Math.max(10, cellHeight * 0.7));

    const positionLoupe = (clientX: number, clientY: number) => {
      const loupe = loupeRef.current;
      if (!loupe || !shellRect) return;
      const relX = clientX - shellRect.left;
      const relY = clientY - shellRect.top;
      const minCenterX = LOUPE_WIDTH / 2 + 8;
      const maxCenterX = Math.max(minCenterX, shellRect.width - LOUPE_WIDTH / 2 - 8);
      const x = Math.max(minCenterX, Math.min(relX, maxCenterX)) - LOUPE_WIDTH / 2;
      const y = Math.max(6, relY - LOUPE_HEIGHT - LOUPE_LIFT_ABOVE_FINGER);
      loupe.style.transform = `translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, 0)`;
    };

    let rafId = 0;
    let pendingX = event.clientX;
    let pendingY = event.clientY;
    let hasPendingMove = false;

    const applyPendingBoundary = (updateLoupe: boolean) => {
      const moving = clientToSelectionBoundary(terminal, pendingX, pendingY + grabOffsetY);
      if (!moving) return;
      if (moving.row !== lastMoving.row || moving.col !== lastMoving.col) {
        lastMoving = moving;
        selectBetweenBoundaries(terminal, fixed, moving);
        updateSelectionHandles();
        if (updateLoupe) {
          const nextRange = terminal.getSelectionPosition();
          if (nextRange) setLoupeSlice(readLoupeSlice(terminal, moving, nextRange));
        }
      }
    };

    const flushFrame = () => {
      rafId = 0;
      hasPendingMove = false;
      positionLoupe(pendingX, pendingY);
      applyPendingBoundary(true);
    };

    const onPointerMove = (moveEvent: PointerEvent) => {
      moveEvent.preventDefault();
      pendingX = moveEvent.clientX;
      pendingY = moveEvent.clientY;
      hasPendingMove = true;
      if (!rafId) rafId = window.requestAnimationFrame(flushFrame);
    };
    const finishDrag = (endEvent?: PointerEvent) => {
      const shouldFlush = endEvent?.type === "pointerup" && (hasPendingMove || rafId !== 0);
      if (rafId) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
      if (shouldFlush && endEvent) {
        pendingX = endEvent.clientX;
        pendingY = endEvent.clientY;
        hasPendingMove = false;
        applyPendingBoundary(false);
      } else {
        hasPendingMove = false;
      }
      document.removeEventListener("pointermove", onPointerMove);
      document.removeEventListener("pointerup", finishDrag);
      document.removeEventListener("pointercancel", finishDrag);
      selectionDragCleanupRef.current = null;
      setLoupeSlice(null);
      setPointerDown(false);
    };
    selectionDragCleanupRef.current = () => finishDrag();
    document.addEventListener("pointermove", onPointerMove, { passive: false });
    document.addEventListener("pointerup", finishDrag);
    document.addEventListener("pointercancel", finishDrag);

    // Show the loupe immediately on grab so the boundary is visible before the first move.
    setLoupeSlice(readLoupeSlice(terminal, lastMoving, range));
    positionLoupe(event.clientX, event.clientY);
  };

  return { selectionHandles, copyPlace, loupeSlice, beginSelectionHandleDrag };
}
