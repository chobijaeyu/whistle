import { describe, expect, mock, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MediaModality, type GoogleGenAI, type LiveServerMessage, type Session } from "@google/genai";
import { loadConfig } from "./config.ts";
import { HerdrCoreClient, mapHcTerminal, type HcTerminalRow } from "./herdr-core.ts";
import type { AgentRuntime, HerdrAgent } from "./herdr.ts";
import type { HistoryEventPayload } from "./history.ts";
import { PaneBriefs } from "./pane-briefs.ts";
import { createClientSocketData, PendingBriefQueue, VoiceCoordinator } from "./server.ts";
import {
  LIVE_RATES_PER_M,
  LiveBridge,
  UsageTracker,
  buildSystemInstruction,
  type LiveOutboundEvent,
  type ResumptionState,
} from "./live.ts";
import type { AgentBrief } from "./summarizer.ts";

interface MockLiveCallbacks {
  onmessage?: (msg: LiveServerMessage) => void;
  onerror?: (err: ErrorEvent) => void;
  onclose?: (ev: CloseEvent) => void;
}

interface MockSessionHandle {
  session: Session;
  callbacks: MockLiveCallbacks;
  closed: boolean;
  sentClientContent: unknown[];
  sentToolResponses: unknown[];
}

function makeStubRuntime(): AgentRuntime {
  return {
    kind: "herdr-core",
    isConnected: () => true,
    getCachedAgents: () => [],
    getAgent: () => undefined,
    listAgents: async () => [],
    readAgent: async () => "",
    promptAgent: async () => null,
    start: () => {},
    stop: () => {},
  };
}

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

function makeTestConfig() {
  return loadConfig({ GEMINI_API_KEY: "test-key-not-real" });
}

function createMockGenAI(
  connectImpl?: (params: { callbacks?: MockLiveCallbacks }, index: number) => Promise<MockSessionHandle>,
) {
  const handles: MockSessionHandle[] = [];
  const connectCalls: Array<{ config?: Record<string, unknown> }> = [];

  const createHandle = (callbacks: MockLiveCallbacks = {}): MockSessionHandle => {
    const handle: MockSessionHandle = {
      callbacks,
      closed: false,
      sentClientContent: [],
      sentToolResponses: [],
      session: {
        close: () => {
          handle.closed = true;
        },
        sendRealtimeInput: () => {},
        sendClientContent: (arg: unknown) => {
          handle.sentClientContent.push(arg);
        },
        sendContextUpdate: () => {},
        sendToolResponse: (arg: unknown) => {
          handle.sentToolResponses.push(arg);
        },
      } as unknown as Session,
    };
    return handle;
  };

  const ai = {
    live: {
      connect: async (params: { config?: Record<string, unknown>; callbacks?: MockLiveCallbacks }) => {
        const idx = connectCalls.length;
        connectCalls.push({ config: params.config });
        const handle = connectImpl
          ? await connectImpl(params, idx)
          : createHandle(params.callbacks);
        handles.push(handle);
        return handle.session;
      },
    },
  } as unknown as GoogleGenAI;

  return { ai, handles, connectCalls, createHandle };
}

