import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { CronExpressionParser } from "cron-parser";

const execFileAsync = promisify(execFile);

export type JobSchedule =
  | { kind: "cron"; expr: string }
  | { kind: "once"; runAtIso: string };

/**
 * Two-tier scheduler job:
 * - `message` (Tier 0): Static text sent straight to the transport — ZERO LLM calls, $0.00!
 * - `script`  (Tier 1a): Deterministic local command whose stdout is posted to the transport — $0.00!
 * - `agent`   (Tier 1b): Fresh isolated one-shot Pi agent prompt — only when reasoning is needed.
 */
export type JobAction =
  | { kind: "message"; text: string }
  | { kind: "script"; command: string; args?: string[]; cwd?: string }
  | { kind: "agent"; prompt: string };

export interface ScheduledJob {
  id: string;
  name: string;
  channel: string;
  enabled: boolean;
  schedule: JobSchedule;
  action: JobAction;
  createdAtIso: string;
  lastRunAtIso?: string;
  nextRunAtIso?: string;
  runCount: number;
}

export interface JobStoreData {
  version: 1;
  jobs: ScheduledJob[];
}

export interface SchedulerCallbacks {
  deliverMessage: (channelName: string, text: string) => Promise<void>;
  runAgentPrompt: (channelName: string, prompt: string) => Promise<string>;
  onLog?: (level: "info" | "warn" | "error", msg: string) => void;
}

export function computeNextRunIso(
  schedule: JobSchedule,
  timezone: string,
  fromDate = new Date(),
): string | undefined {
  if (schedule.kind === "once") {
    const t = Date.parse(schedule.runAtIso);
    if (Number.isNaN(t)) return undefined;
    return t > fromDate.getTime() ? new Date(t).toISOString() : undefined;
  }
  const interval = CronExpressionParser.parse(schedule.expr, {
    currentDate: fromDate,
    tz: timezone,
  });
  return interval.next().toDate().toISOString();
}

export class JobScheduler {
  private readonly storePath: string;
  private readonly timezone: string;
  private readonly callbacks: SchedulerCallbacks;
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;
  private jobs: ScheduledJob[] = [];

  constructor(storePath: string, timezone: string, callbacks: SchedulerCallbacks) {
    this.storePath = storePath;
    this.timezone = timezone;
    this.callbacks = callbacks;
    this.load();
  }

  private log(level: "info" | "warn" | "error", msg: string): void {
    this.callbacks.onLog?.(level, msg);
  }

  load(): void {
    if (!fs.existsSync(this.storePath)) {
      this.jobs = [];
      return;
    }
    const raw = JSON.parse(fs.readFileSync(this.storePath, "utf8")) as JobStoreData;
    const now = new Date();
    this.jobs = (raw.jobs ?? []).map((j) => {
      if (j.enabled && !j.nextRunAtIso) {
        return { ...j, nextRunAtIso: computeNextRunIso(j.schedule, this.timezone, now) };
      }
      return j;
    });
  }

