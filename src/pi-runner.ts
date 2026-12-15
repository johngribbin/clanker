import fs from "node:fs";
import crypto from "node:crypto";
import { Agent, type AgentMessage } from "@earendil-works/pi-agent-core";
import {
  contentText,
  createModels,
  type AssistantMessage,
  type ImageContent,
  type MutableModels,
} from "@earendil-works/pi-ai";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";
import {
  resolveChannelSettings,
  type ChannelConfig,
  type ClankerConfig,
} from "./config.js";
import {
  enforceContextBudget,
  estimateMessagesTokens,
  estimateTokens,
  loadChannelSystemPrompt,
  shouldResetForIdle,
  type SimpleMessage,
} from "./context-guard.js";
import { CostLedger } from "./ledger.js";
import { JobScheduler } from "./scheduler.js";
import { buildChannelTools } from "./tools.js";

export interface TurnResult {
  reply: string;
  sessionId: string;
  callsInTurn: number;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  costUsd: number;
  wasResetForIdle: boolean;
  budgetWarning?: string;
}

export interface ChannelSessionInfo {
  sessionId: string | null;
  messageCount: number;
  estContextTokens: number;
  lastActivityMs: number | null;
  provider: string;
  model: string;
}

interface ActiveSession {
  id: string;
  agent: Agent;
  unsubscribe: () => void;
  lastActivityMs: number;
  turnStats: {
    calls: number;
    inputTokens: number;
    cachedTokens: number;
    outputTokens: number;
    costUsd: number;
    startedAtMs: number;
  };
}

function isTransientProviderError(message: string): boolean {
  return /\b(503|429|UNAVAILABLE|RESOURCE_EXHAUSTED|high demand|overloaded|temporarily unavailable|rate limit)\b/i.test(
    message,
  );
}

function resolveEnvApiKey(provider: string): string | undefined {
  switch (provider) {
    case "google":
      return process.env.GEMINI_API_KEY ?? process.env.GOOGLE_API_KEY;
    case "anthropic":
      return process.env.ANTHROPIC_API_KEY;
    case "openai":
      return process.env.OPENAI_API_KEY;
    case "openrouter":
      return process.env.OPENROUTER_API_KEY;
    default:
      return undefined;
  }
}

export class PiChannelRunner {
  private readonly cfg: ClankerConfig;
  private readonly ledger: CostLedger;
  private readonly scheduler: JobScheduler;
  private readonly onLog: (level: "info" | "warn" | "error", msg: string) => void;
  private readonly sessions = new Map<string, ActiveSession>();
  private readonly models: MutableModels;

  constructor(
    cfg: ClankerConfig,
    ledger: CostLedger,
    scheduler: JobScheduler,
    onLog?: (level: "info" | "warn" | "error", msg: string) => void,
  ) {
    this.cfg = cfg;
    this.ledger = ledger;
    this.scheduler = scheduler;
    this.onLog = onLog ?? (() => {});

    // Register only the core providers — zero TUI, WASM, MCP, or bundled skill bloat
    this.models = createModels();
    this.models.setProvider(googleProvider());
    this.models.setProvider(anthropicProvider());
    this.models.setProvider(openaiProvider());
    this.models.setProvider(openrouterProvider());
  }

  private buildSystemPrompt(channel: ChannelConfig): string {
    return loadChannelSystemPrompt(
      channel.promptFile,
      channel.memoryFiles,
      channel.maxMemoryChars,
      channel.workspaceDir,
      this.cfg.timezone,
      new Date(),
    );
  }

