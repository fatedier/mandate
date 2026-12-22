import * as fs from "node:fs";
import * as path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { toolOutputDir, type ResourceOwner } from "../../platform/fs/resources.js";
import { errorText } from "../../../shared/error-text.js";
import type { AcpPreset } from "../../../shared/settings.js";
import { isToolImageResultContent, MODEL_VISIBLE_TOOL_RESULT_MAX_CHARS } from "./wake-message-adapter.js";

/** How much of a result too long to give inline (over
 *  MODEL_VISIBLE_TOOL_RESULT_MAX_CHARS) the model is shown before the path to
 *  the whole. */
const PREVIEW_CHARS = 2_000;

/** Conservative UTF-8 inline cap for unknown/custom MCP/ACP tool responses:
 *  stays safely below external ACP CLI truncation lines (e.g. ~10 KiB) so
 *  Mandate spools large outputs to its own readable tool-output directory
 *  instead of letting the CLI divert them into CLI-internal paths. */
export const MCP_INLINE_TOOL_RESULT_MAX_BYTES = 8 * 1024;
export const MCP_PREVIEW_MAX_BYTES = 3_000;

/** Empirically verified safe per-preset UTF-8 inline caps for ACP CLIs:
 *  - codex (app-server): >64 KiB passed through (token-budgeted ~10k+ tokens) -> 30 KiB
 *  - grok: 32 KiB passed through, 48 KiB spilled to CLI dir -> 28 KiB
 *  - droid: 32 KiB passed through, 48 KiB middle-cut -> 28 KiB
 *  - agy: 10 KiB passed through, 11 KiB middle-cut to output.txt -> 9 KiB
 *  - custom: conservative 8 KiB fallback */
export const ACP_PRESET_INLINE_MAX_BYTES: Record<AcpPreset, number> = {
  codex: 30 * 1024,
  grok: 28 * 1024,
  droid: 28 * 1024,
  agy: 9 * 1024,
  custom: MCP_INLINE_TOOL_RESULT_MAX_BYTES
};

export function mcpInlineMaxBytesForPreset(preset?: AcpPreset): number {
  return preset ? (ACP_PRESET_INLINE_MAX_BYTES[preset] ?? MCP_INLINE_TOOL_RESULT_MAX_BYTES) : MCP_INLINE_TOOL_RESULT_MAX_BYTES;
}

/**
 * Finds the largest end index in `[start, min(text.length, start + maxChars)]`
 * whose UTF-8 byte length is at most `maxBytes` without splitting a UTF-16
 * surrogate pair. Guarantees at least one code point when `start < text.length`
 * and `maxChars > 0` and `maxBytes >= 4`.
 */
export function sliceEndByCharAndByteLimit(
  text: string,
  start: number,
  maxChars: number,
  maxBytes?: number
): number {
  if (start >= text.length || maxChars <= 0) return start;
  let hi = Math.min(text.length, start + maxChars);
  if (hi < text.length && hi > start && isHighSurrogate(text.charCodeAt(hi - 1))) {
    hi -= 1;
  }
  if (maxBytes === undefined || Buffer.byteLength(text.slice(start, hi), "utf8") <= maxBytes) {
    return hi;
  }
  let lo = start;
  while (lo < hi) {
    let mid = Math.ceil((lo + hi) / 2);
    if (mid < text.length && mid > start && isHighSurrogate(text.charCodeAt(mid - 1))) {
      mid -= 1;
    }
    if (mid === lo) {
      // Only a 2-unit surrogate pair remains between lo and hi; test lo + 2 directly.
      const pairEnd = Math.min(text.length, lo + 2);
      if (pairEnd <= hi && Buffer.byteLength(text.slice(start, pairEnd), "utf8") <= maxBytes) {
        lo = pairEnd;
      }
      break;
    }
    if (Buffer.byteLength(text.slice(start, mid), "utf8") <= maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
      if (hi < text.length && hi > start && isHighSurrogate(text.charCodeAt(hi - 1))) {
        hi -= 1;
      }
    }
  }
  if (lo === start && maxBytes >= 4) {
    const step = isHighSurrogate(text.charCodeAt(start)) && start + 1 < text.length ? 2 : 1;
    return Math.min(text.length, start + step);
  }
  return lo;
}

