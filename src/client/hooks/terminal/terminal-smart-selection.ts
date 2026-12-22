import type { IBufferCell, Terminal } from "@xterm/xterm";
import type { TerminalSelectionRange } from "../useTerminalSession";

export type SemanticLevelKind =
  | "word"
  | "url"
  | "path"
  | "token"
  | "quote"
  | "sentence"
  | "line"
  | "paragraph";

export interface SemanticSelectionLevel {
  kind: SemanticLevelKind;
  /** Short English UI label shown in the floating expand button (e.g. "+ Path"). */
  label: string;
  col: number;
  row: number;
  length: number;
}

export interface SemanticSelectionTargets {
  levels: SemanticSelectionLevel[];
  /** Index into `levels` for double-click (Word). */
  wordIndex: number;
  /** Index into `levels` for triple-click (logical Line, preserved even when
   *  deduplicated against an earlier single-word/path/URL span). */
  lineIndex: number;
  /** Index into `levels` for quad-click (Paragraph). */
  paragraphIndex: number;
}

export interface LoupeRun {
  text: string;
  selected: boolean;
}

export interface LoupeSlice {
  before: LoupeRun[];
  after: LoupeRun[];
}

/** Baseline wordSeparator for xterm.js: includes Unicode box-drawing characters
 *  and CJK punctuation so fallback selection does not glue borders or clauses. */
export const TERMINAL_WORD_SEPARATOR =
  " ()[]{}',\"`─│┌┐└┘├┤┬┴┼╭╮╰╯‘’“”，。、：；！？（）「」『』【】《》";

const MAX_WRAPPED_ROWS = 40;
const MAX_PARAGRAPH_ROWS = 120;

