import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  TerminalSnapshotStore,
  estimateTokens,
  extractAgentReply,
  extractIncrementalLines,
  normalizeScreenLines,
  truncateToTokenBudget,
} from "./extractor.ts";

function loadTextFixture(name: string): string {
  return readFileSync(join(import.meta.dir, "fixtures", name), "utf8");
}

describe("extractAgentReply", () => {
  test("extracts only the last turn prose from real Claude Code fixture and strips chrome and tool noise", () => {
    const raw = loadTextFixture("claude-turn.txt");
    const result = extractAgentReply(raw);

    expect(result.text).toContain("预览服务已经关掉了");
    expect(result.text).toContain("你想先做哪一个？");
    expect(result.text).toContain("12/07");

    // Prior turn must be excluded.
    expect(result.text).not.toContain("夜间主题草稿已经提交");
    // Tool invocations, outputs, and summaries must be excluded.
    expect(result.text).not.toContain("Bash(");
    expect(result.text).not.toContain("lsof -i");
    expect(result.text).not.toContain("Ran 2 shell commands");
    expect(result.text).not.toContain("Wrote 1 memory");
    // Bottom chrome and timing footers must be excluded.
    expect(result.text).not.toContain("-- INSERT --");
    expect(result.text).not.toContain("auto mode");
    expect(result.text).not.toContain("Worked for 29s");
    expect(result.text).not.toContain("new task? /clear");
  });

  test("strips ANSI escape codes and box borders", () => {
    const raw = [
      "\u001b[32m✓ All 14 tests passed\u001b[0m",
      "────────────────────────",
      "╭──────────╮",
      "Ready to deploy to staging?",
      "❯ ",
    ].join("\n");
    const result = extractAgentReply(raw);
    expect(result.text).toBe("✓ All 14 tests passed\nReady to deploy to staging?");
  });

  test("extractIncrementalLines returns only newly appended lines across consecutive turns", () => {
    const store = new TerminalSnapshotStore();

    const screen1 = [
      "❯ 跑一下测试",
      "⏺ 全部 20 个单元测试都通过了。",
      "✻ Worked for 5s · done 10:00 AM",
      "────────",
      "❯",
    ].join("\n");

    const turn1 = store.extractAndUpdate("t1", screen1);
    expect(turn1.usedIncrementalDiff).toBe(false);
    expect(turn1.text).toBe("全部 20 个单元测试都通过了。");

    const screen2 = [
      "❯ 跑一下测试",
      "⏺ 全部 20 个单元测试都通过了。",
      "✻ Worked for 5s · done 10:00 AM",
      "❯ 检查类型错误",
      "  Ran 1 shell command",
      "⏺ Bash(bun run typecheck)",
      "  ⎿  0 errors",
      "⏺ 类型检查没有报错，可以继续提交了。",
      "✻ Worked for 3s · done 10:01 AM",
      "────────",
      "❯",
    ].join("\n");

    const turn2 = store.extractAndUpdate("t1", screen2);
    expect(turn2.usedIncrementalDiff).toBe(true);
    expect(turn2.text).toBe("类型检查没有报错，可以继续提交了。");
    expect(turn2.text).not.toContain("全部 20 个单元测试");
    expect(turn2.text).not.toContain("Bash(");
  });

  test("extractIncrementalLines handles plain shell output without prompt markers", () => {
    const prev = normalizeScreenLines("第一轮输出：初始化完成\n没有发现问题\n");
    const next = normalizeScreenLines("第一轮输出：初始化完成\n没有发现问题\n第二轮输出：构建失败，缺少环境变量\n");
    const diff = extractIncrementalLines(prev, next);
    expect(diff).toEqual(["第二轮输出：构建失败，缺少环境变量"]);
  });

  test("caps extracted reply around 1,000 tokens while preserving opening and closing text", () => {
    const longMiddle = "这是一段很长的中间日志说明。".repeat(250);
    const raw = `开头结论：构建已经通过。\n${longMiddle}\n最后请问：现在要合并到主分支吗？`;
    const truncated = truncateToTokenBudget(raw, 1000);
    expect(estimateTokens(truncated)).toBeLessThanOrEqual(1005);
    expect(truncated.startsWith("开头结论：构建已经通过。")).toBe(true);
    expect(truncated.endsWith("现在要合并到主分支吗？")).toBe(true);
    expect(truncated).toContain("[…]");
  });
});
