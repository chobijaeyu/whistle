import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  BACKGROUND_ONLY_MSG_RE,
  HerdrCoreClient,
  detectBackgroundPending,
  haveAgentsChanged,
  mapHcTerminal,
  normalizeHcStatus,
  parseHcEventLine,
  type HcTerminalRow,
} from "./herdr-core.ts";
import { AgentStateTracker, AgentTargetError, agentLabel, matchAgent } from "./herdr.ts";

function loadFixture(name: string): HcTerminalRow {
  const path = join(import.meta.dir, "fixtures", name);
  return JSON.parse(readFileSync(path, "utf8")) as HcTerminalRow;
}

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

  test("maps hc ls terminal row with labels.ovis.workspace and detects label changes", () => {
    const agent = mapHcTerminal({
      address: "t9",
      agent: "claude-code",
      title: "128与AVP CSV任务分派",
      cwd: null,
      labels: { "ovis.workspace": "whistle" },
      state: "live",
      status: "idle",
      turn: 4,
    });
    expect(agent.labels).toEqual({ "ovis.workspace": "whistle" });
    expect(agentLabel(agent)).toBe("whistle Claude");

    const prev = new Map([[agent.pane_id, agent]]);
    const updated = mapHcTerminal({
      address: "t9",
      agent: "claude-code",
      title: "128与AVP CSV任务分派",
      cwd: null,
      labels: { "ovis.workspace": "herdr" },
      state: "live",
      status: "idle",
      turn: 4,
    });
    expect(haveAgentsChanged(prev, [updated])).toBe(true);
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

describe("background-only turn completion detection (hc 0.1.23 + Claude Code)", () => {
  test("t4x fixture (turn finished, 1 monitor still running) normalizes to done with background_pending", () => {
    const t4x = loadFixture("hc-get-t4x.json");
    const agent = mapHcTerminal(t4x);

    expect(agent.pane_id).toBe("t4x");
    expect(agent.agent).toBe("claude-code");
    expect(agent.title).toBe("项目Token用量统计");
    expect(agent.completion_seq).toBe(1);
    expect(agent.agent_status).toBe("done");
    expect(agent.background_pending).toEqual({
      msg: "1 monitor still running",
      tasks: ["/tmp/x.log 新增行"],
      status_ms: 1796635129133,
    });
  });

  test("t4n fixture (actively working with 2 background tasks) remains working", () => {
    const t4n = loadFixture("hc-get-t4n.json");
    const agent = mapHcTerminal(t4n);

    expect(agent.pane_id).toBe("t4n");
    expect(agent.agent).toBe("claude-code");
    expect(agent.title).toBe("128与AVP CSV任务分派");
    expect(agent.completion_seq).toBe(814);
    expect(agent.agent_status).toBe("working");
    expect(agent.background_pending).toBeUndefined();
  });

  test("BACKGROUND_ONLY_MSG_RE matches background-only summaries and rejects active action messages", () => {
    expect(BACKGROUND_ONLY_MSG_RE.test("1 monitor still running")).toBe(true);
    expect(BACKGROUND_ONLY_MSG_RE.test("2 monitors still running")).toBe(true);
    expect(BACKGROUND_ONLY_MSG_RE.test("1 background task still running")).toBe(true);
    expect(BACKGROUND_ONLY_MSG_RE.test("2 background shells still running")).toBe(true);
    expect(BACKGROUND_ONLY_MSG_RE.test("1 monitor, 2 shells still running")).toBe(true);
    expect(BACKGROUND_ONLY_MSG_RE.test("1 monitor and 1 subagent still running")).toBe(true);

    expect(BACKGROUND_ONLY_MSG_RE.test("Saving hc samples and dispatch agy")).toBe(false);
    expect(BACKGROUND_ONLY_MSG_RE.test("Checking why 1 monitor still running")).toBe(false);
    expect(BACKGROUND_ONLY_MSG_RE.test("1 monitor still running while editing")).toBe(false);
    expect(BACKGROUND_ONLY_MSG_RE.test("")).toBe(false);
  });

  test("does not classify as done when matching msg has no active working records", () => {
    const noRecords = detectBackgroundPending({
      status: { app: "claude-code", state: "working", msg: "1 monitor still running" },
      status_ms: 1000,
      records: {},
    });
    expect(noRecords).toBeNull();

    const idleRecords = detectBackgroundPending({
      status: { app: "claude-code", state: "working", msg: "1 monitor still running" },
      status_ms: 1000,
      records: { r1: { app: "claude-code", state: "done", title: "old" } },
    });
    expect(idleRecords).toBeNull();
  });

  test("triggers once per turn: count drop (2->1) does not re-fire, returning to working or turn bump starts a new turn", () => {
    const t4x = loadFixture("hc-get-t4x.json");
    const tracker = new AgentStateTracker();

    const activeTurn1 = mapHcTerminal({
      ...t4x,
      status: { app: "claude-code", state: "working", msg: "Analyzing token usage" },
    });
    expect(activeTurn1.agent_status).toBe("working");
    tracker.seed([activeTurn1]);

    // Turn 1 ends with 2 monitors still running -> fires once.
    const twoMonitors = mapHcTerminal({
      ...t4x,
      status: { app: "claude-code", state: "working", msg: "2 monitors still running" },
      status_ms: 1796635129000,
      records: {
        a: { app: "claude-code", state: "working", title: "Monitor A" },
        b: { app: "claude-code", state: "working", title: "Monitor B" },
      },
    });
    expect(twoMonitors.agent_status).toBe("done");
    expect(tracker.observe(twoMonitors)).toBe("done");

    // Repeated heartbeat with identical snapshot -> no re-fire.
    expect(tracker.observe(twoMonitors)).toBeNull();

    // Background count drops 2 -> 1 (msg & status_ms change, same turn=1) -> must NOT re-fire.
    const oneMonitor = mapHcTerminal(t4x);
    expect(oneMonitor.agent_status).toBe("done");
    expect(tracker.observe(oneMonitor)).toBeNull();

    // Agent resumes real work (msg no longer matches still running) -> working, then finishes again -> fires.
    const resumedWork = mapHcTerminal({
      ...t4x,
      status: { app: "claude-code", state: "working", msg: "Processing new log lines" },
      status_ms: 1796635135000,
    });
    expect(resumedWork.agent_status).toBe("working");
    expect(tracker.observe(resumedWork)).toBeNull();

    const finishedAgain = mapHcTerminal({
      ...t4x,
      status_ms: 1796635140000,
    });
    expect(finishedAgain.agent_status).toBe("done");
    expect(tracker.observe(finishedAgain)).toBe("done");
    expect(tracker.observe(finishedAgain)).toBeNull();

    // Fast turn whose working state was missed between polls, indicated by turn 1 -> 2 -> fires.
    const turn2Done = mapHcTerminal({
      ...t4x,
      turn: 2,
      status_ms: 1796635150000,
    });
    expect(tracker.observe(turn2Done)).toBe("done");
    expect(tracker.observe(turn2Done)).toBeNull();
  });

  test("HerdrCoreClient enriches only working terminals with 2s per-terminal rate limit and concurrency cap", async () => {
    const t4x = loadFixture("hc-get-t4x.json");
    const t4n = loadFixture("hc-get-t4n.json");

    let clock = 10_000;
    let lsRows: HcTerminalRow[] = [
      { address: "t2q", agent: "zsh", state: "live", turn: 0 },
      { address: "t4v", agent: "claude-code", state: "live", status: "done", turn: 30 },
      { address: "t4w", agent: "claude-code", state: "live", status: "idle", turn: 1 },
      { address: "t4x", agent: "claude-code", state: "live", status: "working", turn: 1 },
      { address: "t4n", agent: "claude-code", state: "live", status: "working", turn: 814 },
    ];
    const getCalls: string[] = [];

    const client = new HerdrCoreClient("hc", {
      getMinIntervalMs: 2000,
      getConcurrency: 2,
      now: () => clock,
      runHc: async (args) => {
        if (args[0] === "ls") {
          return JSON.stringify({ terminals: lsRows });
        }
        if (args[0] === "get") {
          const addr = args[1]!;
          getCalls.push(addr);
          if (addr === "t4x") return JSON.stringify(t4x);
          if (addr === "t4n") return JSON.stringify(t4n);
        }
        throw new Error(`unexpected hc args: ${args.join(" ")}`);
      },
    });

    // First call: only t4x and t4n (status=working) trigger hc get.
    const first = await client.listAgents();
    expect(getCalls).toEqual(["t4x", "t4n"]);
    expect(first.find((a) => a.pane_id === "t4x")?.agent_status).toBe("done");
    expect(first.find((a) => a.pane_id === "t4x")?.background_pending?.tasks).toEqual(["/tmp/x.log 新增行"]);
    expect(first.find((a) => a.pane_id === "t4n")?.agent_status).toBe("working");
    expect(first.find((a) => a.pane_id === "t4n")?.background_pending).toBeUndefined();

    // Within 2s window (+500ms): no repeat hc get, cached background_pending preserved.
    clock += 500;
    const second = await client.listAgents();
    expect(getCalls).toEqual(["t4x", "t4n"]);
    expect(second.find((a) => a.pane_id === "t4x")?.agent_status).toBe("done");

    // Leaving working clears cached detail so re-entering working inside 2s doesn't reuse stale done state.
    clock += 500; // +1000ms total
    lsRows = lsRows.map((r) => (r.address === "t4x" ? { ...r, status: "idle" } : r));
    const afterIdle = await client.listAgents();
    expect(afterIdle.find((a) => a.pane_id === "t4x")?.agent_status).toBe("idle");

    clock += 200; // +1200ms total (still < 2000ms since first fetch)
    lsRows = lsRows.map((r) => (r.address === "t4x" ? { ...r, status: "working" } : r));
    const reentered = await client.listAgents();
    expect(getCalls).toEqual(["t4x", "t4n"]);
    expect(reentered.find((a) => a.pane_id === "t4x")?.agent_status).toBe("working");

    // After 2s window (+2000ms from first fetch): hc get runs again.
    clock = 12_000;
    const third = await client.listAgents();
    expect(getCalls).toEqual(["t4x", "t4n", "t4x", "t4n"]);
    expect(third.find((a) => a.pane_id === "t4x")?.agent_status).toBe("done");
  });

  test("HerdrCoreClient caps concurrent hc get calls across many working terminals", async () => {
    const rows: HcTerminalRow[] = Array.from({ length: 10 }, (_, i) => ({
      address: `w${i}`,
      agent: "claude-code",
      state: "live",
      status: "working",
      turn: 1,
    }));

    let inFlight = 0;
    let maxInFlight = 0;
    const client = new HerdrCoreClient("hc", {
      getConcurrency: 3,
      runHc: async (args) => {
        if (args[0] === "ls") return JSON.stringify({ terminals: rows });
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await Bun.sleep(5);
        inFlight -= 1;
        return JSON.stringify({
          address: args[1],
          state: "live",
          turn: 1,
          status: { app: "claude-code", state: "working", msg: "Running tests" },
          records: {},
        });
      },
    });

    const agents = await client.listAgents();
    expect(agents.length).toBe(10);
    expect(maxInFlight).toBeLessThanOrEqual(3);
    expect(maxInFlight).toBe(3);
  });

  test("promptAgent rejects unknown target without invoking hc send and propagates hc send failure", async () => {
    const calls: string[][] = [];
    const client = new HerdrCoreClient("hc", {
      runHc: async (args) => {
        calls.push(args);
        if (args[0] === "ls") {
          return JSON.stringify({
            terminals: [{ address: "t1", agent: "claude-code", cwd: "/tmp/whistle", state: "live", status: "idle", turn: 1 }],
          });
        }
        if (args[0] === "send") {
          throw new Error("hc send exited with code 1: pane not writable");
        }
        throw new Error(`unexpected args: ${args.join(" ")}`);
      },
    });

    await expect(client.promptAgent("nonexistent", "hello")).rejects.toThrow("target not found: nonexistent");
    expect(calls.some((c) => c[0] === "send")).toBe(false);

    await expect(client.promptAgent("t1", "run test")).rejects.toThrow("hc send exited with code 1: pane not writable");
    expect(calls.some((c) => c[0] === "send" && c[1] === "t1")).toBe(true);
  });

  test("promptAgent with real hc-ls.json rejects ambiguous same-dir agents and zsh shells without calling hc send", async () => {
    const hcLsRaw = readFileSync(join(import.meta.dir, "fixtures", "hc-ls.json"), "utf8");
    const sendCalls: string[][] = [];
    const client = new HerdrCoreClient("hc", {
      runHc: async (args) => {
        if (args[0] === "ls") return hcLsRaw;
        if (args[0] === "get") {
          return JSON.stringify({
            address: args[1],
            state: "live",
            turn: 822,
            status: { app: "claude-code", state: "working", msg: "Running task" },
            records: {},
          });
        }
        if (args[0] === "send") {
          sendCalls.push(args);
          return "";
        }
        throw new Error(`unexpected args: ${args.join(" ")}`);
      },
    });

    // Two daily-work claude-code panes -> ambiguous, never calls hc send
    let ambErr: unknown;
    try {
      await client.promptAgent("daily-work Claude", "check logs");
    } catch (e) {
      ambErr = e;
    }
    expect(ambErr).toBeInstanceOf(AgentTargetError);
    expect((ambErr as AgentTargetError).reason).toBe("ambiguous");
    expect((ambErr as AgentTargetError).candidates.map((c) => c.pane_id)).toEqual(["t4n", "t4w"]);
    expect(sendCalls.length).toBe(0);

    // Plain zsh terminal by cwd or pane_id -> not_found, never calls hc send
    let shellErr: unknown;
    try {
      await client.promptAgent("kasumi", "ls");
    } catch (e) {
      shellErr = e;
    }
    expect(shellErr).toBeInstanceOf(AgentTargetError);
    expect((shellErr as AgentTargetError).reason).toBe("not_found");
    expect(sendCalls.length).toBe(0);

    // Unique agent by directory or exact pane_id -> sends to resolved pane_id
    const sentUnique = await client.promptAgent("personal-context-server", "run tests");
    expect(sentUnique?.pane_id).toBe("t4v");
    const sentExact = await client.promptAgent("t4w", "status?");
    expect(sentExact?.pane_id).toBe("t4w");
    expect(sendCalls).toEqual([
      ["send", "t4v", "run tests"],
      ["send", "t4w", "status?"],
    ]);
  });

  test("H1: promptAgent refreshes roster before resolving by name, fails without using stale cache on refresh error, and sends directly for exact pane_id", async () => {
    let lsCalls = 0;
    let shouldFailLs = false;
    let terminals: HcTerminalRow[] = [
      { address: "t4n", agent: "claude-code", cwd: "/Users/yu/bravestudio/daily-work", state: "live", status: "done", turn: 1 },
    ];
    const sendCalls: string[][] = [];

    const client = new HerdrCoreClient("hc", {
      runHc: async (args) => {
        if (args[0] === "ls") {
          lsCalls += 1;
          if (shouldFailLs) throw new Error("hc ls exited with code 1: daemon busy");
          return JSON.stringify({ terminals });
        }
        if (args[0] === "send") {
          sendCalls.push(args);
          return "";
        }
        throw new Error(`unexpected args: ${args.join(" ")}`);
      },
    });

    // Seed cache with only one daily-work Claude (t4n).
    await client.listAgents();
    expect(lsCalls).toBe(1);

    // 1. Exact pane_id ("t4n") sends directly without refreshing first.
    const directRes = await client.promptAgent("t4n", "ping");
    expect(directRes?.pane_id).toBe("t4n");
    expect(sendCalls).toEqual([["send", "t4n", "ping"]]);
    // Only the post-send refresh ran (lsCalls incremented by 1, not 2).
    expect(lsCalls).toBe(2);

    // 2. A second daily-work Claude (t4w) appears in herdr; sending by name MUST refresh first and detect ambiguity.
    terminals = [
      ...terminals,
      { address: "t4w", agent: "claude-code", cwd: "/Users/yu/bravestudio/daily-work", state: "live", status: "done", turn: 2 },
    ];
    let ambErr: unknown;
    try {
      await client.promptAgent("daily-work Claude", "run build");
    } catch (e) {
      ambErr = e;
    }
    expect(ambErr).toBeInstanceOf(AgentTargetError);
    expect((ambErr as AgentTargetError).reason).toBe("ambiguous");
    expect((ambErr as AgentTargetError).candidates.map((c) => c.pane_id)).toEqual(["t4n", "t4w"]);
    expect(sendCalls.length).toBe(1);

    // 3. If refresh fails when sending by name, MUST fail with refresh error and NOT fall back to stale cache.
    terminals = [
      { address: "t4v", agent: "claude-code", cwd: "/Users/yu/dev/personal-context-server", state: "live", status: "done", turn: 1 },
    ];
    await client.listAgents();
    shouldFailLs = true;
    await expect(client.promptAgent("personal-context-server Claude", "hi")).rejects.toThrow(
      "daemon busy",
    );
    expect(sendCalls.length).toBe(1);
  });

  test("M2 (review2): readAgent refreshes roster before resolving by name, fails on refresh error without stale fallback, and reads directly for exact pane_id", async () => {
    let lsCalls = 0;
    let shouldFailLs = false;
    let terminals: HcTerminalRow[] = [
      { address: "t4n", agent: "claude-code", cwd: "/Users/yu/bravestudio/daily-work", state: "live", status: "done", turn: 1 },
    ];
    const readCalls: string[][] = [];

    const client = new HerdrCoreClient("hc", {
      runHc: async (args) => {
        if (args[0] === "ls") {
          lsCalls += 1;
          if (shouldFailLs) throw new Error("hc ls exited with code 1: daemon busy");
          return JSON.stringify({ terminals });
        }
        if (args[0] === "read") {
          readCalls.push(args);
          return `log from ${args[1]}`;
        }
        throw new Error(`unexpected args: ${args.join(" ")}`);
      },
    });

    await client.listAgents();
    expect(lsCalls).toBe(1);

    // 1. Exact cached pane_id reads directly without refreshing.
    expect(await client.readAgent("t4n", 60)).toBe("log from t4n");
    expect(lsCalls).toBe(1);
    expect(readCalls).toEqual([["read", "t4n", "--lines", "60"]]);

    // 2. Second same-dir agent appears; name-based read MUST refresh and return ambiguous without calling hc read.
    terminals = [
      ...terminals,
      { address: "t4w", agent: "claude-code", cwd: "/Users/yu/bravestudio/daily-work", state: "live", status: "done", turn: 2 },
    ];
    let ambErr: unknown;
    try {
      await client.readAgent("daily-work Claude", 60);
    } catch (e) {
      ambErr = e;
    }
    expect(ambErr).toBeInstanceOf(AgentTargetError);
    expect((ambErr as AgentTargetError).reason).toBe("ambiguous");
    expect((ambErr as AgentTargetError).candidates.map((c) => c.pane_id)).toEqual(["t4n", "t4w"]);
    expect(readCalls.length).toBe(1);

    // 3. Refresh failure on name-based read MUST fail without using stale cache.
    terminals = [
      { address: "t4v", agent: "claude-code", cwd: "/Users/yu/dev/personal-context-server", state: "live", status: "done", turn: 1 },
    ];
    await client.listAgents();
    shouldFailLs = true;
    await expect(client.readAgent("personal-context-server Claude", 60)).rejects.toThrow("daemon busy");
    expect(readCalls.length).toBe(1);
  });
});
