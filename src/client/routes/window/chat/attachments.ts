import type { AgentMessageAttachment, ToolImageResultContent } from "@shared/agent-message-types";
import { apiPath } from "@/lib/api-base";

/**
 * Where an image is drawn from. One the server sent comes with its address
 * and no bytes: a thumbnail for the transcript, the original for the viewer,
 * each fetched only when drawn. One composed or just sent has its own bytes,
 * shown as they are.
 */
export function imageSources(image: { mediaType: string; data: string; url?: string }): { thumb: string; original: string } {
  if (image.url) {
    const original = apiPath(image.url);
    return { thumb: `${original}?size=thumb`, original };
  }
  const inline = `data:${image.mediaType};base64,${image.data}`;
  return { thumb: inline, original: inline };
}

/** The composer's own attachments: always their bytes. */
export function imageAttachmentSrc(attachment: AgentMessageAttachment): string {
  return imageSources(attachment).original;
}

/** What a read returned, when that is an image (as an old view_image call's
 *  did). */
export function toolImageOf(value: unknown): ToolImageResultContent | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.type !== "view_image_result" || typeof record.message !== "string") return null;
  const image = record.image;
  if (!image || typeof image !== "object" || Array.isArray(image)) return null;
  const img = image as Record<string, unknown>;
  return img.type === "image" && typeof img.displayPath === "string" && typeof img.mediaType === "string"
    && typeof img.data === "string" && typeof img.sizeBytes === "number"
    ? (value as ToolImageResultContent)
    : null;
}

export const MAX_IMAGE_ATTACHMENTS = 4;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const SUPPORTED_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

export async function readImageAttachment(file: File): Promise<AgentMessageAttachment> {
  if (!SUPPORTED_IMAGE_TYPES.has(file.type)) {
    throw new Error("Supported image types: PNG, JPEG, WebP, GIF.");
  }
  if (file.size > MAX_IMAGE_BYTES) {
    throw new Error(`Image must be ${Math.floor(MAX_IMAGE_BYTES / 1024 / 1024)}MB or smaller.`);
  }
  const dataUrl = await readDataUrl(file);
  const parsed = parseDataUrl(dataUrl);
  if (!parsed || !SUPPORTED_IMAGE_TYPES.has(parsed.mediaType)) {
    throw new Error("Could not read image data.");
  }
  return {
    type: "image",
    id: `img-${Math.random().toString(36).slice(2, 10)}-${Date.now()}`,
    name: file.name,
    mediaType: parsed.mediaType,
    data: parsed.base64,
    sizeBytes: file.size
  };
}

function readDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("Could not read image."));
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.readAsDataURL(file);
  });
}

function parseDataUrl(value: string): { mediaType: string; base64: string } | null {
  const match = /^data:([^;,]+);base64,(.*)$/i.exec(value);
  if (!match) return null;
  return { mediaType: match[1]!.toLowerCase(), base64: match[2] ?? "" };
}