/**
 * Whether a result's text is too long to hand the agent inline, and will be
 * swapped for a preview plus a file path below. Exported so a tool that needs
 * to know what its caller will actually receive asks this module instead of
 * keeping its own copy of the limit.
 */
export function exceedsInlineToolResultLimits(
  content: string,
  limits?: { maxChars?: number; maxBytes?: number }
): boolean {
  const maxChars = limits?.maxChars ?? MODEL_VISIBLE_TOOL_RESULT_MAX_CHARS;
  if (content.length > maxChars) return true;
  if (limits?.maxBytes !== undefined && Buffer.byteLength(content, "utf8") > limits.maxBytes) return true;
  return false;
}

/** The text the model is sent for a result (wake-message-adapter.ts): a
 *  string as it is, anything else as its JSON; null for an image, which goes
 *  to the model as an image, and for nothing. */
function modelTextOf(result: unknown): string | null {
  if (typeof result === "string") return result;
  if (result === undefined || isToolImageResultContent(result)) return null;
  return JSON.stringify(result) ?? null;
}

/** Saves an arbitrary full tool text file under the thread's tool-output
 *  directory (mode 0600) so Mandate's retention and thread deletion clean it
 *  automatically. */
export function writeSpoolFile(input: {
  content: string;
  threadId: string;
  owner?: ResourceOwner;
  prefix?: string;
}): string {
  const dir = toolOutputDir({
    owner: input.owner ?? { kind: "global" },
    threadId: input.threadId
  });
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const name = input.prefix ? `${input.prefix}-${randomUUID()}.txt` : `${randomUUID()}.txt`;
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, input.content, { encoding: "utf8", mode: 0o600 });
  return filePath;
}

/** A moved command's result with as much of its output's end as leaves it
 *  within what the model is given inline, measured as the model gets it
 *  (escapes and UTF-8 bytes count): over it, the dispatcher would swap the
 *  result for a preview, and the task envelope with it. The whole output is in
 *  the task's file. Keeps the newest output, from a line's start where there
 *  are lines, and never half a character. */
export function fitOutputSoFar<T extends { outputSoFar: string }>(
  result: T,
  limits?: { maxChars?: number; maxBytes?: number }
): T {
  const whole = result.outputSoFar;
  const maxChars = limits?.maxChars ?? MODEL_VISIBLE_TOOL_RESULT_MAX_CHARS;
  const maxBytes = limits?.maxBytes;
  // Starts are taken at whole characters: a probe on a pair's second half
  // is measured from its first, so what fits only shrinks as the start moves on.
  const charStart = (start: number) => {
    const code = whole.charCodeAt(start);
    return code >= 0xdc00 && code <= 0xdfff ? start - 1 : start;
  };
  const fits = (start: number) => {
    const serialized = JSON.stringify({ ...result, outputSoFar: whole.slice(charStart(start)) });
    if (serialized.length > maxChars) return false;
    if (maxBytes !== undefined && Buffer.byteLength(serialized, "utf8") > maxBytes) return false;
    return true;
  };
  if (fits(0)) return result;
  // The earliest start that fits: what is left only shrinks as it moves on.
  let low = 0;
  let high = whole.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (fits(mid)) high = mid;
    else low = mid + 1;
  }
  let start = charStart(low);
  if (start > 0 && whole[start - 1] !== "\n") {
    const lineEnd = whole.indexOf("\n", start);
    if (lineEnd !== -1) start = lineEnd + 1;
  }
  return { ...result, outputSoFar: whole.slice(start) };
}

function isBashOutputSoFarResult(
  value: unknown
): value is { status: "running" | "stopped"; outputSoFar: string; message: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return (
    (r.status === "running" || r.status === "stopped") &&
    typeof r.outputSoFar === "string" &&
    typeof r.message === "string"
  );
}

