import { expect, test } from "bun:test";
import { Terminal, type IBufferCell, type IBufferLine } from "@xterm/xterm";
import { attachTerminalScrollHandlers } from "../../src/client/hooks/terminal/terminal-scroll-handlers.js";
import {
  type SemanticSelectionLevel
} from "../../src/client/hooks/terminal/terminal-smart-selection.js";

/**
 * The touch handler's sequencing, against a stand-in terminal: sequences of
 * fingers that a browser cannot produce on demand (CDP cannot lift one finger
 * of two). A drag in the alternate screen is forwarded to xterm as one wheel
 * event per line, which the stand-in's screen counts.
 */

interface Finger { identifier: number; clientX: number; clientY: number }

function standIn(options: {
  readsWheel?: boolean;
  onBlur?: () => void;
  lines?: string[];
  mouseTrackingMode?: "none" | "x10" | "vt200" | "drag" | "any";
  onSelectSemantic?: (
    levels: SemanticSelectionLevel[],
    index: number,
    anchor: { col: number; row: number },
    syncPrimarySelection: boolean
  ) => void;
  shouldPasteOnBlankLongPress?: () => boolean;
  onBlankLongPress?: (anchor: { col: number; row: number }) => void;
  onDismissBlankPaste?: () => void;
} = {}) {
  const container = document.createElement("div");
  const element = document.createElement("div");
  const screen = document.createElement("div");
  screen.className = "xterm-screen";
  // 80 × 24 cells of 10 × 10px, for the cell a wheel report names.
  let rectReads = 0;
  let screenTop = 0;
  screen.getBoundingClientRect = () => {
    rectReads += 1;
    return { left: 0, top: screenTop, width: 800, height: 240, right: 800, bottom: screenTop + 240, x: 0, y: screenTop, toJSON: () => ({}) } as DOMRect;
  };
  element.append(screen);
  container.append(element);
  const forwarded: number[] = [];
  const scrolled: number[] = [];
  const selections: Array<{ col: number; row: number; length: number }> = [];
  screen.addEventListener("wheel", (event) => forwarded.push(Math.sign((event as WheelEvent).deltaY)));
  const bufferLines: IBufferLine[] | null = options.lines
    ? options.lines.map((text) => ({
        isWrapped: false,
        length: 80,
        getCell: (col: number, cell?: IBufferCell) => {
          const ch = text[col] ?? "";
          const target = (cell ?? {}) as { _c?: string } & IBufferCell;
          target._c = ch;
          target.getChars = () => target._c ?? "";
          target.getWidth = () => 1;
          return target;
        },
        translateToString: (trimRight?: boolean) => (trimRight ? text.replace(/[ \t]+$/, "") : text)
      } as unknown as IBufferLine))
    : null;
  const markers: Array<{ line: number; isDisposed: boolean; dispose: () => void }> = [];
  let selectionRange: { start: { x: number; y: number }; end: { x: number; y: number } } | undefined;
  const terminal = {
    buffer: {
      active: {
        type: "alternate",
        viewportY: 0,
        baseY: 0,
        cursorY: 0,
        ...(bufferLines
          ? {
              length: bufferLines.length,
              getLine: (y: number) => bufferLines[y],
              getNullCell: () => ({ getChars: () => "", getWidth: () => 1 }) as unknown as IBufferCell
            }
          : {})
      }
    },
    modes: { mouseTrackingMode: options.mouseTrackingMode ?? "none" },
    rows: 24,
    cols: 80,
    options: { fontSize: 10 },
    element,
    hasSelection: () => Boolean(selectionRange),
    getSelectionPosition: () => selectionRange,
    registerMarker: (offset = 0) => {
      const buf = terminal.buffer.active as { baseY: number; cursorY: number };
      const marker = {
        line: buf.baseY + buf.cursorY + offset,
        isDisposed: false,
        dispose() {
          marker.isDisposed = true;
          marker.line = -1;
        }
      };
      markers.push(marker);
      return marker;
    },
    scrollLines: (delta: number) => {
      scrolled.push(delta);
      const buf = terminal.buffer.active as { viewportY: number };
      buf.viewportY = Math.max(0, buf.viewportY + delta);
    },
    select: (col: number, row: number, length: number) => {
      selections.push({ col, row, length });
      const endIdx = row * 80 + col + length;
      const lastIdx = Math.max(row * 80 + col, endIdx - 1);
      selectionRange = {
        start: { x: col, y: row },
        end: { x: (lastIdx % 80) + 1, y: Math.floor(lastIdx / 80) }
      };
    },
    clearSelection: () => {
      selectionRange = undefined;
    },
    blur: () => { options.onBlur?.(); },
    attachCustomWheelEventHandler: (handler: (event: WheelEvent) => boolean) => { wheelHandler = handler; }
  } as unknown as Terminal;
  let wheelHandler: (event: WheelEvent) => boolean = () => true;
  const bufferListeners: Array<() => void> = [];
  (terminal.buffer as unknown as { onBufferChange: unknown }).onBufferChange = (listener: () => void) => {
    bufferListeners.push(listener);
    return { dispose: () => {} };
  };
  const sent: string[] = [];
  attachTerminalScrollHandlers(container, terminal, {
    sendInput: (data) => sent.push(data),
    readsWheel: () => options.readsWheel ?? false,
    ...(options.onSelectSemantic ? { onSelectSemantic: options.onSelectSemantic } : {}),
    ...(options.shouldPasteOnBlankLongPress ? { shouldPasteOnBlankLongPress: options.shouldPasteOnBlankLongPress } : {}),
    ...(options.onBlankLongPress ? { onBlankLongPress: options.onBlankLongPress } : {}),
    ...(options.onDismissBlankPaste ? { onDismissBlankPaste: options.onDismissBlankPaste } : {})
  });
  const setScreen = (type: "normal" | "alternate") => {
    (terminal.buffer.active as { type: string }).type = type;
    for (const listener of bufferListeners) listener();
  };
  const wheel = (deltaY: number, deltaMode = 1) => {
    const event = new window.WheelEvent("wheel", { deltaY, deltaMode });
    // happy-dom's WheelEvent takes no pointer position from its init.
    Object.defineProperty(event, "clientX", { value: 50 });
    Object.defineProperty(event, "clientY", { value: 50 });
    return wheelHandler(event as unknown as WheelEvent);
  };
  const touch = (type: string, fingers: Finger[]) => {
    const event = new window.Event(type, { cancelable: true });
    const list = { length: fingers.length, item: (i: number) => fingers[i] ?? null };
    Object.defineProperty(event, "touches", { value: type === "touchend" ? { length: 0, item: () => null } : list });
    Object.defineProperty(event, "changedTouches", { value: list });
    container.dispatchEvent(event);
    return event;
  };
  const click = (
    clientX: number,
    clientY: number,
    extra: { shiftKey?: boolean; timeStamp?: number; downX?: number; downY?: number; stopDownPropagation?: boolean } = {}
  ) => {
    const stopListener = extra.stopDownPropagation
      ? (e: Event) => { e.stopPropagation(); }
      : null;
    if (stopListener) screen.addEventListener("mousedown", stopListener);
    try {
      const down = new window.MouseEvent("mousedown", {
        bubbles: true,
        cancelable: true,
        button: 0,
        clientX: extra.downX ?? clientX,
        clientY: extra.downY ?? clientY,
        shiftKey: extra.shiftKey
      });
      screen.dispatchEvent(down);
    } finally {
      if (stopListener) screen.removeEventListener("mousedown", stopListener);
    }
    const event = new window.MouseEvent("click", {
      bubbles: true,
      cancelable: true,
      button: 0,
      clientX,
      clientY,
      shiftKey: extra.shiftKey
    });
    if (extra.timeStamp !== undefined) {
      Object.defineProperty(event, "timeStamp", { value: extra.timeStamp });
    }
    screen.dispatchEvent(event);
    return event;
  };
  return { container, screen, touch, click, forwarded, scrolled, sent, wheel, setScreen, rectReads: () => rectReads, selections, setScreenTop: (top: number) => { screenTop = top; }, terminal };
}

