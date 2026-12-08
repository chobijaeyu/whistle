import { describe, expect, mock, test } from "bun:test";
import type { GoogleGenAI } from "@google/genai";
import type { WhistleConfig } from "./config.ts";
import type { HerdrAgent } from "./herdr.ts";
import { HerdrCoreClient } from "./herdr-core.ts";
import {
  MAX_SPOKEN_BRIEF_AGE_MS,
  buildMergeBriefsPrompt,
  buildSummaryPrompt,
  buildUnsentDiagPrompt,
  cleanTranscript,
  diagnoseUnsentTurn,
  readAgentTranscript,
  formatFallbackSpoken,
  formatMergedBriefsFallback,
  isBriefTooOldToSpeak,
  mergeBriefsForSpeech,
  sortBriefsByPriority,
  summarizeAgentOutput,
  type AgentBrief,
} from "./summarizer.ts";
import { loadConfig } from "./config.ts";

describe("cleanTranscript", () => {
  test("strips ANSI escapes and ASCII box borders", () => {
    const raw = [
      "\u001b[32m✓ Tests passed\u001b[0m",
      "────────────────────────",
      "╭──────────╮",
      "Ready to commit?",
    ].join("\n");
    expect(cleanTranscript(raw)).toBe("✓ Tests passed\nReady to commit?");
  });

  test("collapses long fenced code blocks while preserving prose", () => {
    const raw = [
      "Updated the router:",
      "```ts",
      "line 1",
      "line 2",
      "line 3",
      "line 4",
      "line 5",
      "```",
      "Should I push to origin?",
    ].join("\n");
    const cleaned = cleanTranscript(raw);
    expect(cleaned).toContain("[code block]");
    expect(cleaned).toContain("line 3");
    expect(cleaned).not.toContain("line 4");
    expect(cleaned).toContain("Should I push to origin?");
  });

  test("keeps up to 12000 characters and omits the middle of longer output", () => {
    const exact = "文".repeat(12000);
    expect(cleanTranscript(exact)).toBe(exact);
    const raw = "开头结论" + "甲".repeat(6100) + "中间内容" + "乙".repeat(6100) + "最后一步";
    const cleaned = cleanTranscript(raw);
    expect(cleaned.startsWith("开头结论")).toBe(true);
    expect(cleaned.endsWith("最后一步")).toBe(true);
    expect(cleaned).not.toContain("中间内容");
    expect(cleaned.length).toBeLessThanOrEqual(12000);
  });

  test("reads and cleans the last 400 lines for the briefing model", async () => {
    const ls = JSON.stringify({ terminals: [{ address: "t4n", agent: "claude-code", cwd: "/tmp", state: "live", turn: 1 }] });
    const runHc = mock(async (args: string[]) => args[0] === "ls" ? ls : "\u001b[32m开头\u001b[0m\n────\n结尾");
    const runtime = new HerdrCoreClient("hc", { runHc });
    expect(await readAgentTranscript(runtime, "t4n")).toBe("开头\n结尾");
    expect(runHc.mock.calls.map(([args]) => args)).toEqual([["ls", "--json"], ["read", "t4n", "--lines", "400"]]);
  });
});

describe("background-pending briefing output", () => {
  const agentWithBg: HerdrAgent = {
    pane_id: "t4x",
    terminal_id: "t4x",
    workspace_id: "default",
    tab_id: "default",
    agent: "claude-code",
    display_agent: "claude-code",
    name: null,
    title: "项目Token用量统计",
    cwd: null,
    agent_status: "done",
    completion_seq: 1,
    focused: false,
    background_pending: {
      msg: "1 monitor still running",
      tasks: ["/tmp/x.log 新增行"],
      status_ms: 1796635129133,
    },
  };

  test("formatFallbackSpoken and buildSummaryPrompt include remaining background task titles", () => {
    const spoken = formatFallbackSpoken("claude-code (项目Token用量统计)", "done", agentWithBg.background_pending);
    expect(spoken).toContain("这一轮已答完");
    expect(spoken).toContain("/tmp/x.log 新增行");

    const prompt = buildSummaryPrompt({ language: "zh-CN" }, agentWithBg, "done", "Done counting tokens.");
    expect(prompt).toContain("1 monitor still running");
    expect(prompt).toContain("/tmp/x.log 新增行");
  });

  test("buildSummaryPrompt uses dir + agent kind and never passes terminal title", () => {
    const agentWithStaleTitle: HerdrAgent = {
      ...agentWithBg,
      pane_id: "t4n",
      terminal_id: "t4n",
      title: "128与AVP CSV任务分派",
      cwd: "/Users/yu/dev/whistle",
      background_pending: null,
    };

    const prompt = buildSummaryPrompt({ language: "zh-CN" }, agentWithStaleTitle, "done", "All tests passed.");
    expect(prompt).toContain("Agent: whistle Claude");
    expect(prompt).not.toContain("128与AVP CSV任务分派");

    const wsOnlyAgent: HerdrAgent = {
      ...agentWithStaleTitle,
      cwd: null,
      labels: { "ovis.workspace": "billing-svc" },
      agent: "codex",
      display_agent: "codex",
    };
    const wsPrompt = buildSummaryPrompt({ language: "zh-CN" }, wsOnlyAgent, "blocked", "Need approval.");
    expect(wsPrompt).toContain("Agent: billing-svc Codex");
    expect(wsPrompt).not.toContain("128与AVP CSV任务分派");
  });

  test("summarizeAgentOutput preserves backgroundTasks on empty-transcript brief without calling Gemini", async () => {
    const unusedAi = {} as GoogleGenAI;
    const config = {
      language: "zh-CN",
      summaryModel: "gemini-3-flash-preview",
      summaryThinking: "MINIMAL",
    } as WhistleConfig;

    const brief = await summarizeAgentOutput(unusedAi, config, agentWithBg, "done", "");
    expect(brief.status).toBe("done");
    expect(brief.label).toBe("Claude [t4x]");
    expect(brief.label).not.toContain("项目Token用量统计");
    expect(brief.backgroundTasks).toEqual(["/tmp/x.log 新增行"]);
    expect(brief.spoken).toContain("/tmp/x.log 新增行");
    expect(brief.model).toBe("none");
  });
});

