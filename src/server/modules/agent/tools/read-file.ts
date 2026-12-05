import * as fs from "node:fs";
import * as path from "node:path";
import { z } from "zod";
import type { ToolImageResultContent } from "../../../../shared/agent-message-types.js";
import type { ToolDefinition } from "../tool-registry.js";
import { assertReadInScope, type AgentScope } from "../tool-scope.js";
import { MODEL_VISIBLE_TOOL_RESULT_MAX_CHARS } from "../wake-message-adapter.js";
import { sliceEndByCharAndByteLimit } from "../tool-output-spool.js";
import {
  nodeTextFileSystem,
  type TextFileSystem
} from "../../../platform/fs/text-file-system.js";
import { params } from "./read-file-schema.js";
import { readImageTarget, type ReadImageOptions } from "./read-image.js";

const DEFAULT_MAX_LINES = 2000;
const MAX_LINE_CHARS = 2000;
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
  "and line limit for long files. Lines longer than 2000 characters are truncated. " +
  "A PNG, JPEG, WebP or GIF image returns as the image itself; one over 5MB is scaled down first. " +
  "PDFs and other binary files are rejected.";
const BINARY_REFUSAL = "file appears to be a binary file, read supports text files and PNG, JPEG, WebP or GIF images";

const readFilesByThread = new Map<string, Set<string>>();

export function markFileRead(threadId: string, filePath: string): void {
  const key = path.resolve(filePath);
  let files = readFilesByThread.get(threadId);
  if (!files) {
    files = new Set();
    readFilesByThread.set(threadId, files);
  }
  files.add(key);
}

export function hasThreadReadFile(threadId: string, filePath: string): boolean {
  return readFilesByThread.get(threadId)?.has(path.resolve(filePath)) ?? false;
}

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
      const contents = readTextTarget(abs, fileSystem);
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
  if (isPdf(header)) throw new Error("file appears to be a PDF, read supports text files only");
  if (isLikelyBinary(filePath, header)) throw new Error(BINARY_REFUSAL);
  return fs.readFileSync(filePath, "utf8");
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

/** Room left for the PARTIAL view line within what the model is given. */
const PARTIAL_LINE_ROOM = 200;

/**
 * The lines asked for, numbered. A read of the whole file (no offset or limit) that cannot return all of it, past
 * the inline limit or the default line count, returns its first page with a
 * PARTIAL view line first; a read that names its range and still goes past
 * the inline limit is refused, so it is asked again in smaller pieces.
 */
export function formatReadLines(
  contents: string,
  offset: number | undefined,
  limit: number | undefined,
  maxBytes?: number
): string {
  const named = offset !== undefined || limit !== undefined;
  const start = Math.max((offset ?? 1) - 1, 0);
  const lineLimit = limit ?? DEFAULT_MAX_LINES;
  const lines = contents.split("\n");
  const end = Math.min(start + lineLimit, lines.length);
  const charBudget = named ? MAX_READ_CHARS : MAX_READ_CHARS - PARTIAL_LINE_ROOM;
  const byteBudget =
    maxBytes !== undefined
      ? named
        ? maxBytes
        : Math.max(1, maxBytes - PARTIAL_LINE_ROOM)
      : undefined;
  const selected: string[] = [];
  let chars = 0;
  let bytes = 0;

  for (let index = start; index < end; index++) {
    const rawLine = lines[index] ?? "";
    const line = rawLine.length > MAX_LINE_CHARS ? rawLine.slice(0, MAX_LINE_CHARS) : rawLine;
    const prefix = `${String(index + 1).padStart(6, " ")}\t`;
    const numbered = `${prefix}${line}`;
    const sep = selected.length > 0 ? 1 : 0;
    const nextChars = numbered.length + sep;
    const nextBytes = byteBudget !== undefined ? Buffer.byteLength(numbered, "utf8") + sep : 0;
    const exceedsChars = chars + nextChars > charBudget;
    const exceedsBytes = byteBudget !== undefined && bytes + nextBytes > byteBudget;
    if (exceedsChars || exceedsBytes) {
      if (!named) {
        if (selected.length === 0 && byteBudget !== undefined && exceedsBytes) {
          const lineByteBudget = Math.max(4, byteBudget - Buffer.byteLength(prefix, "utf8"));
          const cutEnd = sliceEndByCharAndByteLimit(line, 0, MAX_LINE_CHARS, lineByteBudget);
          selected.push(`${prefix}${line.slice(0, cutEnd)}`);
        }
        break;
      }
      if (exceedsChars) {
        throw new Error(
          `file content exceeds maximum allowed size (${MAX_READ_CHARS.toLocaleString("en-US")} characters); ` +
          "use offset and limit to read specific sections of the file"
        );
      }
      throw new Error(
        `file content exceeds maximum allowed size (${maxBytes!.toLocaleString("en-US")} bytes); ` +
        "use a smaller offset and limit to read specific sections of the file"
      );
    }
    selected.push(numbered);
    chars += nextChars;
    bytes += nextBytes;
  }

  const shownEnd = start + selected.length;
  if (!named && shownEnd < lines.length) {
    const count = (n: number) => n.toLocaleString("en-US");
    return `[PARTIAL view: lines ${count(start + 1)}–${count(shownEnd)} of ${count(lines.length)}. Read more with offset and limit.]\n${selected.join("\n")}`;
  }
  return selected.join("\n");
}
