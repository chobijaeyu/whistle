#!/usr/bin/env bun
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseLogDir, type GeminiUsageMetadata } from "../src/config.ts";
import {
  formatLocalDate,
  type BriefLogEntry,
  type TtsLogUsage,
  type WhistleLogEntry,
} from "../src/history.ts";

export interface ModelStats {
  model: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cacheCreateTokens: number;
  cacheReadTokens: number;
  audioSec: number;
  costUsd: number;
}

export interface DailyLogStats {
  dateStr: string;
  totalEvents: number;
  briefCount: number;
  detailCount: number;
  repeatCount: number;
  statusCounts: { decision: number; blocked: number; done: number };
  playedCount: number;
  mutedCount: number;
  interruptedCount: number;
  firstAudioMedianMs: number | null;
  firstAudioP90Ms: number | null;
  totalAudioSec: number;
  totalCostUsd: number;
  byModel: Record<string, ModelStats>;
}

/**
 * Computes nearest-rank percentile (p in [0, 1]) over a list of finite numbers.
 */
export function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 1) return sorted[0]!;
  if (p === 0.5 && sorted.length % 2 === 0) {
    const mid = sorted.length / 2;
    return Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);
  }
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[idx]!;
}

function getOrInitModel(map: Record<string, ModelStats>, model: string): ModelStats {
  const existing = map[model];
  if (existing) return existing;
  const created: ModelStats = {
    model,
    calls: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheCreateTokens: 0,
    cacheReadTokens: 0,
    audioSec: 0,
    costUsd: 0,
  };
  map[model] = created;
  return created;
}

function extractGeminiTokens(usage: GeminiUsageMetadata | null | undefined): { input: number; output: number } {
  if (!usage) return { input: 0, output: 0 };
  let input = 0;
  if (Array.isArray(usage.promptTokensDetails) && usage.promptTokensDetails.length > 0) {
    for (const d of usage.promptTokensDetails) input += Math.max(0, Number(d?.tokenCount ?? 0));
  } else {
    input = Math.max(0, Number(usage.promptTokenCount ?? 0));
  }
  let output = 0;
  if (Array.isArray(usage.candidatesTokensDetails) && usage.candidatesTokensDetails.length > 0) {
    for (const d of usage.candidatesTokensDetails) output += Math.max(0, Number(d?.tokenCount ?? 0));
  } else {
    output = Math.max(0, Number(usage.candidatesTokenCount ?? 0));
  }
  return { input, output };
}

function accumulateTts(byModel: Record<string, ModelStats>, tts: TtsLogUsage | undefined): { audioSec: number; costUsd: number } {
  if (!tts || !Array.isArray(tts.sentences) || tts.sentences.length === 0) {
    return { audioSec: 0, costUsd: 0 };
  }
  const m = getOrInitModel(byModel, tts.model || "unknown-tts");
  let audioSec = 0;
  let costUsd = 0;
  for (const s of tts.sentences) {
    m.calls += 1;
    const tok = extractGeminiTokens(s.usageMetadata);
    m.inputTokens += tok.input;
    m.outputTokens += tok.output;
    const sec = Number(s.audio_sec ?? 0);
    const cost = Number(s.cost_usd ?? 0);
    m.audioSec += sec;
    m.costUsd += cost;
    audioSec += sec;
    costUsd += cost;
  }
  return { audioSec, costUsd };
}

