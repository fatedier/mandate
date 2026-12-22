import * as fs from "node:fs";
import * as path from "node:path";
import { z } from "zod";
import type { ToolImageResultContent } from "../../../../shared/agent-message-types.js";
import type { ToolDefinition } from "../tool-registry.js";
import { assertReadInScope, type AgentScope } from "../tool-scope.js";
import { MODEL_VISIBLE_TOOL_RESULT_MAX_CHARS } from "../wake-message-adapter.js";
import { formatByteSize, sliceEndByCharAndByteLimit } from "../tool-output-spool.js";
import {
  nodeTextFileSystem,
  type TextFileSystem
} from "../../../platform/fs/text-file-system.js";
import { params } from "./read-file-schema.js";
import { readImageTarget, type ReadImageOptions } from "./read-image.js";

const DEFAULT_MAX_LINES = 2000;
const MAX_LINE_CHARS = 2000;
const LINE_TRUNCATED_SUFFIX = "… [truncated]";
/** One read returns at most what the model is given inline: past it a
 *  result would be swapped for a preview and a file, and reading that file
 *  would be the same read again. */
const MAX_READ_CHARS = MODEL_VISIBLE_TOOL_RESULT_MAX_CHARS;
const SNIFF_BYTES = 4096;

type Result = string | ToolImageResultContent;

const DESCRIPTION =
  "Read a file inside the current scope. The path must be absolute. " +
  "A text file returns in cat -n style with 1-based line numbers. " +
  "By default, reads up to 2000 lines from the start. Use optional 1-based offset " +
  "and line limit for long files. If a requested range exceeds the inline size limit, " +
  "the read stops at a whole line that fits and prefixes a PARTIAL view header with the next offset. " +
  "Lines longer than 2000 characters are truncated. " +
  "A PNG, JPEG, WebP or GIF image returns as the image itself; one over 5MB is scaled down first. " +
  "PDFs and other binary files are rejected.";
const BINARY_REFUSAL = "file appears to be a binary file, read supports text files and PNG, JPEG, WebP or GIF images";

import { hasThreadReadFile, markFileRead } from "./file-read-tracker.js";

export { hasThreadReadFile, markFileRead };

/** The one read: every agent's, the dream's and a skill review's. It returns
 *  an image itself; `images` holds the reader's checks of its own models. */
export function buildReadFileTool(
  deps: { fileSystem?: TextFileSystem; images?: ReadImageOptions } = {}
): ToolDefinition<z.infer<typeof params>, Result> {
  const fileSystem = deps.fileSystem ?? nodeTextFileSystem;
  const images = deps.images ?? {};
  return {
    name: "read",
    description: DESCRIPTION,
    parameters: params,
    handler: async ({ path: p, offset, limit }, ctx) => {
      const abs = resolveScopedAbsolutePath(p, ctx.scope, "read");
      const image = await readImageTarget(abs, ctx, images);
      if (image) return image;
      const contents =
        fileSystem === nodeTextFileSystem
          ? await readNodeTextTargetAsync(abs)
          : readTextTarget(abs, fileSystem);
      if (contents === null) return "File does not exist.";
      markFileRead(ctx.threadId, abs);
      if (contents.length === 0) {
        return "<system-reminder>Warning: the file exists but is empty.</system-reminder>";
      }
      return formatReadLines(contents, offset, limit, ctx.inlineResultMaxBytes);
    }
  };
}

export const readFileTool = buildReadFileTool();

function resolveScopedAbsolutePath(
  targetPath: string,
  scope: AgentScope,
  action: string
): string {
  if (!path.isAbsolute(targetPath)) throw new Error(`path must be absolute for ${action}: ${targetPath}`);
  return assertReadInScope(targetPath, scope);
}

/** A text file's contents, or null when there is none: a directory, a PDF
 *  or a binary file is refused. */
export function readTextTarget(filePath: string, fileSystem: TextFileSystem = nodeTextFileSystem): string | null {
  if (fileSystem === nodeTextFileSystem) return readNodeTextTarget(filePath);
  try {
    return fileSystem.readText(filePath);
  } catch (err) {
    const message = (err as Error).message;
    if (/enoent|no such file/i.test(message)) return null;
    throw err;
  }
}