const CJK_RE = /[\u3400-\u9FFF\uF900-\uFAFF]/;
const UNICODE_WORD_CHAR_RE = /[\p{L}\p{M}\p{N}_]/u;
const UNICODE_TOKEN_CHAR_RE = /[\p{L}\p{M}\p{N}_./:@~%+\-?&=##]/u;
const BOX_DRAWING_RE = /[\u2500-\u257F]/;

function isNonCjkWordChar(ch: string | undefined): boolean {
  return Boolean(ch && UNICODE_WORD_CHAR_RE.test(ch) && !CJK_RE.test(ch));
}

function isNonCjkTokenChar(ch: string | undefined): boolean {
  return Boolean(ch && UNICODE_TOKEN_CHAR_RE.test(ch) && !CJK_RE.test(ch));
}
const PURE_BORDER_LINE_RE = /^[\s\u2500-\u257F─━═┄┈\-_=*]+$/;
const SENTENCE_END_RE = /[。！？!?\n]/;
const CLAUSE_PUNCT_RE = /[，。！？；：、（）「」『』【】《》“”‘’,.;:()[\]{}<>"'`|\u2500-\u257F]/;
const URL_RE = /(?:https?|wss?):\/\/[^\s"'<>`（）「」『』【】《》，。！？；]+/g;
const QUOTE_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['"', '"'],
  ["'", "'"],
  ["`", "`"],
  ["「", "」"],
  ["“", "”"],
  ["（", "）"]
];

let cachedZhSegmenter: Intl.Segmenter | null | undefined;
function getZhSegmenter(): Intl.Segmenter | null {
  if (cachedZhSegmenter !== undefined) return cachedZhSegmenter;
  try {
    cachedZhSegmenter = typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
      ? new Intl.Segmenter("zh", { granularity: "word" })
      : null;
  } catch {
    cachedZhSegmenter = null;
  }
  return cachedZhSegmenter;
}

interface MappedCell {
  row: number;
  col: number;
  width: number;
  strStart: number;
  strEnd: number;
}

interface LogicalLineMap {
  startRow: number;
  endRow: number;
  text: string;
  trimmedLength: number;
  cells: MappedCell[];
}

function readLogicalLine(terminal: Terminal, anchorRow: number): LogicalLineMap | null {
  const buffer = terminal.buffer?.active;
  if (!buffer || typeof buffer.getLine !== "function" || typeof buffer.getNullCell !== "function") {
    return null;
  }
  const totalRows = buffer.length;
  if (anchorRow < 0 || anchorRow >= totalRows) return null;

  let startRow = anchorRow;
  let upSteps = 0;
  while (startRow > 0 && upSteps < MAX_WRAPPED_ROWS && buffer.getLine(startRow)?.isWrapped) {
    startRow -= 1;
    upSteps += 1;
  }

  let endRow = anchorRow;
  let downSteps = 0;
  while (endRow + 1 < totalRows && downSteps < MAX_WRAPPED_ROWS && buffer.getLine(endRow + 1)?.isWrapped) {
    endRow += 1;
    downSteps += 1;
  }

  const reusable: IBufferCell = buffer.getNullCell();
  const cells: MappedCell[] = [];
  let text = "";
  const cols = terminal.cols;

  for (let r = startRow; r <= endRow; r += 1) {
    const line = buffer.getLine(r);
    if (!line) continue;
    const limit = Math.min(cols, line.length);
    for (let c = 0; c < limit; c += 1) {
      const cell = line.getCell(c, reusable);
      if (!cell) continue;
      const width = cell.getWidth();
      if (width === 0) continue; // Trailing spacer of a wide character.
      const rawChars = cell.getChars();
      // When a wide character cannot fit in the final column of a wrapped row,
      // xterm leaves an unwritten empty cell (chars === "") before wrapping;
      // turning that padding into a space would split the wrapped word.
      if (r < endRow && c === limit - 1 && !rawChars) continue;
      const chars = rawChars || " ";
      const strStart = text.length;
      text += chars;
      cells.push({ row: r, col: c, width, strStart, strEnd: text.length });
    }
  }

  let trimmedLength = text.length;
  while (trimmedLength > 0 && (text[trimmedLength - 1] === " " || text[trimmedLength - 1] === "\t")) {
    trimmedLength -= 1;
  }

  return { startRow, endRow, text, trimmedLength, cells };
}

function findAnchorTextOffset(map: LogicalLineMap, col: number, row: number): number | null {
  for (let i = 0; i < map.cells.length; i += 1) {
    const cell = map.cells[i]!;
    if (cell.row === row && col >= cell.col && col < cell.col + cell.width) {
      return cell.strStart;
    }
  }
  return null;
}

function textSpanToBufferSelection(
  map: LogicalLineMap,
  cols: number,
  startOffset: number,
  endOffset: number
): { col: number; row: number; length: number } | null {
  if (endOffset <= startOffset || map.cells.length === 0) return null;
  let first: MappedCell | null = null;
  let last: MappedCell | null = null;
  for (let i = 0; i < map.cells.length; i += 1) {
    const cell = map.cells[i]!;
    if (cell.strEnd <= startOffset) continue;
    if (cell.strStart >= endOffset) break;
    if (!first) first = cell;
    last = cell;
  }
  if (!first || !last) return null;
  const startIndex = first.row * cols + first.col;
  const endIndex = last.row * cols + last.col + last.width;
  const length = endIndex - startIndex;
  if (length <= 0) return null;
  return { col: first.col, row: first.row, length };
}

function findUrlAt(text: string, offset: number): { start: number; end: number } | null {
  URL_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = URL_RE.exec(text)) !== null) {
    const start = match.index;
    let end = start + match[0].length;
    while (end > start && /[.,;:!?)]/.test(text[end - 1]!)) end -= 1;
    if (offset >= start && offset < end) return { start, end };
  }
  return null;
}

function findQuoteAt(text: string, offset: number): { start: number; end: number } | null {
  let best: { start: number; end: number } | null = null;
  for (const [open, close] of QUOTE_PAIRS) {
    if (open === close) {
      let idx = 0;
      while (idx < text.length) {
        const a = text.indexOf(open, idx);
        if (a === -1) break;
        const b = text.indexOf(close, a + 1);
        if (b === -1) break;
        if (offset > a && offset < b) {
          const cand = { start: a + 1, end: b };
          if (!best || (cand.end - cand.start) < (best.end - best.start)) best = cand;
        }
        idx = b + 1;
      }
    } else {
      const a = text.lastIndexOf(open, offset);
      if (a !== -1 && a < offset) {
        const b = text.indexOf(close, offset);
        if (b !== -1 && offset < b) {
          const cand = { start: a + 1, end: b };
          if (!best || (cand.end - cand.start) < (best.end - best.start)) best = cand;
        }
      }
    }
  }
  return best;
}

