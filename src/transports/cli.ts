import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import type { InboundAttachment, InboundHandler, SendResult, Transport } from "./types.js";

const EXT_TO_IMAGE_MIME: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".heic": "image/heic",
  ".heif": "image/heif",
};

export class CliTransport implements Transport {
  readonly name = "cli";
  private readonly channelName: string;
  private readonly senderName: string;
  private rl: readline.Interface | null = null;
  private running = false;

  constructor(channelName: string, senderName = "user") {
    this.channelName = channelName;
    this.senderName = senderName;
  }

  async start(onMessage: InboundHandler): Promise<void> {
    this.running = true;
    this.rl = readline.createInterface({ input, output });
    output.write(
      `clanker CLI chat [${this.channelName}] — type /image <path> [caption], /new, /status, /costs, or /exit\n\n`,
    );

    while (this.running) {
      let line: string;
      try {
        line = await this.rl.question("you> ");
      } catch {
        break;
      }
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (trimmed === "/exit" || trimmed === "/quit") {
        this.running = false;
        break;
      }

      let text = trimmed;
      let attachments: InboundAttachment[] | undefined;

      if (trimmed.startsWith("/image ")) {
        const rest = trimmed.slice(7).trim();
        const match = rest.match(/^(?:"([^"]+)"|'([^']+)'|(\S+))(?:\s+(.*))?$/);
        const filePath = match?.[1] ?? match?.[2] ?? match?.[3];
        const caption = (match?.[4] ?? "").trim();
        if (!filePath) {
          output.write("\nUsage: /image <path> [caption]\n\n");
          continue;
        }
        const resolved = path.resolve(filePath);
        if (!fs.existsSync(resolved)) {
          output.write(`\nFile not found: ${resolved}\n\n`);
          continue;
        }
        const ext = path.extname(resolved).toLowerCase();
        const contentType = EXT_TO_IMAGE_MIME[ext];
        if (!contentType) {
          output.write(`\nUnsupported image extension "${ext}". Supported: ${Object.keys(EXT_TO_IMAGE_MIME).join(", ")}\n\n`);
          continue;
        }
        const stat = fs.statSync(resolved);
        text = caption;
        attachments = [
          {
            id: resolved,
            contentType,
            filename: path.basename(resolved),
            size: stat.size,
          },
        ];
      }

      await onMessage({
        transport: "cli",
        chatId: `cli:${this.channelName}`,
        chatType: "dm",
        chatName: this.channelName,
        senderId: this.senderName,
        senderName: this.senderName,
        text,
        timestampMs: Date.now(),
        mentions: [],
        attachments,
      });
    }
    this.rl.close();
  }

  async fetchAttachment(attachment: InboundAttachment): Promise<Buffer> {
    return fs.readFileSync(attachment.id);
  }

  async stop(): Promise<void> {
    this.running = false;
    this.rl?.close();
    this.rl = null;
  }

  async send(_chatId: string, text: string): Promise<SendResult> {
    output.write(`\nclanker> ${text}\n\n`);
    return { success: true, timestampMs: Date.now() };
  }
}
