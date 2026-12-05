import { describe, expect, test } from "bun:test";
import { BriefGate } from "./server.ts";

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