/** Cut once, at the call: a result too long for the model is saved whole to
 *  the thread's tool-output folder and replaced by its first characters and
 *  the path, so nothing is lost and no rebuild cuts it again. */
export function maybeSpoolToolResult(input: {
  result: unknown;
  toolName: string;
  toolCallId: string;
  threadId: string;
  wakeId: string;
  owner?: ResourceOwner;
  maxChars?: number;
  maxBytes?: number;
  previewChars?: number;
  previewMaxBytes?: number;
}): unknown {
  const limits = { maxChars: input.maxChars, maxBytes: input.maxBytes };
  if (isToolImageResultContent(input.result)) {
    const spooledMessage = maybeSpoolToolResult({
      ...input,
      result: input.result.message
    });
    return typeof spooledMessage === "string" && spooledMessage !== input.result.message
      ? { ...input.result, message: spooledMessage }
      : input.result;
  }
  const modelText = modelTextOf(input.result);
  if (modelText === null || !exceedsInlineToolResultLimits(modelText, limits)) {
    return input.result;
  }
  // Preserve structured background-command handover envelopes (`taskId`,
  // `status`, `outputPath`, `message`) by trimming `outputSoFar` from the
  // front instead of replacing the object with a spool string.
  if (isBashOutputSoFarResult(input.result)) {
    const fitted = fitOutputSoFar(input.result, limits);
    const fittedText = modelTextOf(fitted);
    if (fittedText !== null && !exceedsInlineToolResultLimits(fittedText, limits)) {
      return fitted;
    }
  }
  const previewChars = input.previewChars ?? PREVIEW_CHARS;
  // Never double-spool an already persisted output block; trim its preview in
  // place if a tighter byte cap (e.g. MCP 8 KiB) requires it.
  if (typeof input.result === "string" && persistedOutputPath(input.result) !== null) {
    return trimPersistedOutputPreview(input.result, previewChars, input.previewMaxBytes);
  }
  // An object is saved indented, so its file reads in pages of lines.
  const content = typeof input.result === "string" ? modelText : JSON.stringify(input.result, null, 2);
  const byteLength = Buffer.byteLength(content, "utf8");
  const lineCount = content.split("\n").length;

  try {
    const outputPath = writeToolOutput({ ...input, result: content });
    return formatPersistedOutput({
      byteLength,
      lineCount,
      outputPath,
      content,
      previewChars,
      previewMaxBytes: input.previewMaxBytes
    });
  } catch (err) {
    const message = errorText(err);
    const previewEnd = sliceEndByCharAndByteLimit(content, 0, previewChars, input.previewMaxBytes);
    return [
      "<persisted-output>",
      `Output too large (${formatByteSize(byteLength)}, ${lineCount} lines), and saving the full output failed: ${message}`,
      "",
      `Preview (first ${previewEnd.toLocaleString("en-US")} characters):`,
      content.slice(0, previewEnd),
      "</persisted-output>"
    ].join("\n");
  }
}

/**
 * One way to cut a message body: each place keeps its own
 * length; the whole of a longer text is saved to the reader's tool-output
 * folder, and one line before what is kept says how much it is and where the
 * rest is (every level can read or search that file). A text read again
 * names the same file. Unwritten, the line keeps only its first sentence.
 */
