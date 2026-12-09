import * as crypto from "node:crypto";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { type TmuxClient, tmuxCommand } from "../../platform/tmux/tmux.js";
import { shellSingleQuote } from "../../platform/process/shell-snapshot.js";

const DISPLAY_STATE_FORMAT =
  "#{alternate_on} #{cursor_x} #{cursor_y} #{scroll_region_upper} #{scroll_region_lower} #{pane_height} #{pane_width} tabs=#{pane_tabs} modes=#{cursor_flag},#{wrap_flag},#{origin_flag},#{insert_flag},#{bracket_paste_flag},#{keypad_cursor_flag},#{keypad_flag},#{mouse_standard_flag},#{mouse_button_flag},#{mouse_all_flag},#{mouse_sgr_flag},#{synchronized_output_flag} fg=#{pane_fg} bg=#{pane_bg}";

export interface TmuxAuthoritativeModes {
  cursorVisible: boolean;
  wraparound: boolean;
  originMode: boolean;
  insertMode: boolean;
  bracketedPaste: boolean;
  appCursorKeys: boolean;
  appKeypad: boolean;
  mouseTracking: "1000" | "1002" | "1003" | "off";
  mouseSgr: boolean;
  syncOpen: boolean;
  fg: string | null;
  bg: string | null;
}

export interface CapturedPane {
  altOn: boolean;
  cursorX: number;
  cursorY: number;
  paneHeight?: number;
  paneWidth?: number;
  /** Authoritative 1-based scroll region from tmux (`null` = full screen,
   *  `undefined` = tmux response omitted scroll region fields). */
  tmuxScrollRegion?: { top: number; bottom: number } | null;
  /** Authoritative 0-based tab stop columns from tmux (`undefined` = tmux
   *  response omitted `tabs=#{pane_tabs}`). */
  tmuxTabStops?: number[];
  /** Authoritative live mode & default-color flags queried from tmux in the
   *  same event-loop turn as `capture-pane`. */
  tmuxModes?: TmuxAuthoritativeModes;
  /** Authoritative incomplete escape sequence currently buffered in tmux's VT
   *  parser (`capture-pane -p -P`) at the exact capture instant (`undefined`
   *  when not queried or omitted by mocks). */
  tmuxPendingEscape?: string;
  /** The dump with CRLF line breaks. */
  body: string;
}

interface UnicodeWidthProvider {
  wcwidth(codepoint: number): number;
}

let unicode11Provider: UnicodeWidthProvider | null = null;

function getUnicode11Provider(): UnicodeWidthProvider {
  if (unicode11Provider) return unicode11Provider;
  let captured: UnicodeWidthProvider | null = null;
  new Unicode11Addon().activate({
    unicode: {
      register(provider: UnicodeWidthProvider) {
        captured = provider;
      }
    }
  } as unknown as Parameters<Unicode11Addon["activate"]>[0]);
  if (!captured) throw new Error("@xterm/addon-unicode11 did not register a Unicode provider");
  unicode11Provider = captured;
  return unicode11Provider;
}

/** Exact `@xterm/addon-unicode11` `wcwidth` lookup so pending-wrap column math
 *  and combining-mark detection stay bit-for-bit aligned with browser xterm. */
export function codePointDisplayWidth(ch: string): number {
  const cp = ch.codePointAt(0);
  if (cp === undefined) return 0;
  return getUnicode11Provider().wcwidth(cp);
}

interface PhysicalCell {
  grapheme: string;
  sgr: string;
  hyperlink: string;
  startCol: number;
  width: number;
}

/** Resolves physical screen rows from `capture-pane -J` output (wrapping joined
 *  logical lines at `wrapWidth` using terminal display widths and tab stops)
 *  and returns the cell ending at 1-based column `targetCol` on physical
 *  viewport row `cursorY` so recovery can rewrite it to preserve xterm
 *  pending-wrap state. */