function findTokenAt(text: string, offset: number): { start: number; end: number } | null {
  if (!isNonCjkTokenChar(text[offset])) return null;
  let s = offset;
  let e = offset + 1;
  while (s > 0 && isNonCjkTokenChar(text[s - 1])) s -= 1;
  while (e < text.length && isNonCjkTokenChar(text[e])) e += 1;
  while (e > s && /[.,;:!?)]/.test(text[e - 1]!)) e -= 1;
  while (s < e && /[.,;:!?(]/.test(text[s]!)) s += 1;
  if (offset < s || offset >= e) return null;
  return e > s ? { start: s, end: e } : null;
}

function findSmartWordAt(text: string, offset: number): { start: number; end: number } {
  if (text.length === 0) return { start: 0, end: 0 };
  const idx = Math.max(0, Math.min(offset, text.length - 1));
  const ch = text[idx]!;

  if (/\s/.test(ch)) {
    let s = idx;
    let e = idx + 1;
    while (s > 0 && /\s/.test(text[s - 1]!)) s -= 1;
    while (e < text.length && /\s/.test(text[e]!)) e += 1;
    return { start: s, end: e };
  }

  if (BOX_DRAWING_RE.test(ch) || CLAUSE_PUNCT_RE.test(ch)) {
    return { start: idx, end: idx + 1 };
  }

  if (CJK_RE.test(ch)) {
    let runS = idx;
    let runE = idx + 1;
    while (runS > 0 && CJK_RE.test(text[runS - 1]!)) runS -= 1;
    while (runE < text.length && CJK_RE.test(text[runE]!)) runE += 1;
    const segmenter = getZhSegmenter();
    if (segmenter) {
      const run = text.slice(runS, runE);
      for (const seg of segmenter.segment(run)) {
        const absS = runS + seg.index;
        const absE = absS + seg.segment.length;
        if (idx >= absS && idx < absE) return { start: absS, end: absE };
      }
    }
    return { start: runS, end: runE };
  }

  if (isNonCjkWordChar(ch)) {
    let s = idx;
    let e = idx + 1;
    while (s > 0 && isNonCjkWordChar(text[s - 1])) s -= 1;
    while (e < text.length && isNonCjkWordChar(text[e])) e += 1;
    return { start: s, end: e };
  }

  // Fallback for symbols/emoji runs that are neither whitespace, punctuation, CJK, nor Unicode words.
  let s = idx;
  let e = idx + 1;
  while (s > 0 && !/\s/.test(text[s - 1]!) && !CLAUSE_PUNCT_RE.test(text[s - 1]!) && !CJK_RE.test(text[s - 1]!) && !isNonCjkWordChar(text[s - 1])) {
    s -= 1;
  }
  while (e < text.length && !/\s/.test(text[e]!) && !CLAUSE_PUNCT_RE.test(text[e]!) && !CJK_RE.test(text[e]!) && !isNonCjkWordChar(text[e])) {
    e += 1;
  }
  return { start: s, end: e };
}

function findSentenceAt(text: string, offset: number): { start: number; end: number } | null {
  // Respect vertical box-drawing borders on the same line when finding sentence bounds.
  let minB = 0;
  let maxB = text.length;
  for (let i = offset - 1; i >= 0; i -= 1) {
    if (text[i] === "│" || text[i] === "┃") {
      minB = i + 1;
      break;
    }
  }
  for (let i = offset + 1; i < text.length; i += 1) {
    if (text[i] === "│" || text[i] === "┃") {
      maxB = i;
      break;
    }
  }

  let s = offset;
  let e = offset + 1;
  while (s > minB && !SENTENCE_END_RE.test(text[s - 1]!)) s -= 1;
  while (e < maxB && !SENTENCE_END_RE.test(text[e]!)) e += 1;
  if (e < maxB && SENTENCE_END_RE.test(text[e]!)) e += 1;
  while (s < e && /\s/.test(text[s]!)) s += 1;
  while (e > s && /\s/.test(text[e - 1]!)) e -= 1;
  return e > s ? { start: s, end: e } : null;
}

