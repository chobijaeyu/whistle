import { describe, expect, test } from "bun:test";
import { mapHcTerminal, normalizeHcStatus } from "./herdr-core.ts";
import { matchAgent } from "./herdr.ts";

describe("herdr-core mapping", () => {
  test("maps hc ls terminal row to HerdrAgent", () => {
    const agent = mapHcTerminal({
      address: "t1",
      agent: "claude-code",
      cwd: "/tmp/my-app",
      state: "live",
      status: "blocked",
      turn: 63,
    });
    expect(agent.pane_id).toBe("t1");
    expect(agent.display_agent).toBe("claude-code");
    expect(agent.title).toBe("my-app");
    expect(agent.agent_status).toBe("blocked");
    expect(agent.completion_seq).toBe(63);
  });

  test("normalizes object, error, and alias statuses", () => {
    expect(normalizeHcStatus({ state: "working" })).toBe("working");
    expect(normalizeHcStatus({ status: "running" })).toBe("working");
    expect(normalizeHcStatus("thinking")).toBe("working");
    expect(normalizeHcStatus("error")).toBe("blocked");
    expect(normalizeHcStatus("needs_input")).toBe("blocked");
    expect(normalizeHcStatus("waiting")).toBe("blocked");
    expect(normalizeHcStatus("completed")).toBe("done");
    expect(normalizeHcStatus("ready")).toBe("idle");
    expect(normalizeHcStatus(null)).toBe("unknown");
  });

  test("matches agents by address, agent name, or title", () => {
    const t1 = mapHcTerminal({ address: "t1", agent: "claude-code", cwd: "/tmp/api", status: "blocked", turn: 1 });
    const t2 = mapHcTerminal({ address: "t2", agent: "codex", cwd: "/tmp/web", status: "idle", turn: 2 });
    const map = new Map([
      [t1.pane_id, t1],
      [t2.pane_id, t2],
    ]);
    expect(matchAgent(map, "t1")?.pane_id).toBe("t1");
    expect(matchAgent(map, "codex")?.pane_id).toBe("t2");
    expect(matchAgent(map, "api")?.pane_id).toBe("t1");
  });
});
