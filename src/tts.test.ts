import { describe, expect, test } from "bun:test";
import {
  DEFAULT_PCM_SAMPLE_RATE,
  computeWavDurationSec,
  ensureWavBuffer,
  hasRiffHeader,
  splitSentences,
  synthesizeGeminiTts,
  synthesizeGeminiTtsDetailed,
  wrapPcmAsWav,
} from "./tts.ts";

describe("WAV header detection and PCM wrapping", () => {
  test("hasRiffHeader detects RIFF bytes and ensureWavBuffer passes existing WAV through untouched", () => {
    const existingWav = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45]);
    expect(hasRiffHeader(existingWav)).toBe(true);
    const out = ensureWavBuffer(existingWav);
    expect(out).toBe(existingWav);
  });

  test("wrapPcmAsWav and ensureWavBuffer wrap raw 24kHz 16-bit mono PCM with a valid 44-byte RIFF/WAVE header", () => {
    const pcm = new Uint8Array([0x01, 0x02, 0x03, 0x04, 0x05, 0x06]);
    expect(hasRiffHeader(pcm)).toBe(false);

    const wav = ensureWavBuffer(pcm);
    expect(hasRiffHeader(wav)).toBe(true);
    expect(wav.byteLength).toBe(44 + pcm.byteLength);

    const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
    expect(String.fromCharCode(...wav.slice(0, 4))).toBe("RIFF");
    expect(view.getUint32(4, true)).toBe(36 + pcm.byteLength);
    expect(String.fromCharCode(...wav.slice(8, 12))).toBe("WAVE");
    expect(String.fromCharCode(...wav.slice(12, 16))).toBe("fmt ");
    expect(view.getUint32(16, true)).toBe(16);
    expect(view.getUint16(20, true)).toBe(1); // PCM
    expect(view.getUint16(22, true)).toBe(1); // mono
    expect(view.getUint32(24, true)).toBe(DEFAULT_PCM_SAMPLE_RATE); // 24000
    expect(view.getUint32(28, true)).toBe(48000); // byteRate = 24000 * 1 * 2
    expect(view.getUint16(32, true)).toBe(2); // blockAlign
    expect(view.getUint16(34, true)).toBe(16); // bitsPerSample
    expect(String.fromCharCode(...wav.slice(36, 40))).toBe("data");
    expect(view.getUint32(40, true)).toBe(pcm.byteLength);
    expect([...wav.slice(44)]).toEqual([0x01, 0x02, 0x03, 0x04, 0x05, 0x06]);

    // Custom sample rate check.
    const wav16k = wrapPcmAsWav(pcm, 16000);
    expect(new DataView(wav16k.buffer).getUint32(24, true)).toBe(16000);

    // 48,000 bytes at 24kHz 16-bit mono = exactly 1.000s.
    const oneSecWav = wrapPcmAsWav(new Uint8Array(48000));
    expect(computeWavDurationSec(oneSecWav)).toBe(1);
    const halfSecWav = wrapPcmAsWav(new Uint8Array(24000));
    expect(computeWavDurationSec(halfSecWav)).toBe(0.5);
  });
});

describe("splitSentences", () => {
  test("splits Chinese and English sentences cleanly without breaking decimals or closing quotes", () => {
    const text =
      "预览服务已经关掉了。版本 3.14 的测试全部通过！你现在想先接夜间主题，还是先做动效小样？另外说一句「细节请看屏幕。」";
    expect(splitSentences(text)).toEqual([
      "预览服务已经关掉了。",
      "版本 3.14 的测试全部通过！",
      "你现在想先接夜间主题，还是先做动效小样？",
      "另外说一句「细节请看屏幕。」",
    ]);
  });

  test("splits on newlines, splits long comma clauses, and merges tiny trailing fragments", () => {
    expect(splitSentences("第一段结束了\n第二段在这里。\n好。")).toEqual([
      "第一段结束了",
      "第二段在这里。好。",
    ]);

    const longClause =
      "这件事的前因是这样的，首先数据库迁移脚本在测试环境跑通了，然后灰度环境发现有个老字段默认值不对，接着我们又回滚了一次，最后确认需要你拍板。";
    const parts = splitSentences(longClause, 40);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.join("")).toBe(longClause);
  });

  test("returns empty array for blank input", () => {
    expect(splitSentences("   \n\t  ")).toEqual([]);
  });
});