// Lines are the font size × 1.16: 11.6px here.
const at = (identifier: number, clientY: number): Finger => ({ identifier, clientX: 100, clientY });

test("when the finger carrying the drag changes, travel restarts from the new finger", () => {
  const { touch, forwarded } = standIn();
  touch("touchstart", [at(1, 100)]);
  touch("touchmove", [at(1, 108)]);
  // A second finger lands far below; the first lifts; the second carries on.
  touch("touchmove", [at(2, 500)]);
  expect(forwarded).toStrictEqual([]);
  touch("touchmove", [at(2, 500 + 11.6 + 0.1)]);
  expect(forwarded).toStrictEqual([-1]);
});

test("pixel wheel events measure grid bounds once per event and touch drags reuse metrics across moves", () => {
  const { wheel, touch, sent, rectReads } = standIn({ readsWheel: true });
  // 30px at 10px cellHeight = 3 lines = 1 SGR wheel report.
  wheel(-30, 0);
  expect(sent).toStrictEqual(["\x1b[<64;6;6M"]);
  expect(rectReads()).toBe(1);

  const beforeTouch = rectReads();
  touch("touchstart", [at(1, 100)]);
  touch("touchmove", [at(1, 100 - 11.6 * 3 - 0.1)]);
  touch("touchmove", [at(1, 100 - 11.6 * 6 - 0.2)]);
  touch("touchmove", [at(1, 100 - 11.6 * 9 - 0.3)]);
  touch("touchend", [at(1, 100 - 11.6 * 9 - 0.3)]);
  expect(sent.length).toBe(4);
  expect(rectReads() - beforeTouch).toBe(1);
});

