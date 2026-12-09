import Anthropic from "@anthropic-ai/sdk";
import type { WhistleConfig } from "./config.ts";
import { agentLabel, type BackgroundPendingInfo, type HerdrAgent } from "./herdr.ts";
import type { BriefStatus } from "./history.ts";

export interface ClaudeStreamRequest {
  model: string;
  max_tokens: number;
  system: string;
  messages: Array<{ role: "user"; content: string }>;
  thinking: { type: "between_tools" };
  output_config: { effort: "low" };
}

export type TextStreamFactory = (
  request: ClaudeStreamRequest,
  signal?: AbortSignal,
) => AsyncIterable<string>;

export interface ShortBriefResult {
  status: BriefStatus;
  shortText: string;
  model: string;
  shortMs: number;
}

export interface BriefStreamHandle {
  paneId: string;
  label: string;
  timestamp: number;
  short: Promise<ShortBriefResult>;
  detail: Promise<{ detailText: string; detailMs: number }>;
}

const STATUS_LABEL_ZH: Record<BriefStatus, string> = {
  done: "做完了",
  blocked: "卡住了",
  decision: "需要你决定",
};

export function statusToChineseLabel(status: BriefStatus): string {
  return STATUS_LABEL_ZH[status];
}

export function normalizeBriefStatus(raw: string | undefined | null, fallback: BriefStatus): BriefStatus {
  const v = raw?.trim().toLowerCase() ?? "";
  if (v === "decision" || v === "needs_decision" || v === "需要你决定" || v === "决定") {
    return "decision";
  }
  if (v === "blocked" || v === "error" || v === "stuck" || v === "卡住了") {
    return "blocked";
  }
  if (v === "done" || v === "completed" || v === "做完了") {
    return "done";
  }
  return fallback;
}

export function inferStatusFromShortText(shortText: string, fallback: BriefStatus): BriefStatus {
  if (shortText.includes("需要你决定")) return "decision";
  if (shortText.includes("卡住了")) return "blocked";
  if (shortText.includes("做完了")) return "done";
  return fallback;
}

export function formatFallbackShort(
  label: string,
  reason: "done" | "blocked",
  backgroundPending?: BackgroundPendingInfo | null,
): string {
  if (reason === "blocked") {
    return `${label}：卡住了，等待你的确认或输入`;
  }
  if (backgroundPending) {
    const count = backgroundPending.tasks.filter((t) => t.trim().length > 0).length;
    if (count > 0) {
      return `${label}：做完了，后台还有${count}个任务在跑`;
    }
    return `${label}：做完了，后台仍有任务在跑`;
  }
  return `${label}：做完了，这一轮已结束`;
}

export function formatFallbackDetail(
  label: string,
  reason: "done" | "blocked",
  backgroundPending?: BackgroundPendingInfo | null,
): string {
  if (reason === "blocked") {
    return `${label}现在卡住了，正在等你确认或者输入，细节请看屏幕。`;
  }
  if (backgroundPending) {
    const tasks = backgroundPending.tasks.map((t) => t.trim()).filter((t) => t.length > 0);
    if (tasks.length > 0) {
      return `${label}这一轮已经答完了，不过后台还有${tasks.length}个任务在跑，细节请看屏幕。`;
    }
    return `${label}这一轮已经答完了，后台还有任务在运行，细节请看屏幕。`;
  }
  return `${label}刚完成了一轮回复，细节请看屏幕。`;
}

export const BRIEF_SYSTEM_PROMPT = [
  "你是语音播报员。下面是编程 agent 刚交出的回复，用户正坐在电脑前，不看屏幕，只听你说。",
  "你需要一次性按严格格式输出两份内容：第一份是极短的一句话提醒，第二份是完整的中文口语详细播报稿。",
  "",
  "严格输出格式（不要加代码块、不要加任何多余前后缀）：",
  "STATUS: <done|blocked|decision>",
  "SHORT: <终端标签>：<做完了|卡住了|需要你决定>，<一句结论>",
  "---DETAIL---",
  "<详细口语播报稿>",
  "",
  "状态判定规则：",
  "- decision（需要你决定）：agent 提出了问题、方案选择、审批确认，或明确等待用户拍板。",
  "- blocked（卡住了）：遇到报错、权限/环境阻塞、测试或构建失败导致无法继续。",
  "- done（做完了）：本轮任务正常完成，无需阻塞决策。",
  "",
  "SHORT 规则：",
  "- 必须是一句话，总长度严格不超过 40 个汉字/字符。",
  "- 严格遵循「<终端标签>：<状态>，<一句结论>」，其中 <状态> 只能是「做完了」「卡住了」「需要你决定」之一。",
  "- 结论要直接说出核心结果或核心问题，不要念代码、路径、命令、哈希、URL。",
  "",
  "DETAIL 规则：",
  "把它改写成一段中文口语播报稿。长度跟着内容复杂度走，简单的一两句，复杂的讲清楚。",
  "先说结论；前因后果要讲到听的人能做判断为止；原文里的条件、例外、疑问都要保留，原文是问题就说成问题，不要替用户回答；",
  "原文没有的事不要说；不确定就说「细节请看屏幕」；不念代码、路径、命令、长哈希、URL；不用列表和 markdown；",
  "不要换算日期（原文写 12/07 就说 12 月 7 日）；不要替用户提出原文没有的新问题。",
].join("\n");

