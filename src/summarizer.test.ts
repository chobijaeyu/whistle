import { describe, expect, test } from "bun:test";
import type { GoogleGenAI } from "@google/genai";
import type { WhistleConfig } from "./config.ts";
import type { HerdrAgent } from "./herdr.ts";
import { buildSummaryPrompt, cleanTranscript, formatFallbackSpoken, summarizeAgentOutput } from "./summarizer.ts";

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

  test("truncates from the head so the latest turn is preserved", () => {
    const raw = `${"a".repeat(200)}\nLATEST_LINE`;
    const cleaned = cleanTranscript(raw, 40);
    expect(cleaned.endsWith("LATEST_LINE")).toBe(true);
    expect(cleaned.length).toBeLessThanOrEqual(40);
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