function rowTextTrimmed(terminal: Terminal, row: number): string {
  const line = terminal.buffer?.active?.getLine?.(row);
  if (!line) return "";
  return line.translateToString(true);
}

function isBlankOrDividerRow(terminal: Terminal, row: number): boolean {
  const text = rowTextTrimmed(terminal, row);
  return text.trim() === "" || PURE_BORDER_LINE_RE.test(text);
}

function rowEndColExclusive(terminal: Terminal, row: number): number {
  const buffer = terminal.buffer?.active;
  const line = buffer?.getLine?.(row);
  if (!buffer || !line || typeof buffer.getNullCell !== "function") return 0;
  const reusable = buffer.getNullCell();
  const limit = Math.min(terminal.cols, line.length);
  let lastEnd = 0;
  for (let c = 0; c < limit; c += 1) {
    const cell = line.getCell(c, reusable);
    if (!cell) continue;
    const width = cell.getWidth();
    if (width === 0) continue;
    const ch = cell.getChars();
    if (ch && ch !== " " && ch !== "\t") {
      lastEnd = c + width;
    }
  }
  return lastEnd;
}

function findParagraphSelection(
  terminal: Terminal,
  logicalStartRow: number,
  logicalEndRow: number
): { col: number; row: number; length: number } | null {
  const buffer = terminal.buffer?.active;
  if (!buffer || typeof buffer.getLine !== "function") return null;
  if (isBlankOrDividerRow(terminal, logicalStartRow) && logicalStartRow === logicalEndRow) {
    return null;
  }

  let top = logicalStartRow;
  let bot = logicalEndRow;
  const maxRows = Math.min(buffer.length, MAX_PARAGRAPH_ROWS);

  while (top > 0 && (bot - top + 1) < maxRows && !isBlankOrDividerRow(terminal, top - 1)) {
    top -= 1;
  }
  while (bot + 1 < buffer.length && (bot - top + 1) < maxRows && !isBlankOrDividerRow(terminal, bot + 1)) {
    bot += 1;
  }

  const endCol = rowEndColExclusive(terminal, bot);
  const cols = terminal.cols;
  const startIndex = top * cols;
  const endIndex = bot * cols + (endCol > 0 ? endCol : cols);
  const length = endIndex - startIndex;
  if (length <= 0) return null;
  return { col: 0, row: top, length };
}

/** Computes progressive semantic selection levels AND exact target indices
 *  for double-click (word), triple-click (logical line), and quad-click
 *  (paragraph), preserving the logical-line target even when it deduplicates
 *  against an identical single-word/path/URL span. */