export function buildBriefUserPrompt(
  agent: Pick<HerdrAgent, "pane_id" | "agent" | "display_agent" | "cwd" | "labels" | "background_pending">,
  reason: "done" | "blocked",
  replyText: string,
): string {
  const label = agentLabel(agent);
  const bg = agent.background_pending;
  const bgTasks = bg?.tasks.map((t) => t.trim()).filter((t) => t.length > 0) ?? [];
  const bgLine = bg
    ? bgTasks.length > 0
      ? `后台仍在运行：${bgTasks.join("、")}（${bg.msg}）`
      : `后台仍在运行：${bg.msg}`
    : null;

  return [
    `终端标签：${label}`,
    `运行时触发状态：${reason}`,
    bgLine,
    "",
    "agent 这一轮新增回复原文：",
    replyText,
  ]
    .filter((line): line is string => line !== null)
    .join("\n");
}

function cleanSpokenText(raw: string): string {
  return raw
    .replace(/^```[\w-]*\n?/g, "")
    .replace(/\n?```$/g, "")
    .replace(/\r\n?/g, "\n")
    .trim();
}

function cleanShortLine(raw: string, label: string, status: BriefStatus): string {
  const stripped = raw
    .replace(/^["'「『]+|["'」』]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!stripped) {
    return `${label}：${statusToChineseLabel(status)}，请看屏幕`;
  }
  return stripped;
}

const DETAIL_DELIMITER_RE = /^-{3,}\s*DETAIL\s*-{3,}\s*$/im;

export interface ParsedBriefSections {
  status: BriefStatus;
  shortText: string;
  detailText: string;
  hasShort: boolean;
}

export function parseBriefOutput(
  raw: string,
  label: string,
  fallbackStatus: BriefStatus,
): ParsedBriefSections {
  const cleaned = cleanSpokenText(raw);
  const delimMatch = DETAIL_DELIMITER_RE.exec(cleaned);
  const headerPart = delimMatch ? cleaned.slice(0, delimMatch.index) : cleaned;
  const detailPart = delimMatch ? cleaned.slice(delimMatch.index + delimMatch[0].length).trim() : "";

  let rawStatus: string | undefined;
  let rawShort: string | undefined;
  const extraLines: string[] = [];

  for (const line of headerPart.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const statusMatch = /^STATUS\s*[:：]\s*(.+)$/i.exec(trimmed);
    if (statusMatch) {
      rawStatus = statusMatch[1]!.trim();
      continue;
    }
    const shortMatch = /^SHORT\s*[:：]\s*(.+)$/i.exec(trimmed);
    if (shortMatch) {
      rawShort = shortMatch[1]!.trim();
      continue;
    }
    extraLines.push(trimmed);
  }

  let status = normalizeBriefStatus(rawStatus, fallbackStatus);
  if (rawShort) {
    status = rawStatus ? status : inferStatusFromShortText(rawShort, status);
  }

  const shortText = rawShort
    ? cleanShortLine(rawShort, label, status)
    : extraLines.length > 0
      ? cleanShortLine(extraLines[0]!, label, status)
      : formatFallbackShort(label, fallbackStatus === "done" ? "done" : "blocked");

  const detailText = detailPart || (extraLines.length > 1 ? extraLines.join("\n") : shortText);

  return {
    status,
    shortText,
    detailText: cleanSpokenText(detailText),
    hasShort: Boolean(rawShort),
  };
}

/**
 * Checks whether the buffered stream text already contains a complete `SHORT: ...` line
 * (terminated by newline) so we can emit the short alert immediately without waiting for `DETAIL`.
 */
function tryExtractStreamingShort(
  buffer: string,
  label: string,
  fallbackStatus: BriefStatus,
): { status: BriefStatus; shortText: string } | null {
  const shortLineMatch = /^SHORT\s*[:：]\s*([^\r\n]+)\r?\n/im.exec(buffer);
  if (!shortLineMatch) return null;

  const statusLineMatch = /^STATUS\s*[:：]\s*([^\r\n]+)/im.exec(buffer);
  let status = normalizeBriefStatus(statusLineMatch?.[1], fallbackStatus);
  const rawShort = shortLineMatch[1]!.trim();
  if (!statusLineMatch) {
    status = inferStatusFromShortText(rawShort, status);
  }
  return {
    status,
    shortText: cleanShortLine(rawShort, label, status),
  };
}

export function createAnthropicTextStream(apiKey: string): TextStreamFactory {
  const client = new Anthropic({ apiKey });
  return async function* (request: ClaudeStreamRequest, signal?: AbortSignal): AsyncIterable<string> {
    const stream = client.messages.stream(
      {
        model: request.model,
        max_tokens: request.max_tokens,
        system: request.system,
        messages: request.messages,
        thinking: request.thinking,
        output_config: request.output_config,
      },
      signal ? { signal } : undefined,
    );
    for await (const event of stream) {
      if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
        yield event.delta.text;
      }
    }
  };
}