function extractPendingWrapCell(
  body: string,
  cursorY: number,
  targetCol: number,
  paneHeight?: number,
  paneWidth?: number,
  tabStops?: readonly number[]
): { grapheme: string; sgr: string; hyperlink: string; startCol: number; rowCols: number } | null {
  if (targetCol <= 0) return null;
  const wrapWidth = paneWidth && paneWidth > 0 ? paneWidth : targetCol;
  const logicalLines = body.split("\r\n");
  const physicalRows: Array<{ cells: PhysicalCell[]; cols: number }> = [];
  // tmux capture-pane -e preserves SGR and OSC 8 attributes across line breaks
  // without re-emitting them on each line, so carry both across logicalLines.
  let activeSgr = "";
  let activeHyperlink = "";

  const nextTabCol = (col: number): number => {
    let next = wrapWidth - 1;
    if (tabStops !== undefined) {
      for (const stop of tabStops) {
        if (stop > col && stop < next) next = stop;
      }
    } else {
      const defaultNext = col + (8 - (col % 8));
      if (defaultNext < next) next = defaultNext;
    }
    return Math.max(col, next);
  };

  for (const line of logicalLines) {
    let rowCells: PhysicalCell[] = [];
    let col = 0;
    let i = 0;
    let textStart = 0;

    const flushPlainText = (plain: string) => {
      if (!plain) return;
      for (const ch of plain) {
        if (ch === "\t") {
          col = nextTabCol(col);
          continue;
        }
        const width = codePointDisplayWidth(ch);
        if (width === 0) {
          const cp = ch.codePointAt(0) ?? 0;
          if (rowCells.length > 0 && cp >= 0x20 && !(cp >= 0x7f && cp < 0xa0)) {
            rowCells[rowCells.length - 1]!.grapheme += ch;
          }
          continue;
        }
        if (col + width > wrapWidth && col > 0) {
          physicalRows.push({ cells: rowCells, cols: col });
          rowCells = [];
          col = 0;
        }
        rowCells.push({ grapheme: ch, sgr: activeSgr, hyperlink: activeHyperlink, startCol: col, width });
        col += width;
      }
    };

    while (i < line.length) {
      if (line.charCodeAt(i) === 0x1b) {
        if (i > textStart) flushPlainText(line.slice(textStart, i));
        const next = i + 1 < line.length ? line.charCodeAt(i + 1) : -1;
        if (next === 0x5b) {
          // CSI: ESC [ ... final(0x40..0x7e)
          let j = i + 2;
          while (j < line.length && line.charCodeAt(j) < 0x40) j += 1;
          if (j < line.length) {
            const seq = line.slice(i, j + 1);
            if (line.charCodeAt(j) === 0x6d) {
              activeSgr = seq === "\x1b[0m" || seq === "\x1b[m" ? "" : `${activeSgr}${seq}`;
            }
            i = j + 1;
            textStart = i;
            continue;
          }
        } else if (next === 0x5d) {
          // OSC: ESC ] payload (BEL | ST)
          let j = i + 2;
          let payloadEnd = line.length;
          let afterSeq = line.length;
          while (j < line.length) {
            const cc = line.charCodeAt(j);
            if (cc === 0x07) {
              payloadEnd = j;
              afterSeq = j + 1;
              break;
            }
            if (cc === 0x1b && j + 1 < line.length && line.charCodeAt(j + 1) === 0x5c) {
              payloadEnd = j;
              afterSeq = j + 2;
              break;
            }
            j += 1;
          }
          const payload = line.slice(i + 2, payloadEnd);
          if (payload.startsWith("8;")) {
            const rest = payload.slice(2);
            const semi = rest.indexOf(";");
            if (semi !== -1) {
              const params = rest.slice(0, semi).trim();
              const uri = rest.slice(semi + 1);
              if (uri !== "") activeHyperlink = `\x1b]8;${rest}\x1b\\`;
              else if (params === "") activeHyperlink = "";
            }
          }
          i = afterSeq;
          textStart = i;
          continue;
        } else if (next === 0x50 || next === 0x58 || next === 0x5e || next === 0x5f) {
          // DCS / SOS / PM / APC: terminated by ST (ESC \)
          let j = i + 2;
          while (j < line.length) {
            if (line.charCodeAt(j) === 0x1b && j + 1 < line.length && line.charCodeAt(j + 1) === 0x5c) {
              j += 2;
              break;
            }
            j += 1;
          }
          i = j;
          textStart = i;
          continue;
        } else if (next !== -1) {
          // 2-byte ESC or ESC + intermediates(0x20..0x2f) + final(0x30..0x7e)
          let j = i + 1;
          while (j < line.length && line.charCodeAt(j) >= 0x20 && line.charCodeAt(j) <= 0x2f) j += 1;
          i = j < line.length ? j + 1 : line.length;
          textStart = i;
          continue;
        }
        i += 1;
        textStart = i;
        continue;
      }
      i += 1;
    }
    if (textStart < line.length) flushPlainText(line.slice(textStart));
    physicalRows.push({ cells: rowCells, cols: col });
  }

  const viewportStart = paneHeight && physicalRows.length > paneHeight
    ? physicalRows.length - paneHeight
    : 0;
  const targetRow = physicalRows[viewportStart + cursorY];
  if (!targetRow || targetRow.cells.length === 0) return null;

  for (let idx = targetRow.cells.length - 1; idx >= 0; idx -= 1) {
    const cell = targetRow.cells[idx]!;
    if (cell.startCol + cell.width === targetCol) {
      return {
        grapheme: cell.grapheme,
        sgr: cell.sgr,
        hyperlink: cell.hyperlink,
        startCol: cell.startCol,
        rowCols: targetRow.cols
      };
    }
  }
  return null;
}

