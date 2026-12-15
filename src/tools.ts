import fs from "node:fs";
import path from "node:path";
import { exec } from "node:child_process";
import { promisify } from "node:util";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { int, lit, obj, opt, str, union } from "@earendil-works/pi-schema";
import type { ToolName } from "./config.js";
import type { JobScheduler } from "./scheduler.js";
import { formatSearchResults, searchWeb } from "./web-search.js";

const execAsync = promisify(exec);
const MAX_OUTPUT_CHARS = 24_000;

function resolveWorkspacePath(workspaceDir: string, filePath: string): string {
  return path.isAbsolute(filePath) ? filePath : path.resolve(workspaceDir, filePath);
}

function textResult(text: string, isError = false) {
  return { content: [{ type: "text" as const, text }], details: {}, isError };
}

function createReadTool(workspaceDir: string): AgentTool<any> {
  return {
    name: "read",
    label: "Read",
    description: "Read a UTF-8 text file. Supports optional 1-based offset and limit (line count).",
    parameters: obj({
      path: str({ description: "Absolute or workspace-relative file path" }),
      offset: opt(int({ description: "1-based start line (optional)" })),
      limit: opt(int({ description: "Max lines to read (optional)" })),
    }),
    async execute(_id, params) {
      const target = resolveWorkspacePath(workspaceDir, params.path);
      if (!fs.existsSync(target)) return textResult(`File not found: ${target}`, true);
      const lines = fs.readFileSync(target, "utf8").split(/\r?\n/);
      const start = Math.max(0, (params.offset ?? 1) - 1);
      const end = params.limit ? start + params.limit : lines.length;
      const body = lines
        .slice(start, end)
        .map((line, idx) => `${start + idx + 1}|${line}`)
        .join("\n");
      const trimmed =
        body.length > MAX_OUTPUT_CHARS
          ? `${body.slice(0, MAX_OUTPUT_CHARS)}\n...[truncated at ${MAX_OUTPUT_CHARS} chars]`
          : body;
      return textResult(trimmed);
    },
  };
}

function createWriteTool(workspaceDir: string): AgentTool<any> {
  return {
    name: "write",
    label: "Write",
    description: "Create or overwrite a UTF-8 file (creates parent directories automatically).",
    parameters: obj({
      path: str({ description: "Absolute or workspace-relative file path" }),
      content: str({ description: "Full file contents to write" }),
    }),
    async execute(_id, params) {
      const target = resolveWorkspacePath(workspaceDir, params.path);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, params.content, "utf8");
      return textResult(`Wrote ${params.content.length} chars to ${target}`);
    },
  };
}

function createEditTool(workspaceDir: string): AgentTool<any> {
  return {
    name: "edit",
    label: "Edit",
    description: "Replace an exact, unique text match inside an existing file.",
    parameters: obj({
      path: str({ description: "Absolute or workspace-relative file path" }),
      old_text: str({ description: "Exact existing text to replace (must match uniquely)" }),
      new_text: str({ description: "Replacement text" }),
    }),
    async execute(_id, params) {
      const target = resolveWorkspacePath(workspaceDir, params.path);
      if (!fs.existsSync(target)) return textResult(`File not found: ${target}`, true);
      const current = fs.readFileSync(target, "utf8");
      const first = current.indexOf(params.old_text);
      if (first === -1) return textResult(`old_text not found in ${target}`, true);
      if (current.indexOf(params.old_text, first + 1) !== -1) {
        return textResult(`old_text matched multiple times in ${target}; include more surrounding context`, true);
      }
      const updated = current.slice(0, first) + params.new_text + current.slice(first + params.old_text.length);
      fs.writeFileSync(target, updated, "utf8");
      return textResult(`Updated ${target}`);
    },
  };
}

