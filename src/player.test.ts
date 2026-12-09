import { describe, expect, test } from "bun:test";
import { PlaybackQueue, playbackPriority } from "./player.ts";
import { wrapPcmAsWav } from "./tts.ts";

const DUMMY_WAV = wrapPcmAsWav(new Uint8Array([0, 1, 2, 3]));

describe("PlaybackQueue priority, serialization, pipelining, and stop", () => {
  test("orders decision and blocked ahead of done while keeping FIFO within same priority", async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const playedOrder: string[] = [];
    let activeCount = 0;
    let maxConcurrent = 0;

    const queue = new PlaybackQueue({
      synthesize: async () => DUMMY_WAV,
      playAudio: async (_wav, signal) => {
        activeCount += 1;
        maxConcurrent = Math.max(maxConcurrent, activeCount);
        if (playedOrder.length === 1) {
          await firstGate;
        } else {
          await Bun.sleep(5);
        }
        if (!signal.aborted) {
          activeCount -= 1;
        }
      },
      events: {
        onStart: (item) => playedOrder.push(`${item.id}:${item.status}:${item.kind}`),
      },
    });

    // Item 1 starts playing immediately and holds the speaker.
    queue.enqueue({ id: "first", kind: "short", status: "done", paneId: "t1", label: "A", text: "第一条。" });
    await Bun.sleep(10);

    // Enqueue while speaker is busy: done1, done2, blocked1, decision1, detail1.
    queue.enqueue({ id: "done1", kind: "short", status: "done", paneId: "t2", label: "B", text: "完成一。" });
    queue.enqueue({ id: "done2", kind: "short", status: "done", paneId: "t3", label: "C", text: "完成二。" });
    queue.enqueue({ id: "blocked1", kind: "short", status: "blocked", paneId: "t4", label: "D", text: "卡住。" });
    queue.enqueue({ id: "decision1", kind: "short", status: "decision", paneId: "t5", label: "E", text: "决策。" });
    queue.enqueue({ id: "detail1", kind: "detail", status: "done", paneId: "t1", label: "A", text: "详细。" });

    releaseFirst();
    await queue.waitForIdle();

    expect(maxConcurrent).toBe(1);
    expect(playedOrder).toEqual([
      "first:done:short",
      "detail1:done:detail",
      "blocked1:blocked:short",
      "decision1:decision:short",
      "done1:done:short",
      "done2:done:short",
    ]);
    expect(playbackPriority({ kind: "short", status: "decision" })).toBeLessThan(
      playbackPriority({ kind: "short", status: "done" }),
    );
    expect(playbackPriority({ kind: "short", status: "blocked" })).toBeLessThan(
      playbackPriority({ kind: "short", status: "done" }),
    );
  });

  test("pipelines sentence N+1 synthesis in parallel while sentence N is playing", async () => {
    const timeline: string[] = [];
    let releasePlay1!: () => void;
    const play1Gate = new Promise<void>((resolve) => {
      releasePlay1 = resolve;
    });
    let sentence2SynthStarted!: () => void;
    const s2StartedPromise = new Promise<void>((resolve) => {
      sentence2SynthStarted = resolve;
    });

    let playIdx = 0;
    const queue = new PlaybackQueue({
      synthesize: async (sentence) => {
        timeline.push(`synth:start:${sentence}`);
        if (sentence.includes("第二句")) {
          sentence2SynthStarted();
        }
        await Bun.sleep(5);
        timeline.push(`synth:done:${sentence}`);
        return DUMMY_WAV;
      },
      playAudio: async () => {
        const idx = ++playIdx;
        timeline.push(`play:start:${idx}`);
        if (idx === 1) {
          await play1Gate;
        }
        timeline.push(`play:done:${idx}`);
      },
    });

    queue.enqueue({
      id: "multi",
      kind: "detail",
      status: "done",
      paneId: "t1",
      label: "A",
      text: "第一句先说结论。第二句紧接着讲原因。第三句收尾。",
    });

    // Wait until sentence 2 starts synthesizing WHILE sentence 1 is still playing!
    await s2StartedPromise;
    expect(timeline).toContain("play:start:1");
    expect(timeline).not.toContain("play:done:1");
    expect(timeline).toContain("synth:start:第二句紧接着讲原因。");

    releasePlay1();
    await queue.waitForIdle();

    expect(timeline.indexOf("synth:start:第二句紧接着讲原因。")).toBeLessThan(timeline.indexOf("play:done:1"));
    expect(timeline).toContain("play:done:3");
  });

  test("stop() immediately aborts active playback and clears pending queue", async () => {
    let aborted = false;
    let playStarted!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      playStarted = resolve;
    });

    const queue = new PlaybackQueue({
      synthesize: async () => DUMMY_WAV,
      playAudio: async (_wav, signal) => {
        playStarted();
        await new Promise<void>((resolve) => {
          signal.addEventListener(
            "abort",
            () => {
              aborted = true;
              resolve();
            },
            { once: true },
          );
        });
      },
    });

    queue.enqueue({ id: "p1", kind: "detail", status: "done", paneId: "t1", label: "A", text: "第一句。第二句。" });
    queue.enqueue({ id: "p2", kind: "short", status: "done", paneId: "t2", label: "B", text: "排队中。" });

    await startedPromise;
    expect(queue.size()).toBe(1);
    expect(queue.getPlaying()?.id).toBe("p1");

    const stopRes = queue.stop();
    expect(stopRes).toEqual({ stopped: true, cleared: 1 });
    await queue.waitForIdle();

    expect(aborted).toBe(true);
    expect(queue.size()).toBe(0);
    expect(queue.getPlaying()).toBeNull();
  });
});