function parseDisplayState(raw: string): Omit<CapturedPane, "body"> {
  let altOn = false;
  let cursorX = 0;
  let cursorY = 0;
  let paneHeight: number | undefined;
  let paneWidth: number | undefined;
  let tmuxScrollRegion: { top: number; bottom: number } | null | undefined;
  let tmuxTabStops: number[] | undefined;
  let tmuxModes: TmuxAuthoritativeModes | undefined;
  const parts = raw.trim().split(/\s+/);
  const [altStr, xStr, yStr, upperStr, lowerStr, heightStr, widthStr, tabsStr, modesStr, fgStr, bgStr] = parts;
  altOn = altStr === "1";
  cursorX = Math.max(0, Number(xStr) | 0);
  cursorY = Math.max(0, Number(yStr) | 0);
  if (parts.length >= 6 && upperStr !== undefined && lowerStr !== undefined && heightStr !== undefined) {
    const upper = Number(upperStr);
    const lower = Number(lowerStr);
    const height = Number(heightStr);
    if (
      Number.isInteger(upper) &&
      Number.isInteger(lower) &&
      Number.isInteger(height) &&
      height > 0 &&
      upper >= 0 &&
      lower >= upper &&
      lower < height
    ) {
      paneHeight = height;
      tmuxScrollRegion = upper === 0 && lower === height - 1 ? null : { top: upper + 1, bottom: lower + 1 };
    }
  }
  if (parts.length >= 7 && widthStr !== undefined) {
    const width = Number(widthStr);
    if (Number.isInteger(width) && width > 0) paneWidth = width;
  }
  if (parts.length >= 8 && tabsStr !== undefined && tabsStr.startsWith("tabs=")) {
    const rawTabs = tabsStr.slice(5);
    if (rawTabs === "") {
      tmuxTabStops = [];
    } else {
      const parsed: number[] = [];
      let valid = true;
      for (const token of rawTabs.split(",")) {
        const col = Number(token);
        if (!Number.isInteger(col) || col < 0) {
          valid = false;
          break;
        }
        parsed.push(col);
      }
      if (valid) tmuxTabStops = parsed;
    }
  }
  if (parts.length >= 11 && modesStr?.startsWith("modes=") && fgStr?.startsWith("fg=") && bgStr?.startsWith("bg=")) {
    const flags = modesStr.slice(6).split(",");
    if (flags.length >= 12) {
      const [cf, wf, of, im, bp, kc, kp, ms, mb, mall, sgr, sync] = flags;
      const mouseTracking: TmuxAuthoritativeModes["mouseTracking"] =
        mall === "1" ? "1003" : mb === "1" ? "1002" : ms === "1" ? "1000" : "off";
      const fgVal = fgStr.slice(3);
      const bgVal = bgStr.slice(3);
      tmuxModes = {
        cursorVisible: cf !== "0",
        wraparound: wf !== "0",
        originMode: of === "1",
        insertMode: im === "1",
        bracketedPaste: bp === "1",
        appCursorKeys: kc === "1",
        appKeypad: kp === "1",
        mouseTracking,
        mouseSgr: sgr === "1",
        syncOpen: sync === "1",
        fg: fgVal && fgVal !== "default" ? fgVal : null,
        bg: bgVal && bgVal !== "default" ? bgVal : null
      };
    }
  }
  return { altOn, cursorX, cursorY, paneHeight, paneWidth, tmuxScrollRegion, tmuxTabStops, tmuxModes };
}