function readNodeTextTarget(filePath: string): string | null {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error(`failed to stat file: ${(err as Error).message}`);
  }
  if (stat.isDirectory()) throw new Error("path is a directory");

  const header = readFileHead(filePath, SNIFF_BYTES);
  if (isPdf(header)) throw new Error("file appears to be a PDF; read supports text files and supported images only");
  if (isLikelyBinary(filePath, header)) throw new Error(BINARY_REFUSAL);
  return fs.readFileSync(filePath, "utf8");
}

async function readNodeTextTargetAsync(filePath: string): Promise<string | null> {
  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error(`failed to stat file: ${(err as Error).message}`);
  }
  if (stat.isDirectory()) throw new Error("path is a directory");

  // Small regular files fit in a single async read without a separate head-sniff open/read/close.
  if (stat.isFile() && stat.size <= SNIFF_BYTES) {
    const raw = await fs.promises.readFile(filePath);
    if (isPdf(raw)) throw new Error("file appears to be a PDF; read supports text files and supported images only");
    if (isLikelyBinary(filePath, raw)) throw new Error(BINARY_REFUSAL);
    return raw.toString("utf8");
  }

  const header = await readFileHeadAsync(filePath, SNIFF_BYTES);
  if (isPdf(header)) throw new Error("file appears to be a PDF; read supports text files and supported images only");
  if (isLikelyBinary(filePath, header)) throw new Error(BINARY_REFUSAL);
  return fs.promises.readFile(filePath, "utf8");
}

