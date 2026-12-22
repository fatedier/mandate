import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Terminal, type IMarker } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import "@xterm/xterm/css/xterm.css";
import { copyTextToClipboard } from "@/lib/clipboard";
import { api } from "@/lib/api-paths";
import { getPaneDisplayCommand } from "@/lib/render";
import type { SnapshotPane } from "@/lib/snapshot-types";
import type { PaneByIdResponse } from "@shared/api-contracts";
import {
  MOBILE_WEB_FIT_WIDTH_COLS,
  TERMINAL_DESKTOP_HISTORY_ROWS,
  TERMINAL_FONT_FAMILY,
  TERMINAL_FONT_SIZE,
  TERMINAL_LINE_HEIGHT,
  isMobileTerminalViewport,
  paneTerminalGeometry,
  terminalBrowserFitGeometry,
  terminalFitWidthFontSize,
  terminalInitialHistoryRows,
  terminalMeasuredFitGeometry,
  terminalWebSocketUrl,
  type TerminalGeometry
} from "@/lib/terminal-helpers";
import { createTerminalDebugCapture } from "./terminal/terminal-debug";
import { createTerminalFrameWriter, createTerminalWriteQueue } from "./terminal/terminal-frames";
import { connectTerminal, type TerminalConnection, type TerminalConnectionStatus } from "./terminal/terminal-reconnect";
import { attachTerminalScrollHandlers } from "./terminal/terminal-scroll-handlers";
import { createProgramTracker } from "./terminal/terminal-scroll-routing";
import {
  TERMINAL_WORD_SEPARATOR,
  applySemanticLevel,
  clearSelectionEvictionGuard,
  computeTerminalSemanticLevels,
  type SemanticSelectionLevel
} from "./terminal/terminal-smart-selection";
import { isDocumentDarkTheme, terminalThemeForMode } from "./terminal/terminal-theme";

type TerminalStatus = TerminalConnectionStatus;

export interface TerminalSelectionRange {
  start: { x: number; y: number };
  end: { x: number; y: number };
}

export interface TerminalPasteAnchor {
  col: number;
  row: number;
}

interface UseTerminalSessionResult {
  containerRef: React.RefObject<HTMLDivElement | null>;
  terminalRef: React.RefObject<Terminal | null>;
  fitAddonRef: React.RefObject<FitAddon | null>;
  status: TerminalStatus;
  firstPaintReady: boolean;
  scrolledBack: boolean;
  hasSelection: boolean;
  selectionPosition: TerminalSelectionRange | null;
  /** Buffer cell targeted by a stationary blank-space long-press on touch devices, or null. */
  pasteAnchor: TerminalPasteAnchor | null;
  clearPasteAnchor: () => void;
  /** Label of the next semantic expansion level (e.g. "Path", "Line", "Paragraph"), or null. */
  nextExpandLabel: string | null;
  expandSelection: () => void;
  sendInput: (data: string) => void;
  pasteText: (text: string) => boolean;
  sendResize: (geometry: TerminalGeometry) => void;
  /** Its window fitted to it at `geometry` (`auto`: until a terminal on the
   *  window is used after it; `ifHeld`: only update auto/dormant state on an
   *  existing lease without taking or resizing the window; `revalidate`:
   *  confirm live tmux geometry before taking the no-op `kept` path;
   *  `dormant`: mark a hidden tab's lease inactive for same-window hand-back),
   *  or let go (`grace`: delay restore briefly). */
  sendFit: (geometry: TerminalGeometry | null, options?: { auto?: boolean; grace?: boolean; ifHeld?: boolean; revalidate?: boolean; dormant?: boolean }) => void;
  sendRefresh: () => void;
  /** The terminal used (any way, the page's included): when it happens with
   *  no socket open, the next one opened asks its fit as that use, not as a
   *  resume. */
  noteUse: () => void;
  focusTerminal: () => void;
  scrollToBottom: () => void;
  copySelection: (options?: { restoreFocus?: boolean }) => Promise<string | null>;
}

export type TerminalControl = { type: "given-back"; cols?: number; rows?: number };