export function computeTerminalSemanticTargets(
  terminal: Terminal,
  col: number,
  row: number
): SemanticSelectionTargets {
  const empty: SemanticSelectionTargets = { levels: [], wordIndex: -1, lineIndex: -1, paragraphIndex: -1 };
  const map = readLogicalLine(terminal, row);
  if (!map || map.trimmedLength === 0) return empty;
  const offset = findAnchorTextOffset(map, col, row);
  if (offset === null) return empty;

  const text = map.text.slice(0, map.trimmedLength);
  if (offset >= text.length) return empty;

  const cols = terminal.cols;
  const levels: SemanticSelectionLevel[] = [];
  const pushOrFind = (
    kind: SemanticLevelKind,
    label: string,
    sel: { col: number; row: number; length: number } | null
  ): number => {
    if (!sel || sel.length <= 0) return -1;
    const existing = levels.findIndex(
      (lv) => lv.col === sel.col && lv.row === sel.row && lv.length === sel.length
    );
    if (existing !== -1) return existing;
    // Progressive expansion must strictly contain the current selection so
    // stepping up to Token/Path/Quote/Sentence can never drop selected cells.
    const prev = levels[levels.length - 1];
    if (prev) {
      const prevStart = prev.row * cols + prev.col;
      const prevEnd = prevStart + prev.length;
      const nextStart = sel.row * cols + sel.col;
      const nextEnd = nextStart + sel.length;
      if (nextStart > prevStart || nextEnd < prevEnd) return -1;
    }
    levels.push({ kind, label, ...sel });
    return levels.length - 1;
  };

  // Level 1: Word (skip whitespace-only initial selection so empty gaps fall back cleanly).
  const word = findSmartWordAt(text, offset);
  const wordText = text.slice(word.start, word.end);
  const wordIdx = wordText.trim().length > 0
    ? pushOrFind("word", "Word", textSpanToBufferSelection(map, cols, word.start, word.end))
    : -1;

  // Level 2: Semantic span (URL, Path/Token, Quote, or Sentence).
  const url = findUrlAt(text, offset);
  const quote = findQuoteAt(text, offset);
  const token = findTokenAt(text, offset);
  const sentence = findSentenceAt(text, offset);

  if (url) {
    pushOrFind("url", "URL", textSpanToBufferSelection(map, cols, url.start, url.end));
  } else {
    if (token && (token.end - token.start) > (word.end - word.start)) {
      const isPath = /[\\/]/.test(text.slice(token.start, token.end));
      pushOrFind(
        isPath ? "path" : "token",
        isPath ? "Path" : "Token",
        textSpanToBufferSelection(map, cols, token.start, token.end)
      );
    }
    if (quote && (quote.end - quote.start) > (word.end - word.start)) {
      pushOrFind("quote", "Quote", textSpanToBufferSelection(map, cols, quote.start, quote.end));
    }
    if (!token && !quote && sentence && !(sentence.start === 0 && sentence.end === text.length)) {
      pushOrFind("sentence", "Sentence", textSpanToBufferSelection(map, cols, sentence.start, sentence.end));
    }
  }

  // Level 3: Logical line (full soft-wrapped line without trailing spaces).
  const lineIdx = pushOrFind("line", "Line", textSpanToBufferSelection(map, cols, 0, text.length));

  // Level 4: Paragraph (contiguous non-blank, non-divider rows).
  const paragraphIdx = pushOrFind("paragraph", "Paragraph", findParagraphSelection(terminal, map.startRow, map.endRow));

  if (levels.length === 0) return empty;
  const resolvedLine = lineIdx >= 0 ? lineIdx : (wordIdx >= 0 ? wordIdx : 0);
  const resolvedParagraph = paragraphIdx >= 0 ? paragraphIdx : resolvedLine;
  return {
    levels,
    wordIndex: wordIdx,
    lineIndex: resolvedLine,
    paragraphIndex: resolvedParagraph
  };
}

/** Computes progressive semantic selection levels (Word → URL/Path/Token/Quote/Sentence
 *  → Line → Paragraph) around buffer cell `(col, row)`, deduplicating identical spans. */
export function computeTerminalSemanticLevels(
  terminal: Terminal,
  col: number,
  row: number
): SemanticSelectionLevel[] {
  return computeTerminalSemanticTargets(terminal, col, row).levels;
}

const evictionGuards = new WeakMap<Terminal, () => void>();

/** Disarms any active scrollback-eviction guard for a programmatic selection. */
export function clearSelectionEvictionGuard(terminal: Terminal): void {
  evictionGuards.get(terminal)?.();
  evictionGuards.delete(terminal);
}

/** Applies a selection via xterm's public API and clears it if scrollback later
 *  evicts its start row (preventing xterm's length-based selection from clamping
 *  to row 0 and pulling newer unselected output into the selection). */