export function cutKeepingWhole(text: string, max: number, at: { threadId: string; owner?: ResourceOwner }): string {
  if (text.length <= max) return text;
  // Never end inside a character written as two code units.
  const end = isHighSurrogate(text.charCodeAt(max - 1)) ? max - 1 : max;
  const said = `the first ${end.toLocaleString("en-US")} of ${text.length.toLocaleString("en-US")} characters`;
  let where: string | null = null;
  try {
    where = writeWhole(text, at);
  } catch {
    // Said without the file: the cut itself is what matters to the reader.
  }
  // The line first: nothing that cuts the text later (a line cap, a preview)
  // drops it.
  return `[Cut: ${said}.${where ? ` The whole text: ${where}` : ""}]\n\n${text.slice(0, end)}`;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

/** Named by what it holds, so the same text cut again is one file, its time
 *  set to that use. It gets that name only once written whole: a write that
 *  fails part way leaves nothing a later cut would take for the whole. */
function writeWhole(text: string, at: { threadId: string; owner?: ResourceOwner }): string {
  const dir = toolOutputDir({ owner: at.owner ?? { kind: "global" }, threadId: at.threadId });
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const filePath = path.join(dir, `cut-${createHash("sha256").update(text).digest("hex").slice(0, 32)}.txt`);
  if (fs.existsSync(filePath)) {
    // Named again: fresh from now for retention (30 days from its last use).
    const now = new Date();
    try {
      fs.utimesSync(filePath, now, now);
    } catch {
      // Still the whole: only its clock stays where it was.
    }
    return filePath;
  }
  const partial = `${filePath}.${randomUUID()}.partial`;
  try {
    fs.writeFileSync(partial, text, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(partial, filePath);
  } catch (err) {
    fs.rmSync(partial, { force: true });
    throw err;
  }
  return filePath;
}

function writeToolOutput(input: {
  result: string;
  toolName: string;
  threadId: string;
  owner?: ResourceOwner;
}): string {
  const dir = toolOutputDir({
    owner: input.owner ?? { kind: "global" },
    threadId: input.threadId
  });
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const filePath = path.join(dir, `${randomUUID()}.txt`);
  fs.writeFileSync(filePath, input.result, { encoding: "utf8", mode: 0o600 });
  return filePath;
}

/** The file a result saved at the call names (formatPersistedOutput's), or
 *  null for any other text. */
export function persistedOutputPath(text: string): string | null {
  if (!text.startsWith("<persisted-output>\n")) return null;
  return /^Output too large \([^)]*\)\. Full output saved to:\n(.+)$/m.exec(text)?.[1] ?? null;
}

function formatPersistedOutput(input: {
  byteLength: number;
  lineCount: number;
  outputPath: string;
  content: string;
  previewChars?: number;
  previewMaxBytes?: number;
}): string {
  const previewLimit = input.previewChars ?? PREVIEW_CHARS;
  const previewEnd =
    input.previewMaxBytes !== undefined
      ? sliceEndByCharAndByteLimit(input.content, 0, previewLimit, input.previewMaxBytes)
      : Math.min(input.content.length, previewLimit);
  const labelCount = input.previewMaxBytes !== undefined ? previewEnd : previewLimit;
  return [
    "<persisted-output>",
    `Output too large (${formatByteSize(input.byteLength)}, ${input.lineCount} lines). Full output saved to:`,
    input.outputPath,
    "",
    "Use read with this path plus offset/limit to inspect more; for very large outputs, consider filtering or deduplicating with bash (e.g. rg, sort -u, head) when available.",
    "",
    `Preview (first ${labelCount.toLocaleString("en-US")} characters):`,
    input.content.slice(0, previewEnd),
    "</persisted-output>"
  ].join("\n");
}

function trimPersistedOutputPreview(text: string, previewChars: number, previewMaxBytes?: number): string {
  const marker = /\nPreview \(first [0-9,]+ characters\):\n/;
  const match = marker.exec(text);
  const closing = "\n</persisted-output>";
  if (!match || !text.endsWith(closing)) return text;
  const head = text.slice(0, match.index);
  const previewBody = text.slice(match.index + match[0].length, text.length - closing.length);
  const nextEnd = sliceEndByCharAndByteLimit(previewBody, 0, previewChars, previewMaxBytes);
  return `${head}\nPreview (first ${nextEnd.toLocaleString("en-US")} characters):\n${previewBody.slice(0, nextEnd)}${closing}`;
}

export function formatByteSize(size: number): string {
  if (size < 1024) return `${size}B`;
  const kb = size / 1024;
  if (kb < 1024) return `${kb.toFixed(1)}KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)}MB`;
  return `${(mb / 1024).toFixed(1)}GB`;
}