interface UseTerminalSessionOptions {
  transformInput?: (data: string) => string;
  initialFitBrowser?: boolean;
  fitWidth?: boolean;
  requestWebFit?: boolean;
  /** Its fit asked for as Auto. */
  requestAuto?: boolean;
  /** The server's word to this terminal, on its socket: its window given
   *  back (`given-back`, with the pane's size when the server knew it).
   *  True when the page takes it: a "given back" one then resizes the
   *  terminal to that size at once, ahead of the next frame. */
  onControl?: (message: TerminalControl) => boolean | void;
  /** The terminal was used by someone: a key, typing, a paste, a tap, a
   *  click or a scroll on it, or a key of the keys bar. Never what the
   *  terminal sends by itself (its answers to its pane's queries). */
  onActivity?: () => void;
  /** False while the terminal is kept hidden behind another tab: pauses
   *  cursor blink so hidden xterm instances do not run idle paint timers. */
  shown?: boolean;
  /** When true, a stationary touch long-press on blank terminal space opens
   *  the Paste popover instead of selecting an empty cell. */
  allowBlankPaste?: boolean;
  /** The pid the page knows the pane by: the server refuses the socket when
   *  the id now names another pane, and the session reads "closed". */
  expectPid?: number | null;
}

function isTerminalControl(message: unknown): message is TerminalControl {
  return typeof message === "object" && message !== null && (message as { type?: unknown }).type === "given-back";
}