export function computeDailyLogStats(dateStr: string, entries: readonly WhistleLogEntry[]): DailyLogStats {
  const statusCounts = { decision: 0, blocked: 0, done: 0 };
  const byModel: Record<string, ModelStats> = {};
  const firstAudioSamples: number[] = [];
  let briefCount = 0;
  let detailCount = 0;
  let repeatCount = 0;
  let playedCount = 0;
  let mutedCount = 0;
  let interruptedCount = 0;
  let totalAudioSec = 0;
  let totalCostUsd = 0;

  for (const raw of entries) {
    if (raw.type !== "detail" && raw.type !== "repeat") {
      const e = raw as BriefLogEntry;
      briefCount += 1;
      statusCounts[e.status] = (statusCounts[e.status] ?? 0) + 1;
      if (e.played) playedCount += 1;
      if (e.muted) mutedCount += 1;
      if (e.interrupted) interruptedCount += 1;
      if (typeof e.timings?.firstAudioMs === "number") {
        firstAudioSamples.push(e.timings.firstAudioMs);
      }

      const claudeModel = e.claude?.model ?? e.model;
      const claudeUsage = e.claude?.usage;
      if (claudeUsage && claudeModel) {
        const cm = getOrInitModel(byModel, claudeModel);
        cm.calls += 1;
        cm.inputTokens += Math.max(0, Number(claudeUsage.input_tokens ?? 0));
        cm.outputTokens += Math.max(0, Number(claudeUsage.output_tokens ?? 0));
        cm.cacheCreateTokens += Math.max(0, Number(claudeUsage.cache_creation_input_tokens ?? 0));
        cm.cacheReadTokens += Math.max(0, Number(claudeUsage.cache_read_input_tokens ?? 0));
        cm.costUsd += Math.max(0, Number(e.claude?.cost_usd ?? 0));
      }

      const ttsSum = accumulateTts(byModel, e.tts);
      totalAudioSec += ttsSum.audioSec;
      totalCostUsd += Math.max(0, Number(e.cost_usd ?? (e.claude?.cost_usd ?? 0) + ttsSum.costUsd));
    } else {
      if (raw.type === "detail") detailCount += 1;
      else if (raw.type === "repeat") repeatCount += 1;
      if (raw.played) playedCount += 1;
      if (raw.interrupted) interruptedCount += 1;
      const ttsSum = accumulateTts(byModel, raw.tts);
      totalAudioSec += ttsSum.audioSec;
      totalCostUsd += Math.max(0, Number(raw.cost_usd ?? ttsSum.costUsd));
    }
  }

  for (const m of Object.values(byModel)) {
    m.audioSec = Math.round(m.audioSec * 1000) / 1000;
    m.costUsd = Math.round(m.costUsd * 1e8) / 1e8;
  }

  return {
    dateStr,
    totalEvents: entries.length,
    briefCount,
    detailCount,
    repeatCount,
    statusCounts,
    playedCount,
    mutedCount,
    interruptedCount,
    firstAudioMedianMs: percentile(firstAudioSamples, 0.5),
    firstAudioP90Ms: percentile(firstAudioSamples, 0.9),
    totalAudioSec: Math.round(totalAudioSec * 1000) / 1000,
    totalCostUsd: Math.round(totalCostUsd * 1e8) / 1e8,
    byModel,
  };
}

function formatLocalTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

function fmtSec(ms: number | null): string {
  return ms !== null ? `${(ms / 1000).toFixed(2)}s` : "-";
}

