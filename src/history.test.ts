import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, parseHistoryDir } from "./config.ts";
import {
  BriefJsonlLogger,
  JsonlHistoryLogger,
  briefLogFilePath,
  formatLocalDate,
  historyFilePath,
  type HistoryEntry,
  type WhistleLogEntry,
} from "./history.ts";
import { computeDailyLogStats, formatBriefLogSummary, percentile } from "../scripts/show-log.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "whistle-history-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("history directory config", () => {
  test("defaults to ~/.local/state/whistle and supports WHISTLE_HISTORY_DIR override and opt-out", () => {
    expect(loadConfig({}).historyDir).toBe(join(homedir(), ".local", "state", "whistle"));
    expect(loadConfig({ WHISTLE_HISTORY_DIR: "/tmp/custom-whistle-logs" }).historyDir).toBe("/tmp/custom-whistle-logs");
    expect(parseHistoryDir("~/logs/whistle")).toBe(join(homedir(), "logs", "whistle"));
    expect(parseHistoryDir("off")).toBeNull();
    expect(parseHistoryDir("NONE")).toBeNull();
  });
});

describe("JsonlHistoryLogger", () => {
  test("appends JSONL entries to history-YYYY-MM-DD.jsonl and rolls over by local date", () => {
    const root = makeTempDir();
    const dir = join(root, "nested", "whistle");
    let current = new Date(2026, 11, 7, 23, 59, 50);

    const logger = new JsonlHistoryLogger({ dir, now: () => current });
    logger.append({
      type: "brief",
      id: "brief-1",
      paneId: "t1",
      label: "whistle Claude",
      status: "done",
      shortText: "whistle 刚做完了。",
      detailText: "全部测试都已经跑完并顺利通过。",
      model: "claude-sonnet-5-5",
      shortMs: 800,
      detailMs: 1400,
    });

    current = new Date(2026, 11, 8, 0, 0, 5);
    logger.append({
      type: "playback",
      action: "finish",
      kind: "short",
      paneId: "t1",
      label: "whistle Claude",
      firstAudioMs: 1200,
    });

    const day1Path = historyFilePath(dir, new Date(2026, 11, 7));
    const day2Path = historyFilePath(dir, new Date(2026, 11, 8));
    expect(day1Path).toBe(join(dir, "history-2026-12-07.jsonl"));
    expect(day2Path).toBe(join(dir, "history-2026-12-08.jsonl"));
    expect(formatLocalDate(new Date(2026, 0, 5))).toBe("2026-01-05");

    const day1Lines = readFileSync(day1Path, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as HistoryEntry);
    expect(day1Lines.length).toBe(1);

    const day2Lines = readFileSync(day2Path, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as HistoryEntry);
    expect(day2Lines.length).toBe(1);
  });

  test("strips audio/inlineData keys and redacts secret values without ever throwing on I/O errors", () => {
    const root = makeTempDir();
    const logger = new JsonlHistoryLogger({
      dir: root,
      now: () => new Date(2026, 11, 7, 12, 0, 0),
      redactValues: ["fake-secret-token-12345"],
    });

    logger.append({
      type: "warning",
      kind: "tts_error",
      message: "failed with key=fake-secret-token-12345",
      details: {
        audio: "BASE64_SHOULD_NOT_PERSIST",
        inlineData: { data: "RAW_PCM" },
        info: "ok",
      },
    });

    const raw = readFileSync(join(root, "history-2026-12-07.jsonl"), "utf8");
    expect(raw).not.toContain("BASE64_SHOULD_NOT_PERSIST");
    expect(raw).not.toContain("RAW_PCM");
    expect(raw).not.toContain("fake-secret-token-12345");
    expect(raw).toContain("[REDACTED]");

    const blockerFile = join(root, "not-a-dir");
    writeFileSync(blockerFile, "x", "utf8");
    const brokenLogger = new JsonlHistoryLogger({ dir: join(blockerFile, "sub") });
    expect(() => brokenLogger.append({ type: "warning", kind: "test", message: "safe" })).not.toThrow();
  });
});