describe("ask_about_agent", () => {
  test("Live instructions require a spoken lookup, a grounded answer, and consent before forwarding", async () => {
    const { ai, connectCalls } = createMockGenAI();
    const bridge = new LiveBridge(ai, makeTestConfig(), makeStubRuntime(), () => {});
    await bridge.connect();
    try {
      const config = connectCalls[0]!.config!;
      const prompt = String(config.systemInstruction);
      expect(prompt).toContain("简报已明确回答");
      expect(prompt).toMatch(/简报以外[^\n]*我查一下[^\n]*ask_about_agent/);
      expect(prompt).toContain("不准凭印象回答");
      expect(prompt).toMatch(/sufficient:false[^\n]*要我让 <称呼> 查一下吗？/);
      expect(prompt).toMatch(/用户明确同意后[^\n]*send_to_agent[^\n]*suggested_question/);
      expect(prompt).toMatch(/只[^\n]*原文[^\n]*不需要整理[^\n]*read_agent_detail/);
      const tools = config.tools as Array<{ functionDeclarations: Array<{ name: string; description: string }> }>;
      const rawTool = tools[0]!.functionDeclarations.find((tool) => tool.name === "read_agent_detail");
      expect(rawTool?.description).toContain("verbatim");
    } finally {
      bridge.close();
    }
  });

  function fixtureRuntime(read: () => string) {
    const roster = readFileSync(join(import.meta.dir, "fixtures", "hc-ls.json"), "utf8");
    const runHc = mock(async (args: string[]) => {
      switch (args[0]) {
        case "ls": return roster;
        case "get": return "{}";
        case "read": return read();
        default: throw new Error(`unexpected hc command: ${args[0]}`);
      }
    });
    return { runtime: new HerdrCoreClient("hc", { runHc }), runHc };
  }

  async function ask(handle: MockSessionHandle, target: string, question: string) {
    const name = "ask_about_agent";
    const id = `ask-${handle.sentToolResponses.length}`;
    handle.callbacks.onmessage?.({
      toolCall: { functionCalls: [{ id, name, args: { target, question } }] },
    } as unknown as LiveServerMessage);
    await Bun.sleep(0);
    const last = handle.sentToolResponses.at(-1) as {
      functionResponses: Array<{ id: string; response: Record<string, unknown> }>;
    };
    expect(last.functionResponses[0]?.id).toBe(id);
    return last.functionResponses[0]!.response;
  }

  test("「提示词是什么」 returns the agent's wording to Live after the spoken brief and records the answer", async () => {
    const spoken = "已经写好给 Gemini 的修复提示词";
    const question = "提示词是什么";
    const quote = "请修复发送成功却误报失败的问题，并补上回归测试。";
    let raw = `\u001b[32m提示词：${quote}\u001b[0m\n────`;
    const { runtime, runHc } = fixtureRuntime(() => raw);
    const agents = await runtime.listAgents();
    const config = makeTestConfig();
    const { ai, handles, connectCalls } = createMockGenAI();
    const generateContent = mock(async (req: { contents: string; model: string }) => {
      if (req.contents.includes("Recent terminal output:")) return { text: JSON.stringify({ spoken }) };
      const evidence = JSON.parse(req.contents);
      const answer = evidence.transcript.split("提示词：")[1];
      return { text: JSON.stringify({ answer, sufficient: true }) };
    });
    Object.assign(ai, { models: { generateContent } });
    const panes = new PaneBriefs(ai, config, runtime);
    const brief = await panes.generate(agents.find((a) => a.pane_id === "t4v")!, "done");
    raw = "终端已经滚动到下一轮";
    const history: HistoryEventPayload[] = [];
    const hub = new VoiceCoordinator({
      cooldownSec: 0, pendingBriefs: new PendingBriefQueue(),
      createBridge: (emit, options) => new LiveBridge(ai, config, runtime, emit, { ...options, paneBriefs: panes }),
      history: { append: (event) => history.push(event) },
    });
    const ws = { data: createClientSocketData("normal"), send: () => {} };
    hub.addClient(ws);
    ws.data.recentSpokenBriefs = [{ brief, spokenAt: Date.now() }];
    await hub.openLiveForClient(ws);
    try {
      const session = handles[0]!;
      expect(JSON.stringify(session.sentClientContent)).toContain(spoken);
      expect(JSON.stringify(session.sentClientContent)).not.toContain(quote);
      hub.handleText(ws, question);
      const result = await ask(session, "personal-context-server Claude", question);
      expect(result).toEqual({ ok: true, sufficient: true, answer: quote });
      const request = generateContent.mock.calls[1]![0];
      expect(request.model).toBe(config.summaryModel);
      expect(JSON.parse(request.contents)).toMatchObject({ question, brief: { spoken }, transcript: `提示词：${quote}` });
      expect(runHc.mock.calls.filter(([args]) => args[0] === "read")).toHaveLength(1);
      expect(history).toContainEqual({
        type: "tool_call", name: "ask_about_agent", args: { target: "personal-context-server Claude", question },
        status: "done", summary: expect.any(String), result,
      });
      expect(connectCalls[0]?.config?.tools).toMatchObject([{ functionDeclarations: expect.arrayContaining([
        expect.objectContaining({ name: "ask_about_agent", behavior: "NON_BLOCKING" }),
      ]) }]);
    } finally {
      hub.removeClient(ws);
    }
  });

  test("ambiguous labels and shells return before reading, a new pane uses a fresh excerpt and suggests a question", async () => {
    const { runtime, runHc } = fixtureRuntime(() => "开头" + "文".repeat(14000) + "结尾");
    const question = "为什么失败？";
    const suggestion = "请检查失败的原因。";
    const generateContent = mock(async (_req: { contents: string }) => ({
      text: JSON.stringify({ answer: "原文没有提到原因。", sufficient: false, suggested_question: suggestion }),
    }));
    const { ai, handles } = createMockGenAI();
    Object.assign(ai, { models: { generateContent } });
    const bridge = new LiveBridge(ai, makeTestConfig(), runtime, () => {});
    await bridge.connect();
    try {
      const session = handles[0]!;
      expect(await ask(session, "daily-work Claude", question)).toMatchObject({
        ok: false, reason: "ambiguous", candidates: [{ pane_id: "t4n" }, { pane_id: "t4w" }],
      });
      expect(await ask(session, "t2q", question)).toEqual({ ok: false, reason: "not_found" });
      expect(await ask(session, "t4v", " ")).toMatchObject({ ok: false });
      expect(await ask(session, "t4v", question)).toEqual({
        ok: true, answer: "原文没有提到原因。", sufficient: false, suggested_question: suggestion,
      });
      const calls = runHc.mock.calls.map(([args]) => args);
      expect(calls.filter(([cmd]) => cmd === "read" || cmd === "send")).toEqual([["read", "t4v", "--lines", "400"]]);
      expect(generateContent).toHaveBeenCalledTimes(1);
      const { transcript, brief } = JSON.parse(generateContent.mock.calls[0]![0].contents);
      expect(brief).toBeNull();
      expect(transcript).toStartWith("开头");
      expect(transcript).toEndWith("结尾");
      expect(transcript.length).toBeLessThanOrEqual(12000);
    } finally {
      bridge.close();
    }
  });
});

