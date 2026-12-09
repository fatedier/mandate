import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { readFileTool } from "../src/server/modules/agent/tools/read-file.js";
import {
  ACP_PRESET_INLINE_MAX_BYTES,
  MCP_INLINE_TOOL_RESULT_MAX_BYTES,
  mcpInlineMaxBytesForPreset
} from "../src/server/modules/agent/tool-output-spool.js";
import { MODEL_VISIBLE_TOOL_RESULT_MAX_CHARS } from "../src/server/modules/agent/wake-message-adapter.js";
import { tempDir } from "./helpers/temp.js";
import { workerToolContext } from "./helpers/typed.js";

const ctx = (workingDir: string) => workerToolContext(workingDir, { threadId: "t", wakeId: "w" });

test("readFileTool: returns contents for file inside scope", async () => {
  const wd = tempDir("rf-");
  fs.writeFileSync(path.join(wd, "hello.txt"), "hi there");
  const r = await readFileTool.handler({ path: path.join(wd, "hello.txt") }, ctx(wd));
  expect(r).toBe("     1\thi there");
});

test("readFileTool: rejects path outside scope", async () => {
  const wd = tempDir("rf-");
  await expect(readFileTool.handler({ path: "/etc/passwd" }, ctx(wd)))
    .rejects.toThrow(/outside.*scope/i);
});

test("readFileTool: returns error for missing file", async () => {
  const wd = tempDir("rf-");
  const r = await readFileTool.handler({ path: path.join(wd, "nope.txt") }, ctx(wd));
  expect(r).toBe("File does not exist.");
});

test("readFileTool: reads a line range with offset and limit", async () => {
  const wd = tempDir("rf-");
  fs.writeFileSync(path.join(wd, "lines.txt"), "one\ntwo\nthree\nfour");
  const r = await readFileTool.handler(
    { path: path.join(wd, "lines.txt"), offset: 2, limit: 2 },
    ctx(wd)
  );
  expect(r).toBe("     2\ttwo\n     3\tthree");
});

test("readFileTool: rejects relative paths", async () => {
  const wd = tempDir("rf-");
  await expect(readFileTool.handler({ path: "hello.txt" }, ctx(wd)))
    .rejects.toThrow(/absolute/i);
});

// A read must never itself be swapped for a preview and a file (reading that
// file would be the same read again): one call returns at most what the
// model is given inline. Whether unnamed or given an explicit offset/limit, a
// read past the inline budget returns the lines that fit with a PARTIAL view
// header naming the exact next 1-based offset.
test("readFileTool: whole-file and named-range reads past the inline char limit return a partial page with exact next offset", async () => {
  const wd = tempDir("rf-");
  const file = path.join(wd, "big.txt");
  const lines = Array.from({ length: 400 }, (_, i) => `${i} ${"r".repeat(90)}`);
  fs.writeFileSync(file, lines.join("\n"));
  const page = await readFileTool.handler({ path: file }, ctx(wd)) as string;
  expect(page.length).toBeLessThanOrEqual(MODEL_VISIBLE_TOOL_RESULT_MAX_CHARS);
  const [notice, ...shown] = page.split("\n");
  expect(notice).toBe(`[PARTIAL view: lines 1–${shown.length} of 400 (capped at 30,000 chars). Continue with offset=${shown.length + 1}.]`);
  expect(shown.length).toBeGreaterThan(250);
  expect(shown.at(-1)).toBe(`${String(shown.length).padStart(6, " ")}\t${lines[shown.length - 1]}`);

  // Named range past the char limit paginates gracefully instead of throwing an empty error.
  const namedPage = await readFileTool.handler({ path: file, offset: 1, limit: 400 }, ctx(wd)) as string;
  expect(namedPage.length).toBeLessThanOrEqual(MODEL_VISIBLE_TOOL_RESULT_MAX_CHARS);
  const [namedNotice, ...namedShown] = namedPage.split("\n");
  expect(namedNotice).toBe(`[PARTIAL view: lines 1–${namedShown.length} of 400 (capped at 30,000 chars). Continue with offset=${namedShown.length + 1}.]`);
  expect(namedShown.length).toBeGreaterThan(250);

  // Following the suggested offset returns the remainder cleanly with no PARTIAL header.
  const nextOffset = namedShown.length + 1;
  const tail = await readFileTool.handler({ path: file, offset: nextOffset, limit: 400 }, ctx(wd)) as string;
  expect(tail.startsWith("[PARTIAL")).toBe(false);
  expect(tail.split("\n")).toHaveLength(400 - namedShown.length);
  expect(tail.split("\n").at(-1)).toBe(`   400\t${lines[399]}`);

  // A named range that fits whole returns with no PARTIAL header.
  const part = await readFileTool.handler({ path: file, offset: 1, limit: 200 }, ctx(wd)) as string;
  expect(part.split("\n")).toHaveLength(200);
  expect(part.startsWith("[PARTIAL")).toBe(false);
});

