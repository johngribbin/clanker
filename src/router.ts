import { resolveChannelSettings, type ChannelConfig, type ClankerConfig } from "./config.js";
import { CostLedger } from "./ledger.js";
import type { ChannelSessionInfo, TurnResult } from "./pi-runner.js";
import { JobScheduler } from "./scheduler.js";
import type { InboundMessage, MentionInfo, Transport } from "./transports/types.js";

export interface AgentExecutor {
  runTurn(
    channel: ChannelConfig,
    userMessage: string,
    source?: "chat" | "cli",
  ): Promise<TurnResult>;
  resetChannel(channelName: string): boolean;
  getChannelSessionInfo(channel: ChannelConfig): ChannelSessionInfo;
}

export interface RouterOptions {
  config: ClankerConfig;
  transport: Transport;
  executor: AgentExecutor;
  ledger: CostLedger;
  scheduler: JobScheduler;
  botAccount?: string;
  onLog?: (level: "info" | "warn" | "error", msg: string) => void;
}

export function isBotMentioned(
  text: string,
  mentions: MentionInfo[],
  botAccount?: string,
): boolean {
  if (!botAccount) return false;
  if (text.includes(`@${botAccount}`)) return true;
  return mentions.some((m) => m.number === botAccount || m.uuid === botAccount);
}

export function mentionsOtherHuman(
  mentions: MentionInfo[],
  botAccount?: string,
): boolean {
  if (mentions.length === 0) return false;
  return mentions.some((m) => {
    const id = m.number ?? m.uuid;
    return Boolean(id) && id !== botAccount;
  });
}

export function isSenderAllowed(channel: ChannelConfig, msg: InboundMessage): boolean {
  if (channel.allowedSenders.includes("*")) return true;
  const set = new Set(channel.allowedSenders);
  return set.has(msg.senderId) || (Boolean(msg.senderUuid) && set.has(msg.senderUuid!));
}

export class ChannelRouter {
  private readonly cfg: ClankerConfig;
  private readonly transport: Transport;
  private readonly executor: AgentExecutor;
  private readonly ledger: CostLedger;
  private readonly scheduler: JobScheduler;
  private readonly botAccount?: string;
  private readonly log: (level: "info" | "warn" | "error", msg: string) => void;
  private readonly queues = new Map<string, Promise<void>>();

  constructor(opts: RouterOptions) {
    this.cfg = opts.config;
    this.transport = opts.transport;
    this.executor = opts.executor;
    this.ledger = opts.ledger;
    this.scheduler = opts.scheduler;
    this.botAccount = opts.botAccount ?? opts.config.signal?.account;
    this.log = opts.onLog ?? (() => {});
  }

  findChannel(msg: InboundMessage): ChannelConfig | undefined {
    if (msg.transport === "cli") {
      const name = msg.chatId.replace(/^cli:/, "");
      return this.cfg.channels.find((c) => c.name === name);
    }

    if (msg.chatType === "group") {
      return this.cfg.channels.find(
        (c) => c.kind === "group" && c.signalTarget === msg.chatId,
      );
    }

    // DM: match explicit signalTarget OR a DM channel whose allowedSenders includes this sender
    return this.cfg.channels.find(
      (c) =>
        c.kind === "dm" &&
        (c.signalTarget === msg.senderId ||
          (msg.senderUuid && c.signalTarget === msg.senderUuid) ||
          isSenderAllowed(c, msg)),
    );
  }

  async handleInbound(msg: InboundMessage): Promise<void> {
    const channel = this.findChannel(msg);
    if (!channel) {
      this.log("info", `[router] No channel configured for ${msg.chatType} ${msg.chatId}; ignoring`);
      return;
    }

    if (!isSenderAllowed(channel, msg)) {
      this.log("warn", `[router] Unauthorized sender ${msg.senderId} for channel ${channel.name}`);
      return;
    }

    // Group silence / mention rules (zero tokens spent on ignored messages!)
    if (msg.chatType === "group") {
      if (channel.silentOnOtherMention && mentionsOtherHuman(msg.mentions, this.botAccount)) {
        this.log("info", `[router:${channel.name}] Human @mentioned another human; staying silent (0 tokens)`);
        return;
      }
      if (channel.requireMention && !isBotMentioned(msg.text, msg.mentions, this.botAccount)) {
        return;
      }
    }

    // Serialize per channel so rapid messages don't race on session state
    const prev = this.queues.get(channel.name) ?? Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(() => this.processMessage(channel, msg));
    this.queues.set(channel.name, next);
    await next;
  }

