import type { AgentMessage } from "./agent-store.js";
import { readImageBytes } from "./message-image-blobs.js";
import { isToolImageResultContent } from "./wake-message-adapter.js";

/**
 * An image a model is sent is at most this long on its longer side: a
 * provider may refuse a long, narrow screenshot that it takes once fitted to
 * 2000 pixels. The stored image is left as it is: the page shows the original.
 */
export const MODEL_IMAGE_LONG_SIDE = 2000;
/** Past this many pixels an image is not decoded to be made smaller (~200 MB). */
export const MAX_IMAGE_PIXELS = 50_000_000;
/** The most of an image a read keeps: past it the image is scaled down. */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
/** How much fitted image the process keeps; the oldest goes first. */
const KEEP_BYTES = 64 * 1024 * 1024;

export interface ModelImage {
  data: string;
  mediaType: string;
}

interface StoredImage {
  id: string;
  data: string;
  blobId?: string;
  mediaType: string;
}

type Fit = (bytes: Uint8Array, mediaType: string) => Promise<ModelImage | null>;

/** The image at MODEL_IMAGE_LONG_SIDE, in its own kind (JPEG stays JPEG, the
 *  rest PNG, which keeps text sharp); null when it is within that already. */
async function bunFit(bytes: Uint8Array, mediaType: string): Promise<ModelImage | null> {
  const { width, height } = await new Bun.Image(bytes, { maxPixels: MAX_IMAGE_PIXELS }).metadata();
  if (Math.max(width, height) <= MODEL_IMAGE_LONG_SIDE) return null;
  const smaller = new Bun.Image(bytes, { maxPixels: MAX_IMAGE_PIXELS })
    .resize(MODEL_IMAGE_LONG_SIDE, MODEL_IMAGE_LONG_SIDE, { fit: "inside", withoutEnlargement: true });
  const jpeg = mediaType === "image/jpeg";
  const out = await (jpeg ? smaller.jpeg({ quality: 85 }) : smaller.png()).bytes();
  return { data: Buffer.from(out).toString("base64"), mediaType: jpeg ? "image/jpeg" : "image/png" };
}

/**
 * An image too big to keep, made smaller once, when it is read: fitted to
 * MODEL_IMAGE_LONG_SIDE in its own kind (JPEG stays JPEG, the rest PNG);
 * one within that side already, or still over `maxBytes`, as JPEG.
 * "too-many-pixels": past `maxPixels` it is not decoded; "still-too-big":
 * not even that fits.
 */
export async function scaleDownImage(
  bytes: Uint8Array,
  mediaType: string,
  limits: { maxBytes?: number; maxPixels?: number } = {}
): Promise<ModelImage | "too-many-pixels" | "still-too-big"> {
  const maxBytes = limits.maxBytes ?? MAX_IMAGE_BYTES;
  const maxPixels = limits.maxPixels ?? MAX_IMAGE_PIXELS;
  const open = () => new Bun.Image(bytes, { maxPixels });
  let size: { width: number; height: number };
  try {
    size = await open().metadata();
  } catch (err) {
    if ((err as { code?: unknown }).code === "ERR_IMAGE_TOO_MANY_PIXELS") return "too-many-pixels";
    throw err;
  }
  const within = Math.max(size.width, size.height) <= MODEL_IMAGE_LONG_SIDE;
  const image = () => within
    ? open()
    : open().resize(MODEL_IMAGE_LONG_SIDE, MODEL_IMAGE_LONG_SIDE, { fit: "inside", withoutEnlargement: true });
  const jpeg = mediaType === "image/jpeg";
  if (!within) {
    const fitted = await (jpeg ? image().jpeg({ quality: 85 }) : image().png()).bytes();
    if (fitted.length <= maxBytes) return { data: Buffer.from(fitted).toString("base64"), mediaType: jpeg ? "image/jpeg" : "image/png" };
  }
  const out = await image().jpeg({ quality: 85 }).bytes();
  return out.length <= maxBytes ? { data: Buffer.from(out).toString("base64"), mediaType: "image/jpeg" } : "still-too-big";
}