  private createFreshSession(
    channel: ChannelConfig,
    source: "chat" | "cron" | "cli",
  ): ActiveSession {
    fs.mkdirSync(channel.workspaceDir, { recursive: true });
    const settings = resolveChannelSettings(this.cfg, channel);
    const model = this.models.getModel(settings.provider, settings.model);
    if (!model) {
      throw new Error(`Model "${settings.provider}/${settings.model}" not found in Pi catalog.`);
    }

    const sessionId = `${channel.name}_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
    const tools = buildChannelTools(
      channel.tools,
      channel.workspaceDir,
      channel.name,
      this.scheduler,
      this.cfg.timezone,
    );

    const active: ActiveSession = {
      id: sessionId,
      agent: null as unknown as Agent,
      unsubscribe: () => {},
      lastActivityMs: Date.now(),
      turnStats: { calls: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, costUsd: 0, startedAtMs: Date.now() },
    };

    const agent = new Agent({
      sessionId,
      initialState: {
        systemPrompt: this.buildSystemPrompt(channel),
        model,
        thinkingLevel: settings.thinkingLevel,
        tools,
      },
      streamFn: (m, ctx, opts) => this.models.streamSimple(m, ctx, opts),
      getApiKey: (provider) => resolveEnvApiKey(provider),
      // Runs before EVERY LLM request: refreshes deterministic clock + prunes stale tool dumps + enforces 24K cap
      transformContext: async (messages: AgentMessage[]) => {
        const systemMsgs = messages.filter((m) => m.role === "system");
        const convoMsgs = messages.filter((m) => m.role !== "system");

        const freshPrompt = this.buildSystemPrompt(channel);
        const updatedSystems = systemMsgs.map((m, idx) =>
          idx === 0 ? ({ ...m, content: freshPrompt } as AgentMessage) : m,
        );

        const guarded = enforceContextBudget(
          convoMsgs as unknown as SimpleMessage[],
          {
            idleResetMinutes: settings.idleResetMinutes,
            maxContextTokens: settings.maxContextTokens,
            maxMessages: settings.maxMessages,
            pruneToolOutputChars: settings.pruneToolOutputChars,
            keepRecentToolResults: settings.keepRecentToolResults,
          },
          estimateTokens(freshPrompt),
        );
        if (guarded.prunedTools > 0 || guarded.prunedImages > 0 || guarded.trimmedMessages > 0) {
          this.onLog(
            "info",
            `[context-guard:${channel.name}] prunedTools=${guarded.prunedTools} (reclaimed ${guarded.reclaimedChars} chars), prunedImages=${guarded.prunedImages}, trimmedMsgs=${guarded.trimmedMessages}`,
          );
        }

        return [...updatedSystems, ...(guarded.messages as unknown as AgentMessage[])];
      },
    });

    const unsubscribe = agent.subscribe((event) => {
      if (event.type === "tool_execution_end") {
        const ms = event.durationMs !== undefined ? `${Math.round(event.durationMs)}ms` : "";
        if (event.isError) {
          const text =
            Array.isArray(event.result?.content) && typeof event.result.content[0]?.text === "string"
              ? event.result.content[0].text.replace(/\s+/g, " ").slice(0, 160)
              : "error";
          this.onLog("warn", `[tool:${channel.name}] ${event.toolName} FAILED${ms ? ` (${ms})` : ""}: ${text}`);
        } else {
          this.onLog("info", `[tool:${channel.name}] ${event.toolName} ok${ms ? ` (${ms})` : ""}`);
        }
        return;
      }
      if (event.type !== "message_end" || event.message.role !== "assistant") return;
      const msg = event.message as AssistantMessage;
      const inputTokens = msg.usage.input ?? 0;
      const cachedTokens = msg.usage.cacheRead ?? 0;
      const outputTokens = msg.usage.output ?? 0;
      const costUsd = msg.usage.cost?.total ?? 0;

      this.ledger.recordCall({
        channel: channel.name,
        sessionId,
        source,
        provider: msg.provider || settings.provider,
        model: msg.model || settings.model,
        inputTokens,
        cachedTokens,
        outputTokens,
        costUsd,
        latencyMs: Math.max(0, Date.now() - active.turnStats.startedAtMs),
      });

      active.turnStats.calls += 1;
      active.turnStats.inputTokens += inputTokens;
      active.turnStats.cachedTokens += cachedTokens;
      active.turnStats.outputTokens += outputTokens;
      active.turnStats.costUsd += costUsd;
    });

    active.agent = agent;
    active.unsubscribe = unsubscribe;
    return active;
  }

  private async promptWithFallback(
    active: ActiveSession,
    channel: ChannelConfig,
    promptText: string,
    images?: ImageContent[],
  ): Promise<string> {
    const settings = resolveChannelSettings(this.cfg, channel);
    const hasImages = Boolean(images && images.length > 0);
    if (hasImages && !active.agent.state.model.input.includes("image")) {
      throw new Error(
        `Model "${settings.provider}/${settings.model}" does not support image inputs.`,
      );
    }

    const candidates = [
      settings.model,
      ...settings.fallbackModels.filter((m) => m !== settings.model),
    ];

    let lastError = "Model provider returned an error";
    for (let i = 0; i < candidates.length; i++) {
      const modelId = candidates[i];
      if (i > 0) {
        const nextModel = this.models.getModel(settings.provider, modelId);
        if (!nextModel) continue;
        if (hasImages && !nextModel.input.includes("image")) continue;
        this.onLog(
          "warn",
          `[fallback:${channel.name}] Transient provider error; falling back to ${settings.provider}/${modelId}`,
        );
        active.agent.state.model = nextModel;
      }

      await active.agent.prompt(promptText, images);
      const lastAssistant = [...active.agent.state.messages]
        .reverse()
        .find((m) => m.role === "assistant") as AssistantMessage | undefined;

      if (lastAssistant && lastAssistant.stopReason !== "error") {
        if (i > 0) {
          const primary = this.models.getModel(settings.provider, settings.model);
          if (primary) active.agent.state.model = primary;
        }
        return contentText(lastAssistant.content).trim();
      }

      lastError = lastAssistant?.errorMessage || active.agent.state.errorMessage || lastError;
      if (!isTransientProviderError(lastError)) {
        throw new Error(lastError);
      }
      if (i + 1 < candidates.length) {
        await new Promise((r) => setTimeout(r, 1_000));
      }
    }

    throw new Error(lastError);
  }

  async runTurn(
    channel: ChannelConfig,
    userMessage: string,
    source: "chat" | "cli" = "chat",
    images?: ImageContent[],
  ): Promise<TurnResult> {
    const budget = this.ledger.checkBudget(
      this.cfg.budget.dailyUsd,
      this.cfg.budget.monthlyUsd,
      this.cfg.budget.warnAtFraction,
    );
    if (!budget.allowed) {
      throw new Error(`Budget circuit breaker tripped: ${budget.reason}`);
    }

    const settings = resolveChannelSettings(this.cfg, channel);
    let active = this.sessions.get(channel.name);
    let wasResetForIdle = false;

    if (active && shouldResetForIdle(active.lastActivityMs, settings.idleResetMinutes)) {
      active.unsubscribe();
      this.sessions.delete(channel.name);
      active = undefined;
      wasResetForIdle = true;
      this.onLog("info", `[session:${channel.name}] Idle TTL exceeded (${settings.idleResetMinutes}m); started fresh session`);
    }

    if (!active) {
      active = this.createFreshSession(channel, source);
      this.sessions.set(channel.name, active);
    }

    active.turnStats = { calls: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, costUsd: 0, startedAtMs: Date.now() };
    const reply = await this.promptWithFallback(active, channel, userMessage, images);
    active.lastActivityMs = Date.now();

    return {
      reply,
      sessionId: active.id,
      callsInTurn: active.turnStats.calls,
      inputTokens: active.turnStats.inputTokens,
      cachedTokens: active.turnStats.cachedTokens,
      outputTokens: active.turnStats.outputTokens,
      costUsd: active.turnStats.costUsd,
      wasResetForIdle,
      budgetWarning: budget.warning,
    };
  }

  async runOneShot(channel: ChannelConfig, prompt: string): Promise<string> {
    const budget = this.ledger.checkBudget(
      this.cfg.budget.dailyUsd,
      this.cfg.budget.monthlyUsd,
      this.cfg.budget.warnAtFraction,
    );
    if (!budget.allowed) {
      throw new Error(`Budget circuit breaker tripped on cron job: ${budget.reason}`);
    }

    const active = this.createFreshSession(channel, "cron");
    try {
      return await this.promptWithFallback(active, channel, prompt);
    } finally {
      active.unsubscribe();
    }
  }

  resetChannel(channelName: string): boolean {
    const active = this.sessions.get(channelName);
    if (!active) return false;
    active.unsubscribe();
    this.sessions.delete(channelName);
    return true;
  }

  getChannelSessionInfo(channel: ChannelConfig): ChannelSessionInfo {
    const settings = resolveChannelSettings(this.cfg, channel);
    const active = this.sessions.get(channel.name);
    if (!active) {
      return {
        sessionId: null,
        messageCount: 0,
        estContextTokens: estimateTokens(this.buildSystemPrompt(channel)),
        lastActivityMs: null,
        provider: settings.provider,
        model: settings.model,
      };
    }
    const convo = active.agent.state.messages.filter((m) => m.role !== "system") as unknown as SimpleMessage[];
    return {
      sessionId: active.id,
      messageCount: convo.length,
      estContextTokens: estimateTokens(this.buildSystemPrompt(channel)) + estimateMessagesTokens(convo),
      lastActivityMs: active.lastActivityMs,
      provider: settings.provider,
      model: settings.model,
    };
  }

  disposeAll(): void {
    for (const active of this.sessions.values()) {
      active.unsubscribe();
    }
    this.sessions.clear();
  }
}
