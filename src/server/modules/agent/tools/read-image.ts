import * as fs from "node:fs";
import * as path from "node:path";
import type { ToolImageResultContent } from "../../../../shared/agent-message-types.js";
import { MAX_IMAGE_BYTES, scaleDownImage } from "../model-images.js";
import type { ToolContext } from "../tool-registry.js";
import { uniqueRoots, type AgentScope } from "../tool-scope.js";

const SNIFF_BYTES = 16;

/** What lets `read` return an image, and whether the reading thread's
 *  model takes one: asked only when the file is an image. */
export interface ReadImageOptions {
  supportsImages?: (ctx: { threadId: string; scope: AgentScope }) => boolean;
  supportsToolResultImages?: (ctx: { threadId: string; scope: AgentScope }) => boolean;
  /** Tests only: smaller limits than 5MB and 50 million pixels. */
  limits?: { maxBytes?: number; maxPixels?: number };
}

/**
 * The image at `absPath`, as a read returns it, or null when it is not an
 * image (missing, a directory, empty, or other bytes): the text read decides
 * those. Over the byte limit the copy kept is scaled down first.
 */
export async function readImageTarget(absPath: string, ctx: ToolContext, opts: ReadImageOptions): Promise<ToolImageResultContent | null> {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(absPath);
  } catch {
    return null;
  }
  if (!stat.isFile()) return null;
  const mediaType = detectImageMediaType(readHead(absPath, SNIFF_BYTES));
  if (!mediaType) return null;

  const asked = { threadId: ctx.threadId, scope: ctx.scope };
  if (opts.supportsImages && !opts.supportsImages(asked)) throw new Error("current agent model does not support image input");
  if (opts.supportsToolResultImages && !opts.supportsToolResultImages(asked)) {
    throw new Error("current agent model path does not support image file viewing");
  }

  const bytes = fs.readFileSync(absPath);
  let kept = { data: bytes.toString("base64"), mediaType, sizeBytes: bytes.length };
  if (bytes.length > (opts.limits?.maxBytes ?? MAX_IMAGE_BYTES)) {
    const smaller = await scaleDownImage(new Uint8Array(bytes), mediaType, opts.limits);
    if (smaller === "too-many-pixels") throw new Error("image is too large to read: over 50 million pixels");
    if (smaller === "still-too-big") throw new Error("image is still over 5MB after scaling down");
    kept = { ...smaller, sizeBytes: Buffer.from(smaller.data, "base64").length };
  }

  const displayPath = safeDisplayPath(absPath, ctx.scope);
  return {
    type: "view_image_result",
    message: `Viewed image: ${displayPath}`,
    image: {
      type: "image",
      id: `img-${ctx.threadId}-${ctx.wakeId}-${hashPath(absPath)}`,
      name: path.basename(absPath),
      displayPath,
      ...kept
    }
  };
}

export function detectImageMediaType(header: Buffer): string | null {
  if (
    header.length >= 8 &&
    header[0] === 0x89 &&
    header.subarray(1, 4).toString("ascii") === "PNG" &&
    header[4] === 0x0d &&
    header[5] === 0x0a &&
    header[6] === 0x1a &&
    header[7] === 0x0a
  ) {
    return "image/png";
  }
  if (header.length >= 3 && header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) {
    return "image/jpeg";
  }
  const gif = header.subarray(0, 6).toString("ascii");
  if (gif === "GIF87a" || gif === "GIF89a") return "image/gif";
  if (
    header.length >= 12 &&
    header.subarray(0, 4).toString("ascii") === "RIFF" &&
    header.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  return null;
}

function readHead(filePath: string, bytes: number): Buffer {
  const fd = fs.openSync(filePath, "r");
  try {
    const buffer = Buffer.alloc(bytes);
    const read = fs.readSync(fd, buffer, 0, bytes, 0);
    return buffer.subarray(0, read);
  } finally {
    fs.closeSync(fd);
  }
}

/** The path relative to the scope's own directories, or its name. */
function safeDisplayPath(filePath: string, scope: AgentScope): string {
  const abs = path.resolve(filePath);
  for (const root of displayRoots(scope)) {
    const rel = path.relative(root, abs);
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) return rel;
    if (rel === "") return ".";
  }
  return path.basename(abs);
}

function displayRoots(scope: AgentScope): string[] {
  if (scope.kind === "worker") {
    return uniqueRoots([scope.worker.workingDir || "", scope.project.workingDir].filter(Boolean));
  }
  return uniqueRoots([scope.managerDir, ...scope.projectWorkingDirs]);
}

function hashPath(value: string): string {
  let hash = 5381;
  for (let i = 0; i < value.length; i++) {
    hash = ((hash << 5) + hash) ^ value.charCodeAt(i);
  }
  return (hash >>> 0).toString(36);
}