// historyRows arrive clamped (attachViewer's clampNumber) or 0 for the visible screen only.
export async function capturePaneRaw(
  tmuxClient: TmuxClient,
  paneId: string,
  historyRows: number,
  options?: { rotatePipeFifoPath?: string }
): Promise<CapturedPane | null> {
  const rotateFifo = options?.rotatePipeFifoPath;
  // When capturing only the visible screen without FIFO rotation, `-S 0` does
  // not depend on `alternate_on`, so probe state and capture-pane run in parallel.
  if (historyRows <= 0 && !rotateFifo) {
    const [state, capture] = await Promise.all([
      tmuxCommand(tmuxClient, ["display-message", "-p", "-t", paneId, DISPLAY_STATE_FORMAT], { timeout: 1000 }),
      tmuxCommand(
        tmuxClient,
        ["capture-pane", "-p", "-e", "-J", "-t", paneId, "-S", "0", "-E", "-"],
        { timeout: 2000, maxBuffer: 32 * 1024 * 1024 }
      )
    ]);
    if (capture.error || capture.status !== 0) return null;
    const parsedState: Omit<CapturedPane, "body"> = state.status === 0
      ? parseDisplayState(String(state.stdout || ""))
      : { altOn: false, cursorX: 0, cursorY: 0 };
    const withoutTrailingLf = String(capture.stdout || "").replace(/\r?\n$/, "");
    const body = withoutTrailingLf.replace(/\r?\n/g, "\r\n");
    return { ...parsedState, tmuxPendingEscape: undefined, body };
  }

  // Probe state first; capture-pane respects alternate_on so the dump's
  // line range only makes sense after we know the mode. Query scroll region
  // and pane dimensions in the same call so burst recovery gets authoritative
  // margins, tab stops, and pending-wrap width across resizes and alt screens.
  const state = await tmuxCommand(
    tmuxClient,
    ["display-message", "-p", "-t", paneId, DISPLAY_STATE_FORMAT],
    { timeout: 1000 }
  );
  let parsedState: Omit<CapturedPane, "body"> = state.status === 0
    ? parseDisplayState(String(state.stdout || ""))
    : { altOn: false, cursorX: 0, cursorY: 0 };

  const start = parsedState.altOn || historyRows <= 0 ? "0" : `-${historyRows}`;
  const token = rotateFifo ? crypto.randomUUID() : null;
  const sentinel = token ? `__MANDATE_STATE_${token}__` : null;
  const pendingSentinel = token ? `__MANDATE_PEND_${token}__` : null;
  // When rotating the pipe-pane FIFO during burst recovery, chain capture-pane,
  // display-message, capture-pane -P, and pipe-pane in a single tmux invocation
  // so tmux executes all of them in one event-loop turn: state and pending
  // escape match the exact captured screen, the old pipe writer closes
  // immediately, and the new FIFO receives strictly post-capture bytes.
  const captureArgs = rotateFifo && sentinel && pendingSentinel
    ? [
        "capture-pane", "-p", "-e", "-J", "-t", paneId, "-S", start, "-E", "-",
        ";", "display-message", "-p", "-t", paneId, `${sentinel} ${DISPLAY_STATE_FORMAT}`,
        ";", "capture-pane", "-p", "-P", "-t", paneId,
        ";", "display-message", "-p", "-t", paneId, pendingSentinel,
        ";", "pipe-pane", "-t", paneId, `[ -p '${shellSingleQuote(rotateFifo)}' ] && exec cat > '${shellSingleQuote(rotateFifo)}'`
      ]
    : ["capture-pane", "-p", "-e", "-J", "-t", paneId, "-S", start, "-E", "-"];
  const capture = await tmuxCommand(
    tmuxClient,
    captureArgs,
    { timeout: 2000, maxBuffer: 32 * 1024 * 1024 }
  );
  if (capture.error || capture.status !== 0) return null;

  let rawStdout = String(capture.stdout || "");
  let strippedCaptureTrailingNewline = false;
  let tmuxPendingEscape: string | undefined;
  if (sentinel && pendingSentinel) {
    let trimmed = rawStdout.replace(/\r?\n$/, "");
    let lastNl = trimmed.lastIndexOf("\n");
    let lastLine = lastNl === -1 ? trimmed : trimmed.slice(lastNl + 1);
    if (lastLine === pendingSentinel) {
      const beforePendingSentinel = lastNl === -1 ? "" : trimmed.slice(0, lastNl);
      const statePrefix = `${sentinel} `;
      const stateIdx = beforePendingSentinel.lastIndexOf(statePrefix);
      if (stateIdx !== -1 && (stateIdx === 0 || beforePendingSentinel.charCodeAt(stateIdx - 1) === 0x0a)) {
        const stateLineEnd = beforePendingSentinel.indexOf("\n", stateIdx);
        const stateLine = stateLineEnd === -1
          ? beforePendingSentinel.slice(stateIdx)
          : beforePendingSentinel.slice(stateIdx, stateLineEnd);
        parsedState = parseDisplayState(stateLine.slice(statePrefix.length));
        tmuxPendingEscape = stateLineEnd === -1 ? "" : beforePendingSentinel.slice(stateLineEnd + 1);
        rawStdout = stateIdx === 0 ? "" : beforePendingSentinel.slice(0, stateIdx - 1);
        strippedCaptureTrailingNewline = true;
      }
    } else {
      const prefix = `${sentinel} `;
      if (lastLine.startsWith(prefix)) {
        parsedState = parseDisplayState(lastLine.slice(prefix.length));
        // `trimmed` already ends with `<capture-pane body>\n<sentinel> ...`,
        // so slicing at `lastNl` removes capture-pane's single terminating LF
        // without stripping an actual trailing blank row from the viewport.
        rawStdout = lastNl === -1 ? "" : trimmed.slice(0, lastNl);
        strippedCaptureTrailingNewline = true;
      }
    }
  }

  // tmux outputs LF; xterm wants CRLF for proper line breaks. Strip the
  // trailing newline only if sentinel removal did not already strip it.
  const withoutTrailingLf = strippedCaptureTrailingNewline ? rawStdout : rawStdout.replace(/\r?\n$/, "");
  const body = withoutTrailingLf.replace(/\r?\n/g, "\r\n");
  return { ...parsedState, tmuxPendingEscape, body };
}

