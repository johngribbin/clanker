import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface UsageRecord {
  timestampMs?: number;
  channel: string;
  sessionId: string;
  source: "chat" | "cron" | "cli";
  provider: string;
  model: string;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  costUsd: number;
  latencyMs?: number;
}

export interface BudgetStatus {
  allowed: boolean;
  reason?: string;
  warning?: string;
  dailySpendUsd: number;
  monthlySpendUsd: number;
  dailyLimitUsd: number;
  monthlyLimitUsd: number;
}

export interface ChannelStatsRow {
  channel: string;
  model: string;
  calls: number;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  costUsd: number;
}

export interface LedgerSummary {
  sinceMs: number;
  totalCalls: number;
  totalInputTokens: number;
  totalCachedTokens: number;
  totalOutputTokens: number;
  totalCostUsd: number;
  byChannel: ChannelStatsRow[];
}

export class CostLedger {
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS api_calls (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp_ms INTEGER NOT NULL,
        channel TEXT NOT NULL,
        session_id TEXT NOT NULL,
        source TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        input_tokens INTEGER NOT NULL,
        cached_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL,
        cost_usd REAL NOT NULL,
        latency_ms INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_api_calls_ts ON api_calls (timestamp_ms);
      CREATE INDEX IF NOT EXISTS idx_api_calls_channel ON api_calls (channel, timestamp_ms);
    `);
  }

  recordCall(rec: UsageRecord): number {
    this.db
      .prepare(`
        INSERT INTO api_calls (
          timestamp_ms, channel, session_id, source, provider, model,
          input_tokens, cached_tokens, output_tokens, cost_usd, latency_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        rec.timestampMs ?? Date.now(),
        rec.channel,
        rec.sessionId,
        rec.source,
        rec.provider,
        rec.model,
        rec.inputTokens,
        rec.cachedTokens,
        rec.outputTokens,
        rec.costUsd,
        rec.latencyMs ?? 0,
      );
    return rec.costUsd;
  }

  getSpendSince(sinceMs: number): number {
    const row = this.db
      .prepare(`SELECT COALESCE(SUM(cost_usd), 0) AS total FROM api_calls WHERE timestamp_ms >= ?`)
      .get(sinceMs) as { total: number };
    return Number(row.total ?? 0);
  }

  checkBudget(
    dailyLimitUsd: number,
    monthlyLimitUsd: number,
    warnAtFraction = 0.8,
    now = new Date(),
  ): BudgetStatus {
    const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1).getTime();
    const dailySpendUsd = this.getSpendSince(startOfDay);
    const monthlySpendUsd = this.getSpendSince(startOfMonth);

    if (dailySpendUsd >= dailyLimitUsd) {
      return {
        allowed: false,
        reason: `Daily spend cap reached ($${dailySpendUsd.toFixed(4)} / $${dailyLimitUsd.toFixed(2)})`,
        dailySpendUsd,
        monthlySpendUsd,
        dailyLimitUsd,
        monthlyLimitUsd,
      };
    }
    if (monthlySpendUsd >= monthlyLimitUsd) {
      return {
        allowed: false,
        reason: `Monthly spend cap reached ($${monthlySpendUsd.toFixed(4)} / $${monthlyLimitUsd.toFixed(2)})`,
        dailySpendUsd,
        monthlySpendUsd,
        dailyLimitUsd,
        monthlyLimitUsd,
      };
    }

    const warning =
      monthlySpendUsd >= monthlyLimitUsd * warnAtFraction
        ? `Monthly spend at ${((monthlySpendUsd / monthlyLimitUsd) * 100).toFixed(0)}% ($${monthlySpendUsd.toFixed(4)} / $${monthlyLimitUsd.toFixed(2)})`
        : dailySpendUsd >= dailyLimitUsd * warnAtFraction
          ? `Daily spend at ${((dailySpendUsd / dailyLimitUsd) * 100).toFixed(0)}% ($${dailySpendUsd.toFixed(4)} / $${dailyLimitUsd.toFixed(2)})`
          : undefined;

    return { allowed: true, warning, dailySpendUsd, monthlySpendUsd, dailyLimitUsd, monthlyLimitUsd };
  }

  summarize(sinceMs: number): LedgerSummary {
    const totals = this.db
      .prepare(`
        SELECT COUNT(*) AS calls,
               COALESCE(SUM(input_tokens), 0) AS input_tokens,
               COALESCE(SUM(cached_tokens), 0) AS cached_tokens,
               COALESCE(SUM(output_tokens), 0) AS output_tokens,
               COALESCE(SUM(cost_usd), 0) AS cost_usd
        FROM api_calls WHERE timestamp_ms >= ?
      `)
      .get(sinceMs) as Record<string, number>;

    const rows = this.db
      .prepare(`
        SELECT channel, model, COUNT(*) AS calls,
               COALESCE(SUM(input_tokens), 0) AS input_tokens,
               COALESCE(SUM(cached_tokens), 0) AS cached_tokens,
               COALESCE(SUM(output_tokens), 0) AS output_tokens,
               COALESCE(SUM(cost_usd), 0) AS cost_usd
        FROM api_calls WHERE timestamp_ms >= ?
        GROUP BY channel, model ORDER BY cost_usd DESC
      `)
      .all(sinceMs) as Array<Record<string, string | number>>;

    return {
      sinceMs,
      totalCalls: Number(totals.calls),
      totalInputTokens: Number(totals.input_tokens),
      totalCachedTokens: Number(totals.cached_tokens),
      totalOutputTokens: Number(totals.output_tokens),
      totalCostUsd: Number(totals.cost_usd),
      byChannel: rows.map((r) => ({
        channel: String(r.channel),
        model: String(r.model),
        calls: Number(r.calls),
        inputTokens: Number(r.input_tokens),
        cachedTokens: Number(r.cached_tokens),
        outputTokens: Number(r.output_tokens),
        costUsd: Number(r.cost_usd),
      })),
    };
  }

  close(): void {
    this.db.close();
  }
}
