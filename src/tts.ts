import type { GeminiUsageMetadata, WhistleConfig } from "./config.ts";

export const DEFAULT_PCM_SAMPLE_RATE = 24000;
export const DEFAULT_PCM_CHANNELS = 1;
export const DEFAULT_PCM_BITS_PER_SAMPLE = 16;

/**
 * Checks whether a buffer already starts with a RIFF header ("RIFF").
 */
export function hasRiffHeader(buf: Uint8Array): boolean {
  return (
    buf.byteLength >= 4 &&
    buf[0] === 0x52 && // R
    buf[1] === 0x49 && // I
    buf[2] === 0x46 && // F
    buf[3] === 0x46 // F
  );
}

/**
 * Wraps raw signed 16-bit little-endian mono PCM bytes in a standard 44-byte RIFF/WAVE header.
 */
export function wrapPcmAsWav(
  pcm: Uint8Array,
  sampleRate = DEFAULT_PCM_SAMPLE_RATE,
  channels = DEFAULT_PCM_CHANNELS,
  bitsPerSample = DEFAULT_PCM_BITS_PER_SAMPLE,
): Uint8Array {
  const byteRate = sampleRate * channels * (bitsPerSample / 8);
  const blockAlign = channels * (bitsPerSample / 8);
  const dataSize = pcm.byteLength;
  const out = new Uint8Array(44 + dataSize);
  const view = new DataView(out.buffer);

  // "RIFF"
  out[0] = 0x52;
  out[1] = 0x49;
  out[2] = 0x46;
  out[3] = 0x46;
  view.setUint32(4, 36 + dataSize, true);

  // "WAVE"
  out[8] = 0x57;
  out[9] = 0x41;
  out[10] = 0x56;
  out[11] = 0x45;

  // "fmt "
  out[12] = 0x66;
  out[13] = 0x6d;
  out[14] = 0x74;
  out[15] = 0x20;
  view.setUint32(16, 16, true); // PCM subchunk size
  view.setUint16(20, 1, true); // AudioFormat = 1 (PCM)
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);

  // "data"
  out[36] = 0x64;
  out[37] = 0x61;
  out[38] = 0x74;
  out[39] = 0x61;
  view.setUint32(40, dataSize, true);

  out.set(pcm, 44);
  return out;
}

/**
 * Returns `raw` directly when it already carries a RIFF WAV header;
 * otherwise wraps it as 24kHz 16-bit mono PCM WAV.
 */
export function ensureWavBuffer(raw: Uint8Array, sampleRate = DEFAULT_PCM_SAMPLE_RATE): Uint8Array {
  if (hasRiffHeader(raw)) return raw;
  return wrapPcmAsWav(raw, sampleRate, DEFAULT_PCM_CHANNELS, DEFAULT_PCM_BITS_PER_SAMPLE);
}

/**
 * Computes exact audio duration in seconds from a RIFF/WAVE buffer by reading
 * the `fmt ` chunk byteRate and `data` chunk size (falling back to 24kHz 16-bit mono if needed).
 */
export function computeWavDurationSec(wav: Uint8Array): number {
  const defaultByteRate = DEFAULT_PCM_SAMPLE_RATE * DEFAULT_PCM_CHANNELS * (DEFAULT_PCM_BITS_PER_SAMPLE / 8);
  if (!hasRiffHeader(wav) || wav.byteLength < 12) {
    return Number((wav.byteLength / defaultByteRate).toFixed(3));
  }

  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  let byteRate = 0;
  let dataSize: number | null = null;
  let offset = 12;

  while (offset + 8 <= wav.byteLength) {
    const id = String.fromCharCode(wav[offset]!, wav[offset + 1]!, wav[offset + 2]!, wav[offset + 3]!);
    const chunkSize = view.getUint32(offset + 4, true);
    const bodyStart = offset + 8;

    if (id === "fmt " && bodyStart + 12 <= wav.byteLength) {
      byteRate = view.getUint32(bodyStart + 8, true);
    } else if (id === "data") {
      dataSize = Math.min(chunkSize, Math.max(0, wav.byteLength - bodyStart));
      break;
    }

    // RIFF chunks are word-aligned (padded to even byte boundary).
    const nextOffset = bodyStart + chunkSize + (chunkSize % 2);
    if (nextOffset <= offset) break;
    offset = nextOffset;
  }

  const effectiveByteRate = byteRate > 0 ? byteRate : defaultByteRate;
  const effectiveDataSize = dataSize !== null ? dataSize : Math.max(0, wav.byteLength - 44);
  return Number((effectiveDataSize / effectiveByteRate).toFixed(3));
}

const CLOSING_PUNCT = new Set(["”", "’", "」", "』", "）", ")", "】", "]", '"', "'"]);
const HARD_BREAK_PUNCT = new Set(["。", "！", "？", "；", "!", "?"]);

function splitLongClause(sentence: string, maxChars: number): string[] {
  if (sentence.length <= maxChars) return [sentence];
  const parts: string[] = [];
  let rest = sentence;
  while (rest.length > maxChars) {
    const minCut = Math.floor(maxChars * 0.4);
    let cutIdx = -1;
    for (let i = Math.min(maxChars, rest.length - 1); i >= minCut; i--) {
      const ch = rest[i]!;
      if (ch === "，" || ch === "," || ch === "、" || ch === "：" || ch === ":") {
        cutIdx = i + 1;
        break;
      }
    }
    if (cutIdx === -1) {
      cutIdx = maxChars;
    }
    const piece = rest.slice(0, cutIdx).trim();
    if (piece) parts.push(piece);
    rest = rest.slice(cutIdx).trim();
  }
  if (rest) parts.push(rest);
  return parts;
}