export function useTerminalSession(
  /** `program`, when given, is the pane's program through any wrapper
   *  (selectTerminalPane); without it, it is read from the pane itself. */
  pane: (SnapshotPane & { program?: string }) | null | undefined,
  options: UseTerminalSessionOptions = {}
): UseTerminalSessionResult {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const sendRef = useRef<((payload: object) => void) | null>(null);
  const transformInputRef = useRef(options.transformInput);
  // Read when a reconnect builds its URL, so it asks for the fit mode the
  // user is in now rather than the one the page opened with.
  const requestWebFitRef = useRef(options.requestWebFit);
  const requestAutoRef = useRef(options.requestAuto);
  const onActivityRef = useRef(options.onActivity);
  const onControlRef = useRef(options.onControl);
  const allowBlankPasteRef = useRef(Boolean(options.allowBlankPaste));
  const shown = options.shown ?? true;
  const shownRef = useRef(shown);
  useLayoutEffect(() => {
    shownRef.current = shown;
  }, [shown]);
  const socketOpenRef = useRef<() => boolean>(() => false);
  const usedWhileAwayRef = useRef(false);
  // Read on every scroll: the pane's program changes under a mounted terminal.
  // The program itself, not a wrapper tmux names instead (`node …/codex`).
  const program = pane?.program ?? getPaneDisplayCommand(pane);
  const [programTracker] = useState(createProgramTracker);
  const firstPaintReadyRef = useRef(true);

  const [status, setStatus] = useState<TerminalStatus>("connecting");
  const [firstPaintReady, setFirstPaintReady] = useState(true);
  const [scrolledBack, setScrolledBack] = useState(false);
  const [hasSelection, setHasSelection] = useState(false);
  const [selectionPosition, setSelectionPosition] = useState<TerminalSelectionRange | null>(null);
  const [pasteAnchor, setPasteAnchor] = useState<TerminalPasteAnchor | null>(null);
  const [semanticSelection, setSemanticSelection] = useState<{
    levels: SemanticSelectionLevel[];
    index: number;
    anchor: { col: number; row: number };
    cols: number;
    syncPrimarySelection: boolean;
  } | null>(null);
  const semanticRef = useRef<{
    levels: SemanticSelectionLevel[];
    index: number;
    anchor: { col: number; row: number };
    cols: number;
    syncPrimarySelection: boolean;
  } | null>(null);
  const semanticMarkerRef = useRef<IMarker | null>(null);
  const applyingSemanticRef = useRef(false);

  const disposeSemanticMarker = useCallback(() => {
    const marker = semanticMarkerRef.current;
    semanticMarkerRef.current = null;
    if (marker && !marker.isDisposed) marker.dispose();
  }, []);

  const clearSemanticSelection = useCallback(() => {
    disposeSemanticMarker();
    if (semanticRef.current !== null) {
      semanticRef.current = null;
      setSemanticSelection(null);
    }
  }, [disposeSemanticMarker]);

  useEffect(() => {
    transformInputRef.current = options.transformInput;
  }, [options.transformInput]);

  useEffect(() => {
    requestWebFitRef.current = options.requestWebFit;
  }, [options.requestWebFit]);

  useEffect(() => {
    requestAutoRef.current = options.requestAuto;
  }, [options.requestAuto]);

  useEffect(() => {
    onActivityRef.current = options.onActivity;
  }, [options.onActivity]);

  useEffect(() => {
    onControlRef.current = options.onControl;
  }, [options.onControl]);

  useEffect(() => {
    const enabled = Boolean(options.allowBlankPaste);
    allowBlankPasteRef.current = enabled;
    if (!enabled) setPasteAnchor(null);
  }, [options.allowBlankPaste]);

  useEffect(() => {
    programTracker.setSnapshot(program);
  }, [programTracker, program]);

  useEffect(() => {
    const syncCursorBlink = () => {
      const terminal = terminalRef.current;
      if (!terminal) return;
      const nextBlink = shown && (typeof document === "undefined" || document.visibilityState !== "hidden");
      if (terminal.options.cursorBlink !== nextBlink) {
        terminal.options.cursorBlink = nextBlink;
      }
    };
    syncCursorBlink();
    if (typeof document === "undefined") return undefined;
    document.addEventListener("visibilitychange", syncCursorBlink);
    return () => {
      document.removeEventListener("visibilitychange", syncCursorBlink);
    };
  }, [shown, pane?.paneId, options.expectPid]);

  const updateScrolledBack = useCallback((terminal: Terminal | null = terminalRef.current) => {
    const buffer = terminal?.buffer.active;
    setScrolledBack(Boolean(buffer && buffer.viewportY < buffer.baseY));
  }, []);

  const clearPasteAnchor = useCallback(() => {
    setPasteAnchor(null);
  }, []);

  /** Typed from outside the terminal (the keys bar): using it too. */
  const sendInput = useCallback((data: string) => {
    if (!data) return;
    setPasteAnchor(null);
    onActivityRef.current?.();
    sendRef.current?.({ type: "input", data });
  }, []);

  const sendResize = useCallback((geometry: TerminalGeometry) => {
    sendRef.current?.({ type: "resize", cols: geometry.cols, rows: geometry.rows });
  }, []);

  const sendFit = useCallback((geometry: TerminalGeometry | null, fit: { auto?: boolean; grace?: boolean; ifHeld?: boolean; revalidate?: boolean; dormant?: boolean } = {}) => {
    if (!geometry) {
      sendRef.current?.({ type: "fit", enabled: false, ...(fit.grace ? { grace: true } : {}) });
      return;
    }
    sendRef.current?.({
      type: "fit",
      enabled: true,
      cols: geometry.cols,
      rows: geometry.rows,
      ...(fit.auto ? { auto: true } : {}),
      ...(fit.ifHeld ? { ifHeld: true } : {}),
      ...(fit.revalidate ? { revalidate: true } : {}),
      ...(fit.dormant ? { dormant: true } : {})
    });
  }, []);

  const noteUse = useCallback(() => {
    if (!socketOpenRef.current()) usedWhileAwayRef.current = true;
  }, []);

  const sendRefresh = useCallback(() => {
    sendRef.current?.({ type: "refresh" });
  }, []);

  const focusTerminal = useCallback(() => {
    terminalRef.current?.focus();
  }, []);

  const scrollToBottom = useCallback(() => {
    const terminal = terminalRef.current;
    if (!terminal) return;
    terminal.scrollToBottom();
    updateScrolledBack(terminal);
  }, [updateScrolledBack]);

  const clearSelection = useCallback(() => {
    clearSemanticSelection();
    terminalRef.current?.clearSelection();
    setHasSelection(false);
    setSelectionPosition(null);
  }, [clearSemanticSelection]);

  const pasteText = useCallback((text: string): boolean => {
    const terminal = terminalRef.current;
    if (!text || !terminal || !socketOpenRef.current()) return false;
    setPasteAnchor(null);
    clearSelection();
    onActivityRef.current?.();
    terminal.paste(text);
    return true;
  }, [clearSelection]);

  const applySemanticSelection = useCallback((
    levels: SemanticSelectionLevel[],
    index: number,
    anchor: { col: number; row: number },
    syncPrimarySelection: boolean
  ) => {
    const terminal = terminalRef.current;
    const level = levels[index];
    if (!terminal || !level) return;
    disposeSemanticMarker();
    applyingSemanticRef.current = true;
    try {
      applySemanticLevel(terminal, level, { syncPrimarySelection });
    } finally {
      applyingSemanticRef.current = false;
    }
    const active = terminal.buffer?.active;
    if (
      typeof terminal.registerMarker === "function" &&
      typeof active?.baseY === "number" &&
      typeof active?.cursorY === "number"
    ) {
      semanticMarkerRef.current = terminal.registerMarker(anchor.row - (active.baseY + active.cursorY)) ?? null;
    }
    const next = { levels, index, anchor, cols: terminal.cols, syncPrimarySelection };
    semanticRef.current = next;
    setSemanticSelection(next);
  }, [disposeSemanticMarker]);

  const expandSelection = useCallback(() => {
    const terminal = terminalRef.current;
    const current = semanticRef.current;
    if (!terminal || !current || current.index + 1 >= current.levels.length) return;
    const livePos = terminal.getSelectionPosition();
    if (!livePos || terminal.cols !== current.cols) {
      clearSemanticSelection();
      return;
    }
    // Rebase against the anchor marker so scrollback trimming never expands stale rows;
    // if the anchor or selected start was evicted, simply dismiss the expand button.
    const activeLevel = current.levels[current.index]!;
    const marker = semanticMarkerRef.current;
    let rebasedAnchorRow: number;
    if (marker) {
      if (marker.isDisposed || marker.line < 0) {
        clearSemanticSelection();
        return;
      }
      rebasedAnchorRow = marker.line;
    } else {
      rebasedAnchorRow = current.anchor.row + (livePos.start.y - activeLevel.row);
    }
    const trimDelta = rebasedAnchorRow - current.anchor.row;
    if (
      activeLevel.row + trimDelta < 0 ||
      rebasedAnchorRow < 0 ||
      rebasedAnchorRow >= terminal.buffer.active.length
    ) {
      clearSemanticSelection();
      return;
    }
    const rebasedAnchor = { col: current.anchor.col, row: rebasedAnchorRow };
    const freshLevels = computeTerminalSemanticLevels(terminal, rebasedAnchor.col, rebasedAnchor.row);
    const cols = terminal.cols;
    const liveStart = livePos.start.y * cols + livePos.start.x;
    const liveEnd = livePos.end.y * cols + livePos.end.x;
    const exactIdx = freshLevels.findIndex((lv) => {
      const s = lv.row * cols + lv.col;
      return s === liveStart && s + lv.length === liveEnd;
    });
    const nextIdx =
      exactIdx >= 0 && exactIdx + 1 < freshLevels.length
        ? exactIdx + 1
        : freshLevels.findIndex((lv) => {
            const s = lv.row * cols + lv.col;
            const e = s + lv.length;
            return s <= liveStart && e >= liveEnd && lv.length > liveEnd - liveStart;
          });
    if (nextIdx < 0) {
      clearSemanticSelection();
      return;
    }
    applySemanticSelection(freshLevels, nextIdx, rebasedAnchor, current.syncPrimarySelection);
  }, [applySemanticSelection, clearSemanticSelection]);

  const copySelection = useCallback(async (options?: { restoreFocus?: boolean }): Promise<string | null> => {
    const text = terminalRef.current?.getSelection() ?? "";
    if (!text) return null;
    const ok = await copyTextToClipboard(text);
    // Restore terminal focus so the user can keep typing (the insecure-context
    // fallback moves focus to a hidden textarea).
    if (options?.restoreFocus !== false) terminalRef.current?.focus();
    if (ok) clearSelection();
    return ok ? text : null;
  }, [clearSelection]);

  useLayoutEffect(() => {
    const paneId = pane?.paneId;
    const maskInitialPaint = Boolean(options.requestWebFit);
    firstPaintReadyRef.current = !maskInitialPaint;
    setFirstPaintReady(!maskInitialPaint);
    setStatus("connecting");
    setScrolledBack(false);
    setHasSelection(false);
    setSelectionPosition(null);
    setPasteAnchor(null);
    clearSemanticSelection();
    const container = containerRef.current;
    if (!paneId || !container) return undefined;
    container.replaceChildren();

    let disposed = false;
    const initialGeometry = options.initialFitBrowser
      ? terminalBrowserFitGeometry(container, pane, { fitWidth: options.fitWidth })
      : paneTerminalGeometry(pane);
    const initialHistoryRows = terminalInitialHistoryRows();
    const initialFontSize = options.initialFitBrowser && options.fitWidth && isMobileTerminalViewport()
      ? terminalFitWidthFontSize(container, MOBILE_WEB_FIT_WIDTH_COLS)
      : TERMINAL_FONT_SIZE;

    const terminal = new Terminal({
      allowProposedApi: true,
      convertEol: false,
      cols: initialGeometry.cols,
      cursorBlink: shown && (typeof document === "undefined" || document.visibilityState !== "hidden"),
      cursorStyle: "block",
      fontFamily: TERMINAL_FONT_FAMILY,
      fontSize: initialFontSize,
      lineHeight: TERMINAL_LINE_HEIGHT,
      rows: initialGeometry.rows,
      // Keep at least a full desktop window of local scrollback so wrapped
      // replies and live output stay scrollable on mobile without making the
      // initial capture fetch huge history.
      scrollback: Math.max(TERMINAL_DESKTOP_HISTORY_ROWS, initialHistoryRows, initialGeometry.rows),
      theme: terminalThemeForMode(isDocumentDarkTheme()),
      wordSeparator: TERMINAL_WORD_SEPARATOR
    });
    const fitAddon = new FitAddon();
    const unicode11Addon = new Unicode11Addon();
    terminal.loadAddon(fitAddon);
    terminal.loadAddon(unicode11Addon);
    terminal.unicode.activeVersion = "11";
    terminal.open(container);
    terminalRef.current = terminal;
    fitAddonRef.current = fitAddon;
    let themeObserver: MutationObserver | null = null;
    if (typeof MutationObserver !== "undefined" && typeof document !== "undefined") {
      themeObserver = new MutationObserver(() => {
        terminal.options.theme = terminalThemeForMode(isDocumentDarkTheme());
      });
      themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    }

    // Once xterm is actually mounted, FitAddon can measure the real cell
    // height. Use that geometry for the initial Web fit request; the earlier
    // browser estimate can be off by a few rows on mobile and leaves bottom
    // lines clipped until a later resize.
    const wsGeometry = options.initialFitBrowser
      ? (terminalMeasuredFitGeometry(terminal, fitAddon, container, pane, { fitWidth: options.fitWidth }) ?? initialGeometry)
      : initialGeometry;
    if (terminal.cols !== wsGeometry.cols || terminal.rows !== wsGeometry.rows) {
      terminal.resize(wsGeometry.cols, wsGeometry.rows);
    }

    // One socket at a time; a reconnect replaces it. Input typed while no
    // socket is open is dropped, never queued: replaying keystrokes into a
    // shell after an unknown gap is not safe.
    let currentSocket: WebSocket | null = null;
    const send = (payload: object) => {
      if (currentSocket?.readyState === WebSocket.OPEN) {
        currentSocket.send(JSON.stringify(payload));
      }
    };
    sendRef.current = send;
    socketOpenRef.current = () => currentSocket?.readyState === WebSocket.OPEN;

    const { recordIn, recordOut } = createTerminalDebugCapture();

    const inputDisposable = terminal.onData((data) => {
      const outgoing = transformInputRef.current?.(data) ?? data;
      if (!outgoing) return;
      recordOut(outgoing);
      // A hidden (inert) terminal cannot receive user keystrokes; any onData
      // emitted while hidden is a passive xterm query reply (CPR/DA/OSC) and
      // must not reclaim another pane's fit lease on the server.
      send(shownRef.current ? { type: "input", data: outgoing } : { type: "input", data: outgoing, passive: true });
    });
    const scrollDisposable = terminal.onScroll(() => {
      setPasteAnchor(null);
      updateScrolledBack(terminal);
    });
    const writeDisposable = terminal.onWriteParsed(() => {
      updateScrolledBack(terminal);
    });
    const selectionDisposable = terminal.onSelectionChange(() => {
      if (!applyingSemanticRef.current && semanticRef.current !== null) {
        clearSemanticSelection();
      }
      const position = terminal.getSelectionPosition() ?? null;
      if (position) setPasteAnchor(null);
      setHasSelection(Boolean(position));
      setSelectionPosition(position);
    });
    const resizeDisposable = terminal.onResize(() => {
      setPasteAnchor(null);
      clearSemanticSelection();
    });

    // A program that just took the whole screen is often not in any snapshot
    // yet (the poll runs every few seconds), and where a scroll goes depends
    // on which program it is: ask for the pane's program now.
    const bufferDisposable = terminal.buffer.onBufferChange((buffer) => {
      setPasteAnchor(null);
      clearSemanticSelection();
      if (buffer.type !== "alternate") {
        programTracker.leaveAlternate();
        return;
      }
      programTracker.enterAlternate(fetch(api.paneById(paneId))
        .then((response) => (response.ok ? response.json() as Promise<PaneByIdResponse> : null))
        .then((body) => (body && !("error" in body) ? getPaneDisplayCommand(body) : null)));
    });

    // Used by someone: what the browser hands the terminal from a person (a
    // key, typing through an input method, a paste, a tap, a click, a scroll).
    // Not onData, which also carries the terminal's own answers to its pane.
    // A wheel fires many times a second: once a second is enough to say so.
    let wheeledAt = 0;
    const used = (event: Event) => {
      if (event.type === "keydown" || event.type === "input" || event.type === "paste") {
        setPasteAnchor(null);
      }
      if (event.type === "wheel") {
        if (event.timeStamp - wheeledAt < 1000) return;
        wheeledAt = event.timeStamp;
      }
      onActivityRef.current?.();
    };
    const USED_BY: Array<keyof HTMLElementEventMap> = ["keydown", "input", "paste", "pointerdown", "wheel", "touchstart"];
    for (const type of USED_BY) container.addEventListener(type, used, { capture: true, passive: true });

    const detachScrollHandlers = attachTerminalScrollHandlers(container, terminal, {
      sendInput: (data) => send({ type: "input", data }),
      readsWheel: () => programTracker.readsWheel(),
      onSelectSemantic: applySemanticSelection,
      shouldPasteOnBlankLongPress: () => allowBlankPasteRef.current,
      onBlankLongPress: (anchor) => setPasteAnchor(anchor),
      onDismissBlankPaste: () => setPasteAnchor(null)
    });

    // Shared by every socket, so a replacement's reset and capture wait for any
    // write still in xterm's buffer from the previous socket, while consecutive
    // data frames go straight to xterm's write buffer in one batch.
    const writeQueue = createTerminalWriteQueue();
    let openedGeometry = wsGeometry;
    let openedFit = false;
    let openedAuto = false;
    let openedResume = false;
    // The socket whose resume was overridden by a use once open (below),
    // until its first paint: the resume's answer comes ahead of it.
    let resumeOverridden: WebSocket | null = null;
    let connection: TerminalConnection | null = null;
    const writeText = (text: string) => new Promise<void>((resolve) => {
      if (disposed) {
        resolve();
        return;
      }
      recordIn(text);
      terminal.write(text, () => {
        if (!disposed && !firstPaintReadyRef.current) {
          firstPaintReadyRef.current = true;
          setFirstPaintReady(true);
        }
        resolve();
      });
    });

    connection = connectTerminal({
      open: (attempt) => {
        // A reconnect asks for the terminal's current size and fit mode;
        // either may have changed since the page opened.
        openedGeometry = attempt === 0 ? wsGeometry : { cols: terminal.cols, rows: terminal.rows };
        const auto = attempt === 0 ? options.requestAuto : requestAutoRef.current;
        const fit = attempt === 0 ? options.requestWebFit : requestWebFitRef.current;
        openedFit = Boolean(fit);
        openedAuto = Boolean(fit && auto);
        // A socket come back on Auto asks its fit as a resume, in the request
        // itself so the server decides before it paints: coming back is not
        // being used, and a window given back meanwhile stays given back.
        // Used while it was away, it asks as that use.
        openedResume = attempt > 0 && openedAuto && !usedWhileAwayRef.current;
        const ws = new WebSocket(
          terminalWebSocketUrl(
            paneId,
            openedGeometry.cols,
            openedGeometry.rows,
            initialHistoryRows,
            { fit, auto, resume: openedResume, pid: options.expectPid }
          )
        );
        // tmux pipe-pane frames are binary. The browser defaults binary WS
        // messages to Blob, which makes each onmessage handler asynchronous when
        // decoded with Blob.text()/arrayBuffer(). High-volume TUI redraws can then
        // be written to xterm out of order. ArrayBuffer keeps the hot path
        // synchronous; the streaming decoder also preserves UTF-8 sequences split
        // across socket chunks.
        ws.binaryType = "arraybuffer";
        currentSocket = ws;
        // Server streams raw pane bytes (initial capture + alt-screen /
        // cursor priming, then live pipe-pane output). xterm accumulates
        // everything in its own scrollback so wheel scroll is fully local.
        const writeFrame = createTerminalFrameWriter({
          resetFirst: attempt > 0,
          reset: () => {
            if (!disposed) terminal.reset();
          },
          onFrame: () => {
            if (resumeOverridden === ws) resumeOverridden = null;
            connection?.markHealthy(ws);
          },
          onControl: (message) => {
            if (disposed || !isTerminalControl(message)) return;
            // The answer to a resume a use overrode: that use's fit follows.
            if (resumeOverridden === ws) return;
            if (onControlRef.current?.(message) !== true) return;
            // Written in the frames' order: the paint after it is at this size.
            if (message.type === "given-back" && message.cols && message.rows
              && (terminal.cols !== message.cols || terminal.rows !== message.rows)) {
              terminal.resize(message.cols, message.rows);
            }
          },
          write: writeText,
          queue: writeQueue
        });
        ws.onmessage = (event) => {
          if (disposed) return;
          void writeFrame(event.data).catch((err) => {
            console.warn("[terminal] failed to process incoming frame", err);
          });
        };
        return ws;
      },
      onOpen: () => {
        // Asked for with the fit it wanted then, it may want the other now
        // (a terminal kept behind another tab, shown or hidden while it
        // connected, or Display changed meanwhile, Auto or not included):
        // it asks for that once open, as nothing it sent before could reach
        // the server.
        const wantsFit = Boolean(requestWebFitRef.current);
        const wantsAuto = wantsFit && Boolean(requestAutoRef.current);
        // Asked as a resume and used while it opened: asked again, as that use.
        const usedMeanwhile = openedResume && usedWhileAwayRef.current;
        usedWhileAwayRef.current = false;
        if (wantsFit !== openedFit || wantsAuto !== openedAuto || (wantsFit && usedMeanwhile)) {
          if (wantsFit && openedResume) resumeOverridden = currentSocket;
          send(wantsFit
            ? { type: "fit", enabled: true, cols: terminal.cols, rows: terminal.rows, ...(wantsAuto ? { auto: true } : {}) }
            : { type: "fit", enabled: false });
          return;
        }
        if (wantsFit && (terminal.cols !== openedGeometry.cols || terminal.rows !== openedGeometry.rows)) {
          send({ type: "resize", cols: terminal.cols, rows: terminal.rows });
        }
      },
      onStatus: (next) => {
        if (!disposed) setStatus(next);
      }
    });

    // The app's event stream reopening means the backend is back: skip the
    // rest of any backoff. Coming back online means the same for the network.
    const reconnectNow = () => connection?.reconnectNow();
    window.addEventListener("mandate:sse-open", reconnectNow);
    window.addEventListener("online", reconnectNow);

    return () => {
      disposed = true;
      inputDisposable.dispose();
      scrollDisposable.dispose();
      writeDisposable.dispose();
      selectionDisposable.dispose();
      resizeDisposable.dispose();
      bufferDisposable.dispose();
      disposeSemanticMarker();
      clearSelectionEvictionGuard(terminal);
      detachScrollHandlers();
      for (const type of USED_BY) container.removeEventListener(type, used, { capture: true });
      window.removeEventListener("mandate:sse-open", reconnectNow);
      window.removeEventListener("online", reconnectNow);
      sendRef.current = null;
      socketOpenRef.current = () => false;
      connection?.dispose();
      currentSocket = null;
      themeObserver?.disconnect();
      terminal.dispose();
      terminalRef.current = null;
      fitAddonRef.current = null;
      firstPaintReadyRef.current = true;
    };
    // Re-run only when the pane (its id, or the pid it is known by) changes —
    // not on every snapshot tick.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pane?.paneId, options.expectPid, updateScrolledBack]);

  const nextExpandLabel =
    semanticSelection && semanticSelection.index + 1 < semanticSelection.levels.length
      ? semanticSelection.levels[semanticSelection.index + 1]!.label
      : null;

  return {
    containerRef,
    terminalRef,
    fitAddonRef,
    status,
    firstPaintReady,
    scrolledBack,
    hasSelection,
    selectionPosition,
    pasteAnchor,
    clearPasteAnchor,
    nextExpandLabel,
    expandSelection,
    sendInput,
    pasteText,
    sendResize,
    sendFit,
    sendRefresh,
    noteUse,
    focusTerminal,
    scrollToBottom,
    copySelection
  };
}