test("multi-step wheel events in wheel-report mode send one batched report string", () => {
  const { wheel, sent } = standIn({ readsWheel: true });
  // 9 lines at 3 lines per report = 3 wheel reports in a single sendInput call.
  wheel(-9, 1);
  expect(sent).toStrictEqual(["\x1b[<64;6;6M".repeat(3)]);
});

test("long-press selection remeasures screen bounds when blurring shifts the terminal without resizing", async () => {
  let shift: (() => void) | null = null;
  const { touch, selections, setScreenTop } = standIn({
    onBlur: () => { shift?.(); }
  });
  shift = () => setScreenTop(100);
  // Anchor starts at row 5 (y=55 when screenTop=0).
  touch("touchstart", [{ identifier: 1, clientX: 55, clientY: 55 }]);
  await new Promise((r) => setTimeout(r, 550));
  // After blur shifts screenTop to 100, row 5 now sits at y=155.
  touch("touchmove", [{ identifier: 1, clientX: 55, clientY: 155 }]);
  touch("touchend", [{ identifier: 1, clientX: 55, clientY: 155 }]);
  expect(selections.at(-1)).toEqual({ col: 5, row: 5, length: 1 });
});

test("suppresses native touch contextmenu when custom paste is available and preserves desktop right-click and plain-HTTP fallback", async () => {
  const s = standIn({
    lines: ["hello world"],
    shouldPasteOnBlankLongPress: () => true
  });

  // Desktop right-click with no prior touch passes through to xterm.
  let screenContextMenus = 0;
  s.screen.addEventListener("contextmenu", () => { screenContextMenus += 1; });
  const desktopMenu = new window.MouseEvent("contextmenu", { bubbles: true, cancelable: true });
  s.screen.dispatchEvent(desktopMenu);
  expect(desktopMenu.defaultPrevented).toBe(false);
  expect(screenContextMenus).toBe(1);

  // Non-editable DOM selectstart is prevented, while xterm's helper textarea stays selectable.
  const screenSelect = new window.Event("selectstart", { bubbles: true, cancelable: true });
  s.screen.dispatchEvent(screenSelect);
  expect(screenSelect.defaultPrevented).toBe(true);

  const textarea = document.createElement("textarea");
  s.container.appendChild(textarea);
  const textareaSelect = new window.Event("selectstart", { bubbles: true, cancelable: true });
  textarea.dispatchEvent(textareaSelect);
  expect(textareaSelect.defaultPrevented).toBe(false);

  // Touch long-press activates before 450ms and intercepts touch contextmenu in capture
  // before xterm's own handler on the screen can move/focus .xterm-helper-textarea,
  // while leaving xterm's helper textarea contextmenu intact.
  s.touch("touchstart", [{ identifier: 1, clientX: 25, clientY: 5 }]);
  const duringTouchMenu = new window.MouseEvent("contextmenu", { bubbles: true, cancelable: true });
  s.screen.dispatchEvent(duringTouchMenu);
  expect(duringTouchMenu.defaultPrevented).toBe(true);
  expect(screenContextMenus).toBe(1);

  const textareaTouchMenu = new window.MouseEvent("contextmenu", { bubbles: true, cancelable: true });
  textarea.dispatchEvent(textareaTouchMenu);
  expect(textareaTouchMenu.defaultPrevented).toBe(false);

  await new Promise((r) => setTimeout(r, 440));
  expect(s.selections.at(-1)).toEqual({ col: 0, row: 0, length: 5 });

  s.touch("touchend", [{ identifier: 1, clientX: 25, clientY: 5 }]);
  const trailingTouchMenu = new window.MouseEvent("contextmenu", { bubbles: true, cancelable: true });
  s.screen.dispatchEvent(trailingTouchMenu);
  expect(trailingTouchMenu.defaultPrevented).toBe(true);

  // Explicit mouse pointerType is never blocked even right after a touch.
  const explicitMouseMenu = new window.MouseEvent("contextmenu", { bubbles: true, cancelable: true });
  Object.defineProperty(explicitMouseMenu, "pointerType", { value: "mouse" });
  s.screen.dispatchEvent(explicitMouseMenu);
  expect(explicitMouseMenu.defaultPrevented).toBe(false);

  // When custom paste is unavailable (e.g. plain-HTTP LAN), native touch contextmenu
  // is preserved as the Paste fallback.
  const plainHttp = standIn({
    lines: ["hello world"],
    shouldPasteOnBlankLongPress: () => false
  });
  plainHttp.touch("touchstart", [{ identifier: 2, clientX: 25, clientY: 5 }]);
  const fallbackTouchMenu = new window.MouseEvent("contextmenu", { bubbles: true, cancelable: true });
  plainHttp.screen.dispatchEvent(fallbackTouchMenu);
  expect(fallbackTouchMenu.defaultPrevented).toBe(false);
  plainHttp.touch("touchend", [{ identifier: 2, clientX: 25, clientY: 5 }]);
});