export async function capturePaneInitial(
  tmuxClient: TmuxClient,
  paneId: string,
  historyRows: number,
  onScreen?: (altOn: boolean) => void
): Promise<string | null> {
  const pane = await capturePaneRaw(tmuxClient, paneId, historyRows);
  if (!pane) return null;
  onScreen?.(pane.altOn);
  const altPrefix = pane.altOn ? "\x1b[?1049h\x1b[2J\x1b[H" : "";
  return `${altPrefix}${pane.body}\x1b[${pane.cursorY + 1};${pane.cursorX + 1}H`;
}

export interface CapturePaneRecoveryOptions {
  /** Pre-paint normalization sent before switching/clearing the buffer (e.g.
   *  CAN + DECOM off + DECAWM on + IRM off + G0/GL reset). */
  prePaint?: string;
  /** Fallback scroll margins (`CSI Pt;Pb r`) for normal/alt buffers when tmux
   *  does not report scroll_region_upper/lower directly. */
  normalScrollRegion?: { top: number; bottom: number } | null;
  altScrollRegion?: { top: number; bottom: number } | null;
  altScreenKnown?: boolean;
  /** Fallback tab stops (0-based columns or `"default"` every 8 cols) when tmux
   *  does not report `tabs=#{pane_tabs}` directly. */
  tabStops?: number[] | "default";
  /** Whether a suppressed reset (RIS/DECSTR) reset the normal or alternate
   *  buffer's saved cursor register to (0, 0) with default SGR/charset. */
  resetNormalSavedCursor?: boolean;
  resetAltSavedCursor?: boolean;
  /** Whether DECOM (`CSI ?6h`) is active on the pane; restored before final
   *  cursor positioning without touching the application's saved cursor. */
  originMode?: boolean;
  /** Whether DECAWM (`CSI ?7h`) is active on the pane (defaults to true). */
  wraparound?: boolean;
  /** Generation counters captured when the recovery snapshot was taken so
   *  completion never clears dirty/reset flags belonging to a newer burst. */
  generations?: {
    normalDirtyGen: number;
    altDirtyGen: number;
    normalResetGen: number;
    altResetGen: number;
    charsetGen: number;
    clearOverwrittenCharsetBank: boolean;
  };
  /** Authoritative post-paint modes (SGR, charsets, DECAWM, IRM, mouse,
   *  keypad, OSC 8, etc.) replayed after cursor positioning. */
  postPaint?: string;
  /** Optional observer called with tmux's authoritative `alternate_on` flag,
   *  whether normal-buffer scrollback was rebuilt (`!altOn && historyRows > 0`),
   *  and whether the captured buffer's saved cursor was reset. */
  onPainted?: (info: { altOn: boolean; rebuiltScrollback: boolean; resetSavedCursor: boolean }) => void;
}

