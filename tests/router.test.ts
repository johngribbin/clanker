import { describe, expect, it } from "vitest";
import type { ClankerConfig } from "../src/config.js";
import { CostLedger } from "../src/ledger.js";
import { ChannelRouter, type AgentExecutor } from "../src/router.js";
import { JobScheduler } from "../src/scheduler.js";
import type { InboundMessage, Transport } from "../src/transports/types.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function makeFixture() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "clanker-router-"));
  const promptFile = path.join(tmpDir, "prompt.md");
  fs.writeFileSync(promptFile, "You are a list bot.");

  const config: ClankerConfig = {
    timezone: "America/New_York",
    dataDir: tmpDir,
    budget: { dailyUsd: 1.0, monthlyUsd: 5.0, warnAtFraction: 0.8 },
    defaults: {
      provider: "google",
      model: "gemini-3.5-flash-lite",
      fallbackModels: ["gemini-3.1-flash-lite"],
      thinkingLevel: "off",
      idleResetMinutes: 360,
      maxContextTokens: 24000,
      maxMessages: 24,
      pruneToolOutputChars: 1500,
      keepRecentToolResults: 2,
    },
    signal: {
      httpUrl: "http://127.0.0.1:8081",
      account: "+15550000000",
      healthCheckIntervalSeconds: 60,
      sseStaleThresholdSeconds: 180,
    },
    channels: [
      {
        name: "shared-list",
        kind: "group",
        signalTarget: "group:ABC123",
        allowedSenders: ["+15551111111", "+15552222222"],
        requireMention: false,
        silentOnOtherMention: true,
        workspaceDir: tmpDir,
        promptFile,
        memoryFiles: [],
        maxMemoryChars: 4000,
        tools: ["read", "edit", "schedule"],
      },
    ],
  };

  const sent: Array<{ chatId: string; text: string }> = [];
  const transport: Transport = {
    name: "signal",
    start: async () => {},
    stop: async () => {},
    send: async (chatId, text) => {
      sent.push({ chatId, text });
      return { success: true };
    },
  };

  let executorCalls = 0;
  let resets = 0;
  const executor: AgentExecutor = {
    runTurn: async (_ch, msg) => {
      executorCalls += 1;
      return {
        reply: `echo:${msg}`,
        sessionId: "sess-1",
        callsInTurn: 1,
        inputTokens: 500,
        cachedTokens: 0,
        outputTokens: 20,
        costUsd: 0.0001,
        wasResetForIdle: false,
      };
    },
    resetChannel: () => {
      resets += 1;
      return true;
    },
    getChannelSessionInfo: () => ({
      sessionId: "sess-1",
      messageCount: 4,
      estContextTokens: 900,
      lastActivityMs: Date.now(),
      provider: "google",
      model: "gemini-3.5-flash-lite",
    }),
  };

  const ledger = new CostLedger(":memory:");
  const scheduler = new JobScheduler(path.join(tmpDir, "jobs.json"), "America/New_York", {
    deliverMessage: async () => {},
    runAgentPrompt: async () => "",
  });

  const router = new ChannelRouter({
    config,
    transport,
    executor,
    ledger,
    scheduler,
  });

  const baseMsg: InboundMessage = {
    transport: "signal",
    chatId: "group:ABC123",
    chatType: "group",
    senderId: "+15551111111",
    senderName: "Alice",
    text: "Add milk to the list",
    timestampMs: Date.now(),
    mentions: [],
  };

  return {
    router,
    sent,
    baseMsg,
    getExecutorCalls: () => executorCalls,
    getResets: () => resets,
    cleanup: () => {
      ledger.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

describe("ChannelRouter", () => {
  it("stays completely silent (0 tokens) when a human @mentions another human", async () => {
    const f = makeFixture();
    await f.router.handleInbound({
      ...f.baseMsg,
      text: "@Bob can you pick up milk?",
      mentions: [{ number: "+15552222222" }],
    });
    expect(f.getExecutorCalls()).toBe(0);
    expect(f.sent).toHaveLength(0);
    f.cleanup();
  });

  it("blocks unauthorized senders with zero LLM calls", async () => {
    const f = makeFixture();
    await f.router.handleInbound({
      ...f.baseMsg,
      senderId: "+19999999999",
    });
    expect(f.getExecutorCalls()).toBe(0);
    expect(f.sent).toHaveLength(0);
    f.cleanup();
  });

  it("handles /new and /status with zero LLM calls and routes normal messages", async () => {
    const f = makeFixture();
    await f.router.handleInbound({ ...f.baseMsg, text: "/status" });
    await f.router.handleInbound({ ...f.baseMsg, text: "/new" });
    expect(f.getExecutorCalls()).toBe(0);
    expect(f.getResets()).toBe(1);
    expect(f.sent[0].text).toContain("shared-list");

    await f.router.handleInbound(f.baseMsg);
    expect(f.getExecutorCalls()).toBe(1);
    expect(f.sent[2].text).toBe("echo:[From Alice]: Add milk to the list");
    f.cleanup();
  });
});