describe("UsageTracker", () => {
  test("accumulates modality tokens and calculates Gemini 4 Live paid-tier cost", () => {
    const tracker = new UsageTracker();
    const snap = tracker.record({
      promptTokensDetails: [
        { modality: MediaModality.AUDIO, tokenCount: 100_000 },
        { modality: MediaModality.TEXT, tokenCount: 20_000 },
      ],
      responseTokensDetails: [
        { modality: MediaModality.AUDIO, tokenCount: 50_000 },
        { modality: MediaModality.TEXT, tokenCount: 10_000 },
      ],
      thoughtsTokenCount: 5_000,
    });

    expect(snap.turns).toBe(1);
    expect(snap.audioInputTokens).toBe(100_000);
    expect(snap.textInputTokens).toBe(20_000);
    expect(snap.audioOutputTokens).toBe(50_000);
    expect(snap.textOutputTokens).toBe(10_000);
    expect(snap.thinkingTokens).toBe(5_000);
    expect(snap.totalTokens).toBe(185_000);

    const expectedUsd =
      (100_000 * LIVE_RATES_PER_M.audioInput +
        20_000 * LIVE_RATES_PER_M.textInput +
        50_000 * LIVE_RATES_PER_M.audioOutput +
        15_000 * LIVE_RATES_PER_M.textOutput) /
      1_000_000;
    expect(snap.estimatedCostUsd).toBeCloseTo(expectedUsd, 8);
  });

  test("falls back cleanly when modality details are absent", () => {
    const tracker = new UsageTracker();
    const snap = tracker.record({
      promptTokenCount: 1000,
      responseTokenCount: 500,
    });
    expect(snap.textInputTokens).toBe(1000);
    expect(snap.audioOutputTokens).toBe(500);
    expect(snap.totalTokens).toBe(1500);
  });

  test("preserves totalTokenCount when only total is provided", () => {
    const tracker = new UsageTracker();
    const snap = tracker.record({ totalTokenCount: 120 });
    expect(snap.totalTokens).toBe(120);
    expect(snap.estimatedCostUsd).toBe(0);
    expect(snap.turns).toBe(1);
  });
});

