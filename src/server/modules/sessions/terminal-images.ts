import crypto from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { TERMINAL_IMAGE_MAX_BYTES } from "../../../shared/api/sessions.js";

const execFileAsync = promisify(execFile);

/** How long uploaded temporary terminal images stay on disk before retention sweeps them. */
export const TERMINAL_IMAGE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_TRANSCODE_PIXELS = 50_000_000;
const SIPS_TIMEOUT_MS = 15_000;

export class TerminalImageError extends Error {
  readonly status: 400 | 413;
  constructor(status: 400 | 413, message: string) {
    super(message);
    this.name = "TerminalImageError";
    this.status = status;
  }
}

export interface DetectedImageFormat {
  mediaType: string;
  ext: string;
  /** True when both codex and agy accept the raw bytes without transcoding. */
  passthrough: boolean;
}

const ISO_IMAGE_BRANDS = new Set([
  "heic", "heix", "hevc", "hevx", "mif1", "msf1", "avif", "avis"
]);

/** Identifies supported image formats strictly from magic bytes (never trusts client headers). */
export function detectImageFormat(bytes: Uint8Array): DetectedImageFormat | null {
  if (bytes.byteLength < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  ) {
    return { mediaType: "image/png", ext: "png", passthrough: true };
  }
  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { mediaType: "image/jpeg", ext: "jpg", passthrough: true };
  }
  // GIF87a / GIF89a
  if (
    bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61
  ) {
    return { mediaType: "image/gif", ext: "gif", passthrough: true };
  }
  // WebP: RIFF....WEBP
  if (
    bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    return { mediaType: "image/webp", ext: "webp", passthrough: true };
  }
  // BMP: BM
  if (bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return { mediaType: "image/bmp", ext: "bmp", passthrough: false };
  }
  // TIFF: II*\0 or MM\0*
  if (
    (bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a && bytes[3] === 0x00) ||
    (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0x00 && bytes[3] === 0x2a)
  ) {
    return { mediaType: "image/tiff", ext: "tiff", passthrough: false };
  }
  // ISO BMFF (HEIC / HEIF / AVIF): ....ftyp<brand>
  if (bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
    const brand = String.fromCharCode(bytes[8]!, bytes[9]!, bytes[10]!, bytes[11]!);
    if (ISO_IMAGE_BRANDS.has(brand)) {
      return { mediaType: brand.startsWith("avi") ? "image/avif" : "image/heic", ext: "heic", passthrough: false };
    }
  }
  return null;
}

export function terminalImagesDir(dataDir: string): string {
  return path.resolve(dataDir, "tmp", "terminal-images");
}

function isPng(bytes: Uint8Array): boolean {
  return detectImageFormat(bytes)?.mediaType === "image/png";
}

async function transcodeToPng(bytes: Uint8Array, workDir: string, ext: string): Promise<Uint8Array> {
  try {
    const out = await new Bun.Image(bytes, { maxPixels: MAX_TRANSCODE_PIXELS }).png().bytes();
    if (isPng(out)) return out;
  } catch (err) {
    if ((err as { code?: unknown }).code === "ERR_IMAGE_TOO_MANY_PIXELS") {
      throw new TerminalImageError(400, "Image dimensions are too large.");
    }
    // Fall through to macOS sips for formats Bun.Image does not decode (e.g. HEIC/HEIF).
  }

  if (process.platform === "darwin") {
    const token = crypto.randomBytes(6).toString("hex");
    const inPath = path.join(workDir, `.transcode-in-${token}.${ext}`);
    const outPath = path.join(workDir, `.transcode-out-${token}.png`);
    try {
      fs.writeFileSync(inPath, bytes, { mode: 0o600 });
      await execFileAsync("/usr/bin/sips", ["-s", "format", "png", inPath, "--out", outPath], {
        timeout: SIPS_TIMEOUT_MS
      });
      const converted = new Uint8Array(fs.readFileSync(outPath));
      if (isPng(converted)) return converted;
    } catch {
      // Fall through to unified error below.
    } finally {
      try { fs.unlinkSync(inPath); } catch { /* ignore */ }
      try { fs.unlinkSync(outPath); } catch { /* ignore */ }
    }
  }

  throw new TerminalImageError(400, "Unsupported or invalid image file.");
}

function formatTimestamp(now: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}` +
    `-${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`
  );
}

/** Validates, transcodes if needed (e.g. HEIC → PNG for Codex compatibility),
 *  and writes an uploaded terminal image atomically under `<dataDir>/tmp/terminal-images/`. */
export async function saveTerminalImage(input: {
  bytes: Uint8Array;
  dataDir: string;
  now?: Date;
  maxBytes?: number;
  transcode?: (bytes: Uint8Array, workDir: string, ext: string) => Promise<Uint8Array>;
}): Promise<{ path: string; mediaType: string; sizeBytes: number }> {
  const maxBytes = input.maxBytes ?? TERMINAL_IMAGE_MAX_BYTES;
  if (input.bytes.byteLength === 0) {
    throw new TerminalImageError(400, "Image is empty.");
  }
  if (input.bytes.byteLength > maxBytes) {
    throw new TerminalImageError(413, `Image exceeds ${Math.round(maxBytes / (1024 * 1024))} MB limit.`);
  }

  const detected = detectImageFormat(input.bytes);
  if (!detected) {
    throw new TerminalImageError(400, "Unsupported image format.");
  }

  const dir = terminalImagesDir(input.dataDir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  let outBytes = input.bytes;
  let outMediaType = detected.mediaType;
  let outExt = detected.ext;
  if (!detected.passthrough) {
    const transcoder = input.transcode ?? transcodeToPng;
    outBytes = await transcoder(input.bytes, dir, detected.ext);
    if (outBytes.byteLength > maxBytes) {
      throw new TerminalImageError(413, `Converted image exceeds ${Math.round(maxBytes / (1024 * 1024))} MB limit.`);
    }
    outMediaType = "image/png";
    outExt = "png";
  }

  const stamp = formatTimestamp(input.now ?? new Date());
  const suffix = crypto.randomBytes(4).toString("hex");
  const finalPath = path.join(dir, `${stamp}-${suffix}.${outExt}`);
  const tmpPath = `${finalPath}.tmp`;
  try {
    fs.writeFileSync(tmpPath, outBytes, { mode: 0o600 });
    fs.renameSync(tmpPath, finalPath);
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
    throw err;
  }

  return { path: finalPath, mediaType: outMediaType, sizeBytes: outBytes.byteLength };
}

/** Deletes temporary terminal images older than `maxAgeMs` (default 24h). */
export function sweepTerminalImages(input: {
  dir: string;
  now?: Date;
  maxAgeMs?: number;
}): { deleted: number } {
  const cutoffMs = (input.now ?? new Date()).getTime() - (input.maxAgeMs ?? TERMINAL_IMAGE_TTL_MS);
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(input.dir, { withFileTypes: true });
  } catch {
    return { deleted: 0 };
  }
  let deleted = 0;
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const full = path.join(input.dir, entry.name);
    try {
      const stat = fs.statSync(full);
      if (stat.mtimeMs < cutoffMs) {
        fs.unlinkSync(full);
        deleted += 1;
      }
    } catch {
      // Ignore vanished or raced entries.
    }
  }
  return { deleted };
}
