import { describe, expect, it } from "vitest";
import {
  enforceContextBudget,
  estimateMessagesTokens,
  pruneOldImages,
  pruneOldToolOutputs,
  shouldResetForIdle,
  type SimpleMessage,
} from "../src/context-guard.js";

describe("context-guard", () => {
  it("triggers idle reset only after configured idle minutes", () => {
    const now = 1_700_000_000_000;
    expect(shouldResetForIdle(null, 60, now)).toBe(false);
    expect(shouldResetForIdle(now - 59 * 60_000, 60, now)).toBe(false);
    expect(shouldResetForIdle(now - 60 * 60_000, 60, now)).toBe(true);
  });

  it("prunes stale large tool outputs while keeping recent ones verbatim", () => {
    const bigDump = "x".repeat(12_000);
    const recentDump = "y".repeat(12_000);
    const msgs: SimpleMessage[] = [
      { role: "user", content: "show list" },
      { role: "toolResult", toolName: "read", content: [{ type: "text", text: bigDump }] },
      { role: "assistant", content: "here it is" },
      { role: "user", content: "show list again" },
      { role: "toolResult", toolName: "read", content: [{ type: "text", text: recentDump }] },
    ];

    const res = pruneOldToolOutputs(msgs, 1500, 1);
    expect(res.prunedCount).toBe(1);
    expect(res.reclaimedChars).toBe(12_000);
    const firstTool = res.messages[1].content as Array<{ text: string }>;
    const lastTool = res.messages[4].content as Array<{ text: string }>;
    expect(firstTool[0].text).toContain("pruned older tool output");
    expect(lastTool[0].text).toBe(recentDump);
  });

  it("enforces maxMessages and maxContextTokens on user turn boundaries", () => {
    const msgs: SimpleMessage[] = [];
    for (let i = 0; i < 10; i++) {
      msgs.push({ role: "user", content: `turn ${i} ` + "a".repeat(800) });
      msgs.push({ role: "assistant", content: `reply ${i} ` + "b".repeat(800) });
    }

    const res = enforceContextBudget(
      msgs,
      {
        idleResetMinutes: 60,
        maxContextTokens: 2000,
        maxMessages: 6,
        pruneToolOutputChars: 1000,
        keepRecentToolResults: 1,
      },
      400,
    );

    expect(res.messages.length).toBeLessThanOrEqual(6);
    expect(res.messages[0].role).toBe("user");
    expect(res.trimmedMessages).toBeGreaterThan(0);
  });

  it("estimates image blocks realistically and prunes images from earlier user turns", () => {
    const hugeBase64 = "A".repeat(1_200_000);
    const msgs: SimpleMessage[] = [
      {
        role: "user",
        content: [
          { type: "text", text: "remind me about this bill" },
          { type: "image", mimeType: "image/png", data: hugeBase64 },
        ],
      },
      { role: "assistant", content: "Set reminder for Electric Co ($142.50)." },
      {
        role: "user",
        content: [
          { type: "text", text: "and this one too" },
          { type: "image", mimeType: "image/jpeg", data: hugeBase64 },
        ],
      },
    ];

    // Token estimate must NOT count 1.2M base64 chars as 300K tokens
    expect(estimateMessagesTokens([msgs[0]])).toBeLessThan(2000);

    const pruned = pruneOldImages(msgs);
    expect(pruned.prunedCount).toBe(1);
    const oldParts = pruned.messages[0].content as Array<{ type: string; text?: string }>;
    const latestParts = pruned.messages[2].content as Array<{ type: string; data?: string }>;
    expect(oldParts[1].type).toBe("text");
    expect(oldParts[1].text).toContain("omitted to save tokens");
    expect(latestParts[1].type).toBe("image");
    expect(latestParts[1].data).toBe(hugeBase64);

    const guarded = enforceContextBudget(
      msgs,
      {
        idleResetMinutes: 60,
        maxContextTokens: 24_000,
        maxMessages: 24,
        pruneToolOutputChars: 1500,
        keepRecentToolResults: 2,
      },
      1000,
    );
    expect(guarded.prunedImages).toBe(1);
    expect(guarded.trimmedMessages).toBe(0);
  });
});
