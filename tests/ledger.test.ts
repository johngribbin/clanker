import { describe, expect, it } from "vitest";
import { CostLedger } from "../src/ledger.js";

describe("CostLedger", () => {
  it("records usage and enforces daily and monthly spend circuit breakers", () => {
    const ledger = new CostLedger(":memory:");
    const now = new Date("2026-12-07T14:00:00Z");

    ledger.recordCall({
      timestampMs: now.getTime(),
      channel: "shared-list",
      sessionId: "s1",
      source: "chat",
      provider: "google",
      model: "gemini-3.5-flash-lite",
      inputTokens: 2000,
      cachedTokens: 0,
      outputTokens: 100,
      costUsd: 0.42,
    });

    const warn = ledger.checkBudget(0.5, 5.0, 0.8, now);
    expect(warn.allowed).toBe(true);
    expect(warn.warning).toContain("Daily spend at 84%");

    ledger.recordCall({
      timestampMs: now.getTime(),
      channel: "personal-dm",
      sessionId: "s2",
      source: "chat",
      provider: "google",
      model: "gemini-3.5-flash-lite",
      inputTokens: 2000,
      cachedTokens: 0,
      outputTokens: 100,
      costUsd: 0.1,
    });

    const blocked = ledger.checkBudget(0.5, 5.0, 0.8, now);
    expect(blocked.allowed).toBe(false);
    expect(blocked.reason).toContain("Daily spend cap reached");

    const summary = ledger.summarize(now.getTime() - 60_000);
    expect(summary.totalCalls).toBe(2);
    expect(summary.totalCostUsd).toBeCloseTo(0.52, 5);
    expect(summary.byChannel).toHaveLength(2);
    ledger.close();
  });
});