function createBashTool(workspaceDir: string): AgentTool<any> {
  return {
    name: "bash",
    label: "Bash",
    description: "Execute a shell command in the channel workspace (30s timeout).",
    parameters: obj({
      command: str({ description: "Shell command to execute" }),
    }),
    async execute(_id, params, signal) {
      try {
        const { stdout, stderr } = await execAsync(params.command, {
          cwd: workspaceDir,
          timeout: 30_000,
          maxBuffer: 1024 * 1024,
          signal,
        });
        const out = [stdout.trimEnd(), stderr ? `[stderr]\n${stderr.trimEnd()}` : ""]
          .filter(Boolean)
          .join("\n");
        const trimmed =
          out.length > MAX_OUTPUT_CHARS
            ? `${out.slice(0, MAX_OUTPUT_CHARS)}\n...[truncated]`
            : out || "(no output)";
        return textResult(trimmed);
      } catch (err) {
        const e = err as { stdout?: string; stderr?: string; message?: string };
        const msg = [e.message, e.stdout, e.stderr].filter(Boolean).join("\n").slice(0, 4000);
        return textResult(msg || "Command failed", true);
      }
    },
  };
}

function previewActionText(action: { kind: string; text?: string; prompt?: string; command?: string }): string {
  const raw =
    action.kind === "message"
      ? (action.text ?? "")
      : action.kind === "agent"
        ? (action.prompt ?? "")
        : (action.command ?? "");
  const singleLine = raw.replace(/\s+/g, " ").trim();
  return singleLine.length > 100 ? `${singleLine.slice(0, 97)}...` : singleLine;
}

function createScheduleTool(
  channelName: string,
  scheduler: JobScheduler,
  timezone: string,
): AgentTool<any> {
  return {
    name: "schedule",
    label: "Schedule",
    description:
      "List, add, update, or remove scheduled jobs for this channel. " +
      "Use action_kind='message' (zero tokens) for static reminders whose exact text is fixed in advance. " +
      "Use action_kind='agent' whenever the job must read files (like todo.md), check upcoming events, or build a dynamic daily/weekly briefing. " +
      "Use operation='update' to modify an existing job's time or text instead of creating duplicates.",
    parameters: obj({
      operation: union([lit("list"), lit("add"), lit("update"), lit("remove")]),
      name: opt(str({ description: "Short job name (required for add; optional new name for update)" })),
      id_or_name: opt(str({ description: "Existing job ID or name (required for update/remove)" })),
      schedule_kind: opt(union([lit("once"), lit("cron")])),
      run_at_iso: opt(str({ description: `ISO-8601 timestamp with offset (${timezone})` })),
      cron_expr: opt(str({ description: `5-field cron expression in ${timezone}` })),
      action_kind: opt(union([lit("message"), lit("agent")])),
      message: opt(str({ description: "Static reminder text for action_kind='message'" })),
      prompt: opt(str({ description: "Dynamic prompt for action_kind='agent'" })),
    }),
    async execute(_id, params) {
      if (params.operation === "list") {
        const allJobs = scheduler.listJobs(channelName);
        const active = allJobs.filter((j) => j.enabled);
        const disabledCount = allJobs.length - active.length;
        if (active.length === 0) {
          return textResult(
            disabledCount > 0
              ? `No active jobs (${disabledCount} past/disabled omitted).`
              : "No active jobs.",
          );
        }
        const lines = [
          `Active jobs (${active.length}${disabledCount > 0 ? `, ${disabledCount} disabled omitted` : ""}):`,
          ...active.map((j) => {
            const sched = j.schedule.kind === "cron" ? `cron "${j.schedule.expr}"` : `once ${j.schedule.runAtIso}`;
            const preview = previewActionText(j.action);
            return `- ${j.id} | ${j.name} | ${sched} | ${j.action.kind} | next=${j.nextRunAtIso ?? "-"} | "${preview}"`;
          }),
        ];
        return textResult(lines.join("\n"));
      }

      if (params.operation === "remove") {
        const target = params.id_or_name ?? params.name;
        if (!target) return textResult("id_or_name is required for remove", true);
        const removed = scheduler.removeJob(target, channelName);
        return removed
          ? textResult(`Removed "${removed.name}" (${removed.id}).`)
          : textResult(`No job matching "${target}" in ${channelName}.`, true);
      }

      if (params.operation === "update") {
        const target = params.id_or_name ?? params.name;
        if (!target) return textResult("id_or_name is required for update", true);

        const patch: Parameters<JobScheduler["updateJob"]>[1] = {};
        if (params.id_or_name && params.name) {
          patch.name = params.name;
        }
        if (params.schedule_kind) {
          patch.schedule =
            params.schedule_kind === "once"
              ? { kind: "once", runAtIso: params.run_at_iso ?? "" }
              : { kind: "cron", expr: params.cron_expr ?? "" };
        } else if (params.run_at_iso) {
          patch.schedule = { kind: "once", runAtIso: params.run_at_iso };
        } else if (params.cron_expr) {
          patch.schedule = { kind: "cron", expr: params.cron_expr };
        }

        if (params.action_kind === "agent" || (params.prompt && params.action_kind !== "message")) {
          const text = params.prompt ?? params.message ?? "";
          if (!text) return textResult("prompt text is required for action_kind='agent'", true);
          patch.action = { kind: "agent", prompt: text };
        } else if (params.action_kind === "message" || params.message) {
          const text = params.message ?? params.prompt ?? "";
          if (!text) return textResult("message text is required for action_kind='message'", true);
          patch.action = { kind: "message", text };
        }

        try {
          const updated = scheduler.updateJob(target, patch, channelName);
          if (!updated) return textResult(`No job matching "${target}" in ${channelName}.`, true);
          return textResult(
            JSON.stringify({
              updated: true,
              id: updated.id,
              name: updated.name,
              actionKind: updated.action.kind,
              nextRunAtIso: updated.nextRunAtIso,
            }),
          );
        } catch (err) {
          return textResult(err instanceof Error ? err.message : String(err), true);
        }
      }

      if (!params.name || !params.schedule_kind) {
        return textResult("name and schedule_kind ('once' | 'cron') are required", true);
      }

      const schedule =
        params.schedule_kind === "once"
          ? { kind: "once" as const, runAtIso: params.run_at_iso ?? "" }
          : { kind: "cron" as const, expr: params.cron_expr ?? "" };

      const action =
        params.action_kind === "agent"
          ? { kind: "agent" as const, prompt: params.prompt ?? params.message ?? "" }
          : { kind: "message" as const, text: params.message ?? params.prompt ?? "" };

      if ((action.kind === "message" && !action.text) || (action.kind === "agent" && !action.prompt)) {
        return textResult("message (or prompt) text is required", true);
      }

      try {
        const created = scheduler.addJob({
          name: params.name,
          channel: channelName,
          schedule,
          action,
        });
        return textResult(
          JSON.stringify({ created: true, id: created.id, name: created.name, nextRunAtIso: created.nextRunAtIso }),
        );
      } catch (err) {
        return textResult(err instanceof Error ? err.message : String(err), true);
      }
    },
  };
}

