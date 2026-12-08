export interface MentionInfo {
  number?: string;
  uuid?: string;
  start?: number;
  length?: number;
}

export interface InboundAttachment {
  id: string;
  contentType: string;
  filename?: string;
  size?: number;
  voiceNote?: boolean;
}

export interface InboundMessage {
  transport: "signal" | "cli";
  /** Target ID used to reply back (`group:<id>` or E.164/UUID or `cli:<channel>`) */
  chatId: string;
  chatType: "dm" | "group";
  chatName?: string;
  senderId: string;
  senderUuid?: string;
  senderName: string;
  text: string;
  timestampMs: number;
  mentions: MentionInfo[];
  replyToText?: string;
  attachments?: InboundAttachment[];
}

export interface SendResult {
  success: boolean;
  timestampMs?: number;
  error?: string;
}

export type InboundHandler = (msg: InboundMessage) => Promise<void>;

export interface Transport {
  readonly name: string;
  start(onMessage: InboundHandler): Promise<void>;
  stop(): Promise<void>;
  send(chatId: string, text: string): Promise<SendResult>;
  sendTyping?(chatId: string): Promise<void>;
  fetchAttachment?(attachment: InboundAttachment, msg: InboundMessage): Promise<Buffer>;
}
