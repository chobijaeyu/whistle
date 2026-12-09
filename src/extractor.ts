// Residual ANSI / OSC escape sequence stripper (defense-in-depth).
const ANSI_RE = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\))/g;
const BOX_BORDER_RE = /^[─━═┄┅┈┉┌┐└┘├┤┬┴┼╭╮╯╰│┃\s]+$/;

// Bottom prompt / TUI status chrome lines.
const EMPTY_PROMPT_RE = /^\s*[❯›>$%]\s*$/;
const CHROME_LINE_RES = [
  /^\s*--\s*(?:INSERT|NORMAL|VISUAL)\s*--/i,
  /⏵⏵\s*auto mode/i,
  /\bshift\+tab to cycle\b/i,
  /^\s*\?\s+for shortcuts\b/i,
  /\bnew task\?\s*\/clear\b/i,
  /\bRestart to update\b/i,
  /^\s*✻\s+\S+.*\bfor\s+\d+(?:\.\d+)?[smh]\b/i,
  /^\s*✻\s+.*·\s*done\b/i,
];

// User input prompt markers that delimit turns in Claude Code / Codex / generic CLI agents.
const USER_PROMPT_RE = /^(?:❯|›)\s+\S/;

// Turn footer markers used as a secondary turn boundary when the user prompt scrolled off.
const TURN_FOOTER_RE = /^\s*✻\s+\S+.*\b(?:for\s+\d+(?:\.\d+)?[smh]|·\s*done)\b/i;

// Tool invocation header lines (e.g. "⏺ Bash(...)", "⏺ Read(...)", "⏺ Background command ...").
const TOOL_CALL_HEADER_RE =
  /^\s*[⏺●]\s*(?:(?:Bash|Read|Edit|Write|MultiEdit|Grep|Glob|Agent|Task|WebFetch|WebSearch|TodoWrite|NotebookEdit|Update|Search|List|Fetch|Explore|Shell|Run|mcp__[A-Za-z0-9_.-]+)\s*\(|Background command\b|Ran\b|Read\b)/;

// Tool result lines (e.g. "  ⎿  0095af2 ...").
const TOOL_RESULT_RE = /^\s*⎿/;

// Collapsed tool summary lines (e.g. "  Ran 1 shell command", "  Read 1 file, ran 1 shell command", "  Wrote 1 memory").
const TOOL_SUMMARY_RE =
  /^\s*(?:Ran|Read|Edited|Wrote|Searched|Listed|Updated|Created|Deleted|Checked|Fetched|Viewed|Explored)\s+\d+\s+(?:file|files|shell command|shell commands|command|commands|memory|memories|match|matches|pattern|patterns|tool|tools|line|lines|directory|directories|change|changes)\b/i;

// Leading assistant prose bullet marker in Claude Code / Codex.
const ASSISTANT_BULLET_RE = /^(\s*)[⏺●]\s+/;

// CJK / full-width characters.
const CJK_CHAR_RE = /[\u3000-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/;

export const DEFAULT_MAX_REPLY_TOKENS = 1000;

export function stripAnsi(raw: string): string {
  return raw.replace(ANSI_RE, "").replace(/\r\n?/g, "\n");
}

function isChromeLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  if (BOX_BORDER_RE.test(trimmed)) return true;
  return CHROME_LINE_RES.some((re) => re.test(trimmed));
}

/**
 * Strips ANSI escapes and removes trailing interactive prompt chrome (empty `❯`,
 * separator bars, status line, turn timing footer) so snapshots compare cleanly.
 */
export function normalizeScreenLines(raw: string): string[] {
  const lines = stripAnsi(raw)
    .split("\n")
    .map((line) => line.replace(/\s+$/g, ""));

  // Trim trailing empty lines and bottom interactive chrome.
  let end = lines.length;
  while (end > 0) {
    const line = lines[end - 1]!;
    const trimmed = line.trim();
    if (!trimmed || EMPTY_PROMPT_RE.test(trimmed) || isChromeLine(trimmed)) {
      end -= 1;
      continue;
    }
    break;
  }

  // Trim leading empty lines.
  let start = 0;
  while (start < end && !lines[start]!.trim()) {
    start += 1;
  }

  return lines.slice(start, end);
}

/**
 * Computes lines appended after `prevLines` in `nextLines` using suffix overlap matching.
 * Returns null if `prevLines` is empty or no reliable overlap exists (e.g. screen cleared or scrolled far past).
 */
export function extractIncrementalLines(prevLines: readonly string[], nextLines: readonly string[]): string[] | null {
  if (prevLines.length === 0 || nextLines.length === 0) return null;

  // Ignore blank/border lines when computing the anchor suffix, then map back to indices.
  const prevCompact = prevLines.filter((l) => l.trim().length > 0 && !BOX_BORDER_RE.test(l.trim()));
  if (prevCompact.length === 0) return null;

  // Match the longest anchor window from the tail of prevLines (up to 12 non-empty lines).
  const maxAnchor = Math.min(12, prevCompact.length);
  const nextIndices: number[] = [];
  const nextCompact: string[] = [];
  for (let i = 0; i < nextLines.length; i++) {
    const trimmed = nextLines[i]!.trim();
    if (trimmed.length > 0 && !BOX_BORDER_RE.test(trimmed)) {
      nextIndices.push(i);
      nextCompact.push(nextLines[i]!);
    }
  }
  if (nextCompact.length === 0) return null;

  for (let anchorLen = maxAnchor; anchorLen >= 1; anchorLen--) {
    // Require at least 2 anchor lines when prev has >=2 lines unless the single line is fairly unique (>=12 chars).
    if (anchorLen === 1 && prevCompact.length >= 2 && prevCompact[prevCompact.length - 1]!.trim().length < 12) {
      break;
    }
    const anchorStart = prevCompact.length - anchorLen;
    // Search from the end of nextCompact backwards to find the most recent occurrence.
    for (let pos = nextCompact.length - anchorLen; pos >= 0; pos--) {
      let matched = true;
      for (let k = 0; k < anchorLen; k++) {
        if (nextCompact[pos + k] !== prevCompact[anchorStart + k]) {
          matched = false;
          break;
        }
      }
      if (matched) {
        const lastMatchedNextIdx = nextIndices[pos + anchorLen - 1]!;
        return nextLines.slice(lastMatchedNextIdx + 1);
      }
    }
  }

  return null;
}

/**
 * Keeps only lines belonging to the last turn: prefers lines after the last user prompt (`❯ ...`),
 * falling back to lines after the last non-trailing turn footer (`✻ ... for Ns`).
 */
export function sliceLastTurnLines(lines: readonly string[]): string[] {
  let lastPromptIdx = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (USER_PROMPT_RE.test(lines[i]!.trim())) {
      lastPromptIdx = i;
      break;
    }
  }
  if (lastPromptIdx !== -1 && lastPromptIdx + 1 < lines.length) {
    return lines.slice(lastPromptIdx + 1);
  }

  // Fallback: if multiple turns are visible without a prompt marker, slice after the last turn footer.
  let lastFooterIdx = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (TURN_FOOTER_RE.test(lines[i]!.trim())) {
      lastFooterIdx = i;
      break;
    }
  }
  if (lastFooterIdx !== -1 && lastFooterIdx + 1 < lines.length) {
    return lines.slice(lastFooterIdx + 1);
  }

  return [...lines];
}

