import { homedir } from "node:os";
import { join } from "node:path";
import { ThinkingLevel } from "@google/genai";

export type RuntimeChoice = "auto" | "herdr-core" | "herdr";
export type SpeechPace = "normal" | "brisk" | "fast";

export interface WhistleConfig {
  geminiApiKey: string;
  apiVersion: string;
  liveModel: string;
  liveVoice: string | null;
  liveThinking: ThinkingLevel;
  liveTriggerTokens: number;
  liveTargetTokens: number;
  cooldownSec: number;
  speechPace: SpeechPace;
  summaryModel: string;
  summaryThinking: ThinkingLevel;
  diagUnsent: boolean;
  ttsModel: string;
  ttsVoice: string | null;
  language: string;
  runtime: RuntimeChoice;
  hcBin: string | null;
  hcPollMs: number;
  herdrSocket: string;
  historyDir: string | null;
  host: string;
  port: number;
}

const THINKING_MAP: Record<string, ThinkingLevel> = {
  minimal: ThinkingLevel.MINIMAL,
  low: ThinkingLevel.LOW,
  medium: ThinkingLevel.MEDIUM,
  high: ThinkingLevel.HIGH,
  xhigh: ThinkingLevel.XHIGH,
};

function parseThinking(raw: string | undefined, fallback: ThinkingLevel): ThinkingLevel {
  if (!raw) return fallback;
  return THINKING_MAP[raw.trim().toLowerCase()] ?? fallback;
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

function parseBool(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw.trim() === "") return fallback;
  const v = raw.trim().toLowerCase();
  if (v === "0" || v === "false" || v === "off" || v === "no") return false;
  if (v === "1" || v === "true" || v === "on" || v === "yes") return true;
  return fallback;
}

export function parseSpeechPace(raw: string | undefined, fallback: SpeechPace = "brisk"): SpeechPace {
  const v = raw?.trim().toLowerCase();
  if (v === "normal" || v === "brisk" || v === "fast") return v;
  return fallback;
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
  const liveTriggerTokens = parseIntClamped(env["WHISTLE_LIVE_TRIGGER_TOKENS"], 25000, 4000, 120000);
  const liveTargetTokens = Math.min(
    liveTriggerTokens - 1000,
    parseIntClamped(env["WHISTLE_LIVE_TARGET_TOKENS"], 8000, 2000, 100000),
  );
  return {
    geminiApiKey: text(env["GEMINI_API_KEY"]) ?? "",
    apiVersion: text(env["WHISTLE_API_VERSION"]) ?? "v1beta",
    liveModel: text(env["WHISTLE_LIVE_MODEL"]) ?? "gemini-4-live",
    liveVoice: text(env["WHISTLE_LIVE_VOICE"]),
    liveThinking: parseThinking(env["WHISTLE_LIVE_THINKING"], ThinkingLevel.MINIMAL),
    liveTriggerTokens,
    liveTargetTokens,
    cooldownSec: parseIntClamped(env["WHISTLE_COOLDOWN_SEC"], 25, 0, 300),
    speechPace: parseSpeechPace(env["WHISTLE_SPEECH_PACE"], "brisk"),
    summaryModel: text(env["WHISTLE_SUMMARY_MODEL"]) ?? "gemini-4-hydrogen",
    summaryThinking: parseThinking(env["WHISTLE_SUMMARY_THINKING"], ThinkingLevel.LOW),
    diagUnsent: parseBool(env["WHISTLE_DIAG_UNSENT"], true),
    ttsModel: text(env["WHISTLE_TTS_MODEL"]) ?? "gemini-3.8-flash-lite-tts",
    ttsVoice: text(env["WHISTLE_TTS_VOICE"]) ?? text(env["WHISTLE_LIVE_VOICE"]),
    language: text(env["WHISTLE_LANGUAGE"]) ?? "zh-CN",
    runtime: parseRuntime(env["WHISTLE_RUNTIME"] ?? env["OVIS_RUNTIME"]),
    hcBin: text(env["WHISTLE_HC_BIN"]) ?? text(env["OVIS_HC_BIN"]),
    hcPollMs: parseIntClamped(env["WHISTLE_HC_POLL_MS"], 3000, 500, 60000),
    herdrSocket: text(env["HERDR_SOCKET"]) ?? defaultSocket,
    historyDir: parseHistoryDir(env["WHISTLE_HISTORY_DIR"]),
    host: text(env["WHISTLE_HOST"]) ?? "127.0.0.1",
    port: Number.isFinite(port) && port > 0 ? port : 7327,
  };
}