export function selectTerminalRange(
  terminal: Terminal,
  col: number,
  row: number,
  length: number,
  options?: { syncPrimarySelection?: boolean }
): void {
  clearSelectionEvictionGuard(terminal);
  terminal.select(col, row, length);
  if (options?.syncPrimarySelection) {
    const core = terminal as Terminal & {
      _core?: { _selectionService?: { refresh?: (isLinuxMouseSelection?: boolean) => void } };
    };
    core._core?._selectionService?.refresh?.(true);
  }
  const active = terminal.buffer?.active;
  if (
    typeof terminal.registerMarker !== "function" ||
    typeof active?.baseY !== "number" ||
    typeof active?.cursorY !== "number"
  ) {
    return;
  }
  const marker = terminal.registerMarker(row - (active.baseY + active.cursorY));
  if (!marker) return;
  let armed = true;
  let selSub: { dispose: () => void } | null = null;
  let bufSub: { dispose: () => void } | null = null;
  let dispSub: { dispose: () => void } | null = null;
  const disarm = () => {
    if (!armed) return;
    armed = false;
    selSub?.dispose();
    bufSub?.dispose();
    dispSub?.dispose();
    if (!marker.isDisposed) marker.dispose();
    if (evictionGuards.get(terminal) === disarm) evictionGuards.delete(terminal);
  };
  evictionGuards.set(terminal, disarm);
  if (typeof terminal.onSelectionChange === "function") {
    selSub = terminal.onSelectionChange(() => disarm());
  }
  if (typeof terminal.buffer?.onBufferChange === "function") {
    bufSub = terminal.buffer.onBufferChange(() => disarm());
  }
  if (typeof marker.onDispose === "function") {
    dispSub = marker.onDispose(() => {
      if (!armed) return;
      disarm();
      try {
        if (terminal.hasSelection()) terminal.clearSelection();
      } catch {
        // Ignore if fired while the terminal itself is being disposed.
      }
    });
  }
}

export function applySemanticLevel(
  terminal: Terminal,
  level: SemanticSelectionLevel,
  options?: { syncPrimarySelection?: boolean }
): void {
  selectTerminalRange(terminal, level.col, level.row, level.length, options);
}

/** Reads a small window of cells around `(boundary.col, boundary.row)` for the
 *  mobile handle-drag magnifier loupe, split cleanly around the exact boundary
 *  with selection highlighting preserved and wide characters never split. */
export function readLoupeSlice(
  terminal: Terminal,
  boundary: { col: number; row: number },
  range: TerminalSelectionRange,
  radiusCols = 14
): LoupeSlice {
  const buffer = terminal.buffer?.active;
  const line = buffer?.getLine?.(boundary.row);
  if (!buffer || !line || typeof buffer.getNullCell !== "function") {
    return { before: [], after: [] };
  }
  const cols = Math.min(terminal.cols, line.length);
  const splitCol = Math.max(0, Math.min(boundary.col, cols));
  const fromCol = Math.max(0, splitCol - radiusCols);
  const toCol = Math.min(cols, splitCol + radiusCols);
  const reusable = buffer.getNullCell();

  const isSelected = (col: number): boolean => {
    const { start, end } = range;
    const r = boundary.row;
    if (r < start.y || r > end.y) return false;
    if (r === start.y && col < start.x) return false;
    if (r === end.y && col >= end.x) return false;
    return true;
  };

  const before: LoupeRun[] = [];
  const after: LoupeRun[] = [];
  const pushChar = (target: LoupeRun[], ch: string, selected: boolean) => {
    const last = target.at(-1);
    if (last && last.selected === selected) {
      last.text += ch;
    } else {
      target.push({ text: ch, selected });
    }
  };

  for (let c = fromCol; c < toCol; c += 1) {
    const cell = line.getCell(c, reusable);
    if (!cell) continue;
    const width = cell.getWidth();
    if (width === 0) continue;
    const ch = cell.getChars() || " ";
    const selected = isSelected(c);
    // A wide character spanning splitCol belongs to whichever side holds its lead cell.
    if (c < splitCol) {
      pushChar(before, ch, selected);
    } else {
      pushChar(after, ch, selected);
    }
  }

  return { before, after };
}