  private async processMessage(channel: ChannelConfig, msg: InboundMessage): Promise<void> {
    const trimmed = msg.text.trim();

    // Built-in zero-token slash commands
    if (trimmed === "/new" || trimmed === "/reset") {
      this.executor.resetChannel(channel.name);
      await this.transport.send(msg.chatId, `Session reset for **${channel.name}**.`);
      return;
    }

    if (trimmed === "/status") {
      const info = this.executor.getChannelSessionInfo(channel);
      const settings = resolveChannelSettings(this.cfg, channel);
      const budget = this.ledger.checkBudget(this.cfg.budget.dailyUsd, this.cfg.budget.monthlyUsd);
      const text = [
        `**${channel.name}** status`,
        `• Model: \`${info.provider}/${info.model}\``,
        `• Context: ~${info.estContextTokens.toLocaleString()} / ${settings.maxContextTokens.toLocaleString()} tokens (${info.messageCount} msgs)`,
        `• Idle auto-reset: ${settings.idleResetMinutes}m`,
        `• Spend today: $${budget.dailySpendUsd.toFixed(4)} / $${budget.dailyLimitUsd.toFixed(2)}`,
        `• Spend this month: $${budget.monthlySpendUsd.toFixed(4)} / $${budget.monthlyLimitUsd.toFixed(2)}`,
      ].join("\n");
      await this.transport.send(msg.chatId, text);
      return;
    }

    if (trimmed === "/costs") {
      const now = new Date();
      const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1).getTime();
      const summary = this.ledger.summarize(startOfMonth);
      const lines = [
        `**Month-to-date costs** ($${summary.totalCostUsd.toFixed(4)} across ${summary.totalCalls} calls)`,
        `• Tokens: ${summary.totalInputTokens.toLocaleString()} in, ${summary.totalCachedTokens.toLocaleString()} cached, ${summary.totalOutputTokens.toLocaleString()} out`,
      ];
      for (const row of summary.byChannel) {
        lines.push(`• ${row.channel} (${row.model}): $${row.costUsd.toFixed(4)} (${row.calls} calls)`);
      }
      await this.transport.send(msg.chatId, lines.join("\n"));
      return;
    }

    if (trimmed === "/jobs") {
      const jobs = this.scheduler.listJobs(channel.name).filter((j) => j.enabled);
      if (jobs.length === 0) {
        await this.transport.send(msg.chatId, `No active scheduled jobs for **${channel.name}**.`);
        return;
      }
      const lines = [`**Active jobs for ${channel.name}** (${jobs.length})`];
      for (const j of jobs.slice(0, 20)) {
        const tier = j.action.kind === "message" ? "$0 static" : j.action.kind;
        lines.push(`• ${j.name} [${tier}] — next: ${j.nextRunAtIso ?? "n/a"}`);
      }
      await this.transport.send(msg.chatId, lines.join("\n"));
      return;
    }

    // Strip bot's own @mention if present
    let cleanText = trimmed;
    if (this.botAccount) {
      cleanText = cleanText.replaceAll(`@${this.botAccount}`, "").replace(/\s{2,}/g, " ").trim();
    }

    // Prefix sender name in group chats so the agent knows who spoke
    const promptParts: string[] = [];
    if (msg.replyToText) {
      promptParts.push(`[Replying to: "${msg.replyToText.slice(0, 240)}"]`);
    }
    if (msg.chatType === "group") {
      promptParts.push(`[From ${msg.senderName}]: ${cleanText}`);
    } else {
      promptParts.push(cleanText);
    }

    await this.transport.sendTyping?.(msg.chatId);

    try {
      const res = await this.executor.runTurn(
        channel,
        promptParts.join("\n"),
        msg.transport === "cli" ? "cli" : "chat",
      );
      this.log(
        "info",
        `[turn:${channel.name}] calls=${res.callsInTurn} in=${res.inputTokens} cached=${res.cachedTokens} out=${res.outputTokens} cost=$${res.costUsd.toFixed(5)}`,
      );
      if (res.reply) {
        await this.transport.send(msg.chatId, res.reply);
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      this.log("error", `[turn:${channel.name}] failed: ${errMsg}`);
      await this.transport.send(msg.chatId, `⚠️ ${errMsg}`);
    }
  }
}
