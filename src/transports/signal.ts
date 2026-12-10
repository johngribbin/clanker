import type {
  InboundAttachment,
  InboundHandler,
  InboundMessage,
  MentionInfo,
  SendResult,
  Transport,
} from "./types.js";
import { isAudioAttachment } from "../transcribe.js";
import { isImageAttachment } from "../images.js";

export interface SignalTransportOptions {
  httpUrl: string;
  account: string;
  healthCheckIntervalSeconds?: number;
  sseStaleThresholdSeconds?: number;
  onLog?: (level: "info" | "warn" | "error", msg: string) => void;
}

interface RawSignalMention {
  number?: string;
  uuid?: string;
  start?: number;
  length?: number;
}

interface RawSignalAttachment {
  id?: string | number;
  contentType?: string;
  filename?: string | null;
  size?: number;
  voiceNote?: boolean;
}

interface RawSignalDataMessage {
  message?: string | null;
  groupInfo?: { groupId?: string; groupName?: string } | null;
  mentions?: RawSignalMention[];
  quote?: { text?: string; id?: number; author?: string } | null;
  attachments?: RawSignalAttachment[];
}

interface RawSignalEnvelope {
  envelope?: {
    sourceNumber?: string;
    sourceUuid?: string;
    source?: string;
    sourceName?: string;
    timestamp?: number;
    dataMessage?: RawSignalDataMessage;
    editMessage?: { dataMessage?: RawSignalDataMessage };
    syncMessage?: {
      sentMessage?: RawSignalDataMessage & {
        destinationNumber?: string;
        destination?: string;
        timestamp?: number;
      };
    };
    storyMessage?: unknown;
  };
}

/**
 * Strip markdown headings for Signal readability while preserving clean bullets/bold/italic.
 */
