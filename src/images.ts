import type { ImageContent } from "@earendil-works/pi-ai";
import type { InboundAttachment } from "./transports/types.js";

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const DEFAULT_MAX_IMAGES_PER_MESSAGE = 4;

const MIME_ALIASES: Record<string, string> = {
  "image/jpg": "image/jpeg",
};

export const SUPPORTED_IMAGE_MIME_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
  "image/heic",
  "image/heif",
]);

export function normalizeImageMimeType(contentType: string): string {
  const base = contentType.toLowerCase().split(";")[0].trim();
  return MIME_ALIASES[base] ?? base;
}

export function isImageAttachment(att: InboundAttachment): boolean {
  return SUPPORTED_IMAGE_MIME_TYPES.has(normalizeImageMimeType(att.contentType));
}

export function prepareImageContent(
  bytes: Buffer,
  attachment: InboundAttachment,
  maxBytes = MAX_IMAGE_BYTES,
): ImageContent {
  const mimeType = normalizeImageMimeType(attachment.contentType);
  if (!SUPPORTED_IMAGE_MIME_TYPES.has(mimeType)) {
    throw new Error(`Unsupported image type: ${attachment.contentType}`);
  }
  if (bytes.byteLength === 0) {
    throw new Error("Image attachment is empty.");
  }
  if (bytes.byteLength > maxBytes) {
    throw new Error(
      `Image attachment exceeds ${Math.round(maxBytes / 1024 / 1024)} MB limit.`,
    );
  }
  return {
    type: "image",
    mimeType,
    data: bytes.toString("base64"),
  };
}
