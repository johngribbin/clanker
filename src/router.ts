import type { ImageContent } from "@earendil-works/pi-ai";
import {
  resolveChannelSettings,
  type ChannelConfig,
  type ClankerConfig,
  type VoiceConfig,
} from "./config.js";
import { isImageAttachment, prepareImageContent } from "./images.js";
import { CostLedger } from "./ledger.js";
import type { ChannelSessionInfo, TurnResult } from "./pi-runner.js";
import { JobScheduler } from "./scheduler.js";
import {
  isAudioAttachment,
  MAX_VOICE_BYTES,
  transcribeAudio,
} from "./transcribe.js";
import type { InboundAttachment, InboundMessage, MentionInfo, Transport } from "./transports/types.js";

export interface AgentExecutor {
  runTurn(
    channel: ChannelConfig,
    userMessage: string,
    source?: "chat" | "cli",
    images?: ImageContent[],
  ): Promise<TurnResult>;
  resetChannel(channelName: string): boolean;
  getChannelSessionInfo(channel: ChannelConfig): ChannelSessionInfo;
}

export type AudioTranscriber = (
  audio: Buffer,
  attachment: InboundAttachment,
  cfg: VoiceConfig,
) => Promise<string>;

export interface RouterOptions {
  config: ClankerConfig;
  transport: Transport;
  executor: AgentExecutor;
  ledger: CostLedger;
  scheduler: JobScheduler;
  botAccount?: string;
  transcriber?: AudioTranscriber;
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
  private readonly transcriber: AudioTranscriber;
  private readonly log: (level: "info" | "warn" | "error", msg: string) => void;
  private readonly queues = new Map<string, Promise<void>>();

  constructor(opts: RouterOptions) {
    this.cfg = opts.config;
    this.transport = opts.transport;
    this.executor = opts.executor;
    this.ledger = opts.ledger;
    this.scheduler = opts.scheduler;
    this.botAccount = opts.botAccount ?? opts.config.signal?.account;
    this.transcriber = opts.transcriber ?? ((audio, att, cfg) => transcribeAudio(audio, att, cfg));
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
    const audioAttachments = (msg.attachments ?? []).filter(isAudioAttachment);
    const imageAttachments = (msg.attachments ?? []).filter(isImageAttachment);
    const hasMedia = audioAttachments.length > 0 || imageAttachments.length > 0;

    // Built-in zero-token slash commands (text-only messages)
    if (!hasMedia && (trimmed === "/new" || trimmed === "/reset")) {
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

    const shouldTranscribe = audioAttachments.length > 0 && this.cfg.voice.enabled;
    const shouldLoadImages = imageAttachments.length > 0 && this.cfg.images.enabled;
    if (!cleanText && !shouldTranscribe && !shouldLoadImages) return;

    await this.transport.sendTyping?.(msg.chatId);

    // Transcribe any Signal audio/voice attachments before routing to the agent
    const transcripts: string[] = [];
    if (shouldTranscribe) {
      if (!this.transport.fetchAttachment) {
        if (!cleanText && !shouldLoadImages) {
          await this.transport.send(
            msg.chatId,
            "⚠️ Voice notes are not supported by this transport.",
          );
          return;
        }
      } else {
        for (const att of audioAttachments) {
          if (att.size !== undefined && att.size > MAX_VOICE_BYTES) {
            const errMsg = `Voice note too large (${Math.round(att.size / 1024 / 1024)} MB > ${Math.round(MAX_VOICE_BYTES / 1024 / 1024)} MB limit).`;
            this.log("warn", `[voice:${channel.name}] ${errMsg}`);
            if (!cleanText && !shouldLoadImages) {
              await this.transport.send(msg.chatId, `⚠️ ${errMsg}`);
              return;
            }
            continue;
          }
          try {
            const bytes = await this.transport.fetchAttachment(att, msg);
            const text = await this.transcriber(bytes, att, this.cfg.voice);
            this.log(
              "info",
              `[voice:${channel.name}] Transcribed ${att.contentType} (${bytes.byteLength} bytes) locally`,
            );
            transcripts.push(text);
          } catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err);
            this.log("error", `[voice:${channel.name}] Transcription failed: ${errMsg}`);
            if (!cleanText && !shouldLoadImages && transcripts.length === 0) {
              await this.transport.send(msg.chatId, `⚠️ Could not transcribe voice note: ${errMsg}`);
              return;
            }
          }
        }
      }
    }

