import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import type { InboundHandler, SendResult, Transport } from "./types.js";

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
    output.write(`clanker CLI chat [${this.channelName}] — type /new, /status, /costs, or /exit\n\n`);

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

      await onMessage({
        transport: "cli",
        chatId: `cli:${this.channelName}`,
        chatType: "dm",
        chatName: this.channelName,
        senderId: this.senderName,
        senderName: this.senderName,
        text: trimmed,
        timestampMs: Date.now(),
        mentions: [],
      });
    }
    this.rl.close();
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