/**
 * Splits spoken Chinese/English text into natural sentence chunks for low-latency
 * sentence-by-sentence TTS generation and pipelined playback.
 */
export function splitSentences(text: string, maxSentenceChars = 90): string[] {
  const normalized = text.replace(/\r\n?/g, "\n").trim();
  if (!normalized) return [];

  const rawSentences: string[] = [];
  let current = "";

  const flush = () => {
    const trimmed = current.trim();
    if (trimmed) rawSentences.push(trimmed);
    current = "";
  };

  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i]!;
    if (ch === "\n") {
      flush();
      continue;
    }

    current += ch;

    const isAsciiPeriodBreak =
      ch === "." &&
      !(i > 0 && /\d/.test(normalized[i - 1]!) && i + 1 < normalized.length && /\d/.test(normalized[i + 1]!)) &&
      (i + 1 >= normalized.length || /\s/.test(normalized[i + 1]!) || CLOSING_PUNCT.has(normalized[i + 1]!));

    if (HARD_BREAK_PUNCT.has(ch) || isAsciiPeriodBreak) {
      while (
        i + 1 < normalized.length &&
        (CLOSING_PUNCT.has(normalized[i + 1]!) || HARD_BREAK_PUNCT.has(normalized[i + 1]!))
      ) {
        i += 1;
        current += normalized[i]!;
      }
      flush();
    }
  }
  flush();

  const split = rawSentences.flatMap((s) => splitLongClause(s, maxSentenceChars));

  const merged: string[] = [];
  for (const piece of split) {
    const visibleLen = piece.replace(/\s+/g, "").length;
    if (merged.length > 0 && visibleLen <= 3) {
      merged[merged.length - 1] = `${merged[merged.length - 1]}${piece}`;
    } else {
      merged.push(piece);
    }
  }

  return merged;
}

export interface TtsSynthesisResult {
  wav: Uint8Array;
  audioSec: number;
  usageMetadata: GeminiUsageMetadata | null;
}

export type TtsSynthesizer = (
  text: string,
  signal?: AbortSignal,
) => Promise<Uint8Array | TtsSynthesisResult>;

export interface GeminiTtsOptions {
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

interface GeminiGenerateContentResponse {
  candidates?: Array<{
    content?: {
      parts?: Array<{
        inlineData?: {
          data?: string;
          mimeType?: string;
        };
      }>;
    };
  }>;
  usageMetadata?: GeminiUsageMetadata;
  error?: {
    message?: string;
    code?: number;
  };
}

/**
 * Calls Gemini REST `generateContent` (`gemini-3.8-flash-tts`) with AUDIO modality and Kore voice,
 * returning the WAV buffer alongside exact audio duration (seconds) and Gemini `usageMetadata`.
 */
export async function synthesizeGeminiTtsDetailed(
  config: Pick<WhistleConfig, "geminiApiKey" | "geminiApiBase" | "ttsModel" | "ttsVoice" | "ttsStyle" | "ttsLanguage">,
  text: string,
  options: GeminiTtsOptions = {},
): Promise<TtsSynthesisResult> {
  const cleaned = text.trim();
  if (!cleaned) {
    throw new Error("TTS text is empty");
  }
  if (!config.geminiApiKey) {
    throw new Error("GEMINI_API_KEY is not set");
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const base = config.geminiApiBase.replace(/\/+$/, "");
  const url = `${base}/v1beta/models/${encodeURIComponent(config.ttsModel)}:generateContent`;

  const response = await fetchImpl(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-goog-api-key": config.geminiApiKey,
    },
    body: JSON.stringify({
      contents: [{ parts: [config.ttsStyle ? { text: cleaned, speechMetadata: { style: config.ttsStyle } } : { text: cleaned }] }],
      generationConfig: {
        responseModalities: ["AUDIO"],
        speechConfig: {
          languageCode: config.ttsLanguage,
          voiceConfig: {
            prebuiltVoiceConfig: {
              voiceName: config.ttsVoice,
            },
          },
        },
      },
    }),
    signal: options.signal,
  });

  if (!response.ok) {
    const errBody = await response.text().catch(() => "");
    throw new Error(`Gemini TTS HTTP ${response.status}${errBody ? `: ${errBody.slice(0, 300)}` : ""}`);
  }

  const payload = (await response.json()) as GeminiGenerateContentResponse;
  const parts = payload.candidates?.[0]?.content?.parts ?? [];
  for (const part of parts) {
    const b64 = part.inlineData?.data;
    if (b64) {
      const raw = new Uint8Array(Buffer.from(b64, "base64"));
      if (raw.byteLength === 0) continue;
      const wav = ensureWavBuffer(raw);
      return {
        wav,
        audioSec: computeWavDurationSec(wav),
        usageMetadata: payload.usageMetadata ?? null,
      };
    }
  }

  throw new Error("Gemini TTS response did not contain inlineData audio");
}

export async function synthesizeGeminiTts(
  config: Pick<WhistleConfig, "geminiApiKey" | "geminiApiBase" | "ttsModel" | "ttsVoice" | "ttsStyle" | "ttsLanguage">,
  text: string,
  options: GeminiTtsOptions = {},
): Promise<Uint8Array> {
  const result = await synthesizeGeminiTtsDetailed(config, text, options);
  return result.wav;
}