export interface BriefGeneratorOptions {
  streamText?: TextStreamFactory | null;
  now?: () => number;
}

/**
 * Streams a single Claude Sonnet 5.5 request that yields:
 *   1. `short` as soon as the `SHORT:` line completes (~0.7–1.2s),
 *   2. `detail` once the full spoken script finishes streaming.
 */
export function startStreamingBrief(
  config: Pick<WhistleConfig, "summaryModel" | "anthropicApiKey">,
  agent: HerdrAgent,
  reason: "done" | "blocked",
  replyText: string,
  options: BriefGeneratorOptions = {},
): BriefStreamHandle {
  const now = options.now ?? Date.now;
  const startedAt = now();
  const label = agentLabel(agent);
  const fallbackStatus: BriefStatus = reason === "blocked" ? "blocked" : "done";
  const fallbackShort = formatFallbackShort(label, reason, agent.background_pending);
  const fallbackDetail = formatFallbackDetail(label, reason, agent.background_pending);

  const trimmedReply = replyText.trim();
  const streamText =
    options.streamText !== undefined
      ? options.streamText
      : config.anthropicApiKey
        ? createAnthropicTextStream(config.anthropicApiKey)
        : null;

  if (!trimmedReply || !streamText) {
    const model = !trimmedReply ? "none" : "fallback (no API key)";
    return {
      paneId: agent.pane_id,
      label,
      timestamp: startedAt,
      short: Promise.resolve({
        status: fallbackStatus,
        shortText: fallbackShort,
        model,
        shortMs: 0,
      }),
      detail: Promise.resolve({
        detailText: fallbackDetail,
        detailMs: 0,
      }),
    };
  }

  let resolveShort!: (val: ShortBriefResult) => void;
  let resolveDetail!: (val: { detailText: string; detailMs: number }) => void;
  let shortResolved = false;

  const short = new Promise<ShortBriefResult>((resolve) => {
    resolveShort = (val) => {
      if (shortResolved) return;
      shortResolved = true;
      resolve(val);
    };
  });

  const detail = new Promise<{ detailText: string; detailMs: number }>((resolve) => {
    resolveDetail = resolve;
  });

  const request: ClaudeStreamRequest = {
    model: config.summaryModel,
    max_tokens: 1024,
    system: BRIEF_SYSTEM_PROMPT,
    messages: [{ role: "user", content: buildBriefUserPrompt(agent, reason, trimmedReply) }],
    thinking: { type: "between_tools" },
    output_config: { effort: "low" },
  };

  void (async () => {
    let buffer = "";
    try {
      for await (const chunk of streamText(request)) {
        buffer += chunk;
        if (!shortResolved) {
          const ready = tryExtractStreamingShort(buffer, label, fallbackStatus);
          if (ready) {
            resolveShort({
              status: ready.status,
              shortText: ready.shortText,
              model: config.summaryModel,
              shortMs: Math.max(0, now() - startedAt),
            });
          }
        }
      }

      const parsed = parseBriefOutput(buffer, label, fallbackStatus);
      const finishedMs = Math.max(0, now() - startedAt);
      if (!shortResolved) {
        resolveShort({
          status: parsed.status,
          shortText: parsed.shortText,
          model: config.summaryModel,
          shortMs: finishedMs,
        });
      }
      resolveDetail({
        detailText: parsed.detailText || fallbackDetail,
        detailMs: finishedMs,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[whistle:claude] brief stream (${config.summaryModel}) failed: ${msg}`);
      const failedMs = Math.max(0, now() - startedAt);
      if (!shortResolved) {
        resolveShort({
          status: fallbackStatus,
          shortText: fallbackShort,
          model: `${config.summaryModel} (fallback)`,
          shortMs: failedMs,
        });
      }
      resolveDetail({
        detailText: fallbackDetail,
        detailMs: failedMs,
      });
    }
  })();

  return {
    paneId: agent.pane_id,
    label,
    timestamp: startedAt,
    short,
    detail,
  };
}
