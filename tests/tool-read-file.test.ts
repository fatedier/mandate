import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { readFileTool } from "../src/server/modules/agent/tools/read-file.js";
import { MODEL_VISIBLE_TOOL_RESULT_MAX_CHARS } from "../src/server/modules/agent/wake-message-adapter.js";
import { tempDir } from "./helpers/temp.js";
import { workerToolContext } from "./helpers/typed.js";

const ctx = (workingDir: string) => workerToolContext(workingDir, { threadId: "t", wakeId: "w" });

test("readFileTool: rejects path outside scope", async () => {
  const wd = tempDir("rf-");
  await expect(readFileTool.handler({ path: "/etc/passwd" }, ctx(wd)))
    .rejects.toThrow(/outside.*scope/i);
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

test("readFileTool: async node filesystem handles small/large text, missing files, directories, PDFs, and binary files", async () => {
  const wd = tempDir("rf-async-");
  const smallFile = path.join(wd, "small.txt");
  fs.writeFileSync(smallFile, "alpha\nbeta");
  expect(await readFileTool.handler({ path: smallFile }, ctx(wd))).toBe("     1\talpha\n     2\tbeta");

  const largeFile = path.join(wd, "large.txt");
  const bigLine = "x".repeat(120);
  fs.writeFileSync(largeFile, Array.from({ length: 60 }, (_, i) => `${i + 1}:${bigLine}`).join("\n"));
  const largeOut = await readFileTool.handler({ path: largeFile, offset: 58, limit: 3 }, ctx(wd)) as string;
  expect(largeOut.split("\n")).toHaveLength(3);
  expect(largeOut.split("\n")[0]).toBe(`    58\t58:${bigLine}`);

  expect(await readFileTool.handler({ path: path.join(wd, "missing.txt") }, ctx(wd))).toBe("File does not exist.");

  const subDir = path.join(wd, "subdir");
  fs.mkdirSync(subDir);
  await expect(readFileTool.handler({ path: subDir }, ctx(wd))).rejects.toThrow(/directory/i);

  const pdfFile = path.join(wd, "doc.pdf");
  fs.writeFileSync(pdfFile, Buffer.from("%PDF-1.7\n1 0 obj\n"));
  await expect(readFileTool.handler({ path: pdfFile }, ctx(wd))).rejects.toThrow(/PDF.*text files and supported images/i);

  const binFile = path.join(wd, "blob.dat");
  fs.writeFileSync(binFile, Buffer.from([0x41, 0x00, 0x42, 0x43]));
  await expect(readFileTool.handler({ path: binFile }, ctx(wd))).rejects.toThrow(/binary/i);
});
