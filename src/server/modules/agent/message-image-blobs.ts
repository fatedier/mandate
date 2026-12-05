import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Database } from "bun:sqlite";
import type { AgentMessageContent } from "../../../shared/agent-message-types.js";
import { threadImagesDir } from "../../platform/fs/resources.js";
import { logError } from "../../platform/logger.js";
import { isToolImageResultContent } from "./wake-message-adapter.js";

const IMAGE_BLOB_ID_RE = /^[0-9a-f]{64}$/;
const CANONICAL_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

/** Data directory that owns `db`, or null for in-memory SQLite databases. */
export function dbDataDir(db: Database): string | null {
  const filename = db.filename;
  if (!filename || filename === ":memory:" || filename.startsWith("file::memory:")) return null;
  return path.dirname(filename);
}

/** Strict, traversal-safe path for a thread's content-addressed image blob. */
export function imageBlobPath(threadId: string, blobId: string, dataDir?: string): string | null {
  if (!IMAGE_BLOB_ID_RE.test(blobId)) return null;
  return path.join(threadImagesDir(threadId, dataDir), `${blobId}.bin`);
}

function decodeCanonicalBase64(data: string): Buffer | null {
  if (data.length < 4 || data.length % 4 !== 0 || !CANONICAL_BASE64_RE.test(data)) return null;
  const bytes = Buffer.from(data, "base64");
  if (bytes.length === 0) return null;
  return bytes;
}

/** Writes raw image bytes atomically under `<dataDir>/resources/threads/<threadId>/images/<sha256>.bin`. */
export function writeImageBlob(threadId: string, bytes: Uint8Array, dataDir?: string): string {
  const blobId = createHash("sha256").update(bytes).digest("hex");
  const dir = threadImagesDir(threadId, dataDir);
  const dest = path.join(dir, `${blobId}.bin`);
  if (fs.existsSync(dest)) return blobId;
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `${blobId}.${process.pid}.${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(tmp, bytes);
    fs.renameSync(tmp, dest);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore cleanup error */ }
    if (!fs.existsSync(dest)) throw err;
  }
  return blobId;
}

export interface ExternalizedImageBlob {
  blobId: string;
  bytes: Uint8Array;
}

/** Externalizes inline base64 image payloads to per-thread content-addressed
 *  files when backed by an on-disk data directory, returning both the updated
 *  content and the written blobs so callers can re-verify inside a DB lock. */
export function externalizeMessageImagesWithBlobs(
  threadId: string,
  content: AgentMessageContent,
  dataDir: string | null
): { content: AgentMessageContent; blobs: ExternalizedImageBlob[] } {
  if (!dataDir) return { content, blobs: [] };

  const blobs: ExternalizedImageBlob[] = [];
  if (content.type === "text" && content.attachments?.length) {
    let changed = false;
    const attachments = content.attachments.map((attachment) => {
      if (attachment.type !== "image" || !attachment.data) return attachment;
      const bytes = decodeCanonicalBase64(attachment.data);
      if (!bytes) return attachment;
      const blobId = writeImageBlob(threadId, bytes, dataDir);
      blobs.push({ blobId, bytes });
      changed = true;
      return { ...attachment, data: "", blobId };
    });
    return { content: changed ? { ...content, attachments } : content, blobs };
  }

  if (content.type === "tool_result" && isToolImageResultContent(content.result) && content.result.image.data) {
    const bytes = decodeCanonicalBase64(content.result.image.data);
    if (!bytes) return { content, blobs: [] };
    const blobId = writeImageBlob(threadId, bytes, dataDir);
    blobs.push({ blobId, bytes });
    return {
      content: {
        ...content,
        result: {
          ...content.result,
          image: { ...content.result.image, data: "", blobId }
        }
      },
      blobs
    };
  }

  return { content, blobs };
}

/** Externalizes inline base64 image payloads to per-thread content-addressed
 *  files when backed by an on-disk data directory. Returns a new content object
 *  with `data: ""` and `blobId` set; leaves in-memory DBs and non-canonical
 *  test payloads untouched. */
export function externalizeMessageImages(
  threadId: string,
  content: AgentMessageContent,
  dataDir: string | null
): AgentMessageContent {
  return externalizeMessageImagesWithBlobs(threadId, content, dataDir).content;
}

/** Ensures previously externalized blobs still exist on disk before a DB row
 *  referencing them commits (closes the race with concurrent deletion pruning). */
export function ensureImageBlobsPresent(
  threadId: string,
  blobs: readonly ExternalizedImageBlob[],
  dataDir: string | null
): void {
  if (!dataDir || blobs.length === 0) return;
  for (const blob of blobs) {
    const filePath = imageBlobPath(threadId, blob.blobId, dataDir);
    if (filePath && !fs.existsSync(filePath)) {
      writeImageBlob(threadId, blob.bytes, dataDir);
    }
  }
}

/** Copies a thread's content-addressed image blob into another thread's images
 *  directory if present in source and absent in destination. */
export function copyImageBlob(
  fromThreadId: string,
  toThreadId: string,
  blobId: string,
  dataDir: string | null
): boolean {
  if (!dataDir || fromThreadId === toThreadId) return false;
  const src = imageBlobPath(fromThreadId, blobId, dataDir);
  const dest = imageBlobPath(toThreadId, blobId, dataDir);
  if (!src || !dest) return false;
  if (fs.existsSync(dest)) return true;
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(src);
  } catch {
    return false;
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = path.join(path.dirname(dest), `${blobId}.${process.pid}.${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(tmp, bytes);
    fs.renameSync(tmp, dest);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore cleanup error */ }
    if (!fs.existsSync(dest)) throw err;
  }
  return true;
}

