# whistle

> Conversational voice companion for [herdr](https://herdr.dev) AI coding agents — compatible with [Ovis](https://github.com/devswha/ovis) out of the box.

## What it does

Instead of plain speech-to-text dictation or verbatim read-back of raw code/diffs, **whistle** acts as a lightweight voice assistant sitting beside your `herdr` panes:

1. **Watches `herdr` events** (`events.subscribe`) for coding agents (Claude Code, Codex, OpenCode, etc.) finishing a turn (`done`) or waiting for input (`blocked`).
2. **Summarizes statelessly** — strips noise and compresses verbose replies into a concise spoken brief (`< 100` words: outcome + anything needing your decision) using a configurable model (`gemini-4-hydrogen` by default, switchable to `gemini-4-neon` or future local models).
3. **Talks with you via Gemini 4 Live** (`gemini-4-live`) — ultra-low-latency bidirectional audio (`~0.39s` TTFA), natural barge-in, `sendContextUpdate` live pane sync, and `NON_BLOCKING` function calling (`list_agents`, `read_agent_detail`, `send_to_agent`) to relay your spoken instructions straight back into `herdr`.
4. **Zero-conflict Ovis compatibility** — `whistle` and `Ovis` are peer clients of the same `herdr` daemon. Spoken instructions sent via `whistle` appear live in Ovis; approvals clicked in Ovis are immediately seen by `whistle`.

## Quick start

```bash
cp .env.example .env
# Edit .env and set GEMINI_API_KEY
bun install
bun run dev
```

Open `http://localhost:7327` in your browser (uses native browser WebRTC echo cancellation so you don't even need headphones).

## GitFlow workflow

- `main`: stable releases only
- `develop`: integration branch
- `feature/*`: feature development branched from `develop`
- `release/*` / `hotfix/*`: standard GitFlow release & hotfix branches
