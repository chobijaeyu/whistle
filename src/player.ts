import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { GeminiUsageMetadata } from "./config.ts";
import type { BriefStatus } from "./history.ts";
import { computeWavDurationSec, splitSentences, type TtsSynthesisResult, type TtsSynthesizer } from "./tts.ts";

export type PlaybackKind = "short" | "detail" | "repeat";

export interface PlaybackItem {
  id: string;
  kind: PlaybackKind;
  status: BriefStatus;
  paneId: string;
  label: string;
  text: string;
  enqueuedAt: number;
}

export interface PlaybackSnapshot {
  id: string;
  kind: PlaybackKind;
  status: BriefStatus;
  paneId: string;
  label: string;
  text: string;
  enqueuedAt: number;
}

export type AudioPlayer = (wav: Uint8Array, signal: AbortSignal) => Promise<void>;

export interface SentenceTtsMetric {
  index: number;
  chars: number;
  audioSec: number;
  usageMetadata: GeminiUsageMetadata | null;
}

export interface PlaybackQueueEvents {
  onStart?: (item: PlaybackItem) => void;
  onSentenceSynthesized?: (item: PlaybackItem, metric: SentenceTtsMetric) => void;
  onFirstAudio?: (item: PlaybackItem, firstAudioMs: number) => void;
  onFinish?: (item: PlaybackItem) => void;
  onError?: (item: PlaybackItem, error: Error) => void;
  onStop?: (stoppedItem: PlaybackItem | null, clearedCount: number, clearedItems: PlaybackItem[]) => void;
}

let tempAudioSeq = 0;

/**
 * Plays a WAV buffer on macOS using `afplay`, killing playback immediately when `signal` aborts.
 */