/** Reads raw image bytes from inline `data` or its externalized `blobId` file. */
export function readImageBytes(
  threadId: string,
  image: { data: string; blobId?: string },
  dataDir?: string | null
): Uint8Array<ArrayBuffer> | null {
  if (image.data) {
    return Uint8Array.from(Buffer.from(image.data, "base64"));
  }
  if (!image.blobId) return null;
  const filePath = imageBlobPath(threadId, image.blobId, dataDir ?? undefined);
  if (!filePath) return null;
  try {
    return Uint8Array.from(fs.readFileSync(filePath));
  } catch {
    return null;
  }
}

/** Resolves image base64 from inline `data` or its externalized `blobId` file. */
export function readImageBase64(
  threadId: string,
  image: { data: string; blobId?: string },
  dataDir?: string | null
): string | null {
  if (image.data) return image.data;
  const bytes = readImageBytes(threadId, image, dataDir);
  return bytes ? Buffer.from(bytes).toString("base64") : null;
}

/** Returns any valid content-addressed image blob IDs referenced by `content`. */
export function imageBlobIdsInContent(content: AgentMessageContent): string[] {
  const ids: string[] = [];
  if (content.type === "text" && content.attachments?.length) {
    for (const attachment of content.attachments) {
      if (attachment.type === "image" && attachment.blobId && IMAGE_BLOB_ID_RE.test(attachment.blobId)) {
        ids.push(attachment.blobId);
      }
    }
  } else if (content.type === "tool_result" && isToolImageResultContent(content.result)) {
    const blobId = content.result.image.blobId;
    if (blobId && IMAGE_BLOB_ID_RE.test(blobId)) ids.push(blobId);
  }
  return ids;
}

/** Best-effort cleanup of per-thread image blobs no longer referenced by any
 *  remaining message in that thread (used after single-message deletion). */
export function pruneUnreferencedImageBlobs(
  db: Database,
  threadId: string,
  candidateBlobIds: readonly string[],
  dataDir: string | null
): void {
  if (!dataDir || candidateBlobIds.length === 0) return;
  const stillReferenced = db.prepare(
    "select 1 from agent_messages where thread_id = ? and instr(content, ?) > 0 limit 1"
  );
  for (const blobId of new Set(candidateBlobIds)) {
    const filePath = imageBlobPath(threadId, blobId, dataDir);
    if (!filePath) continue;
    if (stillReferenced.get(threadId, blobId)) continue;
    try {
      fs.rmSync(filePath, { force: true });
    } catch (err) {
      logError("message-images", err, `could not remove unreferenced image blob ${filePath}`);
    }
  }
}