test("readFileTool: a whole-file read cut at its default line count says so too", async () => {
  const wd = tempDir("rf-");
  const file = path.join(wd, "many.txt");
  fs.writeFileSync(file, Array.from({ length: 2500 }, (_, i) => `l${i}`).join("\n"));
  const page = (await readFileTool.handler({ path: file }, ctx(wd)) as string).split("\n");
  expect(page[0]).toBe("[PARTIAL view: lines 1–2,000 of 2,500. Continue with offset=2001.]");
  expect(page).toHaveLength(2001);
});

test("readFileTool: named range hitting inlineResultMaxBytes on CJK text paginates cleanly with zero gaps", async () => {
  const wd = tempDir("rf-");
  const file = path.join(wd, "notes-cjk.md");
  // ~105 UTF-8 bytes per line -> 150 lines (~15.7 KiB) under a 9 KiB budget.
  const lines = Array.from({ length: 150 }, (_, i) => `第${i + 1}行：${"中文测试内容".repeat(5)}`);
  fs.writeFileSync(file, lines.join("\n"));

  const maxBytes = ACP_PRESET_INLINE_MAX_BYTES.agy; // 9 KiB
  const collected: string[] = [];
  let offset = 1;
  let pages = 0;
  while (offset <= lines.length) {
    pages++;
    expect(pages).toBeLessThan(10);
    const out = await readFileTool.handler(
      { path: file, offset, limit: 200 },
      { ...ctx(wd), inlineResultMaxBytes: maxBytes }
    ) as string;
    expect(Buffer.byteLength(out, "utf8")).toBeLessThanOrEqual(maxBytes);
    const rows = out.split("\n");
    const m = /^\[PARTIAL view: lines [\d,]+–([\d,]+) of 150 \(capped at 9\.0KB\)\. Continue with offset=(\d+)\.\]$/.exec(rows[0]!);
    if (m) {
      collected.push(...rows.slice(1));
      offset = Number(m[2]);
    } else {
      collected.push(...rows);
      break;
    }
  }
  expect(pages).toBe(2);
  expect(collected).toHaveLength(150);
  expect(collected[0]).toBe(`     1\t${lines[0]}`);
  expect(collected[149]).toBe(`   150\t${lines[149]}`);
});

test("readFileTool: single oversized line and >2000-char lines truncate safely with explicit marker", async () => {
  const wd = tempDir("rf-");
  // 1. Long line > 2000 chars gets explicit truncation suffix while staying <= 2000 chars.
  const longFile = path.join(wd, "long-line.txt");
  fs.writeFileSync(longFile, `${"a".repeat(2500)}\nsecond`);
  const longOut = await readFileTool.handler({ path: longFile }, ctx(wd)) as string;
  const [firstRow, secondRow] = longOut.split("\n");
  expect(firstRow!.endsWith("… [truncated]")).toBe(true);
  expect(firstRow!.slice("     1\t".length).length).toBeLessThanOrEqual(2000);
  expect(secondRow).toBe("     2\tsecond");

  // 2. Single-line file exceeding a tight byte cap returns a single truncated line without Continue hint.
  const singleHuge = path.join(wd, "minified.js");
  fs.writeFileSync(singleHuge, "😀".repeat(400));
  const tightCap = 512;
  const singleOut = await readFileTool.handler(
    { path: singleHuge, offset: 1, limit: 50 },
    { ...ctx(wd), inlineResultMaxBytes: tightCap }
  ) as string;
  expect(Buffer.byteLength(singleOut, "utf8")).toBeLessThanOrEqual(tightCap);
  const [singleHeader, singleLine] = singleOut.split("\n");
  expect(singleHeader).toBe("[PARTIAL view: line 1 of 1 truncated (capped at 512B).]");
  expect(singleLine!.startsWith("     1\t")).toBe(true);
  expect(singleLine!.endsWith("… [truncated]")).toBe(true);

  // 3. Offset past end of file returns empty string without PARTIAL header.
  expect(await readFileTool.handler({ path: singleHuge, offset: 10, limit: 5 }, ctx(wd))).toBe("");
});

test("mcpInlineMaxBytesForPreset maps each ACP preset to its verified safe inline byte cap", () => {
  expect(mcpInlineMaxBytesForPreset("codex")).toBe(30 * 1024);
  expect(mcpInlineMaxBytesForPreset("grok")).toBe(28 * 1024);
  expect(mcpInlineMaxBytesForPreset("droid")).toBe(28 * 1024);
  expect(mcpInlineMaxBytesForPreset("agy")).toBe(9 * 1024);
  expect(mcpInlineMaxBytesForPreset("custom")).toBe(MCP_INLINE_TOOL_RESULT_MAX_BYTES);
  expect(mcpInlineMaxBytesForPreset(undefined)).toBe(MCP_INLINE_TOOL_RESULT_MAX_BYTES);
});
