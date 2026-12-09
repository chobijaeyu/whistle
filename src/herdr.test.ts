import { describe, expect, test } from "bun:test";
import {
  AgentStateTracker,
  agentLabel,
  extractOvisWorkspace,
  extractWhistleName,
  filterAgentTerminals,
  formatAgentKind,
  isAgentTerminal,
  matchAgent,
  normalizeSpokenName,
  resolveAgentTarget,
  spokenAgentName,
  type HerdrAgent,
} from "./herdr.ts";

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

describe("agentLabel and naming without terminal title", () => {
  test("formats label from cwd basename + normalized agent kind, ignoring stale title", () => {
    const agent = makeAgent({
      pane_id: "t4n",
      agent: "claude-code",
      display_agent: "claude-code",
      name: "old-name",
      title: "128与AVP CSV任务分派",
      cwd: "/Users/yu/dev/whistle/",
    });
    expect(agentLabel(agent)).toBe("whistle Claude");
  });

  test("falls back to labels.ovis.workspace (flat or nested) when cwd is missing", () => {
    const flat = makeAgent({
      pane_id: "t1",
      agent: "codex",
      display_agent: "codex",
      title: "stale title",
      cwd: null,
      labels: { "ovis.workspace": "payments-api" },
    });
    expect(agentLabel(flat)).toBe("payments-api Codex");

    const nested = makeAgent({
      pane_id: "t2",
      agent: "gemini-cli",
      display_agent: null,
      title: "stale title",
      cwd: null,
      labels: { ovis: { workspace: "/Users/yu/dev/billing/" } },
    });
    expect(agentLabel(nested)).toBe("billing Gemini");
    expect(extractOvisWorkspace(nested.labels)).toBe("billing");
  });

  test("falls back to kind + pane_id without leaking terminal title when cwd and workspace are absent", () => {
    const agent = makeAgent({
      pane_id: "t4x",
      agent: "claude-code",
      display_agent: "claude-code",
      title: "项目Token用量统计",
      cwd: null,
      labels: null,
    });
    expect(agentLabel(agent)).toBe("Claude [t4x]");
    expect(agentLabel(agent)).not.toContain("项目Token用量统计");
  });

  test("normalizes common agent kinds and preserves unknown kinds", () => {
    expect(formatAgentKind("claude-code")).toBe("Claude");
    expect(formatAgentKind("Claude Code")).toBe("Claude");
    expect(formatAgentKind("codex-cli")).toBe("Codex");
    expect(formatAgentKind("opencode")).toBe("OpenCode");
    expect(formatAgentKind("custom-bot")).toBe("custom-bot");
    expect(formatAgentKind(null)).toBe("agent");
  });

  test("matchAgent matches cwd/workspace label and kind, but does not match stale terminal title", () => {
    const agent = makeAgent({
      pane_id: "t4n",
      terminal_id: "t4n",
      agent: "claude-code",
      display_agent: "claude-code",
      title: "128与AVP CSV任务分派",
      cwd: "/Users/yu/dev/whistle",
    });
    const map = new Map([[agent.pane_id, agent]]);
    expect(matchAgent(map, "whistle Claude")?.pane_id).toBe("t4n");
    expect(matchAgent(map, "whistle")?.pane_id).toBe("t4n");
    expect(matchAgent(map, "claude")?.pane_id).toBe("t4n");
    expect(matchAgent(map, "128与AVP")).toBeUndefined();
  });

  test("isAgentTerminal and filterAgentTerminals exclude plain shells and empty agents", () => {
    const cases: Array<[string | null, boolean]> = [
      ["claude-code", true],
      ["codex", true],
      ["gemini-cli", true],
      ["opencode", true],
      ["zsh", false],
      ["bash", false],
      ["/bin/zsh", false],
      ["-bash", false],
      ["fish", false],
      ["pwsh.exe", false],
      ["sh", false],
      [null, false],
      ["", false],
    ];
    for (const [kind, expected] of cases) {
      expect(isAgentTerminal({ agent: kind, display_agent: kind })).toBe(expected);
    }
    const mixed = [
      makeAgent({ pane_id: "s1", agent: "zsh", display_agent: "zsh" }),
      makeAgent({ pane_id: "a1", agent: "claude-code", display_agent: "claude-code" }),
      makeAgent({ pane_id: "s2", agent: "bash", display_agent: "bash" }),
      makeAgent({ pane_id: "a2", agent: "codex", display_agent: "codex" }),
    ];
    expect(filterAgentTerminals(mixed).map((a) => a.pane_id)).toEqual(["a1", "a2"]);
  });

  test("resolveAgentTarget requires unique AI agent match and ignores plain shells", () => {
    const agents = [
      makeAgent({ pane_id: "t2q", terminal_id: "t2q", agent: "zsh", display_agent: "zsh", cwd: "/Users/yu/dev/kasumi" }),
      makeAgent({ pane_id: "t4n", terminal_id: "t4n", agent: "claude-code", display_agent: "claude-code", cwd: "/Users/yu/bravestudio/daily-work", agent_status: "working" }),
      makeAgent({ pane_id: "t4v", terminal_id: "t4v", agent: "claude-code", display_agent: "claude-code", cwd: "/Users/yu/dev/personal-context-server", agent_status: "done" }),
      makeAgent({ pane_id: "t4w", terminal_id: "t4w", agent: "claude-code", display_agent: "claude-code", cwd: "/Users/yu/bravestudio/daily-work", agent_status: "done" }),
    ];

    // Unique pane_id or unique label matches cleanly
    expect(resolveAgentTarget(agents, "t4n")).toMatchObject({ kind: "match", agent: { pane_id: "t4n" } });
    expect(resolveAgentTarget(agents, "personal-context-server Claude")).toMatchObject({
      kind: "match",
      agent: { pane_id: "t4v" },
    });
    expect(resolveAgentTarget(agents, "personal-context-server")).toMatchObject({
      kind: "match",
      agent: { pane_id: "t4v" },
    });

    // Ambiguous same-dir agents or shared kind return ambiguous with candidates
    const ambDir = resolveAgentTarget(agents, "daily-work Claude");
    expect(ambDir).toEqual({
      kind: "ambiguous",
      candidates: [
        { pane_id: "t4n", label: "daily-work Claude", status: "working", cwd: "/Users/yu/bravestudio/daily-work" },
        { pane_id: "t4w", label: "daily-work Claude", status: "done", cwd: "/Users/yu/bravestudio/daily-work" },
      ],
    });
    expect(resolveAgentTarget(agents, "daily-work").kind).toBe("ambiguous");
    expect(resolveAgentTarget(agents, "Claude").kind).toBe("ambiguous");
    expect(resolveAgentTarget(agents, "t4").kind).toBe("ambiguous");

    // Plain shell terminals and unknown targets return not_found
    expect(resolveAgentTarget(agents, "kasumi")).toEqual({ kind: "not_found" });
    expect(resolveAgentTarget(agents, "t2q")).toEqual({ kind: "not_found" });
    expect(resolveAgentTarget(agents, "unknown")).toEqual({ kind: "not_found" });
    expect(resolveAgentTarget(agents, "   ")).toEqual({ kind: "not_found" });
  });

  test("spokenAgentName prefers whistle.name label and normalizes hyphenated directory names", () => {
    expect(extractWhistleName({ "whistle.name": "日常协调" })).toBe("日常协调");
    expect(extractWhistleName({ whistle: { name: "前端原型" } })).toBe("前端原型");
    expect(normalizeSpokenName("daily-work")).toBe("daily work");
    expect(normalizeSpokenName("personal_context_server")).toBe("personal context server");

    const labeled = makeAgent({
      pane_id: "t4n",
      cwd: "/Users/yu/bravestudio/daily-work",
      labels: { "whistle.name": "日常协调" },
    });
    expect(spokenAgentName(labeled)).toBe("日常协调");

    const normalized = makeAgent({
      pane_id: "t4n",
      cwd: "/Users/yu/bravestudio/daily-work",
      labels: null,
    });
    expect(spokenAgentName(normalized)).toBe("daily work");

    const noCwd = makeAgent({
      pane_id: "t4x",
      agent: "claude-code",
      display_agent: "claude-code",
      cwd: null,
      labels: null,
    });
    expect(spokenAgentName(noCwd)).toBe("Claude");
    expect(spokenAgentName(noCwd)).not.toContain("t4x");
  });
});
