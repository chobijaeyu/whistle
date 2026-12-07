import { describe, expect, test } from "bun:test";
import { Modality, type GoogleGenAI } from "@google/genai";
import {
  DECISION_LISTEN_WINDOW_MS,
  DEFAULT_LISTEN_WINDOW_MS,
  computeListenWindowMs,
  synthesizeBriefSpeech,
} from "./tts.ts";

describe("computeListenWindowMs", () => {
  test("returns 5s for normal done briefs and 8s for blocked or decision briefs", () => {
    expect(computeListenWindowMs({ status: "done", decision: null })).toBe(DEFAULT_LISTEN_WINDOW_MS);
    expect(computeListenWindowMs({ status: "done", decision: "   " })).toBe(DEFAULT_LISTEN_WINDOW_MS);
    expect(computeListenWindowMs({ status: "blocked", decision: null })).toBe(DECISION_LISTEN_WINDOW_MS);
    expect(computeListenWindowMs({ status: "done", decision: "是否继续部署？" })).toBe(DECISION_LISTEN_WINDOW_MS);
    expect(computeListenWindowMs({ status: "error", decision: "重试还是回滚？" })).toBe(DECISION_LISTEN_WINDOW_MS);
  });
});

describe("synthesizeBriefSpeech", () => {
  test("calls @google/genai generateContent with AUDIO modality and voiceConfig and returns inline audio", async () => {
    const calls: unknown[] = [];
    const ai = {
      models: {
        generateContent: async (req: unknown) => {
          calls.push(req);
          return {
            candidates: [
              {
                content: {
                  parts: [
                    {
                      inlineData: {
                        data: "AAAA",
                        mimeType: "audio/L16;codec=pcm;rate=24000",
                      },
                    },
                  ],
                },
              },
            ],
          };
        },
      },
    } as unknown as GoogleGenAI;

    const audio = await synthesizeBriefSpeech(
      ai,
      { ttsModel: "gemini-3.8-flash-lite-tts", ttsVoice: "Kore", liveVoice: null },
      "whistle Claude 刚跑完测试。",
    );

    expect(audio).toEqual({
      data: "AAAA",
      mimeType: "audio/L16;codec=pcm;rate=24000",
    });
    expect(calls).toEqual([
      {
        model: "gemini-3.8-flash-lite-tts",
        contents: "whistle Claude 刚跑完测试。",
        config: {
          responseModalities: [Modality.AUDIO],
          speechConfig: {
            voiceConfig: {
              prebuiltVoiceConfig: { voiceName: "Kore" },
            },
          },
        },
      },
    ]);
  });

  test("skips API call on empty text and returns null gracefully on synthesis error", async () => {
    let callCount = 0;
    const ai = {
      models: {
        generateContent: async () => {
          callCount += 1;
          throw new Error("TTS unavailable");
        },
      },
    } as unknown as GoogleGenAI;

    expect(
      await synthesizeBriefSpeech(
        ai,
        { ttsModel: "gemini-3.8-flash-lite-tts", ttsVoice: null, liveVoice: null },
        "   ",
      ),
    ).toBeNull();
    expect(callCount).toBe(0);

    expect(
      await synthesizeBriefSpeech(
        ai,
        { ttsModel: "gemini-3.8-flash-lite-tts", ttsVoice: null, liveVoice: null },
        "测试失败",
      ),
    ).toBeNull();
    expect(callCount).toBe(1);
  });
});