describe("LiveBridge session ownership and lifecycle", () => {
  test("ignores late onclose and onmessage from old session after GoAway reconnect", async () => {
    const { ai, handles, connectCalls } = createMockGenAI();
    const events: LiveOutboundEvent[] = [];
    let reconnectedCount = 0;

    const bridge = new LiveBridge(ai, makeTestConfig(), makeStubRuntime(), (e) => events.push(e), {
      onReconnected: () => {
        reconnectedCount += 1;
      },
    });

    await bridge.connect();
    expect(bridge.isOpen()).toBe(true);
    expect(handles.length).toBe(1);

    // Receive resumption handle, then GoAway.
    handles[0]!.callbacks.onmessage?.({
      sessionResumptionUpdate: { newHandle: "handle-1", resumable: true },
      goAway: { timeLeft: "5s" },
    } as LiveServerMessage);

    // Wait for async reconnect to establish session 2.
    await Bun.sleep(10);
    expect(connectCalls.length).toBe(2);
    expect(handles.length).toBe(2);
    expect(bridge.isOpen()).toBe(true);
    expect(reconnectedCount).toBe(1);

    // Late onclose and late message from old session 1 must be ignored completely.
    handles[0]!.callbacks.onclose?.({ code: 1000, reason: "go_away_old_closed" } as CloseEvent);
    handles[0]!.callbacks.onmessage?.({
      serverContent: { turnComplete: true },
    } as LiveServerMessage);

    await Bun.sleep(10);
    expect(bridge.isOpen()).toBe(true);
    expect(connectCalls.length).toBe(2);
    expect(events.some((e) => e.type === "live_closed")).toBe(false);
    expect(events.some((e) => e.type === "turn_complete")).toBe(false);

    // Current session 2 closing without resumption should emit live_closed.
    bridge.close();
    expect(bridge.isOpen()).toBe(false);
  });

  test("ignores late onclose from old session after unexpected-close seamless resume", async () => {
    const { ai, handles, connectCalls } = createMockGenAI();
    const events: LiveOutboundEvent[] = [];
    const bridge = new LiveBridge(ai, makeTestConfig(), makeStubRuntime(), (e) => events.push(e), {
      resumption: { handle: "handle-init", updatedAt: Date.now() },
    });

    await bridge.connect();
    handles[0]!.callbacks.onclose?.({ code: 1006, reason: "network_drop" } as CloseEvent);

    await Bun.sleep(10);
    expect(connectCalls.length).toBe(2);
    expect(bridge.isOpen()).toBe(true);

    // Duplicate/late close from old session must not kill session 2.
    handles[0]!.callbacks.onclose?.({ code: 1006, reason: "late_close" } as CloseEvent);
    await Bun.sleep(10);

    expect(bridge.isOpen()).toBe(true);
    expect(events.some((e) => e.type === "live_closed")).toBe(false);
    bridge.close();
  });

  test("handles onclose firing during handshake before connect resolves without ReferenceError", async () => {
    const events: LiveOutboundEvent[] = [];
    const resumptionUpdates: Array<ResumptionState | null> = [];
    const { ai } = createMockGenAI(async (params) => {
      // Simulate SDK calling onclose before rejecting connect()
      params.callbacks?.onclose?.({ code: 1008, reason: "invalid_handle" } as CloseEvent);
      throw new Error("Live connection closed before setup completed");
    });

    const bridge = new LiveBridge(ai, makeTestConfig(), makeStubRuntime(), (e) => events.push(e), {
      resumption: { handle: "bad-handle", updatedAt: Date.now() },
      onResumptionUpdate: (s) => resumptionUpdates.push(s),
    });

    await expect(bridge.connect()).rejects.toThrow("Live connection closed before setup completed");
    expect(bridge.isOpen()).toBe(false);
    expect(events.some((e) => e.type === "live_closed")).toBe(false);
    // Rejected resumption handle is cleared so future connects start fresh.
    expect(bridge.getResumptionState()).toBeNull();
    expect(resumptionUpdates).toEqual([null]);
  });

  test("closes late session immediately if bridge.close() is called while connect() is pending", async () => {
    let resolveConnect!: (h: MockSessionHandle) => void;
    const events: LiveOutboundEvent[] = [];
    const { ai, createHandle } = createMockGenAI((params) => {
      const handle = createHandle(params.callbacks);
      return new Promise<MockSessionHandle>((resolve) => {
        resolveConnect = () => resolve(handle);
      });
    });

    const bridge = new LiveBridge(ai, makeTestConfig(), makeStubRuntime(), (e) => events.push(e));
    const connectPromise = bridge.connect();
    bridge.close();
    const lateHandle = createHandle();
    resolveConnect(lateHandle);
    await connectPromise;

    expect(bridge.isOpen()).toBe(false);
    expect(events.some((e) => e.type === "live_ready")).toBe(false);
  });

  test("batches multiple briefs into a single clientContent turn and forwards interactionStatus", async () => {
    const { ai, handles } = createMockGenAI();
    const events: LiveOutboundEvent[] = [];
    const bridge = new LiveBridge(ai, makeTestConfig(), makeStubRuntime(), (e) => events.push(e));

    await bridge.connect();
    const sent = bridge.announceBriefs([makeBrief("t1", "tests passed"), makeBrief("t2", "needs approval")]);
    expect(sent).toBe(true);
    expect(handles[0]!.sentClientContent.length).toBe(1);
    const payload = JSON.stringify(handles[0]!.sentClientContent[0]);
    expect(payload).toContain("t1");
    expect(payload).toContain("t2");

    handles[0]!.callbacks.onmessage?.({
      serverContent: { turnComplete: true, interactionStatus: "IN_PROGRESS" },
    } as LiveServerMessage);

    expect(events).toContainEqual({ type: "turn_complete", interactionStatus: "IN_PROGRESS" });
    bridge.close();
  });

  test("includes remaining background tasks in announceBrief payload", async () => {
    const { ai, handles } = createMockGenAI();
    const bridge = new LiveBridge(ai, makeTestConfig(), makeStubRuntime(), () => {});

    await bridge.connect();
    const brief = { ...makeBrief("t4x", "这一轮已答完"), backgroundTasks: ["/tmp/x.log 新增行"] };
    expect(bridge.announceBrief(brief)).toBe(true);

    const payload = JSON.stringify(handles[0]!.sentClientContent[0]);
    expect(payload).toContain("Background still running: /tmp/x.log 新增行");
    bridge.close();
  });

  test("seedBriefContext sends recently spoken briefs with turnComplete=false as silent context", async () => {
    const { ai, handles } = createMockGenAI();
    const bridge = new LiveBridge(ai, makeTestConfig(), makeStubRuntime(), () => {});

    await bridge.connect();
    const brief = {
      ...makeBrief("t4n", "whistle Claude 测试已通过"),
      status: "blocked" as const,
      decision: "是否合并 PR？",
      backgroundTasks: ["monitor A"],
    };
    expect(bridge.seedBriefContext([brief])).toBe(true);
    expect(handles[0]!.sentClientContent.length).toBe(1);

    const sent = handles[0]!.sentClientContent[0] as { turnComplete?: boolean; turns?: unknown };
    expect(sent.turnComplete).toBe(false);
    const payload = JSON.stringify(sent);
    expect(payload).toContain("RECENTLY SPOKEN BRIEF CONTEXT");
    expect(payload).toContain("t4n");
    expect(payload).toContain("是否合并 PR？");
    expect(payload).toContain("monitor A");
    bridge.close();
  });

  test("emits tool_call events with result payloads on both success and error", async () => {
    const { ai, handles } = createMockGenAI();
    const events: LiveOutboundEvent[] = [];
    const runtime: AgentRuntime = {
      ...makeStubRuntime(),
      promptAgent: async (target, text) => ({
        pane_id: target,
        terminal_id: target,
        workspace_id: "default",
        tab_id: "default",
        agent: "claude-code",
        display_agent: "claude-code",
        name: null,
        title: null,
        cwd: "/Users/yu/dev/whistle",
        agent_status: "working",
        completion_seq: 2,
        focused: false,
      }),
    };

    const bridge = new LiveBridge(ai, makeTestConfig(), runtime, (e) => events.push(e));
    await bridge.connect();

    handles[0]!.callbacks.onmessage?.({
      toolCall: {
        functionCalls: [
          { id: "call-1", name: "send_to_agent", args: { target: "t1", message: "run bun test" } },
          { id: "call-2", name: "send_to_agent", args: { target: "t1", message: "" } },
        ],
      },
    } as unknown as LiveServerMessage);
    await Bun.sleep(10);

    const doneEvent = events.find((e) => e.type === "tool_call" && e.status === "done");
    expect(doneEvent).toEqual({
      type: "tool_call",
      callId: "call-1",
      name: "send_to_agent",
      args: { target: "t1", message: "run bun test" },
      status: "done",
      summary: "sent to whistle Claude",
      result: {
        ok: true,
        pane_id: "t1",
        label: "whistle Claude",
        sent: "run bun test",
      },
    });

    const errEvent = events.find((e) => e.type === "tool_call" && e.status === "error");
    expect(errEvent).toEqual({
      type: "tool_call",
      callId: "call-2",
      name: "send_to_agent",
      args: { target: "t1", message: "" },
      status: "error",
      summary: "target and message are required",
      result: {
        ok: false,
        target: "t1",
        reason: "target and message are required",
        error: "target and message are required",
      },
    });
    bridge.close();
  });

  test("send_to_agent returns explicit ok:false and reason when runtime rejects target or hc send fails", async () => {
    const { ai, handles } = createMockGenAI();
    const events: LiveOutboundEvent[] = [];
    const runtime: AgentRuntime = {
      ...makeStubRuntime(),
      promptAgent: async (target) => {
        if (target === "missing-pane") {
          throw new Error("target not found: missing-pane");
        }
        throw new Error("hc send exited with code 1: terminal closed");
      },
    };

    const bridge = new LiveBridge(ai, makeTestConfig(), runtime, (e) => events.push(e));
    await bridge.connect();

    handles[0]!.callbacks.onmessage?.({
      toolCall: {
        functionCalls: [
          { id: "c-miss", name: "send_to_agent", args: { target: "missing-pane", message: "hello" } },
          { id: "c-exit", name: "send_to_agent", args: { target: "t1", message: "run test" } },
        ],
      },
    } as unknown as LiveServerMessage);
    await Bun.sleep(10);

    const responses = handles[0]!.sentToolResponses.flatMap(
      (r) => (r as { functionResponses: Array<{ id: string; response: Record<string, unknown> }> }).functionResponses,
    );
    expect(responses.find((r) => r.id === "c-miss")?.response).toEqual({
      ok: false,
      target: "missing-pane",
      reason: "target not found: missing-pane",
      error: "target not found: missing-pane",
    });
    expect(responses.find((r) => r.id === "c-exit")?.response).toEqual({
      ok: false,
      target: "t1",
      reason: "hc send exited with code 1: terminal closed",
      error: "hc send exited with code 1: terminal closed",
    });
    bridge.close();
  });

  test("systemInstruction requires calling send_to_agent, forbids claiming sent before ok:true, and requires honest failure reporting", async () => {
    const config = makeTestConfig();
    const prompt = buildSystemInstruction(config, [], "brisk");
    expect(prompt).toContain("MUST actually call send_to_agent");
    expect(prompt).toContain("ok: true");
    expect(prompt).toContain("ok: false");
    expect(prompt).toContain("exact failure reason");
    expect(prompt).toContain('reason: "ambiguous"');
    expect(prompt).toContain("NEVER pick one yourself");
    expect(prompt).toContain("by their labels");
    expect(prompt).toContain("after the user answers");
    expect(prompt).toContain("agrees with or replies to an agent's proposal");
    expect(prompt).toContain("NEVER substitute promise phrases");
    expect(prompt).toContain("NEVER push the action back to the user");

    const { ai, connectCalls } = createMockGenAI();
    const bridge = new LiveBridge(ai, config, makeStubRuntime(), () => {});
    await bridge.connect();
    expect(connectCalls[0]?.config?.systemInstruction).toBe(prompt);
    bridge.close();
  });

  test("roster in systemInstruction and list_agents excludes plain shells using real hc-ls.json fixture", async () => {
    const raw = JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "hc-ls.json"), "utf8")) as {
      terminals: HcTerminalRow[];
    };
    const allAgents: HerdrAgent[] = raw.terminals.map(mapHcTerminal);
    expect(allAgents.length).toBe(55);

    const config = makeTestConfig();
    const prompt = buildSystemInstruction(config, allAgents, "brisk");
    expect(prompt).toContain("- daily-work Claude | pane_id=t4n | status=working");
    expect(prompt).toContain("- personal-context-server Claude | pane_id=t4v | status=done");
    expect(prompt).toContain("- daily-work Claude | pane_id=t4w | status=done");
    expect(prompt).not.toContain("zsh");
    expect(prompt).not.toContain("pane_id=t2q");
    expect(prompt).not.toContain("kasumi");

    const shellOnlyPrompt = buildSystemInstruction(
      config,
      allAgents.filter((a) => a.agent === "zsh"),
      "brisk",
    );
    expect(shellOnlyPrompt).toContain("None currently detected.");

    const { ai, handles } = createMockGenAI();
    const events: LiveOutboundEvent[] = [];
    const runtime: AgentRuntime = {
      ...makeStubRuntime(),
      getCachedAgents: () => allAgents,
      listAgents: async () => allAgents,
    };
    const bridge = new LiveBridge(ai, config, runtime, (e) => events.push(e));
    await bridge.connect();

    handles[0]!.callbacks.onmessage?.({
      toolCall: {
        functionCalls: [{ id: "call-ls", name: "list_agents", args: {} }],
      },
    } as unknown as LiveServerMessage);
    await Bun.sleep(10);

    const responses = handles[0]!.sentToolResponses.flatMap(
      (r) => (r as { functionResponses: Array<{ id: string; response: Record<string, unknown> }> }).functionResponses,
    );
    const listRes = responses.find((r) => r.id === "call-ls")?.response as {
      agents: Array<{ pane_id: string; label: string; status: string; cwd: string | null }>;
    };
    expect(listRes.agents).toEqual([
      { pane_id: "t4n", label: "daily-work Claude", status: "working", cwd: "/Users/yu/bravestudio/daily-work" },
      {
        pane_id: "t4v",
        label: "personal-context-server Claude",
        status: "done",
        cwd: "/Users/yu/dev/personal-context-server",
      },
      { pane_id: "t4w", label: "daily-work Claude", status: "done", cwd: "/Users/yu/bravestudio/daily-work" },
    ]);
    const doneEvent = events.find((e) => e.type === "tool_call" && e.name === "list_agents" && e.status === "done");
    expect(doneEvent && doneEvent.type === "tool_call" ? doneEvent.summary : null).toBe("3 agent(s)");
    bridge.close();
  });

  test("send_to_agent returns ambiguous with candidates or not_found without sending, and sends only on unique match", async () => {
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
    await client.listAgents();

    const { ai, handles } = createMockGenAI();
    const events: LiveOutboundEvent[] = [];
    const bridge = new LiveBridge(ai, makeTestConfig(), client, (e) => events.push(e));
    await bridge.connect();

    handles[0]!.callbacks.onmessage?.({
      toolCall: {
        functionCalls: [
          { id: "c-amb", name: "send_to_agent", args: { target: "daily-work Claude", message: "run test" } },
          { id: "c-shell", name: "send_to_agent", args: { target: "kasumi", message: "ls" } },
          { id: "c-none", name: "send_to_agent", args: { target: "no-such-agent", message: "hi" } },
          { id: "c-ok", name: "send_to_agent", args: { target: "personal-context-server", message: "check status" } },
        ],
      },
    } as unknown as LiveServerMessage);
    await Bun.sleep(20);

    const responses = handles[0]!.sentToolResponses.flatMap(
      (r) => (r as { functionResponses: Array<{ id: string; response: Record<string, unknown> }> }).functionResponses,
    );
    expect(responses.find((r) => r.id === "c-amb")?.response).toEqual({
      ok: false,
      reason: "ambiguous",
      candidates: [
        { pane_id: "t4n", label: "daily-work Claude", status: "working", cwd: "/Users/yu/bravestudio/daily-work" },
        { pane_id: "t4w", label: "daily-work Claude", status: "done", cwd: "/Users/yu/bravestudio/daily-work" },
      ],
    });
    expect(responses.find((r) => r.id === "c-shell")?.response).toEqual({
      ok: false,
      reason: "not_found",
    });
    expect(responses.find((r) => r.id === "c-none")?.response).toEqual({
      ok: false,
      reason: "not_found",
    });
    expect(responses.find((r) => r.id === "c-ok")?.response).toEqual({
      ok: true,
      pane_id: "t4v",
      label: "personal-context-server Claude",
      sent: "check status",
    });
    expect(sendCalls).toEqual([["send", "t4v", "check status"]]);
    bridge.close();
  });

  test("M2: read_agent_detail returns ambiguous with candidates or not_found without reading, and reads only on unique match", async () => {
    const hcLsRaw = readFileSync(join(import.meta.dir, "fixtures", "hc-ls.json"), "utf8");
    const readCalls: string[][] = [];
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
        if (args[0] === "read") {
          readCalls.push(args);
          return `output from ${args[1]}`;
        }
        throw new Error(`unexpected args: ${args.join(" ")}`);
      },
    });
    await client.listAgents();

    const { ai, handles } = createMockGenAI();
    const bridge = new LiveBridge(ai, makeTestConfig(), client, () => {});
    await bridge.connect();

    handles[0]!.callbacks.onmessage?.({
      toolCall: {
        functionCalls: [
          { id: "r-amb", name: "read_agent_detail", args: { target: "daily-work Claude", lines: 80 } },
          { id: "r-shell", name: "read_agent_detail", args: { target: "kasumi", lines: 80 } },
          { id: "r-ok", name: "read_agent_detail", args: { target: "personal-context-server", lines: 80 } },
        ],
      },
    } as unknown as LiveServerMessage);
    await Bun.sleep(20);

    const responses = handles[0]!.sentToolResponses.flatMap(
      (r) => (r as { functionResponses: Array<{ id: string; response: Record<string, unknown> }> }).functionResponses,
    );
    expect(responses.find((r) => r.id === "r-amb")?.response).toEqual({
      ok: false,
      reason: "ambiguous",
      candidates: [
        { pane_id: "t4n", label: "daily-work Claude", status: "working", cwd: "/Users/yu/bravestudio/daily-work" },
        { pane_id: "t4w", label: "daily-work Claude", status: "done", cwd: "/Users/yu/bravestudio/daily-work" },
      ],
    });
    expect(responses.find((r) => r.id === "r-shell")?.response).toEqual({
      ok: false,
      reason: "not_found",
    });
    expect(responses.find((r) => r.id === "r-ok")?.response).toEqual({
      target: "personal-context-server",
      excerpt: "output from t4v",
    });
    expect(readCalls).toEqual([["read", "t4v", "--lines", "80"]]);
    bridge.close();
  });

  test("review4 高2: in-flight send_to_agent completing across GoAway reconnect still emits final tool_call without sending toolResponse to stale session", async () => {
    const { ai, handles } = createMockGenAI();
    const events: LiveOutboundEvent[] = [];

    let resolvePrompt!: (agent: HerdrAgent | null) => void;
    const promptPromise = new Promise<HerdrAgent | null>((resolve) => {
      resolvePrompt = resolve;
    });
    const targetAgent: HerdrAgent = {
      pane_id: "t4n",
      terminal_id: "t4n",
      workspace_id: "w1",
      tab_id: "tab1",
      agent: "claude-code",
      display_agent: "claude-code",
      name: null,
      title: null,
      cwd: "/Users/yu/bravestudio/daily-work",
      agent_status: "idle",
      completion_seq: 1,
      focused: false,
    };

    const runtime: AgentRuntime = {
      ...makeStubRuntime(),
      promptAgent: async () => promptPromise,
    };

    const bridge = new LiveBridge(ai, makeTestConfig(), runtime, (e) => events.push(e));
    await bridge.connect();
    expect(handles.length).toBe(1);

    // Start send_to_agent on session epoch 1 (stays in-flight).
    handles[0]!.callbacks.onmessage?.({
      toolCall: {
        functionCalls: [{ id: "call-reconn", name: "send_to_agent", args: { target: "t4n", message: "fix bug" } }],
      },
    } as unknown as LiveServerMessage);
    await Bun.sleep(5);
    expect(events.some((e) => e.type === "tool_call" && e.callId === "call-reconn" && e.status === "running")).toBe(true);

    // Trigger GoAway seamless reconnect -> new session epoch 2 opens.
    handles[0]!.callbacks.onmessage?.({
      sessionResumptionUpdate: { newHandle: "h-reconn" },
      goAway: { timeLeft: "5s" },
    } as unknown as LiveServerMessage);
    await Bun.sleep(25);
    expect(handles.length).toBe(2);

    // Now the in-flight local promptAgent finishes successfully after reconnect.
    resolvePrompt(targetAgent);
    await Bun.sleep(10);

    // Final tool_call MUST still be emitted so server records & pushes send_receipt,
    // while NEITHER the old nor the new Live session receives a stale sendToolResponse.
    expect(events).toContainEqual({
      type: "tool_call",
      callId: "call-reconn",
      name: "send_to_agent",
      args: { target: "t4n", message: "fix bug" },
      status: "done",
      summary: "sent to daily-work Claude",
      result: {
        ok: true,
        pane_id: "t4n",
        label: "daily-work Claude",
        sent: "fix bug",
      },
    });
    expect(handles[0]!.sentToolResponses.length).toBe(0);
    expect(handles[1]!.sentToolResponses.length).toBe(0);

    bridge.close();
  });

  test("review5 1: in-flight send_to_agent completing after bridge.close() (manual hangup) still emits final tool_call without sendToolResponse", async () => {
    const { ai, handles } = createMockGenAI();
    const events: LiveOutboundEvent[] = [];

    let resolvePrompt!: (agent: HerdrAgent | null) => void;
    const promptPromise = new Promise<HerdrAgent | null>((resolve) => {
      resolvePrompt = resolve;
    });
    const targetAgent: HerdrAgent = {
      pane_id: "t4n",
      terminal_id: "t4n",
      workspace_id: "w1",
      tab_id: "tab1",
      agent: "claude-code",
      display_agent: "claude-code",
      name: null,
      title: null,
      cwd: "/Users/yu/bravestudio/daily-work",
      agent_status: "idle",
      completion_seq: 1,
      focused: false,
    };

    const runtime: AgentRuntime = {
      ...makeStubRuntime(),
      promptAgent: async () => promptPromise,
    };

    const bridge = new LiveBridge(ai, makeTestConfig(), runtime, (e) => events.push(e));
    await bridge.connect();

    handles[0]!.callbacks.onmessage?.({
      toolCall: {
        functionCalls: [{ id: "call-hangup", name: "send_to_agent", args: { target: "t4n", message: "deploy" } }],
      },
    } as unknown as LiveServerMessage);
    await Bun.sleep(5);

    // User manually hangs up -> bridge.close() runs while promptAgent is still running!
    bridge.close();

    // Local send finishes after hangup -> MUST still emit final tool_call so receipt is sent & recorded.
    resolvePrompt(targetAgent);
    await Bun.sleep(10);

    expect(events).toContainEqual({
      type: "tool_call",
      callId: "call-hangup",
      name: "send_to_agent",
      args: { target: "t4n", message: "deploy" },
      status: "done",
      summary: "sent to daily-work Claude",
      result: {
        ok: true,
        pane_id: "t4n",
        label: "daily-work Claude",
        sent: "deploy",
      },
    });
    expect(handles[0]!.sentToolResponses.length).toBe(0);
  });
});
