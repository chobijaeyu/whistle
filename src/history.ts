import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { AgentBrief } from "./summarizer.ts";

export type HistoryEventPayload =
  | { type: "user_transcript"; text: string; source: "voice" | "text" }
  | { type: "assistant_transcript"; text: string }
  | {
      type: "brief";
      paneId: string;
      label: string;
      status: AgentBrief["status"];
      headline: string;
      spoken: string;
      decision: string | null;
      backgroundTasks?: string[];
      model: string;
      briefTimestamp: number;
    }
  | {
      type: "brief_spoken";
      speakId?: number;
      mode: "tts" | "live";
      paneIds: string[];
      labels: string[];
      spokenText: string;
      ttsEngine?: "gemini" | "browser_fallback";
    }
  | {
      type: "tool_call";
      name: string;
      args: Record<string, unknown>;
      status: "done" | "error";
      summary?: string;
      result?: Record<string, unknown>;
    }
  | {
      type: "send_receipt";
      receiptId: number;
      items: Array<{
        callId: string;
        target: string;
        paneId?: string;
        label: string;
        message?: string;
        ok: boolean;
        reason?: string;
      }>;
      spokenText: string;
      ttsEngine?: "gemini" | "browser_fallback";
    }
  | {
      type: "send_receipt_audio";
      receiptId: number;
      ttsEngine: "gemini" | "browser_fallback";
    }
  | {
      type: "diag_unsent";
      model: string;
      inputSummary: {
        turns: Array<{ user: string; assistant: string }>;
        sendCalls: Array<{
          callId: string;
          target: string;
          paneId?: string;
          label?: string;
          message?: string;
          status: "running" | "done" | "error";
          ok?: boolean;
          reason?: string;
        }>;
        briefContext: Array<{
          paneId: string;
          label: string;
          status: AgentBrief["status"];
          headline: string;
          decision: string | null;
        }>;
      };
      result: {
        unsent: boolean;
        target?: string;
        what?: string;
        reason: string;
      };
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
    // Never persist raw audio blobs or inline binary payloads.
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
