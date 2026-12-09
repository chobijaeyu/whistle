# whistle

> Resident voice-brief daemon for [herdr](https://herdr.dev) / `herdr-core` (`hc`) AI coding agents: **adaptive voice briefings by default, detailed readouts on demand**.

## Architecture

Voice interaction is cleanly split by direction:

- **Voice input**: handled by **SayHere** (not part of this repo).
- **Voice output**: handled by **whistle** — a headless local macOS daemon with a lightweight read-only/control status web page on `127.0.0.1` (closing the tab does not affect the daemon).

```text
SayHere (voice input) ──► terminal / agent prompt

herdr-core (hc events --json / hc get / hc read)
       │  turn finished (working → done / idle / blocked) + turn/content dedupe
       ▼
Reply Extractor (incremental diff + last-turn cleanup, ≤ ~1,000 tokens)
       │
       ▼
Claude Sonnet 5.5 (@anthropic-ai/sdk, streaming, thinking=between_tools, effort=low)
       ├──► Adaptive brief (auto-spoken unless muted):
       │      - Simple done: 1 sentence (≤ 40 chars)
       │      - Findings / bug fixes / decisions / blocked: medium spoken brief (80–150 chars)
       └──► Detailed spoken brief (cached per brief, played on POST /detail)
       │
       ▼
Priority Playback Queue (detail/repeat > decision/blocked > done; single active speaker)
       │
       ▼
Gemini 3.8 Flash TTS (REST generateContent, Kore voice, RIFF/PCM WAV)
       └──► Sentence-by-sentence pipelined synthesis + macOS `afplay`
```

## Quick start

Requires macOS (`afplay`), [Bun](https://bun.sh) (`>= 1.3`), and a running [`herdr-core`](https://herdr.dev/core) (`hc`) session.

```bash
cp .env.example .env
# Fill in ANTHROPIC_API_KEY and GEMINI_API_KEY in .env
bun install
bun src/index.ts
```

Open **`http://127.0.0.1:7327/`** to view live agent status, the last 50 briefings (expandable for extracted text & detailed scripts), and Stop / Mute controls. Closing the page does not stop `whistle`.

## Friendly Spoken Names

To customize how whistle refers to a terminal when speaking, set a `whistle.name` label on the terminal (e.g. `hc label <t> whistle.name=日常协调`). When absent, whistle normalizes the workspace directory name into a TTS-friendly form (e.g. `daily-work` → `daily work`) and never reads raw terminal addresses.

## Local Control API (`127.0.0.1:7327`)

All HTTP routes bind strictly to `127.0.0.1` on `WHISTLE_PORT` (default `7327`).

| Endpoint | Description |
| --- | --- |
| `GET /` | Lightweight status & control web page (pure HTML/CSS/JS, no framework) |
| `GET /status` | Current playback state, mute flag, queue, last 50 briefs, and watched agents |
| `POST /stop` | Immediately stop active playback (`afplay` + in-flight TTS) and clear the queue |
| `POST /mute` | Enable mute mode (keeps generating briefs and writing logs, skips audio output) |
| `POST /unmute` | Disable mute mode and resume audio output |
| `POST /detail` | Speak the cached detailed brief (optional `id` or `terminal` query/JSON param) |
| `POST /repeat` | Replay a short/medium brief (optional `id` or `terminal` query/JSON param) |

Examples:

```bash
curl -s http://127.0.0.1:7327/status | jq
curl -s -X POST http://127.0.0.1:7327/detail
curl -s -X POST "http://127.0.0.1:7327/detail?terminal=t4v"
curl -s -X POST http://127.0.0.1:7327/repeat
curl -s -X POST http://127.0.0.1:7327/mute
curl -s -X POST http://127.0.0.1:7327/unmute
curl -s -X POST http://127.0.0.1:7327/stop
```

## Brief Logs

Every generated brief writes one JSONL record to `~/Library/Logs/whistle/briefs-YYYY-MM-DD.jsonl` (configurable via `WHISTLE_LOG_DIR`) with full extracted text, adaptive brief, detailed brief, per-stage timings, playback/mute/interrupted flags, and model name (never API keys).

Inspect a day's log summary:

```bash
bun scripts/show-log.ts            # today
bun scripts/show-log.ts 2026-12-09 # specific date
```

## Running as a macOS LaunchAgent

A plist template and helper script are provided under [`scripts/`](scripts/):

```bash
./scripts/install-launchagent.sh install
./scripts/install-launchagent.sh uninstall
```

Logs are written to `~/Library/Logs/whistle/`. API keys stay in `.env` (loaded by Bun from `WorkingDirectory`) and are never written into the plist.

## Configuration (`.env`)

| Variable | Default | Description |
| --- | --- | --- |
| `ANTHROPIC_API_KEY` | *(required)* | Anthropic API key for Claude Sonnet 5.5 |
| `GEMINI_API_KEY` | *(required)* | Google AI Studio / Gemini API key for Gemini TTS |
| `WHISTLE_SUMMARY_MODEL` | `claude-sonnet-5-5` | Brief model (startup fails if not `claude-*`) |
| `WHISTLE_TTS_MODEL` | `gemini-3.8-flash-tts` | Gemini REST TTS model |
| `WHISTLE_TTS_VOICE` | `Kore` | Prebuilt voice name |
| `WHISTLE_RUNTIME` | `auto` | `auto` (prefers `herdr-core`) \| `herdr-core` \| `herdr` |
| `WHISTLE_HC_BIN` | *(auto-detected)* | Explicit path to `hc` binary |
| `WHISTLE_HC_POLL_MS` | `3000` | Fallback poll interval (ms) alongside `hc events --json` |
| `WHISTLE_LOG_DIR` | `~/Library/Logs/whistle` | Brief JSONL log directory (`off` to disable) |
| `WHISTLE_PORT` | `7327` | Local HTTP control & status page port (always binds `127.0.0.1`) |

## Development

```bash
bun run typecheck
bun test
```

## License

[MIT](LICENSE) © 2026 chobijaeyu
