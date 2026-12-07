import { describe, expect, test } from "bun:test";
import { haveAgentsChanged, mapHcTerminal, normalizeHcStatus, parseHcEventLine } from "./herdr-core.ts";
import { AgentStateTracker, matchAgent } from "./herdr.ts";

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

  test("parseHcEventLine detects heartbeats and strips sensitive context from diagnostic summaries", () => {
    const hb = parseHcEventLine(JSON.stringify({ method: "heartbeat", seq: 12922 }));
    expect(hb.isHeartbeat).toBe(true);
    expect(hb.seq).toBe(12922);

    const statusLine = JSON.stringify({
      method: "status",
      seq: 12925,
      params: {
        terminal: "t4n",
        argv: ["claude", "--secret-flag"],
        cwd: "/Users/private/secret-repo",
        data: {
          status: { state: "working", app: "claude-code" },
          records: [{ title: "Confidential task title" }],
        },
      },
    });
    const parsed = parseHcEventLine(statusLine);
    expect(parsed.isHeartbeat).toBe(false);
    expect(parsed.seq).toBe(12925);
    expect(parsed.terminal).toBe("t4n");
    expect(parsed.state).toBe("working");
    expect(parsed.summary).toBe("kind=status seq=12925 terminal=t4n state=working");
    expect(parsed.summary).not.toContain("secret-flag");
    expect(parsed.summary).not.toContain("secret-repo");
    expect(parsed.summary).not.toContain("Confidential");
  });

  test("haveAgentsChanged detects pane removal, addition, rename, and status updates", () => {
    const t1 = mapHcTerminal({ address: "t1", agent: "claude-code", cwd: "/tmp/api", status: "working", turn: 1 });
    const t2 = mapHcTerminal({ address: "t2", agent: "codex", cwd: "/tmp/web", status: "idle", turn: 2 });
    const prev = new Map([
      [t1.pane_id, t1],
      [t2.pane_id, t2],
    ]);

    expect(haveAgentsChanged(prev, [t1, t2])).toBe(false);
    expect(haveAgentsChanged(prev, [t1])).toBe(true); // removed t2
    expect(haveAgentsChanged(prev, [t1, { ...t2, title: "renamed" }])).toBe(true);

    const tracker = new AgentStateTracker();
    tracker.seed([t1, t2]);
    expect(tracker.prune(["t1"])).toBe(1);
    expect(tracker.prune(["t1"])).toBe(0);
  });
});