function createWebSearchTool(fetchFn?: typeof fetch): AgentTool<any> {
  return {
    name: "web_search",
    label: "Web Search",
    description:
      "Search the web for current information and links. Returns compact titles, URLs, and snippets.",
    parameters: obj({
      query: str({ description: "Search query" }),
      count: opt(int({ description: "Number of results (1-10, optional)" })),
    }),
    async execute(_id, params, signal) {
      try {
        const results = await searchWeb(params.query, {
          maxResults: params.count,
          signal,
          fetchFn,
        });
        return textResult(formatSearchResults(params.query.trim(), results));
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return textResult(`Web search failed: ${msg}`, true);
      }
    },
  };
}

export function buildChannelTools(
  toolNames: ToolName[],
  workspaceDir: string,
  channelName: string,
  scheduler: JobScheduler,
  timezone: string,
  fetchFn?: typeof fetch,
): AgentTool<any>[] {
  const builders: Record<ToolName, () => AgentTool<any>> = {
    read: () => createReadTool(workspaceDir),
    write: () => createWriteTool(workspaceDir),
    edit: () => createEditTool(workspaceDir),
    bash: () => createBashTool(workspaceDir),
    schedule: () => createScheduleTool(channelName, scheduler, timezone),
    web_search: () => createWebSearchTool(fetchFn),
  };
  return toolNames.map((name) => builders[name]());
}
