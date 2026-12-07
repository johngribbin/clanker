#!/usr/bin/env node
import path from "node:path";
import os from "node:os";
import process from "node:process";
import { loadConfig, resolveChannelSettings } from "./config.js";
import { estimateTokens, loadChannelSystemPrompt } from "./context-guard.js";
import { CostLedger } from "./ledger.js";
import { PiChannelRunner } from "./pi-runner.js";
import { ChannelRouter } from "./router.js";
import { JobScheduler } from "./scheduler.js";
import { CliTransport } from "./transports/cli.js";
import { SignalTransport } from "./transports/signal.js";

function log(level: "info" | "warn" | "error", msg: string): void {
  const ts = new Date().toISOString();
  const line = `${ts} [${level.toUpperCase()}] ${msg}`;
  if (level === "error") console.error(line);
  else console.log(line);
}

function getFlag(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

function defaultConfigPath(): string {
  return process.env.CLANKER_CONFIG ?? path.join(os.homedir(), ".clanker", "config", "config.yaml");
}

function printHelp(): void {
  console.log(`clanker — minimal, token-disciplined personal agent built on Pi (pi.dev)

Usage:
  clanker run [--config <path>]             Run Signal gateway + two-tier scheduler
  clanker chat <channel> [--config <path>]  Interactive local CLI chat against a channel
  clanker check [--config <path>]           Validate config, prompt token budgets, and Signal health
  clanker stats [--days <n>] [--config <p>] Show SQLite token/cost ledger summary
  clanker jobs [--config <path>]            List scheduled jobs (Tier-0 $0 vs Tier-1)
`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const cmd = args[0];

  if (!cmd || cmd === "-h" || cmd === "--help") {
    printHelp();
    return;
  }

  const configPath = getFlag(args, "--config") ?? defaultConfigPath();
  const cfg = loadConfig(configPath);
  const ledger = new CostLedger(path.join(cfg.dataDir, "ledger.db"));

  if (cmd === "stats") {
    const days = Number(getFlag(args, "--days") ?? "30");
    const sinceMs = Date.now() - days * 86_400_000;
    const summary = ledger.summarize(sinceMs);
    const budget = ledger.checkBudget(cfg.budget.dailyUsd, cfg.budget.monthlyUsd);

    console.log(`=== Clanker Cost Ledger (last ${days} days) ===`);
    console.log(`Total calls:   ${summary.totalCalls}`);
    console.log(
      `Tokens:        ${summary.totalInputTokens.toLocaleString()} in | ${summary.totalCachedTokens.toLocaleString()} cached | ${summary.totalOutputTokens.toLocaleString()} out`,
    );
    console.log(`Total cost:    $${summary.totalCostUsd.toFixed(4)}`);
    console.log(
      `Budget status: today $${budget.dailySpendUsd.toFixed(4)}/$${budget.dailyLimitUsd.toFixed(2)} | month $${budget.monthlySpendUsd.toFixed(4)}/$${budget.monthlyLimitUsd.toFixed(2)} (${budget.allowed ? "OK" : "BLOCKED"})`,
    );
    if (summary.byChannel.length > 0) {
      console.log("\nBy channel:");
      for (const row of summary.byChannel) {
        console.log(
          `  ${row.channel.padEnd(18)} ${row.model.padEnd(24)} calls=${String(row.calls).padStart(4)}  cost=$${row.costUsd.toFixed(4)}`,
        );
      }
    }
    ledger.close();
    return;
  }

  if (cmd === "jobs") {
    const scheduler = new JobScheduler(path.join(cfg.dataDir, "jobs.json"), cfg.timezone, {
      deliverMessage: async () => {},
      runAgentPrompt: async () => "",
    });
    const jobs = scheduler.listJobs();
    console.log(`=== Scheduled Jobs (${jobs.length}) ===`);
    for (const j of jobs) {
      const tier = j.action.kind === "message" ? "Tier-0 ($0)" : `Tier-1 (${j.action.kind})`;
      const status = j.enabled ? "ON " : "OFF";
      console.log(`  [${status}] ${j.id} | ${j.channel.padEnd(16)} | ${tier.padEnd(14)} | ${j.name} | next=${j.nextRunAtIso ?? "-"}`);
    }
    ledger.close();
    return;
  }

  if (cmd === "check") {
    console.log(`Config OK: ${configPath}`);
    console.log(`Timezone:  ${cfg.timezone}`);
    console.log(`Data dir:  ${cfg.dataDir}`);
    console.log(`Budget:    $${cfg.budget.dailyUsd}/day, $${cfg.budget.monthlyUsd}/month`);
    console.log("\nChannels & baseline system prompt size:");
    for (const ch of cfg.channels) {
      const s = resolveChannelSettings(cfg, ch);
      const sysPrompt = loadChannelSystemPrompt(
        ch.promptFile,
        ch.memoryFiles,
        ch.maxMemoryChars,
        ch.workspaceDir,
        cfg.timezone,
      );
      const tokens = estimateTokens(sysPrompt);
      console.log(
        `  ${ch.name.padEnd(18)} ${ch.kind.padEnd(5)} model=${s.provider}/${s.model}  prompt=~${tokens} tok  tools=[${ch.tools.join(",")}]`,
      );
    }
    if (cfg.signal) {
      const sig = new SignalTransport({ httpUrl: cfg.signal.httpUrl, account: cfg.signal.account });
      const ok = await sig.checkHealth();
      console.log(`\nSignal daemon (${cfg.signal.httpUrl}): ${ok ? "REACHABLE ✓" : "UNREACHABLE ✗"}`);
    }
    const hasGoogleKey = Boolean(process.env.GEMINI_API_KEY ?? process.env.GOOGLE_API_KEY);
    console.log(`Google API key in env: ${hasGoogleKey ? "SET ✓" : "NOT SET"}`);
    ledger.close();
    return;
  }

  if (cmd === "chat") {
    const channelName = args[1];
    const channel = cfg.channels.find((c) => c.name === channelName);
    if (!channel) {
      console.error(
        `Unknown channel "${channelName ?? ""}". Available: ${cfg.channels.map((c) => c.name).join(", ")}`,
      );
      process.exitCode = 1;
      ledger.close();
      return;
    }

    const transport = new CliTransport(channel.name);
    let runner!: PiChannelRunner;
    const scheduler = new JobScheduler(path.join(cfg.dataDir, "jobs.json"), cfg.timezone, {
      deliverMessage: async (_ch, text) => {
        await transport.send(`cli:${channel.name}`, text);
      },
      runAgentPrompt: async (chName, prompt) => {
        const target = cfg.channels.find((c) => c.name === chName);
        if (!target) return "";
        return runner.runOneShot(target, prompt);
      },
      onLog: log,
    });
    runner = new PiChannelRunner(cfg, ledger, scheduler, log);
    const router = new ChannelRouter({
      config: cfg,
      transport,
      executor: runner,
      ledger,
      scheduler,
      onLog: log,
    });

    await transport.start((msg) => router.handleInbound(msg));
    runner.disposeAll();
    ledger.close();
    return;
  }

  if (cmd === "run") {
    if (!cfg.signal) {
      throw new Error("`signal` section is required in config.yaml for `clanker run`.");
    }

    const transport = new SignalTransport({
      httpUrl: cfg.signal.httpUrl,
      account: cfg.signal.account,
      healthCheckIntervalSeconds: cfg.signal.healthCheckIntervalSeconds,
      sseStaleThresholdSeconds: cfg.signal.sseStaleThresholdSeconds,
      onLog: log,
    });

    let runner!: PiChannelRunner;
    const scheduler = new JobScheduler(path.join(cfg.dataDir, "jobs.json"), cfg.timezone, {
      deliverMessage: async (chName, text) => {
        const ch = cfg.channels.find((c) => c.name === chName);
        if (!ch?.signalTarget) {
          log("warn", `[scheduler] Channel ${chName} has no signalTarget; skipping delivery`);
          return;
        }
        await transport.send(ch.signalTarget, text);
      },
      runAgentPrompt: async (chName, prompt) => {
        const ch = cfg.channels.find((c) => c.name === chName);
        if (!ch) return "";
        return runner.runOneShot(ch, prompt);
      },
      onLog: log,
    });

    runner = new PiChannelRunner(cfg, ledger, scheduler, log);
    const router = new ChannelRouter({
      config: cfg,
      transport,
      executor: runner,
      ledger,
      scheduler,
      botAccount: cfg.signal.account,
      onLog: log,
    });

    const shutdown = async () => {
      log("info", "Shutting down clanker...");
      scheduler.stop();
      await transport.stop();
      runner.disposeAll();
      ledger.close();
      process.exit(0);
    };
    process.on("SIGINT", () => void shutdown());
    process.on("SIGTERM", () => void shutdown());

    await transport.start((msg) => router.handleInbound(msg));
    scheduler.start(15_000);
    log(
      "info",
      `Clanker running (${cfg.channels.length} channels, ${scheduler.listJobs().filter((j) => j.enabled).length} active jobs)`,
    );
    return;
  }

  console.error(`Unknown command: ${cmd}`);
  printHelp();
  process.exitCode = 1;
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