describe("synthesizeGeminiTts", () => {
  test("calls Gemini REST generateContent with AUDIO modality and Kore voice, handling both PCM and RIFF responses", async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const rawPcm = new Uint8Array([0x10, 0x20, 0x30, 0x40]);
    const existingWav = wrapPcmAsWav(new Uint8Array([0x55, 0x66]));
    let nextPayload: Uint8Array = rawPcm;

    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), init });
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    inlineData: {
                      mimeType: "audio/pcm;rate=24000",
                      data: Buffer.from(nextPayload).toString("base64"),
                    },
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const cfg = {
      geminiApiKey: "fake-gemini-key",
      geminiApiBase: "https://generativelanguage.googleapis.com",
      ttsModel: "gemini-3.8-flash-tts",
      ttsVoice: "Kore",
      ttsStyle: "",
      ttsLanguage: "cmn-CN",
    };

    // 1. Raw PCM gets wrapped into RIFF/WAVE.
    const wavFromPcm = await synthesizeGeminiTts(cfg, "whistle Claude：做完了，测试全过了", {
      fetchImpl: fakeFetch,
    });
    expect(hasRiffHeader(wavFromPcm)).toBe(true);
    expect(wavFromPcm.byteLength).toBe(44 + rawPcm.byteLength);

    // Check REST endpoint, headers (API key in header, never in URL), and body.
    expect(calls[0]?.url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash-tts:generateContent",
    );
    expect(calls[0]?.url).not.toContain("fake-gemini-key");
    const headers = calls[0]?.init?.headers as Record<string, string>;
    expect(headers["x-goog-api-key"]).toBe("fake-gemini-key");
    const body = JSON.parse(String(calls[0]?.init?.body));
    expect(body).toEqual({
      contents: [{ parts: [{ text: "whistle Claude：做完了，测试全过了" }] }],
      generationConfig: {
        responseModalities: ["AUDIO"],
        speechConfig: {
          languageCode: "cmn-CN",
          voiceConfig: {
            prebuiltVoiceConfig: { voiceName: "Kore" },
          },
        },
      },
    });

    // 2. Existing RIFF WAV passes through without double-wrapping.
    nextPayload = existingWav;
    const wavDirect = await synthesizeGeminiTts(cfg, "第二句。", { fetchImpl: fakeFetch });
    expect(wavDirect.byteLength).toBe(existingWav.byteLength);
    expect(hasRiffHeader(wavDirect)).toBe(true);
  });

  test("synthesizeGeminiTtsDetailed returns wav, audioSec, and Gemini usageMetadata", async () => {
    const pcmHalfSec = new Uint8Array(24000); // 0.5s at 24kHz 16-bit mono
    const fakeFetch = (async () =>
      new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [{ inlineData: { mimeType: "audio/pcm;rate=24000", data: Buffer.from(pcmHalfSec).toString("base64") } }],
              },
            },
          ],
          usageMetadata: {
            promptTokenCount: 24,
            candidatesTokenCount: 410,
            totalTokenCount: 434,
            promptTokensDetails: [{ modality: "TEXT", tokenCount: 24 }],
            candidatesTokensDetails: [{ modality: "AUDIO", tokenCount: 410 }],
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as unknown as typeof fetch;

    const result = await synthesizeGeminiTtsDetailed(
      {
        geminiApiKey: "fake-key",
        geminiApiBase: "https://generativelanguage.googleapis.com",
        ttsModel: "gemini-3.8-flash-tts",
        ttsVoice: "Kore",
        ttsStyle: "",
        ttsLanguage: "cmn-CN",
      },
      "测试一下语音统计。",
      { fetchImpl: fakeFetch },
    );

    expect(hasRiffHeader(result.wav)).toBe(true);
    expect(result.audioSec).toBe(0.5);
    expect(result.usageMetadata).toEqual({
      promptTokenCount: 24,
      candidatesTokenCount: 410,
      totalTokenCount: 434,
      promptTokensDetails: [{ modality: "TEXT", tokenCount: 24 }],
      candidatesTokensDetails: [{ modality: "AUDIO", tokenCount: 410 }],
    });
  });

  test("throws clean error on HTTP failure or missing API key", async () => {
    const failingFetch = (async () => new Response("quota exceeded", { status: 429 })) as unknown as typeof fetch;
    await expect(
      synthesizeGeminiTts(
        {
          geminiApiKey: "fake-key",
          geminiApiBase: "https://generativelanguage.googleapis.com",
          ttsModel: "gemini-3.8-flash-tts",
          ttsVoice: "Kore",
          ttsStyle: "",
          ttsLanguage: "cmn-CN",
        },
        "测试",
        { fetchImpl: failingFetch },
      ),
    ).rejects.toThrow("Gemini TTS HTTP 429");

    await expect(
      synthesizeGeminiTts(
        {
          geminiApiKey: "",
          geminiApiBase: "https://generativelanguage.googleapis.com",
          ttsModel: "gemini-3.8-flash-tts",
          ttsVoice: "Kore",
          ttsStyle: "",
          ttsLanguage: "cmn-CN",
        },
        "测试",
      ),
    ).rejects.toThrow("GEMINI_API_KEY is not set");
  });
});