export function formatForSignal(markdown: string): string {
  return markdown
    .replace(/^#{1,6}\s+(.+)$/gm, "**$1**")
    .replace(/^\s*[-*]\s+/gm, "• ")
    .trim();
}

/**
 * Split long messages cleanly without breaking mid-line when possible.
 */
export function splitSignalMessage(text: string, maxLen = 3800): string[] {
  if (text.length <= maxLen) return [text];
  const chunks: string[] = [];
  let remaining = text;
  while (remaining.length > maxLen) {
    let cut = remaining.lastIndexOf("\n", maxLen);
    if (cut < maxLen * 0.5) cut = remaining.lastIndexOf(" ", maxLen);
    if (cut < maxLen * 0.3) cut = maxLen;
    chunks.push(remaining.slice(0, cut).trimEnd());
    remaining = remaining.slice(cut).trimStart();
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}

/**
 * Parse a single `signal-cli` SSE JSON envelope into a normalized `InboundMessage`.
 * Pure function — easy to unit test without a live Signal daemon.
 */
export function parseSignalEnvelope(
  raw: RawSignalEnvelope,
  botAccount: string,
  wasSentByUs: (ts?: number) => boolean,
): InboundMessage | null {
  const env = raw.envelope ?? (raw as RawSignalEnvelope["envelope"]);
  if (!env) return null;
  if (env.storyMessage) return null;

  let isNoteToSelf = false;
  let dataMsg: RawSignalDataMessage | undefined =
    env.dataMessage ?? env.editMessage?.dataMessage;

  if (!dataMsg && env.syncMessage?.sentMessage) {
    const sent = env.syncMessage.sentMessage;
    const dest = sent.destinationNumber ?? sent.destination;
    const isGroupSync = Boolean(sent.groupInfo?.groupId);
    if (dest !== botAccount && !isGroupSync) return null;
    if (wasSentByUs(sent.timestamp)) return null; // echo of our own outbound message
    isNoteToSelf = true;
    dataMsg = sent;
  }

  if (!dataMsg) return null;

  const senderId = env.sourceNumber ?? env.sourceUuid ?? env.source ?? "";
  if (!senderId) return null;
  if (senderId === botAccount && !isNoteToSelf) return null;

  const text = (dataMsg.message ?? "").trim();
  const attachments: InboundAttachment[] = (dataMsg.attachments ?? [])
    .filter((a) => a.id !== undefined && a.id !== null && Boolean(a.contentType))
    .map((a) => ({
      id: String(a.id),
      contentType: String(a.contentType),
      filename: a.filename ?? undefined,
      size: typeof a.size === "number" ? a.size : undefined,
      voiceNote: a.voiceNote === true,
    }));
  const hasAudio = attachments.some(isAudioAttachment);
  const hasImage = attachments.some(isImageAttachment);
  if (!text && !hasAudio && !hasImage) return null; // drop contentless envelopes (receipts, profile key updates)

  const groupId = dataMsg.groupInfo?.groupId;
  const isGroup = Boolean(groupId);
  const chatId = isGroup ? `group:${groupId}` : senderId;
  const mentions: MentionInfo[] = (dataMsg.mentions ?? []).map((m) => ({
    number: m.number,
    uuid: m.uuid,
    start: m.start,
    length: m.length,
  }));

  return {
    transport: "signal",
    chatId,
    chatType: isGroup ? "group" : "dm",
    chatName: isGroup ? dataMsg.groupInfo?.groupName : env.sourceName,
    senderId,
    senderUuid: env.sourceUuid,
    senderName: env.sourceName || senderId,
    text,
    timestampMs: env.timestamp ?? Date.now(),
    mentions,
    replyToText: dataMsg.quote?.text ?? undefined,
    attachments: attachments.length > 0 ? attachments : undefined,
  };
}

/**
 * Signal transport speaking strictly to an ALREADY-RUNNING `signal-cli` HTTP daemon
 * (`http://127.0.0.1:8081` by default). NEVER touches, links, unlinks, or restarts signal-cli.
 */
export class SignalTransport implements Transport {
  readonly name = "signal";
  private readonly httpUrl: string;
  private readonly account: string;
  private readonly healthIntervalMs: number;
  private readonly staleThresholdMs: number;
  private readonly log: (level: "info" | "warn" | "error", msg: string) => void;

  private running = false;
  private abortController: AbortController | null = null;
  private healthTimer: NodeJS.Timeout | null = null;
  private lastActivityMs = Date.now();
  private recentSentTimestamps = new Map<number, number>();
  private uuidByNumber = new Map<string, string>();

  constructor(opts: SignalTransportOptions) {
    this.httpUrl = opts.httpUrl.replace(/\/+$/, "");
    this.account = opts.account;
    this.healthIntervalMs = (opts.healthCheckIntervalSeconds ?? 60) * 1000;
    this.staleThresholdMs = (opts.sseStaleThresholdSeconds ?? 180) * 1000;
    this.log = opts.onLog ?? (() => {});
  }

  async checkHealth(): Promise<boolean> {
    try {
      const resp = await fetch(`${this.httpUrl}/api/v1/check`, {
        signal: AbortSignal.timeout(8_000),
      });
      return resp.ok;
    } catch {
      return false;
    }
  }

  async start(onMessage: InboundHandler): Promise<void> {
    if (this.running) return;
    const healthy = await this.checkHealth();
    if (!healthy) {
      throw new Error(`signal-cli HTTP daemon unreachable at ${this.httpUrl}/api/v1/check`);
    }
    this.running = true;
    this.lastActivityMs = Date.now();
    this.log("info", `[signal] Connected to existing daemon at ${this.httpUrl}`);

    this.healthTimer = setInterval(() => {
      void this.runHealthCheck();
    }, this.healthIntervalMs);
    this.healthTimer.unref?.();

    void this.sseLoop(onMessage);
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.healthTimer) {
      clearInterval(this.healthTimer);
      this.healthTimer = null;
    }
    this.abortController?.abort();
    this.abortController = null;
  }

  private async runHealthCheck(): Promise<void> {
    if (!this.running) return;
    if (Date.now() - this.lastActivityMs < this.staleThresholdMs) return;
    const ok = await this.checkHealth();
    if (ok) {
      this.lastActivityMs = Date.now();
    } else {
      this.log("warn", "[signal] Health check failed; forcing SSE reconnect");
      this.abortController?.abort();
    }
  }

  private async sseLoop(onMessage: InboundHandler): Promise<void> {
    const url = `${this.httpUrl}/api/v1/events?account=${encodeURIComponent(this.account)}`;
    let backoffMs = 2_000;

    while (this.running) {
      this.abortController = new AbortController();
      try {
        const resp = await fetch(url, {
          headers: { Accept: "text/event-stream" },
          signal: this.abortController.signal,
        });
        if (!resp.ok || !resp.body) {
          throw new Error(`SSE HTTP ${resp.status}`);
        }
        backoffMs = 2_000;
        this.lastActivityMs = Date.now();
        this.log("info", "[signal] SSE stream connected");

        const decoder = new TextDecoder();
        let buffer = "";
        for await (const chunk of resp.body) {
          if (!this.running) break;
          buffer += decoder.decode(chunk, { stream: true });
          let nl = buffer.indexOf("\n");
          while (nl !== -1) {
            const line = buffer.slice(0, nl).trim();
            buffer = buffer.slice(nl + 1);
            nl = buffer.indexOf("\n");
            if (!line) continue;
            if (line.startsWith(":")) {
              this.lastActivityMs = Date.now();
              continue;
            }
            if (line.startsWith("data:")) {
              const payload = line.slice(5).trim();
              if (!payload) continue;
              this.lastActivityMs = Date.now();
              await this.handleRawJson(payload, onMessage);
            }
          }
        }
      } catch (err) {
        if (!this.running) break;
        const msg = err instanceof Error ? err.message : String(err);
        this.log("warn", `[signal] SSE disconnected (${msg}); reconnecting in ${Math.round(backoffMs / 1000)}s`);
      }

      if (this.running) {
        const jitter = Math.floor(backoffMs * 0.2 * Math.random());
        await new Promise((r) => setTimeout(r, backoffMs + jitter));
        backoffMs = Math.min(backoffMs * 2, 60_000);
      }
    }
  }

  private async handleRawJson(jsonStr: string, onMessage: InboundHandler): Promise<void> {
    let parsed: RawSignalEnvelope;
    try {
      parsed = JSON.parse(jsonStr) as RawSignalEnvelope;
    } catch {
      return;
    }

    const env = parsed.envelope;
    if (env?.sourceNumber && env?.sourceUuid) {
      this.uuidByNumber.set(env.sourceNumber, env.sourceUuid);
    }

    const msg = parseSignalEnvelope(parsed, this.account, (ts) => this.consumeSentTimestamp(ts));
    if (!msg) return;

    try {
      await onMessage(msg);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      this.log("error", `[signal] Handler error for ${msg.chatId}: ${errMsg}`);
    }
  }

  private trackSentTimestamp(ts: unknown): void {
    if (typeof ts !== "number") return;
    const now = Date.now();
    this.recentSentTimestamps.set(ts, now);
    for (const [k, v] of this.recentSentTimestamps) {
      if (now - v > 120_000) this.recentSentTimestamps.delete(k);
    }
  }

  private consumeSentTimestamp(ts?: number): boolean {
    if (!ts) return false;
    return this.recentSentTimestamps.delete(ts);
  }

  private async rpcRaw(method: string, params: Record<string, unknown>): Promise<unknown> {
    const resp = await fetch(`${this.httpUrl}/api/v1/rpc`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        method,
        params,
        id: `${method}_${Date.now()}`,
      }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!resp.ok) {
      throw new Error(`signal-cli RPC HTTP ${resp.status}`);
    }
    const data = (await resp.json()) as {
      result?: unknown;
      error?: { message?: string };
    };
    if (data.error) {
      throw new Error(`signal-cli RPC ${method} error: ${data.error.message ?? JSON.stringify(data.error)}`);
    }
    return data.result ?? null;
  }

  private async rpc(method: string, params: Record<string, unknown>): Promise<Record<string, unknown> | null> {
    const result = await this.rpcRaw(method, params);
    return result && typeof result === "object" ? (result as Record<string, unknown>) : null;
  }

  async fetchAttachment(attachment: InboundAttachment, msg: InboundMessage): Promise<Buffer> {
    const params: Record<string, unknown> = {
      account: this.account,
      id: attachment.id,
    };
    if (msg.chatId.startsWith("group:")) {
      params.groupId = msg.chatId.slice(6);
    } else {
      params.recipient = this.uuidByNumber.get(msg.chatId) ?? msg.senderUuid ?? msg.chatId;
    }

    const result = await this.rpcRaw("getAttachment", params);
    const b64 =
      typeof result === "string"
        ? result
        : result && typeof result === "object" && typeof (result as { data?: unknown }).data === "string"
          ? ((result as { data: string }).data)
          : null;

    if (!b64) {
      throw new Error(`signal-cli getAttachment returned no data for attachment ${attachment.id}`);
    }
    return Buffer.from(b64, "base64");
  }

  private targetParams(chatId: string): Record<string, unknown> {
    if (chatId.startsWith("group:")) {
      return { account: this.account, groupId: chatId.slice(6) };
    }
    const resolved = this.uuidByNumber.get(chatId) ?? chatId;
    return { account: this.account, recipient: [resolved] };
  }

  async send(chatId: string, text: string): Promise<SendResult> {
    const formatted = formatForSignal(text);
    if (!formatted) return { success: true };

    const chunks = splitSignalMessage(formatted);
    let lastTs: number | undefined;
    try {
      for (const chunk of chunks) {
        const result = await this.rpc("send", {
          ...this.targetParams(chatId),
          message: chunk,
        });
        if (result && typeof result.timestamp === "number") {
          lastTs = result.timestamp;
          this.trackSentTimestamp(result.timestamp);
        }
      }
      return { success: true, timestampMs: lastTs };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      this.log("error", `[signal] Send failed to ${chatId}: ${error}`);
      return { success: false, error };
    }
  }

  async sendTyping(chatId: string): Promise<void> {
    try {
      await this.rpc("sendTyping", this.targetParams(chatId));
    } catch {
      // Typing indicators are best-effort
    }
  }
}
