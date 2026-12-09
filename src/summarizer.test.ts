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
    pane_id: "t4v",
    terminal_id: "t4v",
    workspace_id: "default",
    tab_id: "default",
    agent: "claude-code",
    display_agent: "claude-code",
    name: null,
    title: "stale title",
    cwd: "/Users/yu/dev/personal-context-server",
    agent_status: "done",
    completion_seq: 31,
    focused: false,
    ...overrides,
  };
}

describe("Claude Sonnet 5.5 streaming brief generator", () => {
  test("passes claude-sonnet-5-5 with thinking=between_tools and effort=low, and resolves short before detail finishes", async () => {
    const requests: ClaudeStreamRequest[] = [];
    let releaseDetail!: () => void;
    const detailGate = new Promise<void>((resolve) => {
      releaseDetail = resolve;
    });

    const streamText = async function* (req: ClaudeStreamRequest) {
      requests.push(req);
      yield "STATUS: decision\n";
      yield "SHORT: personal-context-server Claude：需要你决定，先接夜间主题还是先做动效小样\n";
      yield "---DETAIL---\n";
      await detailGate;
      yield "预览服务已经关掉了，4443 端口映射也撤掉了。";
      yield "现在有两个方向等你拍板，一个是先接夜间主题并调亮底部按钮，另一个是先做动效小样。另外 12 月 7 日的老备份还要不要留着？";
    };

    const handle = startStreamingBrief(
      { summaryModel: "claude-sonnet-5-5", anthropicApiKey: "test-key" },
      makeAgent(),
      "done",
      "预览服务已关闭。接下来有两种做法，你想先做哪一个？另外 12/07 的老备份还需要保留吗？",
      { streamText },
    );

    // Short MUST resolve while detail stream is still blocked on detailGate!
    const shortRes = await handle.short;
    expect(shortRes.status).toBe("decision");
    expect(shortRes.shortText).toBe(
      "personal-context-server Claude：需要你决定，先接夜间主题还是先做动效小样",
    );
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
    expect(detailRes.detailText).toContain("预览服务已经关掉了");
    expect(detailRes.detailText).toContain("12 月 7 日");

    // Verify exact Claude Sonnet 5.5 request shape.
    expect(requests.length).toBe(1);
    expect(requests[0]?.model).toBe("claude-sonnet-5-5");
    expect(requests[0]?.thinking).toEqual({ type: "between_tools" });
    expect(requests[0]?.output_config).toEqual({ effort: "low" });
    expect(requests[0]?.system).toBe(BRIEF_SYSTEM_PROMPT);
    expect(BRIEF_SYSTEM_PROMPT).toContain("不要换算日期");
    expect(BRIEF_SYSTEM_PROMPT).toContain("不要替用户提出原文没有的新问题");
    expect(BRIEF_SYSTEM_PROMPT).toContain("细节请看屏幕");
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
    expect(errShort.shortText).toContain("做完了");
    expect(errShort.shortText).toContain("后台还有1个任务在跑");
    expect(errShort.model).toBe("claude-sonnet-5-5 (fallback)");
    expect(errDetail.detailText).toContain("细节请看屏幕");
  });

  test("parseBriefOutput handles missing STATUS line by inferring from Chinese status phrase", () => {
    const parsed = parseBriefOutput(
      "SHORT: whistle Claude：卡住了，类型检查报错无法编译\n---DETAIL---\n刚才跑类型检查报了两个错，细节请看屏幕。",
      "whistle Claude",
      "done",
    );
    expect(parsed.status).toBe("blocked");
    expect(parsed.shortText).toBe("whistle Claude：卡住了，类型检查报错无法编译");
    expect(parsed.detailText).toBe("刚才跑类型检查报了两个错，细节请看屏幕。");
  });
});
