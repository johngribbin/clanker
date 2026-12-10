import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import YAML from "yaml";
import { z } from "zod";

export const ToolNameSchema = z.enum(["read", "write", "edit", "bash", "schedule", "web_search"]);
export type ToolName = z.infer<typeof ToolNameSchema>;

export const ThinkingLevelSchema = z.enum(["off", "minimal", "low", "medium", "high"]);
export type ThinkingLevel = z.infer<typeof ThinkingLevelSchema>;

export const BudgetSchema = z.object({
  dailyUsd: z.number().positive().default(1.0),
  monthlyUsd: z.number().positive().default(5.0),
  warnAtFraction: z.number().min(0).max(1).default(0.8),
});

export const DefaultsSchema = z.object({
  provider: z.string().default("google"),
  model: z.string().default("gemini-3.5-flash-lite"),
  fallbackModels: z.array(z.string()).default(["gemini-3.1-flash-lite", "gemini-3-flash-preview"]),
  thinkingLevel: ThinkingLevelSchema.default("off"),
  idleResetMinutes: z.number().int().min(5).default(360),
  maxContextTokens: z.number().int().min(2000).default(24000),
  maxMessages: z.number().int().min(4).default(24),
  pruneToolOutputChars: z.number().int().min(200).default(1500),
  keepRecentToolResults: z.number().int().min(1).default(2),
});

export const VoiceConfigSchema = z.object({
  enabled: z.boolean().default(false),
  whisperBin: z.string().default("whisper-cli"),
  modelPath: z.string().optional(),
  language: z.string().default("en"),
});
export type VoiceConfig = z.infer<typeof VoiceConfigSchema>;

export const ImagesConfigSchema = z.object({
  enabled: z.boolean().default(true),
  maxBytes: z.number().int().min(100_000).default(10 * 1024 * 1024),
  maxPerMessage: z.number().int().min(1).max(10).default(4),
});
export type ImagesConfig = z.infer<typeof ImagesConfigSchema>;

export const SignalConfigSchema = z.object({
  httpUrl: z.string().url().default("http://127.0.0.1:8081"),
  account: z.string().min(1),
  healthCheckIntervalSeconds: z.number().int().min(10).default(60),
  sseStaleThresholdSeconds: z.number().int().min(30).default(180),
});

export const ChannelConfigSchema = z.object({
  name: z.string().min(1),
  kind: z.enum(["dm", "group"]),
  /** Signal target: `group:<base64-id>` for groups, or E.164 / UUID for DMs */
  signalTarget: z.string().optional(),
  /** Allowed sender E.164 numbers or Signal UUIDs (`["*"]` allows all) */
  allowedSenders: z.array(z.string()).default(["*"]),
  /** If true in a group, only respond when the bot itself is @mentioned */
  requireMention: z.boolean().default(false),
  /** If true in a group, stay completely silent whenever a human @mentions another human */
  silentOnOtherMention: z.boolean().default(false),
  /** Working directory scoped to this channel */
  workspaceDir: z.string().min(1),
  /** Path to lean markdown system prompt for this channel */
  promptFile: z.string().min(1),
  /** Optional short markdown memory files appended to system prompt (budgeted) */
  memoryFiles: z.array(z.string()).default([]),
  /** Optional max chars loaded from memoryFiles combined */
  maxMemoryChars: z.number().int().min(200).default(4000),
  provider: z.string().optional(),
  model: z.string().optional(),
  fallbackModels: z.array(z.string()).optional(),
  thinkingLevel: ThinkingLevelSchema.optional(),
  tools: z.array(ToolNameSchema).default(["read", "edit", "write", "bash", "schedule"]),
  idleResetMinutes: z.number().int().min(5).optional(),
  maxContextTokens: z.number().int().min(2000).optional(),
  maxMessages: z.number().int().min(4).optional(),
});

export const ClankerConfigSchema = z.object({
  timezone: z.string().default("America/New_York"),
  dataDir: z.string().default("~/.clanker/data"),
  budget: BudgetSchema.default({}),
  defaults: DefaultsSchema.default({}),
  voice: VoiceConfigSchema.default({}),
  images: ImagesConfigSchema.default({}),
  signal: SignalConfigSchema.optional(),
  channels: z.array(ChannelConfigSchema).min(1),
});

export type ChannelConfig = z.infer<typeof ChannelConfigSchema>;
export type ClankerConfig = z.infer<typeof ClankerConfigSchema>;

export function expandPath(p: string, baseDir?: string): string {
  if (p.startsWith("~/") || p === "~") {
    return path.join(os.homedir(), p.slice(1));
  }
  if (path.isAbsolute(p)) return p;
  return baseDir ? path.resolve(baseDir, p) : path.resolve(p);
}

/**
 * Expand `${ENV_VAR}` placeholders in strings using `process.env`.
 * Throws if a referenced variable is missing so misconfiguration fails fast.
 */
function interpolateEnvString(raw: string): string {
  return raw.replace(/\$\{([A-Z0-9_]+)\}/g, (_, key: string) => {
    const val = process.env[key];
    if (val === undefined || val === "") {
      throw new Error(`Missing required environment variable: ${key}`);
    }
    return val;
  });
}

function interpolateEnvDeep(val: unknown): unknown {
  if (typeof val === "string") return interpolateEnvString(val);
  if (Array.isArray(val)) return val.map(interpolateEnvDeep);
  if (val && typeof val === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val)) {
      out[k] = interpolateEnvDeep(v);
    }
    return out;
  }
  return val;
}

export function loadDotEnv(envPath: string): void {
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, "utf8").split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!(key in process.env)) {
      process.env[key] = val;
    }
  }
}

export function loadConfig(configPath: string): ClankerConfig {
  const absConfigPath = expandPath(configPath);
  const configDir = path.dirname(absConfigPath);
  // Load sibling .env if present (never overwrites explicit env vars)
  loadDotEnv(path.join(configDir, ".env"));

  const raw = fs.readFileSync(absConfigPath, "utf8");
  const parsed = interpolateEnvDeep(YAML.parse(raw));
  const cfg = ClankerConfigSchema.parse(parsed);

  // Resolve all paths relative to config directory or ~
  cfg.dataDir = expandPath(cfg.dataDir, configDir);
  if (cfg.voice.modelPath) {
    cfg.voice.modelPath = expandPath(cfg.voice.modelPath, configDir);
  }
  cfg.channels = cfg.channels.map((ch) => ({
    ...ch,
    workspaceDir: expandPath(ch.workspaceDir, configDir),
    promptFile: expandPath(ch.promptFile, configDir),
    memoryFiles: ch.memoryFiles.map((m) => expandPath(m, configDir)),
  }));

  return cfg;
}

export function resolveChannelSettings(cfg: ClankerConfig, ch: ChannelConfig) {
  return {
    provider: ch.provider ?? cfg.defaults.provider,
    model: ch.model ?? cfg.defaults.model,
    fallbackModels: ch.fallbackModels ?? cfg.defaults.fallbackModels,
    thinkingLevel: ch.thinkingLevel ?? cfg.defaults.thinkingLevel,
    idleResetMinutes: ch.idleResetMinutes ?? cfg.defaults.idleResetMinutes,
    maxContextTokens: ch.maxContextTokens ?? cfg.defaults.maxContextTokens,
    maxMessages: ch.maxMessages ?? cfg.defaults.maxMessages,
    pruneToolOutputChars: cfg.defaults.pruneToolOutputChars,
    keepRecentToolResults: cfg.defaults.keepRecentToolResults,
  };
}
