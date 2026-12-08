import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { isAudioAttachment, transcribeAudio, type ExecFileFn } from "../src/transcribe.js";
import type { InboundAttachment } from "../src/transports/types.js";

const sampleAtt: InboundAttachment = {
  id: "att-123",
  contentType: "audio/aac",
  size: 16,
  voiceNote: true,
};

describe("local voice transcription", () => {
  it("detects audio attachments", () => {
    expect(isAudioAttachment(sampleAtt)).toBe(true);
    expect(isAudioAttachment({ id: "2", contentType: "audio/ogg; codecs=opus" })).toBe(true);
    expect(isAudioAttachment({ id: "3", contentType: "image/png" })).toBe(false);
  });

  it("converts audio with ffmpeg, runs whisper-cli locally, and deletes temp files", async () => {
    const calls: Array<{ file: string; args: string[] }> = [];
    let tmpDirSeen = "";

    const fakeExec: ExecFileFn = async (file, args) => {
      calls.push({ file, args });
      if (file === "ffmpeg") {
        const inputPath = args[args.indexOf("-i") + 1];
        const wavPath = args[args.length - 1];
        tmpDirSeen = path.dirname(inputPath);
        expect(fs.existsSync(inputPath)).toBe(true);
        fs.writeFileSync(wavPath, "RIFF-fake-wav");
        return { stdout: "", stderr: "" };
      }
      return { stdout: "  Remind me to buy coffee beans tomorrow.\n", stderr: "" };
    };

    const transcript = await transcribeAudio(
      Buffer.from("fake-aac-audio"),
      sampleAtt,
      { whisperBin: "whisper-cli", modelPath: "/models/ggml-base.en.bin", language: "en" },
      { execFileFn: fakeExec },
    );

    expect(transcript).toBe("Remind me to buy coffee beans tomorrow.");
    expect(calls).toHaveLength(2);
    expect(calls[0].file).toBe("ffmpeg");
    expect(calls[0].args).toContain("16000");
    expect(calls[1].file).toBe("whisper-cli");
    expect(calls[1].args).toEqual([
      "-m",
      "/models/ggml-base.en.bin",
      "-l",
      "en",
      "-nt",
      "-np",
      "-f",
      path.join(tmpDirSeen, "input.wav"),
    ]);
    // Temp directory with raw audio must be wiped immediately after transcription
    expect(fs.existsSync(tmpDirSeen)).toBe(false);
  });

  it("fails cleanly if modelPath is missing", async () => {
    await expect(
      transcribeAudio(Buffer.from("audio"), sampleAtt, {}),
    ).rejects.toThrow("voice.modelPath");
  });
});