describe("BriefJsonlLogger and show-log statistics", () => {
  test("writes brief/detail/repeat JSONL records with usage & cost, redacts keys, and computes daily & per-model stats + P50/P90", () => {
    const dir = makeTempDir();
    const date = new Date(2026, 11, 9, 14, 30, 0);
    const logger = new BriefJsonlLogger({
      dir,
      now: () => date,
      redactValues: ["sk-ant-secret-key"],
    });

    logger.logBrief({
      type: "brief",
      id: "brief-1",
      terminal: "t4n",
      spokenName: "日常协调",
      status: "decision",
      tier: "medium",
      extractedText: "原文含密钥 sk-ant-secret-key 与三个问题的回答。",
      shortText: "日常协调回答了三个问题，需要你拍板两件事。",
      detailText: "详细播报稿内容。",
      timings: {
        extractMs: 25,
        claudeShortMs: 900,
        claudeDetailMs: 2100,
        ttsFirstMs: 3100,
        firstAudioMs: 4000,
      },
      played: true,
      interrupted: false,
      muted: false,
      model: "claude-sonnet-5-5",
      claude: {
        model: "claude-sonnet-5-5",
        usage: {
          input_tokens: 1000,
          output_tokens: 300,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 200,
        },
        cost_usd: 0.00504,
      },
      tts: {
        model: "gemini-3.8-flash-tts",
        voice: "Kore",
        sentences: [
          {
            index: 0,
            chars: 21,
            audio_sec: 4.2,
            usageMetadata: {
              promptTokenCount: 30,
              candidatesTokenCount: 500,
              promptTokensDetails: [{ modality: "TEXT", tokenCount: 30 }],
              candidatesTokensDetails: [{ modality: "AUDIO", tokenCount: 500 }],
            },
            cost_usd: 0.003015,
          },
        ],
        total_audio_sec: 4.2,
        cost_usd: 0.003015,
      },
      cost_usd: 0.008055,
    });

    logger.logBrief({
      type: "brief",
      id: "brief-2",
      terminal: "t4v",
      spokenName: "personal context server",
      status: "done",
      tier: "short",
      extractedText: "全部测试通过。",
      shortText: "personal context server 测试全过了。",
      detailText: "测试全过了。",
      timings: {
        extractMs: 12,
        claudeShortMs: 700,
        claudeDetailMs: 1200,
        ttsFirstMs: 2200,
        firstAudioMs: 3000,
      },
      played: true,
      interrupted: false,
      muted: false,
      model: "claude-sonnet-5-5",
      claude: {
        model: "claude-sonnet-5-5",
        usage: { input_tokens: 500, output_tokens: 100 },
        cost_usd: 0.002,
      },
      tts: {
        model: "gemini-3.8-flash-tts",
        voice: "Kore",
        sentences: [
          {
            index: 0,
            chars: 18,
            audio_sec: 2.8,
            usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 300 },
            cost_usd: 0.00181,
          },
        ],
        total_audio_sec: 2.8,
        cost_usd: 0.00181,
      },
      cost_usd: 0.00381,
    });

    logger.logBrief({
      type: "detail",
      id: "detail-1",
      briefId: "brief-1",
      terminal: "t4n",
      spokenName: "日常协调",
      status: "decision",
      text: "详细播报稿内容。",
      timings: { ttsFirstMs: 2800 },
      played: true,
      interrupted: true,
      tts: {
        model: "gemini-3.8-flash-tts",
        voice: "Kore",
        sentences: [
          {
            index: 0,
            chars: 8,
            audio_sec: 1.5,
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 200 },
            cost_usd: 0.001205,
          },
        ],
        total_audio_sec: 1.5,
        cost_usd: 0.001205,
      },
      cost_usd: 0.001205,
    });

    const filePath = briefLogFilePath(dir, date);
    expect(filePath).toBe(join(dir, "briefs-2026-12-09.jsonl"));
    const raw = readFileSync(filePath, "utf8");
    expect(raw).not.toContain("sk-ant-secret-key");
    expect(raw).toContain("[REDACTED]");

    const entries = raw
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as WhistleLogEntry);
    expect(entries.length).toBe(3);

    const stats = computeDailyLogStats("2026-12-09", entries);
    expect(stats.briefCount).toBe(2);
    expect(stats.detailCount).toBe(1);
    expect(stats.repeatCount).toBe(0);
    expect(stats.statusCounts).toEqual({ decision: 1, blocked: 0, done: 1 });
    expect(stats.playedCount).toBe(3);
    expect(stats.interruptedCount).toBe(1);
    expect(stats.firstAudioMedianMs).toBe(3500);
    expect(stats.firstAudioP90Ms).toBe(4000);
    expect(stats.totalAudioSec).toBeCloseTo(8.5, 3);
    expect(stats.totalCostUsd).toBeCloseTo(0.01307, 6);

    expect(stats.byModel["claude-sonnet-5-5"]).toEqual({
      model: "claude-sonnet-5-5",
      calls: 2,
      inputTokens: 1500,
      outputTokens: 400,
      cacheCreateTokens: 0,
      cacheReadTokens: 200,
      audioSec: 0,
      costUsd: 0.00704,
    });
    expect(stats.byModel["gemini-3.8-flash-tts"]).toEqual({
      model: "gemini-3.8-flash-tts",
      calls: 3,
      inputTokens: 60,
      outputTokens: 1000,
      cacheCreateTokens: 0,
      cacheReadTokens: 0,
      audioSec: 8.5,
      costUsd: 0.00603,
    });

    const summary = formatBriefLogSummary("2026-12-09", entries);
    expect(summary).toContain("median=3.50s p90=4.00s");
    expect(summary).toContain("claude-sonnet-5-5: calls=2");
    expect(summary).toContain("gemini-3.8-flash-tts: calls=3");
    expect(summary).toContain("audio=8.50s");
    expect(summary).toContain("detail, played, interrupted");

    // Verify percentile math across larger distribution.
    expect(percentile([1000, 2000, 3000, 4000, 5000, 6000, 7000, 8000, 9000, 10000], 0.5)).toBe(5500);
    expect(percentile([1000, 2000, 3000, 4000, 5000, 6000, 7000, 8000, 9000, 10000], 0.9)).toBe(9000);
  });
});