/**
 * Filters out box borders, TUI chrome, tool invocations, tool outputs, and collapsed tool summaries,
 * keeping the agent's readable reply prose.
 */
export function stripToolAndChromeNoise(lines: readonly string[]): string {
  const kept: string[] = [];
  let inToolBlock = false;
  let inFence = false;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();

    if (trimmed.startsWith("```")) {
      if (inToolBlock) {
        // Code fence inside a tool block output — ignore until tool block ends.
        continue;
      }
      inFence = !inFence;
      if (inFence) kept.push("[code block]");
      continue;
    }

    if (inFence) {
      // Skip raw code body to stay within speech-friendly token budget.
      continue;
    }

    if (!trimmed) {
      inToolBlock = false;
      if (kept.length > 0 && kept[kept.length - 1] !== "") {
        kept.push("");
      }
      continue;
    }

    if (BOX_BORDER_RE.test(trimmed) || isChromeLine(trimmed) || EMPTY_PROMPT_RE.test(trimmed)) {
      inToolBlock = false;
      continue;
    }

    if (TOOL_CALL_HEADER_RE.test(rawLine) || TOOL_RESULT_RE.test(rawLine)) {
      inToolBlock = true;
      continue;
    }

    if (TOOL_SUMMARY_RE.test(rawLine)) {
      inToolBlock = false;
      continue;
    }

    if (inToolBlock) {
      // Indented continuation of a multi-line tool call or tool result block.
      if (/^\s{2,}/.test(rawLine)) {
        continue;
      }
      inToolBlock = false;
    }

    // Strip leading assistant prose bullet ("⏺ " / "● ").
    const cleanedLine = rawLine.replace(ASSISTANT_BULLET_RE, "$1").trim();
    if (cleanedLine) {
      kept.push(cleanedLine);
    }
  }

  while (kept.length > 0 && kept[kept.length - 1] === "") kept.pop();
  while (kept.length > 0 && kept[0] === "") kept.shift();
  return kept.join("\n").trim();
}

/**
 * Lightweight token estimator for mixed CJK/English text (conservative for Claude tokenization).
 */
