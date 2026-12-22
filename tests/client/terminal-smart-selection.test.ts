import { expect, test } from "bun:test";
import { Terminal, type IBufferCell, type IBufferLine } from "@xterm/xterm";
import {
  computeTerminalSemanticLevels, computeTerminalSemanticTargets, readLoupeSlice, selectTerminalRange
} from "@/hooks/terminal/terminal-smart-selection";

interface FakeCell {
  chars: string;
  width: number;
}

const WIDE_RE = /[\u3400-\u9FFF\uF900-\uFAFF\u3000-\u303F\uFF00-\uFFEF]/;

function charWidth(ch: string): number {
  return WIDE_RE.test(ch) ? 2 : 1;
}

/** Builds a realistic xterm buffer with explicit physical rows, wide-char
 *  spacer cells (width 0), and soft-wrap (`isWrapped`) flags. */
function makeBufferTerminal(
  rows: Array<{ text: string; isWrapped?: boolean }>,
  cols = 80
): {
  terminal: Terminal;
  readSelection: (sel: { col: number; row: number; length: number }) => string;
} {
  const grid: FakeCell[][] = rows.map(({ text }) => {
    const line: FakeCell[] = Array.from({ length: cols }, () => ({ chars: "", width: 1 }));
    let c = 0;
    for (const ch of text) {
      const w = charWidth(ch);
      if (c + w > cols) break;
      line[c] = { chars: ch, width: w };
      if (w === 2 && c + 1 < cols) {
        line[c + 1] = { chars: "", width: 0 };
      }
      c += w;
    }
    return line;
  });

  const makeLine = (rowIdx: number): IBufferLine => {
    const cells = grid[rowIdx]!;
    return {
      isWrapped: Boolean(rows[rowIdx]!.isWrapped),
      length: cols,
      getCell: (col: number, cell?: IBufferCell) => {
        const entry = cells[col] ?? { chars: "", width: 1 };
        const target = (cell ?? {}) as { _chars?: string; _width?: number } & IBufferCell;
        target._chars = entry.chars;
        target._width = entry.width;
        target.getChars = () => target._chars ?? "";
        target.getWidth = () => target._width ?? 1;
        return target;
      },
      translateToString: (trimRight?: boolean) => {
        let out = "";
        for (const entry of cells) {
          if (entry.width === 0) continue;
          out += entry.chars || " ";
        }
        return trimRight ? out.replace(/[ \t]+$/, "") : out;
      }
    } as unknown as IBufferLine;
  };

  const lines = rows.map((_, i) => makeLine(i));
  const terminal = {
    cols,
    rows: rows.length,
    buffer: {
      active: {
        length: rows.length,
        viewportY: 0,
        getLine: (y: number) => lines[y],
        getNullCell: () => ({ getChars: () => "", getWidth: () => 1 }) as unknown as IBufferCell
      }
    },
    select: () => {}
  } as unknown as Terminal;

  const readSelection = (sel: { col: number; row: number; length: number }): string => {
    const startIdx = sel.row * cols + sel.col;
    const endIdx = startIdx + sel.length;
    const startRow = Math.floor(startIdx / cols);
    const endRow = Math.floor((endIdx - 1) / cols);
    const parts: string[] = [];
    for (let r = startRow; r <= endRow; r += 1) {
      const from = r === startRow ? startIdx % cols : 0;
      const to = r === endRow ? ((endIdx - 1) % cols) + 1 : cols;
      let lineStr = "";
      for (let c = from; c < to; c += 1) {
        const entry = grid[r]?.[c];
        if (!entry || entry.width === 0) continue;
        lineStr += entry.chars || " ";
      }
      if (rows[r]?.isWrapped && parts.length > 0) {
        parts[parts.length - 1] += lineStr;
      } else {
        parts.push(lineStr.replace(/[ \t]+$/, ""));
      }
    }
    return parts.join("\n").replace(/[ \t]+$/, "");
  };

  return { terminal, readSelection };
}

test("joins soft-wrapped lines so paths and URLs expand cleanly across physical rows", () => {
  const { terminal, readSelection } = makeBufferTerminal([
    { text: "see src/server/runtime/agent-" },
    { text: "runtime.ts:473 now", isWrapped: true },
    { text: "" },
    { text: "docs https://api.openai.com/v1/live/sessions?model=gpt-live-1.1。" }
  ], 29);

  // Click on "agent" (row 0, col 24).
  const pathLevels = computeTerminalSemanticLevels(terminal, 24, 0);
  expect(pathLevels.map((lv) => lv.label)).toEqual(["Word", "Path", "Line"]);
  expect(readSelection(pathLevels[0]!)).toBe("agent");
  expect(readSelection(pathLevels[1]!)).toBe("src/server/runtime/agent-runtime.ts:473");
  expect(readSelection(pathLevels[2]!)).toBe("see src/server/runtime/agent-runtime.ts:473 now");

  // URL trims trailing Chinese period.
  const urlTerm = makeBufferTerminal([
    { text: "docs https://api.openai.com/v1/live/sessions?model=gpt-live-1.1。" }
  ], 80);
  const urlLevels = computeTerminalSemanticLevels(urlTerm.terminal, 18, 0);
  expect(urlLevels.map((lv) => lv.label)).toEqual(["Word", "URL", "Line"]);
  expect(urlTerm.readSelection(urlLevels[0]!)).toBe("openai");
  expect(urlTerm.readSelection(urlLevels[1]!)).toBe("https://api.openai.com/v1/live/sessions?model=gpt-live-1.1");
});

