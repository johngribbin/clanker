# clanker

A small personal Signal assistant built on [Pi](https://pi.dev) (`@earendil-works/pi-agent-core` and `@earendil-works/pi-ai`). Runs on a 4 GB Raspberry Pi 4 using ~75 MB of RAM.

## My goal

I wanted a personal assistant I actually understand and control. One I can read top to bottom in 10 minutes, run 24/7 on a Raspberry Pi at home, and back with a small local LLM without it choking on prompt bloat.

Before this, I ran my Signal workflows on Hermes Agent. It burned through millions of tokens in 5 days of light texting and sat at 880 MB of RAM on my Pi. When I pulled the API logs, I found why: every single text was shipping 50 bundled skills I never asked for, 25 tool schemas, and an unbounded 176K-token chat history that never reset or pruned. Static one-line reminders like "take your vitamins" were waking up a 15K-token LLM just to echo a sentence.

So I threw Hermes out and built `clanker`. My ultimate goal is a fully sovereign, private assistant on my own hardware: plain markdown for my data, zero API calls for static reminders, and a locally hosted LLM on my home network handling inference.

## What I use it for

- A shared household Signal group that manages a priority-ordered `todo.md` and archive, sends a morning rundown of events and tasks, sets 1-hour-before reminders, and stays quiet when two people `@mention` each other.
- A private Signal DM that reads and updates a local Obsidian vault, handles quick lookups, and fires recurring daily/weekly reminders (vitamins, sleep stack, chores) with zero LLM calls.
- Isolated project and research groups with their own workspaces and scheduled weekly digests.

## What it does

- Routes Signal DMs, group chats, voice notes, and images (via an existing local `signal-cli` daemon) to separate channels, each with its own workspace, system prompt, model, and tool list.
- Edits plain markdown files (`todo.md`, an Obsidian vault, project notes) using 5 small built-in tools: `read`, `write`, `edit`, `bash`, and `schedule`, plus an opt-in per-channel `web_search` tool (DuckDuckGo, no API key needed).
- Runs scheduled reminders and recurring jobs. Plain text reminders post straight to Signal with zero LLM calls. Only jobs that have to read files or summarize data spin up an isolated one-shot agent run.
- Stays silent in group chats when two people `@mention` each other, without calling the model.
- Answers `/status`, `/new`, `/costs`, and `/jobs` locally with zero tokens.
- Tracks every LLM call in a local SQLite database (`node:sqlite`, no native addons) to measure prompt/context size and keep token volume tight enough for small local models, with daily and monthly spend caps if you use a paid key.
- Supports multiple providers out of the box (`google`, `anthropic`, `openai`, `openrouter`), set globally or per channel in `config.yaml`, with automatic failover across fallback models on transient 503 or 429 spikes.

### Measured on my Pi 4 (Hermes vs Clanker)

| Metric | Hermes Agent | Clanker |
|---|---|---|
| RAM (idle daemon) | ~880 MB | **~75 MB** |
| Startup CPU | ~12s | **1.5s** |
| Baseline system prompt + tools | ~15,300+ tokens | **~370-1,680 tokens** |
| Multi-turn `todo.md` Signal edit | ~700,000 tokens | **~13,000 tokens** |
| Active session ceiling | Unbounded (hit 176K) | **24K tokens / 24 msgs** + 6h idle reset |
| Static cron reminders | Full LLM run per reminder | **0 tokens** (38 of 41 jobs) |

## How it works

I started on `@earendil-works/pi-coding-agent`, then stripped it down to `@earendil-works/pi-agent-core` and `@earendil-works/pi-ai`. The full coding-agent package drags in an interactive TUI, Mermaid, QuickJS WASI, Photon WASM, and MCP. A headless Signal bot needs none of that. Dropping it cut RAM in half (144 MB down to 75 MB) and cut `tsc` builds from ~2 minutes to 15 seconds.

```mermaid
flowchart TD
    S["Signal Transport\nsignal-cli HTTP JSON-RPC + SSE"] --> R
    C["CLI Transport\nLocal stdin/stdout"] --> R

    R["ChannelRouter (src/router.ts)\nAllowlists · @mention silence · slash commands"] --> P

    P["PiChannelRunner (src/pi-runner.ts)\npi-agent-core + pi-ai · 5 tools · 503 failover\nHooks: live clock · 24K prune guard · usage logger"]

    P --> L["CostLedger (src/ledger.ts)\nnode:sqlite WAL · per-call token + usage log"]
    P --> J["JobScheduler (src/scheduler.ts)\nTier-0: static msg (0 tokens)\nTier-1a: script (0 tokens) · Tier-1b: one-shot Pi"]

    J -- "Tier-0 / Tier-1a (0 tokens)" --> S
```

Every piece lives in one file:

- `src/cli.ts`: CLI commands (`run`, `chat`, `check`, `stats`, `jobs`).
- `src/config.ts`: Zod-validated YAML loader with `${ENV}` substitution after parsing (so phone numbers like `+1555...` stay strings).
- `src/transports/signal.ts`: Talks to `signal-cli` over HTTP JSON-RPC + SSE (`127.0.0.1:8081`), fetches voice and image attachments via `getAttachment`, handles reconnects, drops outbound echoes, and formats markdown for Signal.
- `src/transcribe.ts`: Local-only Signal voice transcription via `ffmpeg` and `whisper-cli` (audio never leaves the host).
- `src/images.ts`: Validates and base64-encodes inbound image attachments for multimodal models (pruned after one turn by `context-guard.ts`).
- `src/transports/cli.ts`: Stdin/stdout transport implementing the same interface so you can test locally without Signal.
- `src/router.ts`: Matches inbound messages to channels, enforces sender allowlists and group `@mention` silence, queues messages per channel, and handles slash commands.
- `src/pi-runner.ts`: Wires up `pi-agent-core` and `pi-ai`, refreshes the local clock before each request, prunes old tool outputs, records token usage, and handles 503/429 failover.
- `src/tools.ts`: The workspace tools (`read`, `write`, `edit`, `bash`, `schedule`, and opt-in `web_search`).
- `src/web-search.ts`: Zero-key DuckDuckGo web search with compact result formatting.
- `src/context-guard.ts`: Pure functions for idle resets, pruning stale multi-KB tool outputs, and trimming history on user-turn boundaries.
- `src/scheduler.ts`: DST-safe cron and one-shot scheduler saved to `jobs.json`.
- `src/ledger.ts`: Small `node:sqlite` table tracking tokens and spend per call.

Personal prompts, phone numbers, workspaces, schedules, and API keys stay outside the repo under `~/.clanker/`. Nothing personal gets committed.

## How to run it

Requires Node.js 22+ (uses built-in `node:sqlite`).

### Local CLI (no Signal needed)

```bash
npm install
npm run build
npm test

mkdir -p ~/.clanker/config
cp examples/config.example.yaml ~/.clanker/config/config.yaml
cp -r examples/prompts ~/.clanker/config/prompts
cp .env.example ~/.clanker/config/.env
chmod 600 ~/.clanker/config/.env
```

Add an API key for your chosen provider (`GEMINI_API_KEY`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, or `OPENROUTER_API_KEY`) to `~/.clanker/config/.env` and set `provider` / `model` in `config.yaml`. Then verify and chat:

```bash
node dist/cli.js check
node dist/cli.js chat shared-list
node dist/cli.js stats --days 30
```

### Signal daemon

Clanker connects to an already-running `signal-cli` HTTP daemon (`signal-cli daemon --http 127.0.0.1:8081`). It never links, unlinks, or restarts `signal-cli`.

Signal requires a phone number to register a standalone bot account (usernames only hide your number after registration). For my setup, I bought a cheap burner eSIM, registered `signal-cli` via SMS, and nuked the phone after. [silent.link](https://silent.link) is a solid no-KYC option for this and lets you pay in Bitcoin. Once registered, `signal-cli` keeps running fine on its local keystore without the number. Back up that keystore directory, since you won't be able to re-verify the number later.

```bash
# Verify config, prompt token sizes, and Signal reachability
node dist/cli.js check
node dist/cli.js jobs

# Run under systemd --user
mkdir -p ~/.config/systemd/user
cp deploy/clanker.service ~/.config/systemd/user/clanker.service
systemctl --user daemon-reload
systemctl --user enable --now clanker.service
```
