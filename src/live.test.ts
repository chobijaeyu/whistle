import { describe, expect, test } from "bun:test";
import { MediaModality } from "@google/genai";
import { LIVE_RATES_PER_M, UsageTracker } from "./live.ts";

describe("UsageTracker", () => {
  test("accumulates modality tokens and calculates Gemini 4 Live paid-tier cost", () => {
    const tracker = new UsageTracker();
    const snap = tracker.record({
      promptTokensDetails: [
        { modality: MediaModality.AUDIO, tokenCount: 100_000 },
        { modality: MediaModality.TEXT, tokenCount: 20_000 },
      ],
      responseTokensDetails: [
        { modality: MediaModality.AUDIO, tokenCount: 50_000 },
        { modality: MediaModality.TEXT, tokenCount: 10_000 },
      ],
      thoughtsTokenCount: 5_000,
    });

    expect(snap.turns).toBe(1);
    expect(snap.audioInputTokens).toBe(100_000);
    expect(snap.textInputTokens).toBe(20_000);
    expect(snap.audioOutputTokens).toBe(50_000);
    expect(snap.textOutputTokens).toBe(10_000);
    expect(snap.thinkingTokens).toBe(5_000);
    expect(snap.totalTokens).toBe(185_000);

    const expectedUsd =
      (100_000 * LIVE_RATES_PER_M.audioInput +
        20_000 * LIVE_RATES_PER_M.textInput +
        50_000 * LIVE_RATES_PER_M.audioOutput +
        15_000 * LIVE_RATES_PER_M.textOutput) /
      1_000_000;
    expect(snap.estimatedCostUsd).toBeCloseTo(expectedUsd, 8);
  });

  test("falls back cleanly when modality details are absent", () => {
    const tracker = new UsageTracker();
    const snap = tracker.record({
      promptTokenCount: 1000,
      responseTokenCount: 500,
    });
    expect(snap.textInputTokens).toBe(1000);
    expect(snap.audioOutputTokens).toBe(500);
    expect(snap.totalTokens).toBe(1500);
  });
});