  save(): void {
    fs.mkdirSync(path.dirname(this.storePath), { recursive: true });
    const tmp = `${this.storePath}.tmp`;
    const payload: JobStoreData = { version: 1, jobs: this.jobs };
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, this.storePath);
  }

  listJobs(channel?: string): ScheduledJob[] {
    return this.jobs
      .filter((j) => !channel || j.channel === channel)
      .map((j) => ({ ...j }));
  }

  addJob(input: {
    name: string;
    channel: string;
    schedule: JobSchedule;
    action: JobAction;
    enabled?: boolean;
  }): ScheduledJob {
    const now = new Date();
    const enabled = input.enabled ?? true;
    const nextRunAtIso = enabled
      ? computeNextRunIso(input.schedule, this.timezone, now)
      : undefined;

    if (enabled && !nextRunAtIso) {
      throw new Error(`Schedule for "${input.name}" has no future run time`);
    }

    const job: ScheduledJob = {
      id: crypto.randomBytes(6).toString("hex"),
      name: input.name,
      channel: input.channel,
      enabled,
      schedule: input.schedule,
      action: input.action,
      createdAtIso: now.toISOString(),
      nextRunAtIso,
      runCount: 0,
    };
    this.jobs.push(job);
    this.save();
    return { ...job };
  }

  removeJob(idOrName: string, channel?: string): ScheduledJob | null {
    const idx = this.jobs.findIndex(
      (j) =>
        (!channel || j.channel === channel) &&
        (j.id === idOrName || j.name.toLowerCase() === idOrName.toLowerCase()),
    );
    if (idx === -1) return null;
    const [removed] = this.jobs.splice(idx, 1);
    this.save();
    return removed;
  }

  updateJob(
    idOrName: string,
    patch: {
      name?: string;
      schedule?: JobSchedule;
      action?: JobAction;
      enabled?: boolean;
    },
    channel?: string,
  ): ScheduledJob | null {
    const job = this.jobs.find(
      (j) =>
        (!channel || j.channel === channel) &&
        (j.id === idOrName || j.name.toLowerCase() === idOrName.toLowerCase()),
    );
    if (!job) return null;

    const nextSchedule = patch.schedule ?? job.schedule;
    const nextEnabled = patch.enabled ?? job.enabled;
    const nextRunAtIso = nextEnabled
      ? computeNextRunIso(nextSchedule, this.timezone, new Date())
      : undefined;

    if (nextEnabled && !nextRunAtIso) {
      throw new Error(`Updated schedule for "${patch.name ?? job.name}" has no future run time`);
    }

    if (patch.name !== undefined) job.name = patch.name;
    job.schedule = nextSchedule;
    if (patch.action !== undefined) job.action = patch.action;
    job.enabled = nextEnabled;
    job.nextRunAtIso = nextRunAtIso;
    this.save();
    return { ...job };
  }

  start(intervalMs = 15_000): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, intervalMs);
    this.timer.unref?.();
    void this.tick();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async tick(now = new Date()): Promise<string[]> {
    if (this.ticking) return [];
    this.ticking = true;
    const executed: string[] = [];
    try {
      const nowMs = now.getTime();
      for (const job of this.jobs) {
        if (!job.enabled || !job.nextRunAtIso) continue;
        const dueMs = Date.parse(job.nextRunAtIso);
        if (Number.isNaN(dueMs) || dueMs > nowMs) continue;

        // Advance nextRunAt BEFORE execution to guarantee no duplicate fires on slow runs
        job.lastRunAtIso = now.toISOString();
        job.runCount += 1;
        if (job.schedule.kind === "once") {
          job.enabled = false;
          job.nextRunAtIso = undefined;
        } else {
          job.nextRunAtIso = computeNextRunIso(job.schedule, this.timezone, now);
        }
        this.save();

        try {
          await this.executeJob(job);
          executed.push(job.id);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          this.log("error", `Job "${job.name}" (${job.id}) failed: ${message}`);
        }
      }
    } finally {
      this.ticking = false;
    }
    return executed;
  }

  private async executeJob(job: ScheduledJob): Promise<void> {
    if (job.action.kind === "message") {
      this.log("info", `[scheduler] Tier-0 static reminder (0 tokens): ${job.name} -> ${job.channel}`);
      await this.callbacks.deliverMessage(job.channel, job.action.text);
      return;
    }

    if (job.action.kind === "script") {
      this.log("info", `[scheduler] Tier-1a script job (0 tokens): ${job.name} -> ${job.channel}`);
      const { stdout } = await execFileAsync(job.action.command, job.action.args ?? [], {
        cwd: job.action.cwd,
        timeout: 60_000,
        maxBuffer: 1024 * 1024,
      });
      const out = stdout.trim();
      if (out) {
        await this.callbacks.deliverMessage(job.channel, out);
      }
      return;
    }

    this.log("info", `[scheduler] Tier-1b one-shot agent job: ${job.name} -> ${job.channel}`);
    const reply = await this.callbacks.runAgentPrompt(job.channel, job.action.prompt);
    if (reply.trim()) {
      await this.callbacks.deliverMessage(job.channel, reply.trim());
    }
  }
}
