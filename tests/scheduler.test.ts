import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { JobScheduler } from "../src/scheduler.js";

describe("JobScheduler (two-tier zero-LLM)", () => {
  it("fires Tier-0 static reminders with zero LLM calls and disables one-shots", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "clanker-sched-"));
    const storePath = path.join(tmpDir, "jobs.json");

    const delivered: Array<{ ch: string; text: string }> = [];
    let agentCalls = 0;

    const scheduler = new JobScheduler(storePath, "America/New_York", {
      deliverMessage: async (ch, text) => {
        delivered.push({ ch, text });
      },
      runAgentPrompt: async (_ch, prompt) => {
        agentCalls += 1;
        return `agent:${prompt}`;
      },
    });

    const future = new Date(Date.now() + 5_000);
    const staticJob = scheduler.addJob({
      name: "Vitamins",
      channel: "personal-dm",
      schedule: { kind: "once", runAtIso: future.toISOString() },
      action: { kind: "message", text: "Take your morning vitamins" },
    });

    const dynamicJob = scheduler.addJob({
      name: "Daily list",
      channel: "shared-list",
      schedule: { kind: "cron", expr: "0 8 * * *" },
      action: { kind: "agent", prompt: "Post today's list" },
    });

    // Tick after one-shot is due
    const ran = await scheduler.tick(new Date(future.getTime() + 1_000));
    expect(ran).toEqual([staticJob.id]);
    expect(delivered).toEqual([{ ch: "personal-dm", text: "Take your morning vitamins" }]);
    expect(agentCalls).toBe(0);

    // One-shot is now disabled; cron job remains enabled
    const jobs = scheduler.listJobs();
    expect(jobs.find((j) => j.id === staticJob.id)?.enabled).toBe(false);
    expect(jobs.find((j) => j.id === dynamicJob.id)?.enabled).toBe(true);

    // Update works by id or name and recomputes nextRunAtIso
    const updated = scheduler.updateJob(
      "Daily list",
      { schedule: { kind: "cron", expr: "30 6 * * *" }, action: { kind: "agent", prompt: "Updated prompt" } },
      "shared-list",
    );
    expect(updated?.id).toBe(dynamicJob.id);
    expect(updated?.schedule).toEqual({ kind: "cron", expr: "30 6 * * *" });
    expect(updated?.action).toEqual({ kind: "agent", prompt: "Updated prompt" });
    expect(updated?.nextRunAtIso).toBeTruthy();

    // Remove works by name or id
    expect(scheduler.removeJob("Daily list", "shared-list")?.id).toBe(dynamicJob.id);
    expect(scheduler.listJobs()).toHaveLength(1);

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});
