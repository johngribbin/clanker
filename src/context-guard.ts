import fs from "node:fs";

export interface SimpleMessage {
  role: string;
  content: unknown;
  toolName?: string;
  [key: string]: unknown;
}

export interface ContextGuardOptions {
  idleResetMinutes: number;
  maxContextTokens: number;
  maxMessages: number;
  pruneToolOutputChars: number;
  keepRecentToolResults: number;
}

/**
 * Rough token estimator (~4 chars per token). Used strictly as a fast local
 * guardrail before sending requests; real token counts come from provider usage.
 */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export function extractMessageTextLength(content: unknown): number {
  if (typeof content === "string") return content.length;
  if (Array.isArray(content)) {
    let total = 0;
    for (const part of content) {
      if (typeof part === "string") total += part.length;
      else if (part && typeof part === "object") {
        const obj = part as Record<string, unknown>;
        if (obj.type === "image") total += 4000; // ~1,000 estimated tokens (providers tokenize by tiles, not base64 bytes)
        else if (typeof obj.text === "string") total += obj.text.length;
        else if (typeof obj.thinking === "string") total += obj.thinking.length;
        else total += JSON.stringify(obj).length;
      }
    }
    return total;
  }
  if (content && typeof content === "object") {
    return JSON.stringify(content).length;
  }
  return 0;
}

export function estimateMessagesTokens(messages: ReadonlyArray<SimpleMessage>): number {
  let chars = 0;
  for (const m of messages) {
    chars += extractMessageTextLength(m.content) + 32;
  }
  return Math.ceil(chars / 4);
}

export function shouldResetForIdle(
  lastActivityMs: number | null,
  idleResetMinutes: number,
  nowMs = Date.now(),
): boolean {
  if (lastActivityMs === null) return false;
  return nowMs - lastActivityMs >= idleResetMinutes * 60 * 1000;
}

/**
 * Deterministically prune stale large tool results (e.g. old 13KB reads of todo.md
 * or 50KB JSON dumps) while keeping the most recent `keepRecentToolResults` verbatim.
 * Zero LLM calls.
 */
export function pruneOldToolOutputs<T extends SimpleMessage>(
  messages: ReadonlyArray<T>,
  pruneThresholdChars: number,
  keepRecentToolResults: number,
): { messages: T[]; prunedCount: number; reclaimedChars: number } {
  const toolIndices: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    const role = messages[i].role;
    if (role === "toolResult" || role === "tool") {
      toolIndices.push(i);
    }
  }

  const protectedIndices = new Set(toolIndices.slice(-Math.max(0, keepRecentToolResults)));
  let prunedCount = 0;
  let reclaimedChars = 0;

  const out = messages.map((msg, idx) => {
    if ((msg.role !== "toolResult" && msg.role !== "tool") || protectedIndices.has(idx)) {
      return msg;
    }
    const len = extractMessageTextLength(msg.content);
    if (len <= pruneThresholdChars) return msg;

    prunedCount += 1;
    reclaimedChars += len;
    const label = msg.toolName ? ` from ${msg.toolName}` : "";
    const stub = `[pruned older tool output (${len.toLocaleString()} chars${label}) to preserve context budget — re-run tool if needed]`;

    if (Array.isArray(msg.content)) {
      return { ...msg, content: [{ type: "text", text: stub }] };
    }
    return { ...msg, content: stub };
  });

  return { messages: out, prunedCount, reclaimedChars };
}

/**
 * Strip raw base64 image blocks from earlier user turns while preserving images
 * attached to the active (most recent) user turn. Prevents re-paying image tokens
 * on subsequent messages in the same session.
 */
