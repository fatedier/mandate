import type { Terminal } from "@xterm/xterm";
import { TERMINAL_LINE_HEIGHT } from "@/lib/terminal-helpers";
import { createWheelStepper, reportsWheel, scrollRoute, sgrWheelReport } from "./terminal-scroll-routing";
import {
  applySemanticLevel,
  clearSelectionEvictionGuard,
  computeTerminalSemanticTargets,
  selectTerminalRange,
  type SemanticSelectionLevel
} from "./terminal-smart-selection";

interface TerminalTouchCell {
  col: number;
  row: number;
}

interface GridMetrics {
  rect: DOMRect;
  cellWidth: number;
  cellHeight: number;
  cols: number;
  rows: number;
}

/** A wheel report moves a program about three lines (Codex scrolls three per
 *  report, as terminals conventionally do), so one goes out per three lines
 *  of finger or wheel travel and the content keeps pace with the gesture. */
const LINES_PER_WHEEL_REPORT = 3;

export function attachTerminalScrollHandlers(
  container: HTMLElement,
  terminal: Terminal,
  options: {
    /** Raw input to the program, bypassing any input transform. */
    sendInput: (data: string) => void;
    /** Whether the pane's program reads wheel reports without asking. */
    readsWheel: () => boolean;
    /** Applies a semantic selection level while keeping progressive expansion state. */
    onSelectSemantic?: (
      levels: SemanticSelectionLevel[],
      index: number,
      anchor: { col: number; row: number },
      syncPrimarySelection: boolean
    ) => void;
    /** Whether a stationary touch long-press on blank space should open a
     *  paste-only popover instead of selecting a single whitespace cell. */
    shouldPasteOnBlankLongPress?: () => boolean;
    /** Called on touchend after a stationary long-press on blank space. */
    onBlankLongPress?: (cell: { col: number; row: number }) => void;
    /** Called when new pointer/touch activity should dismiss any blank paste bar. */
    onDismissBlankPaste?: () => void;
  }
) {
  const route = () => scrollRoute({
    alternate: terminal.buffer.active.type === "alternate",
    mouseTracking: terminal.modes.mouseTrackingMode,
    readsWheel: options.readsWheel()
  });
  const wheelSteps = createWheelStepper(LINES_PER_WHEEL_REPORT);
  let cachedScreen: HTMLElement | null = null;
  const getScreenElement = (): HTMLElement | null => {
    if (cachedScreen && terminal.element?.contains(cachedScreen)) return cachedScreen;
    cachedScreen = terminal.element?.querySelector<HTMLElement>(".xterm-screen") ?? null;
    return cachedScreen;
  };
  const sendWheelReports = (steps: number, clientX: number, clientY: number, metrics?: GridMetrics | null) => {
    const count = Math.abs(steps);
    if (count === 0) return;
    const cell = viewportCellAt(clientX, clientY, metrics === undefined ? gridMetrics() : metrics);
    if (!cell) return;
    const report = sgrWheelReport(steps < 0 ? -1 : 1, cell.col + 1, cell.row + 1);
    options.sendInput(count === 1 ? report : report.repeat(count));
  };
  // xterm decides what a wheel means to the program (its mouse protocol, or
  // arrows in the alternate screen, with DECCKM); a drag hands it one line at
  // a time as a wheel would.
  // Set while a drag's own wheel events pass through xterm, so the wheel
  // handler below leaves them to xterm and to the drag's own bookkeeping.
  let forwarding = false;
  const forwardToXterm = (count: number, clientX: number, clientY: number) => {
    const screen = getScreenElement();
    if (!screen) return;
    forwarding = true;
    try {
      for (let i = 0; i < Math.abs(count); i += 1) {
        screen.dispatchEvent(new WheelEvent("wheel", {
          deltaY: count < 0 ? -1 : 1, deltaMode: WheelEvent.DOM_DELTA_LINE, clientX, clientY, bubbles: true, cancelable: true
        }));
      }
    } finally {
      forwarding = false;
    }
  };

  // The one case xterm's own wheel handling gets wrong: in the alternate
  // screen it sends arrows, and a program that reads wheel reports without
  // asking (Codex) takes an arrow as its previous prompt.
  terminal.attachCustomWheelEventHandler((event) => {
    if (forwarding) return true;
    const where = route();
    if (where !== "wheel-report") {
      // Noted, so a remainder left for the program never outlives a switch.
      wheelSteps.add(0, where);
      return true;
    }
    // A mostly sideways wheel is a pan, not a scroll: kept from xterm, which
    // would turn its vertical drift into an arrow (a recalled prompt), and
    // left to the page to pan.
    if (Math.abs(event.deltaX) > Math.abs(event.deltaY)) return false;
    // Handled here: kept from the container's history scroll below too, which
    // would only redraw a screen that has no history.
    event.preventDefault();
    event.stopPropagation();
    const metrics = event.deltaMode === WheelEvent.DOM_DELTA_PIXEL ? gridMetrics() : undefined;
    const steps = wheelSteps.add(wheelLines(event, metrics), where);
    if (steps !== 0) sendWheelReports(steps, event.clientX, event.clientY, metrics);
    return false;
  });

  const wheelLines = (event: WheelEvent, metrics?: GridMetrics | null) => {
    if (event.deltaMode === WheelEvent.DOM_DELTA_LINE) return event.deltaY;
    if (event.deltaMode === WheelEvent.DOM_DELTA_PAGE) return event.deltaY * terminal.rows;
    const resolved = metrics === undefined ? gridMetrics() : metrics;
    return event.deltaY / (resolved?.cellHeight ?? touchLineHeight());
  };

  const onWheel = (event: WheelEvent) => {
    if (Math.abs(event.deltaY) < Math.abs(event.deltaX)) return;
    let lines: number;
    if (event.deltaMode === 1) lines = event.deltaY;
    else if (event.deltaMode === 2) lines = event.deltaY * terminal.rows;
    else lines = event.deltaY / 24;
    const rounded = Math.trunc(lines);
    if (rounded === 0) return;
    event.preventDefault();
    terminal.scrollLines(rounded);
  };

  let touchLastX = 0;
  let touchLastY = 0;
  let touchLineRemainder = 0;
  /** Where the drag's last move went: a fraction of a line left on one
   *  screen does not count toward the program of the next. */
  let touchDestination: string | null = null;
  /** The finger carrying the drag: another one taking over starts afresh. */
  let activeTouch: number | null = null;
  // A program switching screens ends whatever travel was pending for the last
  // one, with or without a scroll in between.
  const bufferChange = terminal.buffer.onBufferChange(() => {
    wheelSteps.reset();
    touchLineRemainder = 0;
  });
  const touchTarget = () => {
    const where = route();
    const wheelReports = where === "xterm" && reportsWheel(terminal.modes.mouseTrackingMode);
    return { where, wheelReports, destination: wheelReports ? "xterm-wheel" : where };
  };
  let longPressStartX = 0;
  let longPressStartY = 0;
  let longPressAnchor: TerminalTouchCell | null = null;
  let longPressTimer: number | null = null;
  let selecting = false;
  let longPressSmartActive = false;
  let longPressBlank = false;
  let longPressSpan: { startIndex: number; endIndex: number; cols: number } | null = null;
  let lastTouchAt = 0;
  // Slightly shorter than mobile browsers' ~450-500ms native long-press threshold
  // so custom terminal selection activates before the OS text callout.
  const LONG_PRESS_MS = 400;
  const LONG_PRESS_TOLERANCE_PX = 10;
  const TOUCH_CONTEXTMENU_GUARD_MS = 800;

  const MULTI_CLICK_MS = 450;
  let lastClickAt = 0;
  let lastClickCell: TerminalTouchCell | null = null;
  let clickCount = 0;
  let mouseDownX = 0;
  let mouseDownY = 0;
  let mouseDownValid = false;

  const selectSemantic = (
    levels: SemanticSelectionLevel[],
    index: number,
    anchor: TerminalTouchCell,
    syncPrimarySelection: boolean
  ) => {
    const level = levels[index];
    if (!level) return;
    if (options.onSelectSemantic) {
      options.onSelectSemantic(levels, index, anchor, syncPrimarySelection);
    } else {
      applySemanticLevel(terminal, level, { syncPrimarySelection });
    }
  };

  const cancelLongPress = () => {
    if (longPressTimer !== null) {
      window.clearTimeout(longPressTimer);
      longPressTimer = null;
    }
  };
  const touchLineHeight = () => {
    const fontSize = Number(terminal.options.fontSize);
    if (Number.isFinite(fontSize) && fontSize > 0) return fontSize * TERMINAL_LINE_HEIGHT;
    return 24;
  };
  let touchMetrics: GridMetrics | null = null;
  function gridMetrics(): GridMetrics | null {
    const grid = getScreenElement() ?? terminal.element;
    const rect = grid?.getBoundingClientRect();
    if (!rect) return null;
    const cols = terminal.cols;
    const rows = terminal.rows;
    const cellWidth = rect.width / cols;
    const measuredCellHeight = rect.height / rows;
    const cellHeight = measuredCellHeight > 0 ? measuredCellHeight : touchLineHeight();
    if (cellWidth <= 0 || cellHeight <= 0) return null;
    return { rect, cellWidth, cellHeight, cols, rows };
  }
  const getTouchMetrics = (): GridMetrics | null => {
    if (touchMetrics && touchMetrics.cols === terminal.cols && touchMetrics.rows === terminal.rows) {
      return touchMetrics;
    }
    touchMetrics = gridMetrics();
    return touchMetrics;
  };
  /** The visible cell under a point, clamped to the screen, 0-based. */
  function viewportCellAt(clientX: number, clientY: number, metrics = gridMetrics()): TerminalTouchCell | null {
    if (!metrics) return null;
    return {
      col: clamp(Math.floor((clientX - metrics.rect.left) / metrics.cellWidth), 0, Math.max(terminal.cols - 1, 0)),
      row: clamp(Math.floor((clientY - metrics.rect.top) / metrics.cellHeight), 0, Math.max(terminal.rows - 1, 0))
    };
  }
  const clientToBufferCell = (
    clientX: number,
    clientY: number,
    clampToViewport: boolean,
    metrics = gridMetrics()
  ): TerminalTouchCell | null => {
    if (!metrics) return null;
    const { rect, cellWidth, cellHeight } = metrics;
    const xInside = clientX - rect.left;
    const yInside = clientY - rect.top;
    if (!clampToViewport && (xInside < 0 || xInside >= rect.width || yInside < 0 || yInside >= rect.height)) {
      return null;
    }
    const col = clamp(Math.floor(xInside / cellWidth), 0, Math.max(terminal.cols - 1, 0));
    const rowInViewport = clamp(Math.floor(yInside / cellHeight), 0, Math.max(terminal.rows - 1, 0));
    return { col, row: terminal.buffer.active.viewportY + rowInViewport };
  };
  const selectFromAnchor = (anchor: TerminalTouchCell, target: TerminalTouchCell) => {
    const cols = terminal.cols;
    const anchorIndex = anchor.row * cols + anchor.col;
    const targetIndex = target.row * cols + target.col;
    const start = anchorIndex <= targetIndex ? anchor : target;
    const length = Math.abs(targetIndex - anchorIndex) + 1;
    selectTerminalRange(terminal, start.col, start.row, length);
  };
  const selectFromLongPress = (target: TerminalTouchCell) => {
    if (!longPressAnchor) return;
    if (longPressSpan && terminal.cols === longPressSpan.cols) {
      const cols = terminal.cols;
      const targetStart = target.row * cols + target.col;
      const targetEnd = targetStart + 1;
      const startIndex = Math.min(longPressSpan.startIndex, targetStart);
      const endIndex = Math.max(longPressSpan.endIndex, targetEnd);
      const length = endIndex - startIndex;
      if (length > 0) {
        selectTerminalRange(terminal, startIndex % cols, Math.floor(startIndex / cols), length);
      }
      return;
    }
    selectFromAnchor(longPressAnchor, target);
  };
  const onTouchStart = (event: TouchEvent) => {
    lastTouchAt = Date.now();
    options.onDismissBlankPaste?.();
    if (event.touches.length !== 1) return;
    const touch = event.touches.item(0);
    if (!touch) return;
    touchMetrics = null;
    touchLastX = touch.clientX;
    touchLastY = touch.clientY;
    activeTouch = touch.identifier;
    touchLineRemainder = 0;
    // Where the drag starts going: only a change from here drops travel.
    touchDestination = touchTarget().destination;
    wheelSteps.reset();
    selecting = false;
    longPressSmartActive = false;
    longPressBlank = false;
    longPressSpan = null;
    longPressStartX = touch.clientX;
    longPressStartY = touch.clientY;
    longPressAnchor = clientToBufferCell(touch.clientX, touch.clientY, false, getTouchMetrics());
    cancelLongPress();
    if (!longPressAnchor) return;
    longPressTimer = window.setTimeout(() => {
      longPressTimer = null;
      if (!longPressAnchor) return;
      selecting = true;
      // Blurring the terminal can close a mobile keyboard and shift the
      // terminal's position without changing cols/rows.
      touchMetrics = null;
      terminal.blur();
      // Drop any stray browser DOM selection so mobile browsers don't open
      // their native Copy/Select callout alongside xterm's selection bar.
      const domSelection = window.getSelection?.();
      if (domSelection && !domSelection.isCollapsed) domSelection.removeAllRanges();
      const targets = computeTerminalSemanticTargets(terminal, longPressAnchor.col, longPressAnchor.row);
      if (targets.wordIndex >= 0) {
        const wordLevel = targets.levels[targets.wordIndex]!;
        const cols = terminal.cols;
        const startIndex = wordLevel.row * cols + wordLevel.col;
        longPressSpan = { startIndex, endIndex: startIndex + wordLevel.length, cols };
        longPressSmartActive = true;
        longPressBlank = false;
        // Touch selections must never sync Linux PRIMARY (focuses helper textarea on Android).
        selectSemantic(targets.levels, targets.wordIndex, longPressAnchor, false);
      } else if (options.shouldPasteOnBlankLongPress?.()) {
        longPressSpan = null;
        longPressSmartActive = false;
        longPressBlank = true;
        if (terminal.hasSelection()) terminal.clearSelection();
      } else {
        longPressSpan = null;
        longPressSmartActive = false;
        longPressBlank = false;
        selectTerminalRange(terminal, longPressAnchor.col, longPressAnchor.row, 1);
      }
    }, LONG_PRESS_MS);
  };
  const onTouchMove = (event: TouchEvent) => {
    if (event.touches.length !== 1) return;
    const touch = event.touches.item(0);
    if (!touch) return;
    // A drag scrolls what a wheel would: the history, or the program. Where
    // that is is settled first, before any move is set aside (a long press,
    // a selection, a sideways move), so travel pending for one destination
    // never reaches another whichever way the gesture got there.
    // A second finger landed and the first lifted: travel is counted from
    // where the remaining finger is, not from where the first one was.
    if (touch.identifier !== activeTouch) {
      activeTouch = touch.identifier;
      touchLastX = touch.clientX;
      touchLastY = touch.clientY;
      touchLineRemainder = 0;
      wheelSteps.reset();
      touchDestination = touchTarget().destination;
      return;
    }
    const { where, wheelReports, destination } = touchTarget();
    if (destination !== touchDestination) {
      touchLineRemainder = 0;
      touchDestination = destination;
      wheelSteps.add(0, destination);
      // Travel is counted from here: pixels moved before the switch (inside
      // the long-press tolerance, say) belong to the old destination.
      touchLastX = touch.clientX;
      touchLastY = touch.clientY;
    }
    if (longPressTimer !== null) {
      const dx = touch.clientX - longPressStartX;
      const dy = touch.clientY - longPressStartY;
      if (Math.hypot(dx, dy) <= LONG_PRESS_TOLERANCE_PX) {
        return;
      }
      cancelLongPress();
    }
    if (selecting && longPressAnchor) {
      event.preventDefault();
      // Remeasure during selection drags: blurring the terminal on long press
      // can animate the mobile keyboard away and move the grid without resizing it.
      const target = clientToBufferCell(touch.clientX, touch.clientY, true);
      if (target) {
        if ((longPressSmartActive || longPressBlank) && target.col === longPressAnchor.col && target.row === longPressAnchor.row) {
          return;
        }
        longPressSmartActive = false;
        longPressBlank = false;
        selectFromLongPress(target);
      }
      return;
    }
    if (terminal.hasSelection()) return;
    const deltaX = touch.clientX - touchLastX;
    const deltaY = touchLastY - touch.clientY;
    touchLastX = touch.clientX;
    touchLastY = touch.clientY;
    if (Math.abs(deltaY) < Math.abs(deltaX)) return;

    touchLineRemainder += deltaY / touchLineHeight();
    const lines = Math.trunc(touchLineRemainder);
    if (lines === 0) return;
    touchLineRemainder -= lines;
    event.preventDefault();
    const steps = wheelSteps.add(lines, destination);
    if (where === "history") {
      terminal.scrollLines(lines);
    } else if (where === "wheel-report") {
      sendWheelReports(steps, touch.clientX, touch.clientY, getTouchMetrics());
    } else if (wheelReports) {
      forwardToXterm(steps, touch.clientX, touch.clientY);
    } else {
      // Arrows, one per line, as xterm sends them for the wheel.
      forwardToXterm(lines, touch.clientX, touch.clientY);
    }
  };
  const onTouchEnd = (event: TouchEvent) => {
    lastTouchAt = Date.now();
    if (selecting && longPressAnchor) {
      // Prevent the browser from synthesizing a trailing click after a
      // stationary long-press release, which would clear the selected word
      // or dismiss the blank-space Paste bar.
      if (event.cancelable) event.preventDefault();
      if (longPressBlank) {
        if (event.type === "touchend") {
          options.onBlankLongPress?.({ col: longPressAnchor.col, row: longPressAnchor.row });
        }
      } else if (!longPressSmartActive) {
        const touch = event.changedTouches.item(0);
        if (touch) {
          const target = clientToBufferCell(touch.clientX, touch.clientY, true);
          if (target) selectFromLongPress(target);
        }
      }
    }
    activeTouch = null;
    touchMetrics = null;
    touchLineRemainder = 0;
    // Travel a drag left short of a step ends with it, not in a later wheel.
    wheelSteps.reset();
    selecting = false;
    longPressSmartActive = false;
    longPressBlank = false;
    longPressSpan = null;
    longPressAnchor = null;
    cancelLongPress();
  };

  // Prevent mobile browsers' native long-press menu and DOM text selection
  // when our custom touch Paste action is available, while keeping desktop
  // mouse right-click, xterm's helper textarea, and plain-HTTP fallback intact.
  const onContextMenu = (event: MouseEvent) => {
    const pointerType = (event as MouseEvent & { pointerType?: string }).pointerType;
    if (pointerType === "mouse") return;
    if (event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLInputElement) {
      return;
    }
    if (!options.shouldPasteOnBlankLongPress?.()) return;
    if (
      pointerType === "touch" ||
      activeTouch !== null ||
      selecting ||
      longPressTimer !== null ||
      (lastTouchAt > 0 && Date.now() - lastTouchAt < TOUCH_CONTEXTMENU_GUARD_MS)
    ) {
      event.preventDefault();
      event.stopPropagation();
    }
  };
  const onSelectStart = (event: Event) => {
    if (event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLInputElement) {
      return;
    }
    event.preventDefault();
  };

  // Desktop smart multi-click: leave mousedown, drag selection, Shift-click, and
  // edge auto-scroll to xterm natively, and apply semantic Word / Line / Paragraph
  // selection on stationary multi-clicks (2 / 3 / 4+).
  const onMouseDown = (event: MouseEvent) => {
    options.onDismissBlankPaste?.();
    if (event.button !== 0) {
      mouseDownValid = false;
      return;
    }
    clearSelectionEvictionGuard(terminal);
    mouseDownX = event.clientX;
    mouseDownY = event.clientY;
    mouseDownValid = true;
  };
  const onClick = (event: MouseEvent) => {
    if (event.button !== 0 || event.altKey) {
      clickCount = 0;
      return;
    }
    if (terminal.modes.mouseTrackingMode !== "none" && !event.shiftKey) {
      clickCount = 0;
      return;
    }
    const screen = getScreenElement();
    if (!screen || !(event.target instanceof Node) || !screen.contains(event.target)) {
      clickCount = 0;
      return;
    }
    // If the pointer moved significantly between mousedown and click, the user
    // performed a drag selection — keep xterm's native drag selection intact.
    if (mouseDownValid && Math.hypot(event.clientX - mouseDownX, event.clientY - mouseDownY) > 6) {
      clickCount = 0;
      mouseDownValid = false;
      return;
    }
    mouseDownValid = false;
    const cell = clientToBufferCell(event.clientX, event.clientY, false);
    if (!cell) {
      clickCount = 0;
      return;
    }
    const now = event.timeStamp || Date.now();
    const sameSpot =
      lastClickCell !== null &&
      lastClickCell.row === cell.row &&
      Math.abs(lastClickCell.col - cell.col) <= 1;
    clickCount = now - lastClickAt <= MULTI_CLICK_MS && sameSpot ? clickCount + 1 : 1;
    lastClickAt = now;
    lastClickCell = cell;

    if (clickCount < 2) return;
    const targets = computeTerminalSemanticTargets(terminal, cell.col, cell.row);
    if (targets.levels.length === 0) return;

    // On double-click over whitespace (no Word target), leave xterm's native
    // whitespace selection alone rather than substituting the entire line.
    if (clickCount === 2 && targets.wordIndex < 0) return;
    const idx =
      clickCount === 2
        ? targets.wordIndex
        : clickCount === 3
          ? targets.lineIndex
          : targets.paragraphIndex;
    selectSemantic(targets.levels, idx, cell, true);
  };

  container.addEventListener("wheel", onWheel, { passive: false });
  // Capture phase records drag origins even when xterm stops propagation of
  // Shift-mousedown under mouse-tracking mode.
  container.addEventListener("mousedown", onMouseDown, { capture: true, passive: true });
  container.addEventListener("click", onClick);
  container.addEventListener("touchstart", onTouchStart, { passive: true });
  container.addEventListener("touchmove", onTouchMove, { passive: false });
  container.addEventListener("touchend", onTouchEnd, { passive: false });
  container.addEventListener("touchcancel", onTouchEnd);
  // Capture phase intercepts touch contextmenu before xterm's own
  // rightClickHandler moves and focuses .xterm-helper-textarea.
  container.addEventListener("contextmenu", onContextMenu, { capture: true });
  container.addEventListener("selectstart", onSelectStart);

  return () => {
    bufferChange.dispose();
    cancelLongPress();
    touchMetrics = null;
    cachedScreen = null;
    container.removeEventListener("wheel", onWheel);
    container.removeEventListener("mousedown", onMouseDown, { capture: true });
    container.removeEventListener("click", onClick);
    container.removeEventListener("touchstart", onTouchStart);
    container.removeEventListener("touchmove", onTouchMove);
    container.removeEventListener("touchend", onTouchEnd);
    container.removeEventListener("touchcancel", onTouchEnd);
    container.removeEventListener("contextmenu", onContextMenu, { capture: true });
    container.removeEventListener("selectstart", onSelectStart);
  };
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}
