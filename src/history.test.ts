import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, parseHistoryDir } from "./config.ts";
import { JsonlHistoryLogger, formatLocalDate, historyFilePath, type HistoryEntry } from "./history.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "whistle-history-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("history directory config", () => {
  test("defaults to ~/.local/state/whistle and supports WHISTLE_HISTORY_DIR override and opt-out", () => {
    expect(loadConfig({}).historyDir).toBe(join(homedir(), ".local", "state", "whistle"));
    expect(loadConfig({ WHISTLE_HISTORY_DIR: "/tmp/custom-whistle-logs" }).historyDir).toBe("/tmp/custom-whistle-logs");
    expect(parseHistoryDir("~/logs/whistle")).toBe(join(homedir(), "logs", "whistle"));
    expect(parseHistoryDir("off")).toBeNull();
    expect(parseHistoryDir("NONE")).toBeNull();
  });
});

describe("JsonlHistoryLogger", () => {
  test("appends JSONL entries to history-YYYY-MM-DD.jsonl and rolls over by local date", () => {
    const root = makeTempDir();
    const dir = join(root, "nested", "whistle");
    let current = new Date(2026, 11, 7, 23, 59, 50); // 2026-12-07 local

    const logger = new JsonlHistoryLogger({ dir, now: () => current });
    logger.append({
      type: "brief",
      id: "brief-1",
      paneId: "t1",
      label: "whistle Claude",
      status: "done",
      shortText: "whistle Claude：做完了，测试全过了",
      detailText: "全部测试都已经跑完并顺利通过。",
      model: "claude-sonnet-5-5",
      shortMs: 800,
      detailMs: 1400,
    });

    current = new Date(2026, 11, 8, 0, 0, 5); // 2026-12-08 local
    logger.append({
      type: "playback",
      action: "finish",
      kind: "short",
      paneId: "t1",
      label: "whistle Claude",
      firstAudioMs: 1200,
    });

    const day1Path = historyFilePath(dir, new Date(2026, 11, 7));
    const day2Path = historyFilePath(dir, new Date(2026, 11, 8));
    expect(day1Path).toBe(join(dir, "history-2026-12-07.jsonl"));
    expect(day2Path).toBe(join(dir, "history-2026-12-08.jsonl"));
    expect(formatLocalDate(new Date(2026, 0, 5))).toBe("2026-01-05");

    const day1Lines = readFileSync(day1Path, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as HistoryEntry);
    expect(day1Lines.length).toBe(1);
    expect(day1Lines[0]?.type).toBe("brief");

    const day2Lines = readFileSync(day2Path, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as HistoryEntry);
    expect(day2Lines.length).toBe(1);
    expect(day2Lines[0]?.type).toBe("playback");
  });

  test("strips audio/inlineData keys and redacts secret values without ever throwing on I/O errors", () => {
    const root = makeTempDir();
    const logger = new JsonlHistoryLogger({
      dir: root,
      now: () => new Date(2026, 11, 7, 12, 0, 0),
      redactValues: ["fake-secret-token-12345"],
    });

    logger.append({
      type: "warning",
      kind: "tts_error",
      message: "failed with key=fake-secret-token-12345",
      details: {
        audio: "BASE64_SHOULD_NOT_PERSIST",
        inlineData: { data: "RAW_PCM" },
        info: "ok",
      },
    });

    const raw = readFileSync(join(root, "history-2026-12-07.jsonl"), "utf8");
    expect(raw).not.toContain("BASE64_SHOULD_NOT_PERSIST");
    expect(raw).not.toContain("RAW_PCM");
    expect(raw).not.toContain("fake-secret-token-12345");
    expect(raw).toContain("[REDACTED]");

    // Unwritable path (regular file used as directory) must not throw.
    const blockerFile = join(root, "not-a-dir");
    writeFileSync(blockerFile, "x", "utf8");
    const brokenLogger = new JsonlHistoryLogger({ dir: join(blockerFile, "sub") });
    expect(() =>
      brokenLogger.append({ type: "warning", kind: "test", message: "safe" }),
    ).not.toThrow();
  });
});