/** An image as a model is sent it: fitted to MODEL_IMAGE_LONG_SIDE, or null
 *  when it is within that already or cannot be read here (it goes as it is). */
export async function fitImageForModel(image: { data: string; mediaType: string }): Promise<ModelImage | null> {
  try {
    return await bunFit(new Uint8Array(Buffer.from(image.data, "base64")), image.mediaType);
  } catch {
    return null;
  }
}

interface Placed {
  messageId: string;
  threadId: string;
  image: StoredImage;
}

function imagesIn(messages: AgentMessage[]): Placed[] {
  return messages.flatMap((message): Placed[] => {
    const content = message.content;
    if (content.type === "text") {
      return (content.attachments ?? [])
        .filter((attachment) => attachment.type === "image")
        .map((image) => ({ messageId: message.id, threadId: message.threadId, image }));
    }
    if (content.type === "tool_result" && isToolImageResultContent(content.result)) {
      return [{ messageId: message.id, threadId: message.threadId, image: content.result.image }];
    }
    return [];
  });
}

/** An image, told by the message it is in: a screenshot viewed again under one
 *  path keeps its image id, but is another message. A message is not rewritten
 *  but by retention, which changes its length; externalized images key on blobId. */
const keyOf = (messageId: string, image: StoredImage) =>
  `${messageId}\0${image.id}\0${image.blobId ?? image.data.length}`;

/** The copies made for one prompt, kept for it whatever the cache lets go. */
export interface FittedImages {
  /** What to send in this image's place; null: send it as it is. */
  forModel(image: StoredImage, messageId: string): ModelImage | null;
}

/**
 * The images a model is sent, made small enough first. `prepare` fits a
 * prompt's images before it is built (one at a time, whatever thread asks: a
 * decode holds the whole image) and gives the copies for that prompt; a
 * bounded cache keeps them for the next prompts. A fitted image stays the same
 * bytes, so the provider's prompt cache keeps it.
 */
export class ModelImageFitter {
  private readonly cache = new Map<string, ModelImage | null>();
  private keptBytes = 0;
  private turn: Promise<void> = Promise.resolve();
  private readonly fit: Fit;
  private readonly keepBytes: number;

  constructor(options: { fit?: Fit; keepBytes?: number } = {}) {
    this.fit = options.fit ?? bunFit;
    this.keepBytes = options.keepBytes ?? KEEP_BYTES;
  }

  async prepare(messages: AgentMessage[], opts?: { dataDir?: string | null }): Promise<FittedImages> {
    const pinned = new Map<string, ModelImage>();
    for (const { messageId, threadId, image } of imagesIn(messages)) {
      const key = keyOf(messageId, image);
      let fitted = this.cache.get(key);
      if (fitted === undefined) {
        const run = this.turn.then(() => this.fitOne(key, threadId, image, opts?.dataDir));
        this.turn = run.then(() => {}, () => {});
        fitted = await run;
      }
      if (fitted) pinned.set(key, fitted);
    }
    return { forModel: (image, messageId) => pinned.get(keyOf(messageId, image)) ?? null };
  }

  private async fitOne(key: string, threadId: string, image: StoredImage, dataDir?: string | null): Promise<ModelImage | null> {
    if (this.cache.has(key)) return this.cache.get(key) ?? null;
    let fitted: ModelImage | null = null;
    try {
      const bytes = readImageBytes(threadId, image, dataDir);
      if (bytes) fitted = await this.fit(bytes, image.mediaType);
    } catch {
      // Not readable here, or too many pixels: it goes as it is.
    }
    this.cache.set(key, fitted);
    if (fitted) {
      this.keptBytes += fitted.data.length;
      for (const [oldest, kept] of this.cache) {
        if (this.keptBytes <= this.keepBytes || oldest === key) break;
        this.cache.delete(oldest);
        this.keptBytes -= kept?.data.length ?? 0;
      }
    }
    return fitted;
  }
}

/** The process's one fitter: every thread's steps and compactions share it. */
export const modelImages = new ModelImageFitter();
