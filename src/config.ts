import { homedir } from "node:os";
import { join } from "node:path";
import { ThinkingLevel } from "@google/genai";

export interface WhistleConfig {
  geminiApiKey: string;
  apiVersion: string;
  liveModel: string;
  liveVoice: string | null;
  liveThinking: ThinkingLevel;
  summaryModel: string;
  summaryThinking: ThinkingLevel;
  language: string;
  herdrSocket: string;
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

export function loadConfig(env: Record<string, string | undefined> = process.env): WhistleConfig {
  const defaultSocket = join(homedir(), ".config", "herdr", "herdr.sock");
  const port = Number(env["WHISTLE_PORT"] ?? 7327);
  return {
    geminiApiKey: text(env["GEMINI_API_KEY"]) ?? "",
    apiVersion: text(env["WHISTLE_API_VERSION"]) ?? "v1beta",
    liveModel: text(env["WHISTLE_LIVE_MODEL"]) ?? "gemini-4-live",
    liveVoice: text(env["WHISTLE_LIVE_VOICE"]),
    liveThinking: parseThinking(env["WHISTLE_LIVE_THINKING"], ThinkingLevel.MINIMAL),
    summaryModel: text(env["WHISTLE_SUMMARY_MODEL"]) ?? "gemini-4-hydrogen",
    summaryThinking: parseThinking(env["WHISTLE_SUMMARY_THINKING"], ThinkingLevel.LOW),
    language: text(env["WHISTLE_LANGUAGE"]) ?? "zh-CN",
    herdrSocket: text(env["HERDR_SOCKET"]) ?? defaultSocket,
    host: text(env["WHISTLE_HOST"]) ?? "127.0.0.1",
    port: Number.isFinite(port) && port > 0 ? port : 7327,
  };
}