test("expands quoted phrases and keeps TUI box borders out of word/sentence selection and paragraph bounds", () => {
  const { terminal, readSelection } = makeBufferTerminal([
    { text: "╭────────────────────────────────────╮" },
    { text: "│ > 正在后台删除，请稍候。           │" },
    { text: "╰────────────────────────────────────╯" },
    { text: 'ERROR msg="upstream gateway refused" code=502' }
  ], 60);

  // Inside TUI box: "│ > 正在" -> col 0(│) col 1( ) col 2(>) col 3( ) col 4..5(正) col 6..7(在) col 8..9(后)
  const boxLevels = computeTerminalSemanticLevels(terminal, 8, 1);
  expect(readSelection(boxLevels[0]!)).toBe("后台");
  const sentence = boxLevels.find((lv) => lv.kind === "sentence")!;
  expect(readSelection(sentence)).toBe("> 正在后台删除，请稍候。");
  // Paragraph stops at pure box-border divider rows (rows 0 and 2).
  expect(boxLevels.some((lv) => lv.kind === "paragraph")).toBe(false);

  // Inside quotes on row 3 ("gateway" starts at col 20).
  const quoteLevels = computeTerminalSemanticLevels(terminal, 22, 3);
  expect(quoteLevels.map((lv) => lv.label)).toEqual(["Word", "Quote", "Line"]);
  expect(readSelection(quoteLevels[0]!)).toBe("gateway");
  expect(readSelection(quoteLevels[1]!)).toBe("upstream gateway refused");
});

test("readLoupeSlice splits cleanly around the drag boundary with selection marks and intact wide chars", () => {
  const { terminal } = makeBufferTerminal([
    { text: "hello 后台 world" }
  ], 40);

  // "hello " = cols 0..5, "后" = cols 6..7, "台" = cols 8..9, " world" = cols 10..15.
  // Selection covers "后台" (cols 6..10). Dragging boundary sits at col 8 (between 后 and 台).
  const slice = readLoupeSlice(
    terminal,
    { col: 8, row: 0 },
    { start: { x: 6, y: 0 }, end: { x: 10, y: 0 } },
    8
  );
  expect(slice.before).toEqual([
    { text: "hello ", selected: false },
    { text: "后", selected: true }
  ]);
  expect(slice.after).toEqual([
    { text: "台", selected: true },
    { text: " world", selected: false }
  ]);
});

test("rejects trimmed tokens that exclude the clicked punctuation and keeps wordIndex -1 on whitespace", () => {
  const { terminal } = makeBufferTerminal([
    { text: "check src/file.ts. next" }
  ], 60);

  // Trailing '.' at col 17 must not expand into "src/file.ts" (which excludes col 17).
  const dotLevels = computeTerminalSemanticLevels(terminal, 17, 0);
  expect(dotLevels.some((lv) => lv.kind === "path" || lv.kind === "token")).toBe(false);

  // Whitespace at col 5 must leave wordIndex === -1 rather than substituting the full line.
  const spaceTargets = computeTerminalSemanticTargets(terminal, 5, 0);
  expect(spaceTargets.wordIndex).toBe(-1);

  // Every expansion level must strictly contain the previous level (never discard selected cells).
  const envTerm = makeBufferTerminal([
    { text: "status=$HOME" },
    { text: "prefix------😀-foo end" }
  ], 40);
  const eqLevels = computeTerminalSemanticLevels(envTerm.terminal, 6, 0);
  expect(eqLevels.map((lv) => lv.label)).toEqual(["Word", "Line", "Paragraph"]);
  expect(envTerm.readSelection(eqLevels[0]!)).toBe("=$");
  expect(envTerm.readSelection(eqLevels[1]!)).toBe("status=$HOME");
  for (let i = 1; i < eqLevels.length; i += 1) {
    const prev = eqLevels[i - 1]!;
    const next = eqLevels[i]!;
    const prevStart = prev.row * 40 + prev.col;
    const prevEnd = prevStart + prev.length;
    const nextStart = next.row * 40 + next.col;
    const nextEnd = nextStart + next.length;
    expect(nextStart <= prevStart && nextEnd >= prevEnd && next.length > prev.length).toBe(true);
  }
  const dashLevels = computeTerminalSemanticLevels(envTerm.terminal, 6, 1);
  expect(dashLevels.some((lv) => lv.kind === "token")).toBe(false);
});

test("selectTerminalRange clears selection on scrollback start-row eviction without mutating xterm SelectionModel", async () => {
  const realTerm = new Terminal({ cols: 24, rows: 3, scrollback: 2 });
  const host = document.createElement("div");
  document.body.appendChild(host);
  try {
    realTerm.open(host);
    const write = (chunk: string) => new Promise<void>((resolve) => realTerm.write(chunk, resolve));
    await write("first line\r\nsecond line\r\nthird line\r\nfourth line\r\nfifth line");
    // Select rows 0..1 ("first line\nsecond line") via public API + eviction marker.
    selectTerminalRange(realTerm, 0, 0, 24 + "second line".length);
    expect(realTerm.getSelection()).toBe("first line\nsecond line");

    // Evicting row 0 clears selection instead of shifting it onto "second line\nthird line".
    await write("\r\nsixth line");
    expect(realTerm.hasSelection()).toBe(false);
  } finally {
    realTerm.dispose();
    host.remove();
  }
});
