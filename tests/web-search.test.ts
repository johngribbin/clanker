import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ChannelConfigSchema } from "../src/config.js";
import { JobScheduler } from "../src/scheduler.js";
import { buildChannelTools } from "../src/tools.js";
import { parseDuckDuckGoHtml } from "../src/web-search.js";

describe("web_search", () => {
  it("parses DuckDuckGo HTML results and unwraps uddg redirects", () => {
    const html = `
      <div class="result results_links results_links_deep web-result">
        <a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fdocs%3Fa%3D1&amp;rut=abc">Example &amp; Docs</a>
        <a class="result__snippet" href="#">Fast <b>local</b> guide for Signal bots.</a>
      </div>
    `;
    expect(parseDuckDuckGoHtml(html, 5)).toEqual([
      {
        title: "Example & Docs",
        url: "https://example.com/docs?a=1",
        snippet: "Fast local guide for Signal bots.",
      },
    ]);
  });

  it("stays opt-in by default and executes cleanly through buildChannelTools", async () => {
    const parsed = ChannelConfigSchema.parse({
      name: "shared-list",
      kind: "group",
      workspaceDir: "/tmp/ws",
      promptFile: "/tmp/prompt.md",
    });
    expect(parsed.tools).not.toContain("web_search");

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "clanker-ws-tool-"));
    try {
      const sched = new JobScheduler(path.join(tmpDir, "jobs.json"), "America/New_York", {
        deliverMessage: async () => {},
        runAgentPrompt: async () => "",
      });
      const fakeFetch: typeof fetch = async () =>
        new Response(
          `<div class="result results_links"><a class="result__a" href="https://example.org/news">News</a><a class="result__snippet">Latest update</a></div>`,
          { status: 200 },
        );

      const tools = buildChannelTools(
        ["web_search"],
        tmpDir,
        "personal-dm",
        sched,
        "America/New_York",
        fakeFetch,
      );
      const out = await tools[0].execute("call-1", { query: "latest news" });
      const text = (out.content[0] as { text: string }).text;
      expect(text).toContain("1. News");
      expect(text).toContain("https://example.org/news");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