export async function playWavWithAfplay(wav: Uint8Array, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  const filePath = join(tmpdir(), `whistle-tts-${process.pid}-${++tempAudioSeq}.wav`);
  writeFileSync(filePath, wav);
  const keepDir = process.env["WHISTLE_AUDIO_DIR"] ?? join(homedir(), "Library/Logs/whistle/audio");
  if (keepDir !== "off") {
    try {
      mkdirSync(keepDir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      writeFileSync(join(keepDir, `${stamp}-${tempAudioSeq}.wav`), wav);
    } catch {
      // keeping a copy is best-effort
    }
  }

  const proc = Bun.spawn(["afplay", filePath], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "pipe",
  });

  const onAbort = () => {
    try {
      proc.kill("SIGKILL");
    } catch {
      // ignore if already exited
    }
  };

  signal.addEventListener("abort", onAbort, { once: true });
  if (signal.aborted) {
    onAbort();
  }

  try {
    const code = await proc.exited;
    if (!signal.aborted && code !== 0) {
      const errText = await new Response(proc.stderr).text().catch(() => "");
      throw new Error(`afplay exited with code ${code}${errText.trim() ? `: ${errText.trim()}` : ""}`);
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
    try {
      rmSync(filePath, { force: true });
    } catch {
      // ignore temp cleanup failure
    }
  }
}

/**
 * Lower number = higher priority:
 *   0: explicit user requests (/detail, /repeat)
 *   1: urgent agent alerts (decision / blocked)
 *   2: normal completion alerts (done)
 */
export function playbackPriority(item: Pick<PlaybackItem, "kind" | "status">): number {
  if (item.kind === "detail" || item.kind === "repeat") return 0;
  if (item.status === "decision" || item.status === "blocked") return 1;
  return 2;
}

export interface PlaybackQueueOptions {
  synthesize: TtsSynthesizer;
  playAudio?: AudioPlayer;
  events?: PlaybackQueueEvents;
  now?: () => number;
}

/**
 * Single-speaker priority playback queue with sentence-level synthesis/playback pipelining.
 * - Only one item plays at a time.
 * - New items queue by priority: user requests > decision/blocked > done (FIFO within same priority).
 * - Within an item, sentence N+1 is synthesized in parallel while sentence N plays.
 * - `stop()` immediately aborts active synthesis & playback and clears all queued items.
 */
export class PlaybackQueue {
  private readonly synthesize: TtsSynthesizer;
  private readonly playAudio: AudioPlayer;
  private readonly events: PlaybackQueueEvents;
  private readonly now: () => number;
  private readonly queue: PlaybackItem[] = [];
  private active: PlaybackItem | null = null;
  private activeController: AbortController | null = null;
  private pumpPromise: Promise<void> | null = null;
  private nextId = 0;

  constructor(options: PlaybackQueueOptions) {
    this.synthesize = options.synthesize;
    this.playAudio = options.playAudio ?? playWavWithAfplay;
    this.events = options.events ?? {};
    this.now = options.now ?? Date.now;
  }

  enqueue(input: Omit<PlaybackItem, "id" | "enqueuedAt"> & { id?: string }): PlaybackItem {
    const item: PlaybackItem = {
      id: input.id ?? `play-${++this.nextId}`,
      kind: input.kind,
      status: input.status,
      paneId: input.paneId,
      label: input.label,
      text: input.text.trim(),
      enqueuedAt: this.now(),
    };
    if (!item.text) return item;

    const prio = playbackPriority(item);
    let insertAt = this.queue.length;
    for (let i = 0; i < this.queue.length; i++) {
      if (prio < playbackPriority(this.queue[i]!)) {
        insertAt = i;
        break;
      }
    }
    this.queue.splice(insertAt, 0, item);
    this.ensurePump();
    return item;
  }

  stop(): { stopped: boolean; cleared: number } {
    const stoppedItem = this.active;
    const clearedItems = this.queue.splice(0, this.queue.length);
    const cleared = clearedItems.length;
    const controller = this.activeController;
    const stopped = Boolean(stoppedItem || controller);
    if (controller && !controller.signal.aborted) {
      controller.abort();
    }
    this.events.onStop?.(stoppedItem, cleared, clearedItems);
    return { stopped, cleared };
  }

  getPlaying(): PlaybackSnapshot | null {
    return this.active ? { ...this.active } : null;
  }

  getQueue(): PlaybackSnapshot[] {
    return this.queue.map((item) => ({ ...item }));
  }

  size(): number {
    return this.queue.length;
  }

  /**
   * Resolves once current playback and all currently queued items have finished or been stopped.
   */
  async waitForIdle(): Promise<void> {
    while (this.pumpPromise) {
      await this.pumpPromise;
    }
  }

  private ensurePump(): void {
    if (this.pumpPromise) return;
    this.pumpPromise = this.runPump().finally(() => {
      this.pumpPromise = null;
      if (this.queue.length > 0) {
        this.ensurePump();
      }
    });
  }

  private async runPump(): Promise<void> {
    while (this.queue.length > 0) {
      const item = this.queue.shift()!;
      const controller = new AbortController();
      this.active = item;
      this.activeController = controller;
      this.events.onStart?.(item);

      try {
        await this.playItemPipelined(item, controller.signal);
        if (!controller.signal.aborted) {
          this.events.onFinish?.(item);
        }
      } catch (err) {
        if (!controller.signal.aborted) {
          const error = err instanceof Error ? err : new Error(String(err));
          this.events.onError?.(item, error);
        }
      } finally {
        if (this.active === item) this.active = null;
        if (this.activeController === controller) this.activeController = null;
      }
    }
  }

  private async playItemPipelined(item: PlaybackItem, signal: AbortSignal): Promise<void> {
    const sentences = splitSentences(item.text);
    if (sentences.length === 0 || signal.aborted) return;

    const startedAt = this.now();
    let firstAudioEmitted = false;

    const normalizeSynth = (res: Uint8Array | TtsSynthesisResult): TtsSynthesisResult => {
      if (res instanceof Uint8Array) {
        return {
          wav: res,
          audioSec: computeWavDurationSec(res),
          usageMetadata: null,
        };
      }
      return res;
    };

    const startSynth = (sentence: string): Promise<TtsSynthesisResult> => {
      const p = this.synthesize(sentence, signal).then(normalizeSynth);
      // Prevent unhandled rejection if aborted while playing the previous sentence.
      void p.catch(() => {});
      return p;
    };

    let nextAudioPromise: Promise<TtsSynthesisResult> | null = startSynth(sentences[0]!);

    for (let i = 0; i < sentences.length; i++) {
      if (signal.aborted || !nextAudioPromise) break;

      const synth = await nextAudioPromise;
      if (signal.aborted) break;

      this.events.onSentenceSynthesized?.(item, {
        index: i,
        chars: sentences[i]!.length,
        audioSec: synth.audioSec,
        usageMetadata: synth.usageMetadata,
      });

      // Kick off synthesis of sentence i+1 in parallel BEFORE awaiting playback of sentence i.
      nextAudioPromise = i + 1 < sentences.length ? startSynth(sentences[i + 1]!) : null;

      if (!firstAudioEmitted) {
        firstAudioEmitted = true;
        this.events.onFirstAudio?.(item, Math.max(0, this.now() - startedAt));
      }

      await this.playAudio(synth.wav, signal);
    }
  }
}
