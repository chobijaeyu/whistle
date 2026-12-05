import { describe, expect, test } from "bun:test";
import { cleanTranscript } from "./summarizer.ts";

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