export function formatPaneRefresh(
  pane: CapturedPane,
  historyRows = 0,
  recovery?: CapturePaneRecoveryOptions
): string {
  const shouldResetSaved = recovery
    ? (pane.altOn ? recovery.resetAltSavedCursor === true : recovery.resetNormalSavedCursor === true)
    : false;
  recovery?.onPainted?.({
    altOn: pane.altOn,
    rebuiltScrollback: !pane.altOn && historyRows > 0,
    resetSavedCursor: shouldResetSaved
  });
  if (!recovery) {
    // \x1b[0m before \x1b[2J so the clear paints with default bg.
    const prefix = pane.altOn
      ? "\x1b[?1049h\x1b[0m\x1b[2J\x1b[H"
      : `\x1b[?1049l\x1b[0m${historyRows > 0 ? "\x1b[3J" : ""}\x1b[2J\x1b[H`;
    return `${prefix}${pane.body}\x1b[0m\x1b[${pane.cursorY + 1};${pane.cursorX + 1}H`;
  }

  // Use ?1047h/l (not ?1049h/l) so burst recovery never overwrites the
  // application's saved cursor register (ESC 7 / CSI s) unless a suppressed
  // reset explicitly cleared it. Reset the target buffer's scroll margins
  // (\x1b[r) before clearing and painting pane.body so all rows render cleanly.
  const prePaint = recovery.prePaint ?? "";
  const bufferSwitch = pane.altOn ? "\x1b[?1047h" : "\x1b[?1047l";
  const clearSeq = pane.altOn
    ? "\x1b[r\x1b[0m\x1b[2J\x1b[H"
    : `\x1b[r\x1b[0m${historyRows > 0 ? "\x1b[3J" : ""}\x1b[2J\x1b[H`;
  // Emit \x1b[H\x1b7 AFTER pane.body (once final ybase is established, while
  // margins are still full-screen, DECOM is off, and SGR/G0 are default) so
  // a suppressed reset restores saved cursor to viewport (0, 0) accurately.
  const resetSavedSeq = shouldResetSaved ? "\x1b[H\x1b7" : "";

  let effectiveTabStops: number[] | undefined;
  if (pane.tmuxTabStops !== undefined) {
    effectiveTabStops = pane.tmuxTabStops;
  } else if (Array.isArray(recovery.tabStops)) {
    effectiveTabStops = recovery.tabStops;
  } else if (recovery.tabStops === "default" && pane.paneWidth !== undefined) {
    effectiveTabStops = [];
    for (let c = 8; c < pane.paneWidth; c += 8) effectiveTabStops.push(c);
  }
  let tabsSeq = "";
  if (effectiveTabStops !== undefined) {
    tabsSeq = "\x1b[3g";
    for (const col of effectiveTabStops) {
      if (col < 0) continue;
      if (pane.paneWidth !== undefined && col >= pane.paneWidth) continue;
      tabsSeq += `\x1b[${col + 1}G\x1bH`;
    }
  }

  const scrollRegion = pane.tmuxScrollRegion !== undefined
    ? pane.tmuxScrollRegion
    : (recovery.altScreenKnown
      ? (pane.altOn ? recovery.altScrollRegion : recovery.normalScrollRegion)
      : recovery.normalScrollRegion);
  const marginSeq = scrollRegion
    ? `\x1b[${scrollRegion.top};${scrollRegion.bottom > 0 ? scrollRegion.bottom : ""}r`
    : "";
  const originSeq = recovery.originMode ? "\x1b[?6h" : "";
  const cursorRow = recovery.originMode
    ? Math.max(1, pane.cursorY - Math.max(0, (scrollRegion?.top ?? 1) - 1) + 1)
    : pane.cursorY + 1;
  // When wraparound is enabled and the cursor sits at the right margin
  // (`cursor_x === pane_width`, pending wrap), CUP clamps x to `cols - 1` and
  // clears pending wrap. Rewriting the cell at `cursorX - 1` advances x to
  // exact `cursorX` (activating pending wrap iff `cursorX === cols`).
  let cursorSeq = `\x1b[${cursorRow};${pane.cursorX + 1}H`;
  if (recovery.wraparound !== false && pane.cursorX > 0) {
    const mayBePendingWrap = pane.paneWidth !== undefined ? pane.cursorX >= pane.paneWidth : true;
    if (mayBePendingWrap) {
      const cell = extractPendingWrapCell(
        pane.body,
        pane.cursorY,
        pane.cursorX,
        pane.paneHeight,
        pane.paneWidth,
        effectiveTabStops
      );
      if (cell && (pane.paneWidth !== undefined || cell.rowCols === pane.cursorX)) {
        const closeLink = cell.hyperlink ? "\x1b]8;;\x1b\\" : "";
        cursorSeq = `\x1b[${cursorRow};${cell.startCol + 1}H${cell.sgr}${cell.hyperlink}${cell.grapheme}${closeLink}\x1b[0m`;
      }
    }
  }
  const postPaint = recovery.postPaint ?? "";

  // Establish target buffer tab stops BEFORE painting pane.body so captured
  // literal HT characters advance to tmux's authoritative tab stops.
  return `${prePaint}${bufferSwitch}${tabsSeq}${clearSeq}${pane.body}\x1b[0m\x1b]8;;\x1b\\${resetSavedSeq}${marginSeq}${originSeq}${cursorSeq}${postPaint}`;
}

export async function capturePaneRefresh(
  tmuxClient: TmuxClient,
  paneId: string,
  historyRows = 0,
  recovery?: CapturePaneRecoveryOptions
): Promise<string | null> {
  const pane = await capturePaneRaw(tmuxClient, paneId, historyRows);
  if (!pane) return null;
  return formatPaneRefresh(pane, historyRows, recovery);
}

/** The visible screen as text, one line per row as it shows (wrapped rows
 *  not joined, no colours): what a fit's settle compares (FitSettle). A
 *  redraw moves text; a colour that changes alone (a shimmer) is no redraw. */
export async function capturePaneRows(tmuxClient: TmuxClient, paneId: string): Promise<string | null> {
  const capture = await tmuxCommand(tmuxClient, ["capture-pane", "-p", "-t", paneId], { timeout: 2000 });
  if (capture.error || capture.status !== 0) return null;
  return String(capture.stdout || "");
}
