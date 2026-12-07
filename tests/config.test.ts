import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";

describe("loadConfig", () => {
  it("loads YAML and preserves E.164 phone numbers from .env interpolation as strings", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "clanker-cfg-"));
    fs.writeFileSync(path.join(tmpDir, ".env"), "SIGNAL_ACCOUNT=+15550000000\n");
    fs.writeFileSync(path.join(tmpDir, "prompt.md"), "You are a concise assistant.\n");
    fs.writeFileSync(
      path.join(tmpDir, "config.yaml"),
      [
        "timezone: America/New_York",
        `dataDir: ${path.join(tmpDir, "data")}`,
        "signal:",
        "  httpUrl: http://127.0.0.1:8081",
        "  account: ${SIGNAL_ACCOUNT}",
        "channels:",
        "  - name: shared-list",
        "    kind: group",
        '    signalTarget: "group:ABC123"',
        "    workspaceDir: ./workspace",
        "    promptFile: ./prompt.md",
      ].join("\n") + "\n",
    );

    const prev = process.env.SIGNAL_ACCOUNT;
    delete process.env.SIGNAL_ACCOUNT;
    try {
      const cfg = loadConfig(path.join(tmpDir, "config.yaml"));
      expect(cfg.signal?.account).toBe("+15550000000");
      expect(cfg.defaults.model).toBe("gemini-3.5-flash-lite");
      expect(cfg.channels[0].workspaceDir).toBe(path.join(tmpDir, "workspace"));
    } finally {
      if (prev !== undefined) process.env.SIGNAL_ACCOUNT = prev;
      else delete process.env.SIGNAL_ACCOUNT;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