async function readFileHeadAsync(filePath: string, bytes: number): Promise<Buffer> {
  const fh = await fs.promises.open(filePath, "r");
  try {
    const buffer = Buffer.alloc(bytes);
    const { bytesRead } = await fh.read(buffer, 0, bytes, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

export function readFileHead(filePath: string, bytes: number): Buffer {
  const fd = fs.openSync(filePath, "r");
  try {
    const buffer = Buffer.alloc(bytes);
    const read = fs.readSync(fd, buffer, 0, bytes, 0);
    return buffer.subarray(0, read);
  } finally {
    fs.closeSync(fd);
  }
}

function isPdf(header: Buffer): boolean {
  return header.subarray(0, 4).toString("ascii") === "%PDF";
}

function isLikelyBinary(filePath: string, header: Buffer): boolean {
  if (hasBinaryExtension(filePath)) return true;
  return header.includes(0);
}

function hasBinaryExtension(filePath: string): boolean {
  switch (path.extname(filePath).toLowerCase()) {
    case ".zip":
    case ".tar":
    case ".gz":
    case ".exe":
    case ".dll":
    case ".so":
    case ".class":
    case ".jar":
    case ".war":
    case ".7z":
    case ".doc":
    case ".docx":
    case ".xls":
    case ".xlsx":
    case ".ppt":
    case ".pptx":
    case ".bin":
    case ".dat":
    case ".obj":
    case ".o":
    case ".a":
    case ".lib":
    case ".wasm":
    case ".pyc":
    case ".pyo":
      return true;
    default:
      return false;
  }
}

type ReadCapKind = "chars" | "bytes" | null;

function formatReadLine(rawLine: string): string {
  if (rawLine.length <= MAX_LINE_CHARS) return rawLine;
  const cutEnd = sliceEndByCharAndByteLimit(
    rawLine,
    0,
    MAX_LINE_CHARS - LINE_TRUNCATED_SUFFIX.length
  );
  return `${rawLine.slice(0, cutEnd)}${LINE_TRUNCATED_SUFFIX}`;
}

function buildPartialHeader(input: {
  startLine: number;
  endLine: number;
  totalLines: number;
  cappedBy: ReadCapKind;
  maxBytes?: number;
  firstLineTruncated: boolean;
}): string {
  const count = (n: number) => n.toLocaleString("en-US");
  const capText =
    input.cappedBy === "bytes" && input.maxBytes !== undefined
      ? `capped at ${formatByteSize(input.maxBytes)}`
      : input.cappedBy === "chars"
        ? `capped at ${count(MAX_READ_CHARS)} chars`
        : null;
  if (input.firstLineTruncated) {
    const capPart = capText ? ` (${capText})` : "";
    const cont = input.endLine < input.totalLines ? ` Continue with offset=${input.endLine + 1}.` : "";
    return `[PARTIAL view: line ${count(input.startLine)} of ${count(input.totalLines)} truncated${capPart}.${cont}]`;
  }
  const capPart = capText ? ` (${capText})` : "";
  return `[PARTIAL view: lines ${count(input.startLine)}–${count(input.endLine)} of ${count(input.totalLines)}${capPart}. Continue with offset=${input.endLine + 1}.]`;
}

/**
 * The lines asked for, numbered. Whether or not offset/limit is given, a read
 * that hits the inline character or byte cap (or an unnamed read cut at the
 * default line limit) stops gracefully at what fits and prefixes a PARTIAL view
 * line naming the next 1-based offset instead of throwing an empty error.
 */
export function formatReadLines(
  contents: string,
  offset: number | null | undefined,
  limit: number | null | undefined,
  maxBytes?: number
): string {
  const named = offset != null || limit != null;
  const start = Math.max((offset ?? 1) - 1, 0);
  const lineLimit = limit ?? DEFAULT_MAX_LINES;
  const lines = contents.split("\n");
  const end = Math.min(start + lineLimit, lines.length);
  if (start >= end) return "";

  const selected: string[] = [];
  let chars = 0;
  let bytes = 0;
  let cappedBy: ReadCapKind = null;

  for (let index = start; index < end; index++) {
    const line = formatReadLine(lines[index] ?? "");
    const prefix = `${String(index + 1).padStart(6, " ")}\t`;
    const numbered = `${prefix}${line}`;
    const sep = selected.length > 0 ? 1 : 0;
    const nextChars = numbered.length + sep;
    const nextBytes = maxBytes !== undefined ? Buffer.byteLength(numbered, "utf8") + sep : 0;
    const exceedsChars = chars + nextChars > MAX_READ_CHARS;
    const exceedsBytes = maxBytes !== undefined && bytes + nextBytes > maxBytes;
    if (exceedsChars || exceedsBytes) {
      cappedBy = exceedsBytes ? "bytes" : "chars";
      break;
    }
    selected.push(numbered);
    chars += nextChars;
    bytes += nextBytes;
  }

  const needsHeader = cappedBy !== null || (!named && start + selected.length < lines.length);
  if (!needsHeader) {
    return selected.join("\n");
  }

  // Fit `${header}\n${selected.join("\n")}` strictly inside MAX_READ_CHARS and maxBytes.
  while (selected.length > 0) {
    const shownEnd = start + selected.length;
    const header = buildPartialHeader({
      startLine: start + 1,
      endLine: shownEnd,
      totalLines: lines.length,
      cappedBy,
      maxBytes,
      firstLineTruncated: false
    });
    const candidate = `${header}\n${selected.join("\n")}`;
    const fitsChars = candidate.length <= MAX_READ_CHARS;
    const fitsBytes = maxBytes === undefined || Buffer.byteLength(candidate, "utf8") <= maxBytes;
    if (fitsChars && fitsBytes) {
      return candidate;
    }
    selected.pop();
    if (cappedBy === null) {
      cappedBy = !fitsBytes ? "bytes" : "chars";
    }
  }

  // Even a single full line + header exceeds the inline budget: slice the first line safely.
  const firstHeader = buildPartialHeader({
    startLine: start + 1,
    endLine: start + 1,
    totalLines: lines.length,
    cappedBy: cappedBy ?? (maxBytes !== undefined ? "bytes" : "chars"),
    maxBytes,
    firstLineTruncated: true
  });
  const prefix = `${String(start + 1).padStart(6, " ")}\t`;
  const rawFirst = lines[start] ?? "";
  const overheadChars = firstHeader.length + 1 + prefix.length + LINE_TRUNCATED_SUFFIX.length;
  const overheadBytes =
    maxBytes !== undefined
      ? Buffer.byteLength(`${firstHeader}\n${prefix}${LINE_TRUNCATED_SUFFIX}`, "utf8")
      : undefined;
  const availChars = Math.max(0, MAX_READ_CHARS - overheadChars);
  const availBytes =
    maxBytes !== undefined && overheadBytes !== undefined
      ? Math.max(0, maxBytes - overheadBytes)
      : undefined;
  const cutEnd = sliceEndByCharAndByteLimit(
    rawFirst,
    0,
    Math.min(availChars, MAX_LINE_CHARS - LINE_TRUNCATED_SUFFIX.length),
    availBytes
  );
  return `${firstHeader}\n${prefix}${rawFirst.slice(0, cutEnd)}${LINE_TRUNCATED_SUFFIX}`;
}
