import { homedir } from "node:os";
import { join } from "node:path";

export type RuntimeChoice = "auto" | "herdr-core" | "herdr";

export interface PricingConfig {
  claudeInputPerM: number;
  claudeOutputPerM: number;
  claudeCacheWritePerM: number;
  claudeCacheReadPerM: number;
  ttsTextInputPerM: number;
  ttsAudioOutputPerM: number;
}

export interface WhistleConfig {
  anthropicApiKey: string;
  geminiApiKey: string;
  summaryModel: string;
  ttsModel: string;
  ttsVoice: string;
  ttsStyle: string;
  ttsLanguage: string;
  geminiApiBase: string;
  runtime: RuntimeChoice;
  hcBin: string | null;
  hcPollMs: number;
  herdrSocket: string;
  logDir: string | null;
  historyDir: string | null;
  pricing: PricingConfig;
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

function parsePositiveFloat(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return n;
}

function parseOptionalDir(raw: string | undefined, defaultDir: string): string | null {
  if (raw === undefined) return defaultDir;
  const trimmed = raw.trim();
  if (!trimmed) return defaultDir;
  const lower = trimmed.toLowerCase();
  if (lower === "off" || lower === "none" || lower === "false") return null;
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/")) return join(homedir(), trimmed.slice(2));
  return trimmed;
}

export function parseHistoryDir(raw: string | undefined): string | null {
  return parseOptionalDir(raw, join(homedir(), ".local", "state", "whistle"));
}

export function parseLogDir(raw: string | undefined): string | null {
  return parseOptionalDir(raw, join(homedir(), "Library", "Logs", "whistle"));
}

// Effective date when Gemini 3.8 Flash TTS pricing doubles ($0.50/$6 -> $1.00/$12 per 1M tokens).
export const GEMINI_TTS_PRICE_CHANGE_UTC = Date.UTC(2027, 0, 1);

export function resolvePricing(
  env: Record<string, string | undefined> = process.env,
  now: Date = new Date(),
): PricingConfig {
  const isPost2027 = now.getTime() >= GEMINI_TTS_PRICE_CHANGE_UTC;
  const claudeInputPerM = parsePositiveFloat(env["WHISTLE_PRICE_CLAUDE_INPUT_PER_M"], 2.0);
  const claudeOutputPerM = parsePositiveFloat(env["WHISTLE_PRICE_CLAUDE_OUTPUT_PER_M"], 10.0);
  const claudeCacheWritePerM = parsePositiveFloat(
    env["WHISTLE_PRICE_CLAUDE_CACHE_WRITE_PER_M"],
    claudeInputPerM * 1.25,
  );
  const claudeCacheReadPerM = parsePositiveFloat(
    env["WHISTLE_PRICE_CLAUDE_CACHE_READ_PER_M"],
    claudeInputPerM * 0.1,
  );
  const ttsTextInputPerM = parsePositiveFloat(
    env["WHISTLE_PRICE_TTS_INPUT_PER_M"],
    isPost2027 ? 1.0 : 0.5,
  );
  const ttsAudioOutputPerM = parsePositiveFloat(
    env["WHISTLE_PRICE_TTS_OUTPUT_PER_M"],
    isPost2027 ? 12.0 : 6.0,
  );
  return {
    claudeInputPerM,
    claudeOutputPerM,
    claudeCacheWritePerM,
    claudeCacheReadPerM,
    ttsTextInputPerM,
    ttsAudioOutputPerM,
  };
}

export interface ClaudeUsageLike {
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
  cache_read_input_tokens?: number | null;
}

export interface GeminiModalityTokenCount {
  modality?: string;
  tokenCount?: number;
}

export interface GeminiUsageMetadata {
  promptTokenCount?: number;
  candidatesTokenCount?: number;
  totalTokenCount?: number;
  promptTokensDetails?: GeminiModalityTokenCount[];
  candidatesTokensDetails?: GeminiModalityTokenCount[];
  [key: string]: unknown;
}

function roundUsd(amount: number): number {
  return Math.round(amount * 1e8) / 1e8;
}

export function estimateClaudeCostUsd(
  usage: ClaudeUsageLike | null | undefined,
  pricing: PricingConfig,
): number {
  if (!usage) return 0;
  const input = Math.max(0, Number(usage.input_tokens ?? 0));
  const output = Math.max(0, Number(usage.output_tokens ?? 0));
  const cacheWrite = Math.max(0, Number(usage.cache_creation_input_tokens ?? 0));
  const cacheRead = Math.max(0, Number(usage.cache_read_input_tokens ?? 0));
  const usd =
    (input * pricing.claudeInputPerM +
      output * pricing.claudeOutputPerM +
      cacheWrite * pricing.claudeCacheWritePerM +
      cacheRead * pricing.claudeCacheReadPerM) /
    1_000_000;
  return roundUsd(usd);
}

export function estimateGeminiTtsCostUsd(
  usage: GeminiUsageMetadata | null | undefined,
  pricing: PricingConfig,
): number {
  if (!usage) return 0;

  let textInputTokens = 0;
  if (Array.isArray(usage.promptTokensDetails) && usage.promptTokensDetails.length > 0) {
    for (const d of usage.promptTokensDetails) {
      textInputTokens += Math.max(0, Number(d?.tokenCount ?? 0));
    }
  } else {
    textInputTokens = Math.max(0, Number(usage.promptTokenCount ?? 0));
  }

  let audioOutputTokens = 0;
  let otherOutputTokens = 0;
  if (Array.isArray(usage.candidatesTokensDetails) && usage.candidatesTokensDetails.length > 0) {
    for (const d of usage.candidatesTokensDetails) {
      const count = Math.max(0, Number(d?.tokenCount ?? 0));
      const mod = String(d?.modality ?? "").toUpperCase();
      if (mod === "AUDIO" || mod === "") {
        audioOutputTokens += count;
      } else {
        otherOutputTokens += count;
      }
    }
  } else {
    audioOutputTokens = Math.max(0, Number(usage.candidatesTokenCount ?? 0));
  }

  const usd =
    (textInputTokens * pricing.ttsTextInputPerM +
      audioOutputTokens * pricing.ttsAudioOutputPerM +
      otherOutputTokens * pricing.ttsTextInputPerM) /
    1_000_000;
  return roundUsd(usd);
}

export function validateConfig(config: Pick<WhistleConfig, "summaryModel">): void {
  const model = config.summaryModel.trim();
  if (!model.toLowerCase().startsWith("claude-")) {
    throw new Error(
      `Invalid WHISTLE_SUMMARY_MODEL="${config.summaryModel}": must start with "claude-" (e.g. claude-sonnet-5-5). Please check your .env configuration.`,
    );
  }
}

export function loadConfig(
  env: Record<string, string | undefined> = process.env,
  now: Date = new Date(),
): WhistleConfig {
  const defaultSocket = join(homedir(), ".config", "herdr", "herdr.sock");
  const port = Number(env["WHISTLE_PORT"] ?? 7327);
  return {
    anthropicApiKey: text(env["ANTHROPIC_API_KEY"]) ?? "",
    geminiApiKey: text(env["GEMINI_API_KEY"]) ?? "",
    summaryModel: text(env["WHISTLE_SUMMARY_MODEL"]) ?? "claude-sonnet-5-5",
    ttsModel: text(env["WHISTLE_TTS_MODEL"]) ?? "gemini-3.8-flash-tts",
    ttsVoice: text(env["WHISTLE_TTS_VOICE"]) ?? "Leda",
    ttsStyle: text(env["WHISTLE_TTS_STYLE"]) ?? "Mainland China standard Mandarin (Putonghua). Neutral, flat, even delivery like reading a plain status update aloud. Minimal pitch variation, no emphasis on individual words, no emotion, no excitement, no dramatic pauses, not theatrical. Steady, slightly brisk pace.",
    ttsLanguage: text(env["WHISTLE_TTS_LANGUAGE"]) ?? "cmn-CN",
    geminiApiBase: (text(env["WHISTLE_GEMINI_API_BASE"]) ?? "https://generativelanguage.googleapis.com").replace(
      /\/+$/,
      "",
    ),
    runtime: parseRuntime(env["WHISTLE_RUNTIME"] ?? env["OVIS_RUNTIME"]),
    hcBin: text(env["WHISTLE_HC_BIN"]) ?? text(env["OVIS_HC_BIN"]),
    hcPollMs: parseIntClamped(env["WHISTLE_HC_POLL_MS"], 3000, 500, 60000),
    herdrSocket: text(env["HERDR_SOCKET"]) ?? defaultSocket,
    logDir: parseLogDir(env["WHISTLE_LOG_DIR"]),
    historyDir: parseHistoryDir(env["WHISTLE_HISTORY_DIR"]),
    pricing: resolvePricing(env, now),
    host: "127.0.0.1",
    port: Number.isFinite(port) && port > 0 && port <= 65535 ? Math.floor(port) : 7327,
  };
}
