import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { GeminiUsageMetadata } from "./config.ts";
import type { ClaudeUsage } from "./summarizer.ts";

export type BriefStatus = "done" | "blocked" | "decision";
export type BriefTier = "short" | "medium";

export interface BriefTimings {
  extractMs: number;
  claudeShortMs: number;
  claudeDetailMs: number;
  ttsFirstMs: number | null;
  firstAudioMs: number | null;
}

export interface ClaudeLogUsage {
  model: string;
  usage: ClaudeUsage | null;
  cost_usd: number;
}

export interface TtsSentenceLog {
  index: number;
  chars: number;
  audio_sec: number;
  usageMetadata: GeminiUsageMetadata | null;
  cost_usd: number;
}

export interface TtsLogUsage {
  model: string;
  voice: string;
  sentences: TtsSentenceLog[];
  total_audio_sec: number;
  cost_usd: number;
}

export interface BriefLogPayload {
  type: "brief";
  id: string;
  terminal: string;
  spokenName: string;
  status: BriefStatus;
  tier: BriefTier;
  extractedText: string;
  shortText: string;
  detailText: string;
  timings: BriefTimings;
  played: boolean;
  interrupted: boolean;
  muted: boolean;
  model: string;
  claude: ClaudeLogUsage;
  tts: TtsLogUsage;
  cost_usd: number;
}

export interface ReplayLogPayload {
  type: "detail" | "repeat";
  id: string;
  briefId: string;
  terminal: string;
  spokenName: string;
  status: BriefStatus;
  text: string;
  timings: {
    ttsFirstMs: number | null;
  };
  played: boolean;
  interrupted: boolean;
  tts: TtsLogUsage;
  cost_usd: number;
}

export type WhistleLogPayload = BriefLogPayload | ReplayLogPayload;
export type WhistleLogEntry = WhistleLogPayload & { ts: string };
export type BriefLogEntry = BriefLogPayload & { ts: string };

export interface BriefLogger {
  logBrief(entry: WhistleLogPayload): void;
}

export type HistoryEventPayload =
  | {
      type: "brief";
      id: string;
      paneId: string;
      label: string;
      status: BriefStatus;
      shortText: string;
      detailText?: string;
      model: string;
      shortMs?: number;
      detailMs?: number;
    }
  | {
      type: "playback";
      action: "start" | "finish" | "stop";
      kind: "short" | "detail" | "repeat";
      paneId?: string;
      label?: string;
      text?: string;
      firstAudioMs?: number;
    }
  | {
      type: "warning";
      kind: string;
      message: string;
      details?: Record<string, unknown>;
    };

export type HistoryEntry = HistoryEventPayload & { ts: string };

export interface HistoryWriter {
  append(entry: HistoryEventPayload): void;
}

export function formatLocalDate(date: Date): string {
  const year = String(date.getFullYear());
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function historyFilePath(dir: string, date: Date = new Date()): string {
  return join(dir, `history-${formatLocalDate(date)}.jsonl`);
}

export function briefLogFilePath(dir: string, date: Date = new Date()): string {
  return join(dir, `briefs-${formatLocalDate(date)}.jsonl`);
}

function redactString(value: string, secrets: readonly string[]): string {
  let out = value;
  for (const secret of secrets) {
    if (secret && out.includes(secret)) {
      out = out.split(secret).join("[REDACTED]");
    }
  }
  return out;
}

function sanitizeValue(value: unknown, secrets: readonly string[], depth = 0): unknown {
  if (depth > 8) return "[TRUNCATED]";
  if (typeof value === "string") return redactString(value, secrets);
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValue(item, secrets, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (key === "audio" || key === "inlineData") continue;
    out[key] = sanitizeValue(val, secrets, depth + 1);
  }
  return out;
}

export interface JsonlHistoryLoggerOptions {
  dir: string;
  now?: () => Date;
  redactValues?: readonly string[];
}

export class BriefJsonlLogger implements BriefLogger {
  private readonly dir: string;
  private readonly now: () => Date;
  private readonly secrets: readonly string[];
  private dirReady = false;
  private warnedError = false;

  constructor(options: JsonlHistoryLoggerOptions) {
    this.dir = options.dir;
    this.now = options.now ?? (() => new Date());
    this.secrets = (options.redactValues ?? []).filter((s) => typeof s === "string" && s.length >= 4);
  }

  logBrief(entry: WhistleLogPayload): void {
    try {
      if (!this.dirReady) {
        mkdirSync(this.dir, { recursive: true, mode: 0o700 });
        this.dirReady = true;
      }
      const date = this.now();
      const record: WhistleLogEntry = {
        ts: date.toISOString(),
        ...(sanitizeValue(entry, this.secrets) as WhistleLogPayload),
      };
      const filePath = briefLogFilePath(this.dir, date);
      appendFileSync(filePath, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
    } catch (err) {
      if (!this.warnedError) {
        this.warnedError = true;
        console.warn(
          `[whistle:log] failed to append brief log in ${this.dir}:`,
          err instanceof Error ? err.message : String(err),
        );
      }
    }
  }
}

export class JsonlHistoryLogger implements HistoryWriter {
  private readonly dir: string;
  private readonly now: () => Date;
  private readonly secrets: readonly string[];
  private dirReady = false;
  private warnedError = false;

  constructor(options: JsonlHistoryLoggerOptions) {
    this.dir = options.dir;
    this.now = options.now ?? (() => new Date());
    this.secrets = (options.redactValues ?? []).filter((s) => typeof s === "string" && s.length >= 4);
  }

  append(entry: HistoryEventPayload): void {
    try {
      if (!this.dirReady) {
        mkdirSync(this.dir, { recursive: true, mode: 0o700 });
        this.dirReady = true;
      }
      const date = this.now();
      const record: HistoryEntry = {
        ts: date.toISOString(),
        ...(sanitizeValue(entry, this.secrets) as HistoryEventPayload),
      };
      const filePath = historyFilePath(this.dir, date);
      appendFileSync(filePath, `${JSON.stringify(record)}\n`, { encoding: "utf8", mode: 0o600 });
    } catch (err) {
      if (!this.warnedError) {
        this.warnedError = true;
        console.warn(
          `[whistle:history] failed to append history in ${this.dir}:`,
          err instanceof Error ? err.message : String(err),
        );
      }
    }
  }
}