describe("brief age cutoff, prioritization, and merged briefing", () => {
  function makeBrief(overrides: Partial<AgentBrief>): AgentBrief {
    return {
      paneId: "t1",
      label: "whistle Claude",
      status: "done",
      headline: "done",
      decision: null,
      spoken: "whistle Claude 已完成。",
      model: "gemini-4-hydrogen",
      timestamp: 10_000,
      ...overrides,
    };
  }

  test("isBriefTooOldToSpeak rejects briefs strictly older than 2 hours", () => {
    const now = 10_000_000;
    expect(isBriefTooOldToSpeak({ timestamp: now - MAX_SPOKEN_BRIEF_AGE_MS }, now)).toBe(false);
    expect(isBriefTooOldToSpeak({ timestamp: now - MAX_SPOKEN_BRIEF_AGE_MS - 1 }, now)).toBe(true);
  });

  test("sortBriefsByPriority orders blocked/decision first, then error, then done", () => {
    const done1 = makeBrief({ paneId: "t1", label: "api Codex", status: "done" });
    const err1 = makeBrief({ paneId: "t2", label: "web Claude", status: "error", spoken: "web Claude 构建报错。" });
    const blocked1 = makeBrief({
      paneId: "t3",
      label: "whistle Claude",
      status: "blocked",
      decision: "是否覆盖迁移文件？",
      spoken: "whistle Claude 等你确认是否覆盖迁移文件。",
    });
    const done2 = makeBrief({ paneId: "t4", label: "docs Codex", status: "done" });

    const sorted = sortBriefsByPriority([done1, err1, blocked1, done2]);
    expect(sorted.map((b) => b.paneId)).toEqual(["t3", "t2", "t1", "t4"]);

    const fallback = formatMergedBriefsFallback([done1, err1, blocked1, done2]);
    expect(fallback.indexOf("whistle Claude")).toBeLessThan(fallback.indexOf("web Claude"));
    expect(fallback.indexOf("web Claude")).toBeLessThan(fallback.indexOf("api Codex、docs Codex已完成"));
  });

  test("mergeBriefsForSpeech uses summaryModel for multiple briefs, skips model for single brief, and falls back on error", async () => {
    const calls: Array<{ model: string; contents: string }> = [];
    const ai = {
      models: {
        generateContent: async (req: { model: string; contents: string }) => {
          calls.push(req);
          return { text: "先看 whistle Claude 的确认请求，另外 api Codex 已完成。" };
        },
      },
    } as unknown as GoogleGenAI;

    const cfg = {
      language: "zh-CN",
      summaryModel: "gemini-4-hydrogen",
      summaryThinking: "LOW",
    } as WhistleConfig;

    const bDone = makeBrief({ paneId: "t1", label: "api Codex", status: "done", spoken: "api Codex 跑完测试了。" });
    const bBlocked = makeBrief({
      paneId: "t2",
      label: "whistle Claude",
      status: "blocked",
      decision: "批准发布？",
      spoken: "whistle Claude 在等你批准发布。",
    });

    // Single brief bypasses LLM merge.
    expect(await mergeBriefsForSpeech(ai, cfg, [bDone])).toBe("api Codex 跑完测试了。");
    expect(calls.length).toBe(0);

    // Multiple briefs call summaryModel with priority-sorted prompt.
    const prompt = buildMergeBriefsPrompt(cfg, [bDone, bBlocked]);
    expect(prompt.indexOf("[NEEDS_DECISION] whistle Claude")).toBeLessThan(prompt.indexOf("[DONE] api Codex"));

    const merged = await mergeBriefsForSpeech(ai, cfg, [bDone, bBlocked]);
    expect(calls.length).toBe(1);
    expect(calls[0]?.model).toBe("gemini-4-hydrogen");
    expect(merged).toBe("先看 whistle Claude 的确认请求，另外 api Codex 已完成。");

    // On error, falls back deterministically.
    const failingAi = {
      models: {
        generateContent: async () => {
          throw new Error("quota exceeded");
        },
      },
    } as unknown as GoogleGenAI;
    const fallbackText = await mergeBriefsForSpeech(failingAi, cfg, [bDone, bBlocked]);
    expect(fallbackText).toContain("whistle Claude 在等你批准发布。");
    expect(fallbackText).toContain("api Codex已完成");
  });
});

