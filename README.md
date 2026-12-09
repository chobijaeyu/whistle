# whistle

> Resident voice-brief daemon for [herdr](https://herdr.dev) / `herdr-core` (`hc`) AI coding agents: **short alerts by default, detailed readouts on demand**.

## Architecture

Voice interaction is cleanly split by direction:

- **Voice input**: handled by **SayHere** (not part of this repo).
- **Voice output**: handled by **whistle** — a headless local macOS daemon with no browser UI and no microphone capture.

```text
SayHere (voice input) ──► terminal / agent prompt

herdr-core (hc events --json / hc read)
       │  turn finished (working → done / idle / blocked)
       ▼
Reply Extractor (incremental diff + last-turn cleanup, ≤ ~1,000 tokens)
       │
       ▼
Claude Sonnet 5.5 (@anthropic-ai/sdk, streaming, thinking=between_tools, effort=low)
       ├──► Short alert (≤ 40 chars, auto-queued & spoken)
       └──► Detailed spoken brief (cached per terminal, played on POST /detail)
       │
       ▼
Priority Playback Queue (decision / blocked > done; single active speaker)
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

## Local Control API (`127.0.0.1:7327`)

The HTTP control server binds strictly to `127.0.0.1` on `WHISTLE_PORT` (default `7327`).

| Endpoint | Description |
| --- | --- |
| `POST /stop` | Immediately stop active playback (`afplay` + in-flight TTS) and clear the queue |
| `POST /detail` | Speak the cached detailed brief for the latest turn (optional `terminal` query/JSON param) |
| `POST /repeat` | Replay the most recent short alert (optional `terminal` query/JSON param) |
| `GET /status` | Return current playback state, queue, latest/recent briefs, and watched agents |

Examples:

```bash
curl -s http://127.0.0.1:7327/status | jq
curl -s -X POST http://127.0.0.1:7327/detail
curl -s -X POST "http://127.0.0.1:7327/detail?terminal=t4v"
curl -s -X POST http://127.0.0.1:7327/repeat
curl -s -X POST http://127.0.0.1:7327/stop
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
| `WHISTLE_SUMMARY_MODEL` | `claude-sonnet-5-5` | Brief generation model |
| `WHISTLE_TTS_MODEL` | `gemini-3.8-flash-tts` | Gemini REST TTS model |
| `WHISTLE_TTS_VOICE` | `Kore` | Prebuilt voice name |
| `WHISTLE_RUNTIME` | `auto` | `auto` (prefers `herdr-core`) \| `herdr-core` \| `herdr` |
| `WHISTLE_HC_BIN` | *(auto-detected)* | Explicit path to `hc` binary |
| `WHISTLE_HC_POLL_MS` | `3000` | Fallback poll interval (ms) alongside `hc events --json` |
| `WHISTLE_HISTORY_DIR` | `~/.local/state/whistle` | JSONL history log directory (`off` to disable) |
| `WHISTLE_PORT` | `7327` | Local HTTP control port (always binds `127.0.0.1`) |

## Development

```bash
bun run typecheck
bun test
```

## License

[MIT](LICENSE) © 2026 chobijaeyu
