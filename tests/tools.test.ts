import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { JobScheduler } from "../src/scheduler.js";
import { buildChannelTools } from "../src/tools.js";

describe("channel tools", () => {
  it("supports read, write, edit, bash, and schedule cleanly inside workspace", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "clanker-tools-"));
    const sched = new JobScheduler(path.join(tmpDir, "jobs.json"), "America/New_York", {
      deliverMessage: async () => {},
      runAgentPrompt: async () => "",
    });
    const tools = buildChannelTools(
      ["read", "write", "edit", "bash", "schedule"],
      tmpDir,
      "shared-list",
      sched,
      "America/New_York",
    );
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));

    await byName.write.execute("c1", { path: "todo.md", content: "1. Buy stamps\n2. Call dentist\n" });
    const r1 = await byName.read.execute("c2", { path: "todo.md" });
    expect((r1.content[0] as { text: string }).text).toContain("1|1. Buy stamps");

    await byName.edit.execute("c3", {
      path: "todo.md",
      old_text: "1. Buy stamps",
      new_text: "1. Buy postage stamps",
    });
    expect(fs.readFileSync(path.join(tmpDir, "todo.md"), "utf8")).toContain("Buy postage stamps");

    const b1 = await byName.bash.execute("c4", { command: "echo hi-clanker" });
    expect((b1.content[0] as { text: string }).text).toBe("hi-clanker");

    const future = new Date(Date.now() + 60_000).toISOString();
    const s1 = await byName.schedule.execute("c5", {
      operation: "add",
      name: "Ping",
      schedule_kind: "once",
      run_at_iso: future,
      action_kind: "message",
      message: "hello",
    });
    expect((s1.content[0] as { text: string }).text).toContain('"created":true');
    expect(sched.listJobs("shared-list")).toHaveLength(1);

    const s2 = await byName.schedule.execute("c6", {
      operation: "update",
      id_or_name: "Ping",
      action_kind: "message",
      message: "hello updated",
    });
    expect((s2.content[0] as { text: string }).text).toContain('"updated":true');

    const s3 = await byName.schedule.execute("c7", { operation: "list" });
    const listText = (s3.content[0] as { text: string }).text;
    expect(listText).toContain("Active jobs (1):");
    expect(listText).toContain("hello updated");

    const s4 = await byName.schedule.execute("c8", {
      operation: "add",
      name: "Past job",
      schedule_kind: "once",
      run_at_iso: "2020-01-01T00:00:00Z",
      action_kind: "message",
      message: "nope",
    });
    expect(s4.isError).toBe(true);

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});
