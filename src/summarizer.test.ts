import { describe, expect, test } from "bun:test";
import type { HerdrAgent } from "./herdr.ts";
import {
  BRIEF_SYSTEM_PROMPT,
  parseBriefOutput,
  startStreamingBrief,
  type ClaudeStreamRequest,
} from "./summarizer.ts";

function makeAgent(overrides: Partial<HerdrAgent> = {}): HerdrAgent {
  return {
    pane_id: "t4n",
    terminal_id: "t4n",
    workspace_id: "default",
    tab_id: "default",
    agent: "claude-code",
    display_agent: "claude-code",
    name: null,
    title: "stale title",
    cwd: "/Users/yu/bravestudio/daily-work",
    agent_status: "done",
    completion_seq: 31,
    focused: false,
    ...overrides,
  };
}

describe("Claude Sonnet 5.5 adaptive streaming brief generator", () => {
  test("streams adaptive medium brief, resolves before detail finishes, uses friendly spokenName, and captures full usage", async () => {
    const requests: ClaudeStreamRequest[] = [];
    let releaseDetail!: () => void;
    const detailGate = new Promise<void>((resolve) => {
      releaseDetail = resolve;
    });

    const streamText = async function* (req: ClaudeStreamRequest) {
      requests.push(req);
      yield "STATUS: decision\n";
      yield "TIER: medium\n";
      yield "---BRIEF---\n";
      yield "日常协调刚刚回答了你关于部署、日志和端口的三个问题，顺手修了一个空指针 bug，目前所有测试都通过了。现在有两件事需要你拍板：第一，要不要顺手加一个本地状态网页；第二，旧的历史配置备份现在删掉还是继续保留？\n";
      yield "---DETAIL---\n";
      await detailGate;
      yield "先说结论，三个问题都排查清楚了，测试全过。";
      yield "具体来说，部署端口冲突已经修好，另外有两个决定等你回复。";
      yield {
        type: "usage" as const,
        usage: {
          input_tokens: 640,
          output_tokens: 210,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 120,
        },
      };
    };

    const handle = startStreamingBrief(
      { summaryModel: "claude-sonnet-5-5", anthropicApiKey: "test-key" },
      makeAgent({ labels: { "whistle.name": "日常协调" } }),
      "done",
      "回答了三个问题，修了 bug，最后有两个问题等你决定。",
      { streamText },
    );

    const shortRes = await handle.short;
    expect(shortRes.status).toBe("decision");
    expect(shortRes.tier).toBe("medium");
    expect(shortRes.shortText).toContain("日常协调");
    expect(shortRes.shortText).toContain("两件事需要你拍板");
    expect(shortRes.shortText.length).toBeGreaterThan(60);
    expect(shortRes.model).toBe("claude-sonnet-5-5");

    let detailDone = false;
    const detailWatcher = handle.detail.then((res) => {
      detailDone = true;
      return res;
    });
    await Bun.sleep(10);
    expect(detailDone).toBe(false);

    releaseDetail();
    const detailRes = await detailWatcher;
    expect(detailRes.detailText).toContain("三个问题都排查清楚了");
    expect(detailRes.usage).toEqual({
      input_tokens: 640,
      output_tokens: 210,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 120,
    });

    expect(requests.length).toBe(1);
    expect(requests[0]?.model).toBe("claude-sonnet-5-5");
    expect(requests[0]?.thinking).toEqual({ type: "between_tools" });
    expect(requests[0]?.output_config).toEqual({ effort: "low" });
    expect(requests[0]?.messages[0]?.content).toContain("播报称呼：日常协调");
    expect(requests[0]?.messages[0]?.content).not.toContain("daily-work");
    expect(BRIEF_SYSTEM_PROMPT).toContain("只在开头自然带一次简短称呼");
    expect(BRIEF_SYSTEM_PROMPT).toContain("80～150 字");
    expect(BRIEF_SYSTEM_PROMPT).toContain("原文有几个问题就都说，不要只挑最后一个");
  });

  test("normalizes hyphenated workspace name in prompt when whistle.name label is absent", async () => {
    const requests: ClaudeStreamRequest[] = [];
    const handle = startStreamingBrief(
      { summaryModel: "claude-sonnet-5-5", anthropicApiKey: "test-key" },
      makeAgent({ labels: null }),
      "done",
      "所有单元测试通过。",
      {
        streamText: async function* (req) {
          requests.push(req);
          yield "STATUS: done\nTIER: short\n---BRIEF---\ndaily work 刚跑完测试，全部通过。\n---DETAIL---\ndaily work 全部测试通过。";
        },
      },
    );
    const shortRes = await handle.short;
    expect(shortRes.tier).toBe("short");
    expect(shortRes.status).toBe("done");
    expect(requests[0]?.messages[0]?.content).toContain("播报称呼：daily work");
    expect(requests[0]?.messages[0]?.content).not.toContain("daily-work");
  });

  test("falls back deterministically on empty reply or stream failure without throwing", async () => {
    const emptyHandle = startStreamingBrief(
      { summaryModel: "claude-sonnet-5-5", anthropicApiKey: "test-key" },
      makeAgent(),
      "blocked",
      "   ",
      {
        streamText: async function* () {
          throw new Error("should not be called");
        },
      },
    );
    const emptyShort = await emptyHandle.short;
    expect(emptyShort.status).toBe("blocked");
    expect(emptyShort.shortText).toContain("daily work");
    expect(emptyShort.shortText).toContain("卡住了");
    expect(emptyShort.model).toBe("none");

    const errorHandle = startStreamingBrief(
      { summaryModel: "claude-sonnet-5-5", anthropicApiKey: "test-key" },
      makeAgent({
        background_pending: { msg: "1 monitor still running", tasks: ["watch.log"], status_ms: 1000 },
      }),
      "done",
      "构建完成。",
      {
        streamText: async function* () {
          throw new Error("rate limited");
        },
      },
    );
    const errShort = await errorHandle.short;
    const errDetail = await errorHandle.detail;
    expect(errShort.status).toBe("done");
    expect(errShort.shortText).toContain("后台还有1个任务在跑");
    expect(errShort.model).toBe("claude-sonnet-5-5 (fallback)");
    expect(errDetail.detailText).toContain("细节请看屏幕");
    expect(errDetail.usage).toBeNull();
  });

  test("parseBriefOutput parses both new ---BRIEF--- format and legacy SHORT: format", () => {
    const parsedNew = parseBriefOutput(
      "STATUS: blocked\nTIER: medium\n---BRIEF---\ndaily work 卡住了，编译报错。\n---DETAIL---\n刚才跑编译报了两个错。",
      "daily work",
      "done",
    );
    expect(parsedNew.status).toBe("blocked");
    expect(parsedNew.tier).toBe("medium");
    expect(parsedNew.shortText).toBe("daily work 卡住了，编译报错。");
    expect(parsedNew.detailText).toBe("刚才跑编译报了两个错。");

    const parsedLegacy = parseBriefOutput(
      "SHORT: daily work 卡住了，类型检查报错\n---DETAIL---\n细节请看屏幕。",
      "daily work",
      "done",
    );
    expect(parsedLegacy.status).toBe("blocked");
    expect(parsedLegacy.shortText).toBe("daily work 卡住了，类型检查报错");
  });
});
