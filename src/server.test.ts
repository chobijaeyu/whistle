import { describe, expect, test } from "bun:test";
import { BriefGate, PendingBriefQueue } from "./server.ts";
import type { AgentBrief } from "./summarizer.ts";

function makeBrief(paneId: string, spoken: string): AgentBrief {
  return {
    paneId,
    label: `agent (${paneId})`,
    status: "done",
    headline: spoken,
    spoken,
    decision: null,
    model: "gemini-4-hydrogen",
    timestamp: Date.now(),
  };
}

describe("BriefGate", () => {
  test("blocks duplicate requests while in-flight", () => {
    const gate = new BriefGate(3000);
    expect(gate.tryAcquire("t1", 1000)).toBe(true);
    expect(gate.tryAcquire("t1", 1100)).toBe(false);
    expect(gate.busyPanes()).toEqual(["t1"]);
    // Different pane is unaffected
    expect(gate.tryAcquire("t2", 1100)).toBe(true);
  });

  test("enforces cooldown window after release", () => {
    const gate = new BriefGate(3000);
    expect(gate.tryAcquire("t1", 1000)).toBe(true);
    gate.release("t1", 2000);
    expect(gate.busyPanes()).toEqual([]);
    expect(gate.tryAcquire("t1", 4999)).toBe(false);
    expect(gate.tryAcquire("t1", 5000)).toBe(true);
  });
});

describe("PendingBriefQueue", () => {
  test("deduplicates by paneId keeping the latest brief and drains cleanly", () => {
    const q = new PendingBriefQueue(5);
    q.enqueue(makeBrief("t1", "first"));
    q.enqueue(makeBrief("t2", "second"));
    q.enqueue(makeBrief("t1", "updated"));
    expect(q.size()).toBe(2);
    const drained = q.drain();
    expect(drained.map((b) => `${b.paneId}:${b.spoken}`)).toEqual(["t2:second", "t1:updated"]);
    expect(q.size()).toBe(0);
  });

  test("caps queue size by dropping oldest entries", () => {
    const q = new PendingBriefQueue(2);
    q.enqueue(makeBrief("t1", "a"));
    q.enqueue(makeBrief("t2", "b"));
    q.enqueue(makeBrief("t3", "c"));
    expect(q.size()).toBe(2);
    expect(q.peekAll().map((b) => b.paneId)).toEqual(["t2", "t3"]);
  });
});
