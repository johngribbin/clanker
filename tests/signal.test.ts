import { describe, expect, it } from "vitest";
import {
  formatForSignal,
  parseSignalEnvelope,
  splitSignalMessage,
} from "../src/transports/signal.js";

describe("SignalTransport helpers", () => {
  it("parses group dataMessage envelopes and extracts mentions", () => {
    const msg = parseSignalEnvelope(
      {
        envelope: {
          sourceNumber: "+15551111111",
          sourceUuid: "uuid-alice",
          sourceName: "Alice",
          timestamp: 1700000000000,
          dataMessage: {
            message: "Buy stamps",
            groupInfo: { groupId: "GRP123", groupName: "Shared List" },
            mentions: [{ number: "+15552222222", start: 0, length: 1 }],
          },
        },
      },
      "+15550000000",
      () => false,
    );

    expect(msg).not.toBeNull();
    expect(msg?.chatId).toBe("group:GRP123");
    expect(msg?.chatType).toBe("group");
    expect(msg?.mentions).toHaveLength(1);
    expect(msg?.senderName).toBe("Alice");
  });

  it("suppresses outbound echo sync messages and empty envelopes", () => {
    const echo = parseSignalEnvelope(
      {
        envelope: {
          sourceNumber: "+15550000000",
          syncMessage: {
            sentMessage: {
              destinationNumber: "+15550000000",
              timestamp: 12345,
              message: "Bot reply echo",
            },
          },
        },
      },
      "+15550000000",
      (ts) => ts === 12345,
    );
    expect(echo).toBeNull();

    const empty = parseSignalEnvelope(
      {
        envelope: {
          sourceNumber: "+15551111111",
          dataMessage: { message: "   " },
        },
      },
      "+15550000000",
      () => false,
    );
    expect(empty).toBeNull();
  });

  it("formats markdown headings/bullets cleanly and splits long texts", () => {
    expect(formatForSignal("## Tasks\n- Milk\n- Eggs")).toBe("**Tasks**\n• Milk\n• Eggs");
    const chunks = splitSignalMessage("line\n".repeat(1000), 500);
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(500);
  });

  it("parses voice note and image envelopes with empty text and drops unsupported attachment-only envelopes", () => {
    const voiceMsg = parseSignalEnvelope(
      {
        envelope: {
          sourceNumber: "+15551111111",
          sourceUuid: "uuid-alice",
          sourceName: "Alice",
          timestamp: 1700000001000,
          dataMessage: {
            message: null,
            attachments: [
              {
                id: "987654321",
                contentType: "audio/aac",
                size: 12345,
                voiceNote: true,
              },
            ],
          },
        },
      },
      "+15550000000",
      () => false,
    );

    expect(voiceMsg).not.toBeNull();
    expect(voiceMsg?.text).toBe("");
    expect(voiceMsg?.attachments).toEqual([
      {
        id: "987654321",
        contentType: "audio/aac",
        filename: undefined,
        size: 12345,
        voiceNote: true,
      },
    ]);

    const imageOnly = parseSignalEnvelope(
      {
        envelope: {
          sourceNumber: "+15551111111",
          dataMessage: {
            message: null,
            attachments: [{ id: "111", contentType: "image/jpeg", size: 5000 }],
          },
        },
      },
      "+15550000000",
      () => false,
    );
    expect(imageOnly).not.toBeNull();
    expect(imageOnly?.text).toBe("");
    expect(imageOnly?.attachments).toHaveLength(1);
    expect(imageOnly?.attachments?.[0].contentType).toBe("image/jpeg");

    const unsupportedOnly = parseSignalEnvelope(
      {
        envelope: {
          sourceNumber: "+15551111111",
          dataMessage: {
            message: null,
            attachments: [{ id: "222", contentType: "application/octet-stream", size: 5000 }],
          },
        },
      },
      "+15550000000",
      () => false,
    );
    expect(unsupportedOnly).toBeNull();
  });
});
