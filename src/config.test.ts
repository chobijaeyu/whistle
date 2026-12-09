import { describe, expect, test } from "bun:test";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  estimateClaudeCostUsd,
  estimateGeminiTtsCostUsd,
  loadConfig,
  parseLogDir,
  resolvePricing,
  validateConfig,
} from "./config.ts";

describe("config defaults, validation, and pricing", () => {
  test("defaults WHISTLE_SUMMARY_MODEL to claude-sonnet-5-5 and validates claude-* prefix", () => {
    const cfg = loadConfig({});
    expect(cfg.summaryModel).toBe("claude-sonnet-5-5");
    expect(() => validateConfig(cfg)).not.toThrow();
    expect(() => validateConfig({ summaryModel: "claude-opus-5-5" })).not.toThrow();

    expect(() => validateConfig({ summaryModel: "gemini-4-hydrogen" })).toThrow(/must start with "claude-"/);
    expect(() => validateConfig({ summaryModel: "gpt-5" })).toThrow(/must start with "claude-"/);
    expect(() => validateConfig({ summaryModel: "" })).toThrow(/must start with "claude-"/);
  });

  test("resolves WHISTLE_LOG_DIR with ~/Library/Logs/whistle default and env overrides", () => {
    expect(loadConfig({}).logDir).toBe(join(homedir(), "Library", "Logs", "whistle"));
    expect(parseLogDir("~/custom-logs")).toBe(join(homedir(), "custom-logs"));
    expect(parseLogDir("/tmp/whistle-test-logs")).toBe("/tmp/whistle-test-logs");
    expect(parseLogDir("off")).toBeNull();
  });

  test("switches default Gemini TTS pricing on 2027-01-01 and supports env overrides", () => {
    const pre2027 = resolvePricing({}, new Date("2026-12-31T23:59:59Z"));
    expect(pre2027.claudeInputPerM).toBe(2.0);
    expect(pre2027.claudeOutputPerM).toBe(10.0);
    expect(pre2027.ttsTextInputPerM).toBe(0.5);
    expect(pre2027.ttsAudioOutputPerM).toBe(6.0);

    const post2027 = resolvePricing({}, new Date("2027-01-01T00:00:00Z"));
    expect(post2027.ttsTextInputPerM).toBe(1.0);
    expect(post2027.ttsAudioOutputPerM).toBe(12.0);

    const overridden = resolvePricing(
      {
        WHISTLE_PRICE_CLAUDE_INPUT_PER_M: "3.5",
        WHISTLE_PRICE_CLAUDE_OUTPUT_PER_M: "15",
        WHISTLE_PRICE_TTS_INPUT_PER_M: "0.8",
        WHISTLE_PRICE_TTS_OUTPUT_PER_M: "9.5",
      },
      new Date("2026-12-09T00:00:00Z"),
    );
    expect(overridden.claudeInputPerM).toBe(3.5);
    expect(overridden.claudeOutputPerM).toBe(15);
    expect(overridden.ttsTextInputPerM).toBe(0.8);
    expect(overridden.ttsAudioOutputPerM).toBe(9.5);
  });

  test("estimates Claude and Gemini TTS cost_usd accurately", () => {
    const pricing = resolvePricing({}, new Date("2026-12-09T00:00:00Z"));

    const claudeCost = estimateClaudeCostUsd(
      {
        input_tokens: 1000,
        output_tokens: 500,
        cache_creation_input_tokens: 400,
        cache_read_input_tokens: 1000,
      },
      pricing,
    );
    // 1000*2 + 500*10 + 400*2.5 + 1000*0.2 = 2000 + 5000 + 1000 + 200 = 8200 / 1e6 = 0.0082
    expect(claudeCost).toBeCloseTo(0.0082, 6);

    const ttsCost = estimateGeminiTtsCostUsd(
      {
        promptTokenCount: 100,
        candidatesTokenCount: 2000,
        promptTokensDetails: [{ modality: "TEXT", tokenCount: 100 }],
        candidatesTokensDetails: [{ modality: "AUDIO", tokenCount: 2000 }],
      },
      pricing,
    );
    // 100*0.5 + 2000*6 = 50 + 12000 = 12050 / 1e6 = 0.01205
    expect(ttsCost).toBeCloseTo(0.01205, 6);
  });
});
