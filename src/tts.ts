import { GoogleGenAI, Modality } from "@google/genai";
import type { WhistleConfig } from "./config.ts";
import type { AgentBrief } from "./summarizer.ts";

export interface TtsAudio {
  data: string;
  mimeType: string;
}

export type TtsSynthesizer = (text: string) => Promise<TtsAudio | null>;

export const DEFAULT_LISTEN_WINDOW_MS = 5000;
export const DECISION_LISTEN_WINDOW_MS = 8000;

export function computeListenWindowMs(brief: Pick<AgentBrief, "status" | "decision">): number {
  if (brief.status === "blocked" || Boolean(brief.decision?.trim())) {
    return DECISION_LISTEN_WINDOW_MS;
  }
  return DEFAULT_LISTEN_WINDOW_MS;
}

/**
 * Synthesizes brief spoken text into audio using Gemini TTS via @google/genai.
 * Returns null on failure or empty output so the browser can fall back to speechSynthesis.
 */
export async function synthesizeBriefSpeech(
  ai: GoogleGenAI,
  config: Pick<WhistleConfig, "ttsModel" | "ttsVoice" | "liveVoice">,
  text: string,
): Promise<TtsAudio | null> {
  const cleaned = text.trim();
  if (!cleaned) return null;

  const voiceName = config.ttsVoice ?? config.liveVoice;
  const speechConfig = voiceName
    ? { voiceConfig: { prebuiltVoiceConfig: { voiceName } } }
    : undefined;

  try {
    const response = await ai.models.generateContent({
      model: config.ttsModel,
      contents: cleaned,
      config: {
        responseModalities: [Modality.AUDIO],
        ...(speechConfig ? { speechConfig } : {}),
      },
    });

    const parts = response.candidates?.[0]?.content?.parts ?? [];
    for (const part of parts) {
      if (part.inlineData?.data) {
        return {
          data: part.inlineData.data,
          mimeType: part.inlineData.mimeType ?? "audio/pcm;rate=24000",
        };
      }
    }
    return null;
  } catch (err) {
    console.warn(`[whistle:tts] synthesis (${config.ttsModel}) failed:`, err instanceof Error ? err.message : String(err));
    return null;
  }
}