export function estimateTokens(text: string): number {
  let score = 0;
  for (let i = 0; i < text.length; i++) {
    score += CJK_CHAR_RE.test(text[i]!) ? 0.7 : 0.25;
  }
  return Math.ceil(score);
}

function takePrefixByTokens(text: string, maxTokens: number): string {
  let score = 0;
  let end = 0;
  for (let i = 0; i < text.length; i++) {
    score += CJK_CHAR_RE.test(text[i]!) ? 0.7 : 0.25;
    if (score > maxTokens) break;
    end = i + 1;
  }
  return text.slice(0, end).replace(/[\uD800-\uDBFF]$/, "").trimEnd();
}

function takeSuffixByTokens(text: string, maxTokens: number): string {
  let score = 0;
  let start = text.length;
  for (let i = text.length - 1; i >= 0; i--) {
    score += CJK_CHAR_RE.test(text[i]!) ? 0.7 : 0.25;
    if (score > maxTokens) break;
    start = i;
  }
  return text.slice(start).replace(/^[\uDC00-\uDFFF]/, "").trimStart();
}

/**
 * Truncates text to fit within `maxTokens` while preserving both the opening conclusion
 * and the closing decision/question.
 */
export function truncateToTokenBudget(text: string, maxTokens = DEFAULT_MAX_REPLY_TOKENS): string {
  const trimmed = text.trim();
  if (!trimmed || estimateTokens(trimmed) <= maxTokens) return trimmed;
  if (maxTokens <= 10) return takePrefixByTokens(trimmed, maxTokens);

  const marker = "\n[…]\n";
  const markerTokens = estimateTokens(marker);
  const budget = Math.max(10, maxTokens - markerTokens);
  const headBudget = Math.floor(budget * 0.45);
  const tailBudget = budget - headBudget;

  const head = takePrefixByTokens(trimmed, headBudget);
  const tail = takeSuffixByTokens(trimmed, tailBudget);
  return `${head}${marker}${tail}`.trim();
}

export interface ExtractReplyOptions {
  previousLines?: readonly string[] | null;
  maxTokens?: number;
}

export interface ExtractedReply {
  text: string;
  normalizedLines: string[];
  usedIncrementalDiff: boolean;
  estimatedTokens: number;
}

/**
 * Extracts only the newly added agent reply body from raw terminal output,
 * preferring incremental diff against `previousLines` and falling back to
 * structural last-turn slicing, then stripping tool/chrome noise and capping at ~1,000 tokens.
 */
export function extractAgentReply(raw: string, options: ExtractReplyOptions = {}): ExtractedReply {
  const maxTokens = options.maxTokens ?? DEFAULT_MAX_REPLY_TOKENS;
  const normalizedLines = normalizeScreenLines(raw);

  let targetLines: string[];
  let usedIncrementalDiff = false;

  if (options.previousLines && options.previousLines.length > 0) {
    const diffLines = extractIncrementalLines(options.previousLines, normalizedLines);
    if (diffLines !== null && diffLines.length > 0) {
      // Even within the incremental diff, if the diff includes the user's new prompt line,
      // slice after it so we don't repeat the user's own prompt as the agent's reply.
      targetLines = sliceLastTurnLines(diffLines);
      usedIncrementalDiff = true;
    } else {
      targetLines = sliceLastTurnLines(normalizedLines);
    }
  } else {
    targetLines = sliceLastTurnLines(normalizedLines);
  }

  const cleaned = stripToolAndChromeNoise(targetLines);
  const capped = truncateToTokenBudget(cleaned, maxTokens);

  return {
    text: capped,
    normalizedLines,
    usedIncrementalDiff,
    estimatedTokens: estimateTokens(capped),
  };
}

/**
 * Tracks the last normalized screen snapshot per terminal so consecutive turns
 * can extract only newly appended lines.
 */
export class TerminalSnapshotStore {
  private readonly snapshots = new Map<string, string[]>();

  get(paneId: string): string[] | undefined {
    return this.snapshots.get(paneId);
  }

  recordRaw(paneId: string, raw: string): string[] {
    const lines = normalizeScreenLines(raw);
    this.snapshots.set(paneId, lines);
    return lines;
  }

  extractAndUpdate(paneId: string, raw: string, maxTokens = DEFAULT_MAX_REPLY_TOKENS): ExtractedReply {
    const previousLines = this.snapshots.get(paneId);
    const result = extractAgentReply(raw, { previousLines, maxTokens });
    if (result.normalizedLines.length > 0) {
      this.snapshots.set(paneId, result.normalizedLines);
    }
    return result;
  }

  delete(paneId: string): void {
    this.snapshots.delete(paneId);
  }

  prune(activePaneIds: Iterable<string>): void {
    const keep = new Set(activePaneIds);
    for (const id of this.snapshots.keys()) {
      if (!keep.has(id)) this.snapshots.delete(id);
    }
  }
}