describe("diagnoseUnsentTurn and WHISTLE_DIAG_UNSENT config", () => {
  test("WHISTLE_DIAG_UNSENT defaults to true and can be disabled via env", () => {
    expect(loadConfig({}).diagUnsent).toBe(true);
    expect(loadConfig({ WHISTLE_DIAG_UNSENT: "true" }).diagUnsent).toBe(true);
    expect(loadConfig({ WHISTLE_DIAG_UNSENT: "false" }).diagUnsent).toBe(false);
    expect(loadConfig({ WHISTLE_DIAG_UNSENT: "0" }).diagUnsent).toBe(false);
    expect(loadConfig({ WHISTLE_DIAG_UNSENT: "off" }).diagUnsent).toBe(false);
  });

  test("diagnoseUnsentTurn calls summaryModel with turns, sendCalls, and briefContext and parses JSON schema", async () => {
    const calls: Array<{ model: string; contents: string }> = [];
    let nextResponse = JSON.stringify({
      unsent: true,
      target: "daily-work Claude",
      what: "把补充修复提示词发给 Gemini",
      reason: "用户回复「好的」同意了提议，但本轮没有调用 send_to_agent。",
    });
    const ai = {
      models: {
        generateContent: async (req: { model: string; contents: string }) => {
          calls.push(req);
          return { text: nextResponse };
        },
      },
    } as unknown as GoogleGenAI;
    const cfg = { summaryModel: "gemini-4-hydrogen", summaryThinking: "low" } as unknown as Pick<
      WhistleConfig,
      "summaryModel" | "summaryThinking"
    >;

    const input = {
      turns: [
        { user: "", assistant: "Claude 建议把补充提示词一起发给 Gemini。" },
        { user: "好的。", assistant: "那请把这套补充提示词发送给 Gemini。" },
      ],
      sendCalls: [],
      briefContext: [
        {
          paneId: "t4n",
          label: "daily-work Claude",
          status: "done" as const,
          headline: "准备好补充提示词",
          spoken: "准备好补充提示词",
          decision: "是否把补充提示词发给 Gemini？",
        },
      ],
    };

    const prompt = buildUnsentDiagPrompt(input);
    expect(prompt).toContain("daily-work Claude");
    expect(prompt).toContain("好的。");
    expect(prompt).toContain("[CURRENT TURN]");

    const r1 = await diagnoseUnsentTurn(ai, cfg, input);
    expect(calls[0]?.model).toBe("gemini-4-hydrogen");
    expect(r1).toEqual({
      unsent: true,
      target: "daily-work Claude",
      what: "把补充修复提示词发给 Gemini",
      reason: "用户回复「好的」同意了提议，但本轮没有调用 send_to_agent。",
    });

    nextResponse = JSON.stringify({ unsent: false, target: null, what: null, reason: "普通闲聊，无需发送。" });
    const r2 = await diagnoseUnsentTurn(ai, cfg, input);
    expect(r2).toEqual({ unsent: false, reason: "普通闲聊，无需发送。" });

    nextResponse = "not json";
    await expect(diagnoseUnsentTurn(ai, cfg, input)).rejects.toThrow();
  });

  test("review7 2: buildUnsentDiagPrompt includes brief spoken text in addition to headline and decision", () => {
    const prompt = buildUnsentDiagPrompt({
      turns: [{ user: "照刚才的建议执行", assistant: "好的。" }],
      sendCalls: [],
      briefContext: [
        {
          paneId: "t4n",
          label: "daily-work Claude",
          status: "done",
          headline: "测试方案已准备",
          spoken: "是否将冒烟测试交给 B？",
          decision: "是否按建议执行？",
        },
      ],
    });
    expect(prompt).toContain("测试方案已准备");
    expect(prompt).toContain("是否将冒烟测试交给 B？");
    expect(prompt).toContain("是否按建议执行？");
  });
});
