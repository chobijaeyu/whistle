import { homedir } from "node:os";
import { join } from "node:path";

export type RuntimeChoice = "auto" | "herdr-core" | "herdr";

export interface WhistleConfig {
  anthropicApiKey: string;
  geminiApiKey: string;
  summaryModel: string;
  ttsModel: string;
  ttsVoice: string;
  geminiApiBase: string;
  runtime: RuntimeChoice;
  hcBin: string | null;
  hcPollMs: number;
  herdrSocket: string;
  historyDir: string | null;
  host: "127.0.0.1";
  port: number;
}

function text(raw: string | undefined): string | null {
  const trimmed = raw?.trim();
  return trimmed ? trimmed : null;
}

function parseRuntime(raw: string | undefined): RuntimeChoice {
  const v = raw?.trim().toLowerCase();
  if (v === "herdr-core" || v === "herdr") return v;
  return "auto";
}

function parseIntClamped(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

export function parseHistoryDir(raw: string | undefined): string | null {
  if (raw === undefined) {
    return join(homedir(), ".local", "state", "whistle");
  }
  const trimmed = raw.trim();
  if (!trimmed) return join(homedir(), ".local", "state", "whistle");
  const lower = trimmed.toLowerCase();
  if (lower === "off" || lower === "none" || lower === "false") return null;
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/")) return join(homedir(), trimmed.slice(2));
  return trimmed;
}

export function loadConfig(env: Record<string, string | undefined> = process.env): WhistleConfig {
  const defaultSocket = join(homedir(), ".config", "herdr", "herdr.sock");
  const port = Number(env["WHISTLE_PORT"] ?? 7327);
  return {
    anthropicApiKey: text(env["ANTHROPIC_API_KEY"]) ?? "",
    geminiApiKey: text(env["GEMINI_API_KEY"]) ?? "",
    summaryModel: text(env["WHISTLE_SUMMARY_MODEL"]) ?? "claude-sonnet-5-5",
    ttsModel: text(env["WHISTLE_TTS_MODEL"]) ?? "gemini-3.8-flash-tts",
    ttsVoice: text(env["WHISTLE_TTS_VOICE"]) ?? "Kore",
    geminiApiBase: (text(env["WHISTLE_GEMINI_API_BASE"]) ?? "https://generativelanguage.googleapis.com").replace(
      /\/+$/,
      "",
    ),
    runtime: parseRuntime(env["WHISTLE_RUNTIME"] ?? env["OVIS_RUNTIME"]),
    hcBin: text(env["WHISTLE_HC_BIN"]) ?? text(env["OVIS_HC_BIN"]),
    hcPollMs: parseIntClamped(env["WHISTLE_HC_POLL_MS"], 3000, 500, 60000),
    herdrSocket: text(env["HERDR_SOCKET"]) ?? defaultSocket,
    historyDir: parseHistoryDir(env["WHISTLE_HISTORY_DIR"]),
    host: "127.0.0.1",
    port: Number.isFinite(port) && port > 0 && port <= 65535 ? Math.floor(port) : 7327,
  };
}