export function formatBriefLogSummary(dateStr: string, entries: readonly WhistleLogEntry[]): string {
  const stats = computeDailyLogStats(dateStr, entries);

  const lines: string[] = [
    `whistle brief log summary (${dateStr})`,
    `  events=${stats.totalEvents} (brief=${stats.briefCount} detail=${stats.detailCount} repeat=${stats.repeatCount}) | ` +
      `status(decision=${stats.statusCounts.decision} blocked=${stats.statusCounts.blocked} done=${stats.statusCounts.done}) | ` +
      `played=${stats.playedCount} muted=${stats.mutedCount} interrupted=${stats.interruptedCount}`,
    `  open latency: median=${fmtSec(stats.firstAudioMedianMs)} p90=${fmtSec(stats.firstAudioP90Ms)} | ` +
      `audio=${stats.totalAudioSec.toFixed(2)}s | est_cost=$${stats.totalCostUsd.toFixed(6)}`,
  ];

  const models = Object.values(stats.byModel);
  if (models.length > 0) {
    lines.push("  models:");
    for (const m of models) {
      const cachePart =
        m.cacheCreateTokens > 0 || m.cacheReadTokens > 0
          ? ` cache_w=${m.cacheCreateTokens} cache_r=${m.cacheReadTokens}`
          : "";
      const audioPart = m.audioSec > 0 ? ` audio=${m.audioSec.toFixed(2)}s` : "";
      lines.push(
        `    - ${m.model}: calls=${m.calls} in=${m.inputTokens} out=${m.outputTokens}${cachePart}${audioPart} cost=$${m.costUsd.toFixed(6)}`,
      );
    }
  }

  lines.push("");

  for (const raw of entries) {
    if (raw.type !== "detail" && raw.type !== "repeat") {
      const e = raw as BriefLogEntry;
      const t = e.timings;
      const timingStr = [
        `ext=${t.extractMs}ms`,
        `claude=${t.claudeShortMs}/${t.claudeDetailMs}ms`,
        `tts=${t.ttsFirstMs !== null ? `${t.ttsFirstMs}ms` : "-"}`,
        `open=${fmtSec(t.firstAudioMs)}`,
      ].join(" ");
      const flags = [
        "brief",
        e.played ? "played" : e.muted ? "muted" : "not-played",
        e.interrupted ? "interrupted" : null,
        e.tier,
        e.model,
        `$${Number(e.cost_usd ?? 0).toFixed(6)}`,
      ]
        .filter(Boolean)
        .join(", ");

      lines.push(`[${formatLocalTime(e.ts)}] ${e.terminal} (${e.spokenName}) [${e.status}] (${flags})`);
      lines.push(`  timings : ${timingStr}`);
      lines.push(`  brief   : ${e.shortText}`);
      lines.push(
        `  lens    : extracted=${e.extractedText.length} chars, detail=${e.detailText.length} chars, audio=${Number(e.tts?.total_audio_sec ?? 0).toFixed(2)}s`,
      );
    } else {
      const flags = [
        raw.type,
        raw.played ? "played" : "not-played",
        raw.interrupted ? "interrupted" : null,
        `${raw.tts?.sentences?.length ?? 0}句`,
        `${Number(raw.tts?.total_audio_sec ?? 0).toFixed(2)}s`,
        `$${Number(raw.cost_usd ?? 0).toFixed(6)}`,
      ]
        .filter(Boolean)
        .join(", ");
      lines.push(`[${formatLocalTime(raw.ts)}] ${raw.terminal} (${raw.spokenName}) [${raw.status}] (${flags})`);
      lines.push(`  text    : ${raw.text.slice(0, 100)}`);
    }
  }

  return lines.join("\n");
}

function parseArgs(argv: string[]): { dateStr: string; logDir: string } {
  let dateStr = formatLocalDate(new Date());
  let dirArg: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--dir" && argv[i + 1]) {
      dirArg = argv[++i];
      continue;
    }
    if (arg === "-h" || arg === "--help") {
      console.log("Usage: bun scripts/show-log.ts [YYYY-MM-DD] [--dir <logDir>]");
      process.exit(0);
    }
    if (/^\d{4}-\d{2}-\d{2}$/.test(arg)) {
      dateStr = arg;
    }
  }

  const logDir = parseLogDir(dirArg ?? process.env["WHISTLE_LOG_DIR"]) ?? parseLogDir(undefined)!;
  return { dateStr, logDir };
}

if (import.meta.main) {
  const { dateStr, logDir } = parseArgs(process.argv.slice(2));
  const filePath = join(logDir, `briefs-${dateStr}.jsonl`);
  if (!existsSync(filePath)) {
    console.log(`No brief log found for ${dateStr} (${filePath})`);
    process.exit(0);
  }
  const raw = readFileSync(filePath, "utf8");
  const entries: WhistleLogEntry[] = raw
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as WhistleLogEntry];
      } catch {
        return [];
      }
    });
  console.log(formatBriefLogSummary(dateStr, entries));
}