    // Fetch and prepare any image attachments for multimodal models
    const images: ImageContent[] = [];
    if (shouldLoadImages) {
      if (!this.transport.fetchAttachment) {
        if (!cleanText && transcripts.length === 0) {
          await this.transport.send(
            msg.chatId,
            "⚠️ Image attachments are not supported by this transport.",
          );
          return;
        }
      } else {
        const { maxBytes, maxPerMessage } = this.cfg.images;
        if (imageAttachments.length > maxPerMessage) {
          this.log(
            "warn",
            `[image:${channel.name}] Received ${imageAttachments.length} images; capping at ${maxPerMessage}`,
          );
        }
        for (const att of imageAttachments.slice(0, maxPerMessage)) {
          if (att.size !== undefined && att.size > maxBytes) {
            const errMsg = `Image too large (${Math.round(att.size / 1024 / 1024)} MB > ${Math.round(maxBytes / 1024 / 1024)} MB limit).`;
            this.log("warn", `[image:${channel.name}] ${errMsg}`);
            if (!cleanText && transcripts.length === 0 && images.length === 0) {
              await this.transport.send(msg.chatId, `⚠️ ${errMsg}`);
              return;
            }
            continue;
          }
          try {
            const bytes = await this.transport.fetchAttachment(att, msg);
            const img = prepareImageContent(bytes, att, maxBytes);
            this.log(
              "info",
              `[image:${channel.name}] Loaded ${img.mimeType} (${bytes.byteLength} bytes)`,
            );
            images.push(img);
          } catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err);
            this.log("error", `[image:${channel.name}] Image load failed: ${errMsg}`);
            if (!cleanText && transcripts.length === 0 && images.length === 0) {
              await this.transport.send(msg.chatId, `⚠️ Could not read image: ${errMsg}`);
              return;
            }
          }
        }
      }
    }

    const bodyParts: string[] = [];
    if (cleanText) bodyParts.push(cleanText);
    for (const t of transcripts) {
      bodyParts.push(`[Voice note]: ${t}`);
    }
    if (bodyParts.length === 0 && images.length > 0) {
      bodyParts.push("[Image attached with no caption]");
    }
    const finalBody = bodyParts.join("\n").trim();
    if (!finalBody) return;

    // Prefix sender name in group chats so the agent knows who spoke
    const promptParts: string[] = [];
    if (msg.replyToText) {
      promptParts.push(`[Replying to: "${msg.replyToText.slice(0, 240)}"]`);
    }
    if (msg.chatType === "group") {
      promptParts.push(`[From ${msg.senderName}]: ${finalBody}`);
    } else {
      promptParts.push(finalBody);
    }

    try {
      const res = await this.executor.runTurn(
        channel,
        promptParts.join("\n"),
        msg.transport === "cli" ? "cli" : "chat",
        images.length > 0 ? images : undefined,
      );
      this.log(
        "info",
        `[turn:${channel.name}] calls=${res.callsInTurn} in=${res.inputTokens} cached=${res.cachedTokens} out=${res.outputTokens} cost=$${res.costUsd.toFixed(5)}`,
      );
      if (res.reply) {
        await this.transport.send(msg.chatId, res.reply);
      } else {
        this.log(
          "warn",
          `[turn:${channel.name}] empty reply (calls=${res.callsInTurn} out=${res.outputTokens}); nothing sent`,
        );
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      this.log("error", `[turn:${channel.name}] failed: ${errMsg}`);
      await this.transport.send(msg.chatId, `⚠️ ${errMsg}`);
    }
  }
}
