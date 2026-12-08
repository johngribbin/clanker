import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { VoiceConfig } from "./config.js";
import type { InboundAttachment } from "./transports/types.js";

const execFileAsync = promisify(execFile);

export const MAX_VOICE_BYTES = 15 * 1024 * 1024;
const FFMPEG_TIMEOUT_MS = 30_000;
const WHISPER_TIMEOUT_MS = 120_000;

export type ExecFileFn = (
  file: string,
  args: string[],
  opts: { timeout: number; maxBuffer: number },
) => Promise<{ stdout: string; stderr: string }>;

export interface TranscribeOptions {
  execFileFn?: ExecFileFn;
}

const MIME_TO_EXT: Record<string, string> = {
  "audio/aac": ".aac",
  "audio/mp4": ".m4a",
  "audio/x-m4a": ".m4a",
  "audio/m4a": ".m4a",
  "audio/mpeg": ".mp3",
  "audio/mp3": ".mp3",
  "audio/ogg": ".ogg",
  "audio/opus": ".opus",
  "audio/wav": ".wav",
  "audio/x-wav": ".wav",
  "audio/webm": ".webm",
  "audio/flac": ".flac",
};

export function isAudioAttachment(att: InboundAttachment): boolean {
  if (att.voiceNote) return true;
  return att.contentType.toLowerCase().split(";")[0].trim().startsWith("audio/");
}

function extensionForAttachment(att: InboundAttachment): string {
  if (att.filename) {
    const ext = path.extname(att.filename).toLowerCase();
    if (/^\.[a-z0-9]{2,5}$/.test(ext)) return ext;
  }
  const base = att.contentType.toLowerCase().split(";")[0].trim();
  return MIME_TO_EXT[base] ?? ".aac";
}

/**
 * Local-only voice transcription via `ffmpeg` -> `whisper-cli` (whisper.cpp).
 * Raw audio never leaves the host and temp files are removed immediately after transcription.
 */
export async function transcribeAudio(
  audio: Buffer,
  attachment: InboundAttachment,
  cfg: Partial<VoiceConfig> = {},
  opts: TranscribeOptions = {},
): Promise<string> {
  if (audio.byteLength === 0) throw new Error("Audio attachment is empty.");
  if (audio.byteLength > MAX_VOICE_BYTES) {
    throw new Error(`Audio attachment exceeds ${Math.round(MAX_VOICE_BYTES / 1024 / 1024)} MB limit.`);
  }
  if (!cfg.modelPath) {
    throw new Error("voice.modelPath must be set in config.yaml (e.g. ~/.clanker/models/ggml-base.en.bin).");
  }

  const run: ExecFileFn =
    opts.execFileFn ??
    (async (file, args, execOpts) => {
      const res = await execFileAsync(file, args, execOpts);
      return { stdout: String(res.stdout), stderr: String(res.stderr) };
    });

  const whisperBin = cfg.whisperBin || "whisper-cli";
  const language = cfg.language || "en";
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "clanker-voice-"));
  const inputPath = path.join(tmpDir, `input${extensionForAttachment(attachment)}`);
  const wavPath = path.join(tmpDir, "input.wav");

  try {
    fs.writeFileSync(inputPath, audio);

    await run(
      "ffmpeg",
      ["-y", "-i", inputPath, "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", wavPath],
      { timeout: FFMPEG_TIMEOUT_MS, maxBuffer: 1024 * 1024 },
    );

    const { stdout } = await run(
      whisperBin,
      ["-m", cfg.modelPath, "-l", language, "-nt", "-np", "-f", wavPath],
      { timeout: WHISPER_TIMEOUT_MS, maxBuffer: 1024 * 1024 },
    );

    const transcript = stdout.replace(/\s+/g, " ").trim();
    if (!transcript) {
      throw new Error("whisper-cli returned an empty transcript.");
    }
    return transcript;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
