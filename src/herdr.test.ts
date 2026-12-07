import { describe, expect, test } from "bun:test";
import { AgentStateTracker, type HerdrAgent } from "./herdr.ts";

function makeAgent(overrides: Partial<HerdrAgent> = {}): HerdrAgent {
  return {
    pane_id: "pane-1",
    terminal_id: "term-1",
    workspace_id: "ws-1",
    tab_id: "tab-1",
    agent: "claude",
    display_agent: "Claude Code",
    name: "api",
    title: "api",
    cwd: "/tmp/repo",
    agent_status: "idle",
    completion_seq: 0,
    focused: true,
    ...overrides,
  };
}

describe("AgentStateTracker", () => {
  test("does not fire on initial seed or repeated same status", () => {
    const tracker = new AgentStateTracker();
    const initial = makeAgent({ agent_status: "done", completion_seq: 1 });
    tracker.seed([initial]);
    expect(tracker.observe(initial)).toBeNull();
  });

  test("fires done when transitioning from working to done", () => {
    const tracker = new AgentStateTracker();
    tracker.seed([makeAgent({ agent_status: "working", completion_seq: 1 })]);
    expect(tracker.observe(makeAgent({ agent_status: "done", completion_seq: 2 }))).toBe("done");
    expect(tracker.observe(makeAgent({ agent_status: "done", completion_seq: 2 }))).toBeNull();
  });

  test("fires done when working transitions to idle even if completion_seq did not change", () => {
    const tracker = new AgentStateTracker();
    tracker.seed([makeAgent({ agent_status: "working", completion_seq: 3 })]);
    expect(tracker.observe(makeAgent({ agent_status: "idle", completion_seq: 3 }))).toBe("done");
    expect(tracker.observe(makeAgent({ agent_status: "idle", completion_seq: 3 }))).toBeNull();
  });

  test("fires done when working transitions to idle with null completion_seq", () => {
    const tracker = new AgentStateTracker();
    tracker.seed([makeAgent({ agent_status: "working", completion_seq: null })]);
    expect(tracker.observe(makeAgent({ agent_status: "idle", completion_seq: null }))).toBe("done");
  });

  test("fires done when completion_seq advances on idle (fast turn missed working)", () => {
    const tracker = new AgentStateTracker();
    tracker.seed([makeAgent({ agent_status: "idle", completion_seq: 3 })]);
    expect(tracker.observe(makeAgent({ agent_status: "idle", completion_seq: 4 }))).toBe("done");
  });

  test("fires blocked when entering blocked state", () => {
    const tracker = new AgentStateTracker();
    tracker.seed([makeAgent({ agent_status: "working", completion_seq: 1 })]);
    expect(tracker.observe(makeAgent({ agent_status: "blocked", completion_seq: 1 }))).toBe("blocked");
    expect(tracker.observe(makeAgent({ agent_status: "blocked", completion_seq: 1 }))).toBeNull();
  });

  test("prunes removed panes", () => {
    const tracker = new AgentStateTracker();
    tracker.seed([makeAgent({ pane_id: "p1" }), makeAgent({ pane_id: "p2" })]);
    tracker.prune(["p1"]);
    expect(tracker.getTracked("p1")).toBeDefined();
    expect(tracker.getTracked("p2")).toBeUndefined();
  });
});