export function pruneOldImages<T extends SimpleMessage>(
  messages: ReadonlyArray<T>,
): { messages: T[]; prunedCount: number } {
  let lastUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "user") {
      lastUserIdx = i;
      break;
    }
  }

  let prunedCount = 0;
  const out = messages.map((msg, idx) => {
    if (msg.role !== "user" || idx >= lastUserIdx || !Array.isArray(msg.content)) {
      return msg;
    }
    let changed = false;
    const nextContent = msg.content.map((part) => {
      if (part && typeof part === "object" && (part as Record<string, unknown>).type === "image") {
        prunedCount += 1;
        changed = true;
        return { type: "text", text: "[earlier image attachment omitted to save tokens]" };
      }
      return part;
    });
    return changed ? { ...msg, content: nextContent } : msg;
  });

  return { messages: out, prunedCount };
}

/**
 * Trim oldest turns to stay within both `maxMessages` and `maxContextTokens`.
 * Always starts on a `user` turn boundary so tool-call / tool-result pairs stay valid.
 */
export function enforceContextBudget<T extends SimpleMessage>(
  messages: ReadonlyArray<T>,
  opts: ContextGuardOptions,
  systemPromptTokens = 0,
): {
  messages: T[];
  trimmedMessages: number;
  prunedTools: number;
  prunedImages: number;
  reclaimedChars: number;
} {
  const prunedImg = pruneOldImages(messages);
  const pruned = pruneOldToolOutputs(
    prunedImg.messages,
    opts.pruneToolOutputChars,
    opts.keepRecentToolResults,
  );
  let current = pruned.messages;
  const startLen = current.length;

  const findNextUserBoundary = (arr: T[], minDrop: number): number => {
    for (let i = minDrop; i < arr.length; i++) {
      if (arr[i].role === "user") return i;
    }
    return arr.length;
  };

  // 1. Enforce message count cap
  if (current.length > opts.maxMessages) {
    const cut = findNextUserBoundary(current, current.length - opts.maxMessages);
    if (cut > 0 && cut < current.length) {
      current = current.slice(cut);
    }
  }

  // 2. Enforce token cap
  const tokenBudget = Math.max(1000, opts.maxContextTokens - systemPromptTokens);
  while (current.length > 2 && estimateMessagesTokens(current) > tokenBudget) {
    const cut = findNextUserBoundary(current, 1);
    if (cut <= 0 || cut >= current.length) break;
    current = current.slice(cut);
  }

  return {
    messages: current,
    trimmedMessages: startLen - current.length,
    prunedTools: pruned.prunedCount,
    prunedImages: prunedImg.prunedCount,
    reclaimedChars: pruned.reclaimedChars,
  };
}

/**
 * Format deterministic local date/time header so the model never computes
 * weekdays or DST offsets in its head.
 */
export function formatLocalClock(timezone: string, now = new Date()): string {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZoneName: "short",
  });
  return `${fmt.format(now)} (${timezone})`;
}

/**
 * Assemble a channel's lean system prompt from its prompt file + optional bounded memory files.
 */
export function loadChannelSystemPrompt(
  promptFile: string,
  memoryFiles: string[],
  maxMemoryChars: number,
  workspaceDir: string,
  timezone: string,
  now = new Date(),
): string {
  const basePrompt = fs.existsSync(promptFile)
    ? fs.readFileSync(promptFile, "utf8").trim()
    : "You are a concise personal assistant.";

  const memoryParts: string[] = [];
  let remaining = maxMemoryChars;
  for (const mf of memoryFiles) {
    if (remaining <= 0 || !fs.existsSync(mf)) continue;
    const raw = fs.readFileSync(mf, "utf8").trim();
    if (!raw) continue;
    const slice = raw.length > remaining ? `${raw.slice(0, remaining)}\n...[truncated]` : raw;
    memoryParts.push(slice);
    remaining -= slice.length;
  }

  const sections = [
    basePrompt,
    `## Runtime\n- Current time: ${formatLocalClock(timezone, now)}\n- Working directory: ${workspaceDir}\n- Always use absolute paths inside your workspace. Keep replies concise.`,
  ];

  if (memoryParts.length > 0) {
    sections.push(`## Memory\n${memoryParts.join("\n\n---\n\n")}`);
  }

  return sections.join("\n\n");
}
