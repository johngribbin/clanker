import { describe, expect, it } from "vitest";
import {
  isImageAttachment,
  normalizeImageMimeType,
  prepareImageContent,
} from "../src/images.js";

describe("images helper", () => {
  it("normalizes image MIME types and detects supported image attachments", () => {
    expect(normalizeImageMimeType("image/jpg; charset=binary")).toBe("image/jpeg");
    expect(normalizeImageMimeType("IMAGE/PNG")).toBe("image/png");

    expect(isImageAttachment({ id: "1", contentType: "image/jpeg" })).toBe(true);
    expect(isImageAttachment({ id: "2", contentType: "image/png" })).toBe(true);
    expect(isImageAttachment({ id: "3", contentType: "image/webp" })).toBe(true);
    expect(isImageAttachment({ id: "4", contentType: "image/heic" })).toBe(true);
    expect(isImageAttachment({ id: "5", contentType: "audio/aac" })).toBe(false);
    expect(isImageAttachment({ id: "6", contentType: "application/pdf" })).toBe(false);
  });

  it("prepares base64 ImageContent and enforces size / non-empty / MIME checks", () => {
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const img = prepareImageContent(pngBytes, { id: "1", contentType: "image/png" });
    expect(img).toEqual({
      type: "image",
      mimeType: "image/png",
      data: pngBytes.toString("base64"),
    });

    expect(() =>
      prepareImageContent(Buffer.alloc(0), { id: "2", contentType: "image/png" }),
    ).toThrow(/empty/i);

    expect(() =>
      prepareImageContent(Buffer.alloc(2048), { id: "3", contentType: "image/jpeg" }, 1024),
    ).toThrow(/exceeds/i);

    expect(() =>
      prepareImageContent(pngBytes, { id: "4", contentType: "application/pdf" }),
    ).toThrow(/unsupported/i);
  });
});
