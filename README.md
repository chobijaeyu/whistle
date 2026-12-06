# whistle

> Conversational voice companion for [herdr](https://herdr.dev) / `herdr-core` (`hc`) AI coding agents — built to run seamlessly alongside [Ovis](https://github.com/devswha/ovis).

Instead of plain speech-to-text dictation or verbatim read-back of raw code and diffs, **whistle** acts as a sharp, colleague-like voice assistant sitting next to your coding agents (Claude Code, Codex, OpenCode, etc.):

1. **Watches your agents live** — auto-detects `herdr-core` (`hc`) or legacy `herdr` socket and tracks transitions (`working → done` / `blocked`).
2. **Summarizes statelessly (cold/hot split)** — strips ANSI/box noise and long code blocks, then compresses the latest turn into a concise spoken brief (`< 90` words: outcome + anything needing your decision) before discarding the raw log.
3. **Talks with you over Gemini 4 Live (`gemini-4-live`)** — native bidirectional audio (`~0.39s` TTFA), natural barge-in, mid-session `sendContextUpdate` roster sync, `SlidingWindow` context compression, and 3 `NON_BLOCKING` tools (`list_agents`, `read_agent_detail`, `send_to_agent`) to relay your spoken instructions straight back into `herdr`.
4. **Zero-conflict Ovis compatibility** — `whistle` and `Ovis` are peer clients of the same `herdr` runtime. Spoken instructions sent via `whistle` appear live in Ovis; approvals clicked in Ovis are immediately seen by `whistle`.

## Architecture

```text
               ┌──► herdr TUI / Desktop
herdr-core ────┼──► Ovis (full diffs, approval cards, mobile UI)
   (hc)        └──► whistle (stateless brief → Gemini 4 Live ↔ voice call ↔ agent prompt)
```

- **Cold path (stateless summarizer)**: `gemini-4-hydrogen` by default (`low` thinking — fast, half the cost of Neon, Free Tier available). Switch to `gemini-4-neon` in one `.env` line (`WHISTLE_SUMMARY_MODEL=gemini-4-neon`) anytime.
- **Hot path (bidirectional voice)**: `gemini-4-live` over `v1beta` `BidiGenerateContent` with browser WebRTC echo cancellation (`echoCancellation: true`), optional Noise Gate (only streams while speaking), Brief debounce gate, and live adjustable speaking pace (`Normal / Brisk / Fast`) + playback speed (`1.0x–1.75x`).

## Quick start

Requires [Bun](https://bun.sh) (`>= 1.3`) and a running [`herdr-core`](https://herdr.dev/core) (`hc`) or `herdr` session.

```bash
git clone https://github.com/chobijaeyu/whistle.git
cd whistle
cp .env.example .env
# Set GEMINI_API_KEY in .env
bun install
bun run dev
```

Open **`http://127.0.0.1:7327`** and click **Start Call**.

## Configuration (`.env`)

| Variable | Default | Description |
| --- | --- | --- |
| `GEMINI_API_KEY` | *(required)* | Google AI Studio / Gemini API key |
| `WHISTLE_LIVE_MODEL` | `gemini-4-live` | Bidirectional live voice model |
| `WHISTLE_LIVE_THINKING` | `MINIMAL` | `MINIMAL \| LOW \| MEDIUM \| HIGH` |
| `WHISTLE_LIVE_VOICE` | *(model default)* | Optional prebuilt voice name |
| `WHISTLE_SPEECH_PACE` | `brisk` | Native speaking pace: `normal \| brisk \| fast` |
| `WHISTLE_SUMMARY_MODEL` | `gemini-4-hydrogen` | Stateless summarizer (e.g. `gemini-4-neon`) |
| `WHISTLE_SUMMARY_THINKING` | `low` | `low \| medium \| high` |
| `WHISTLE_LANGUAGE` | `zh-CN` | Spoken language (`zh-CN`, `en-US`, `ja-JP`, …) |
| `WHISTLE_RUNTIME` | `auto` | `auto` (prefers `herdr-core`) \| `herdr-core` \| `herdr` |
| `WHISTLE_HC_BIN` | *(auto-detected)* | Explicit path to `hc` binary |
| `WHISTLE_PORT` | `7327` | Local HTTP/WebSocket port |

## Development (GitFlow)

```bash
bun run typecheck
bun test
```

- `main`: tagged stable releases (`v0.1.0`, …)
- `develop`: integration branch
- `feature/*`, `fix/*`, `release/*`: standard GitFlow branches

## License

[MIT](LICENSE) © 2026 chobijaeyu
