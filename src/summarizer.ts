import Anthropic from "@anthropic-ai/sdk";
import type { WhistleConfig } from "./config.ts";
import {
  agentLabel,
  spokenAgentName,
  type BackgroundPendingInfo,
  type HerdrAgent,
} from "./herdr.ts";
import type { BriefStatus, BriefTier } from "./history.ts";

export interface ClaudeStreamRequest {
  model: string;
  max_tokens: number;
  system: string;
  messages: Array<{ role: "user"; content: string }>;
  thinking: { type: "between_tools" };
  output_config: { effort: "low" };
}

export interface ClaudeUsage {
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  [key: string]: unknown;
}

export type TextStreamChunk =
  | string
  | { type: "text"; text: string }
  | { type: "usage"; usage: ClaudeUsage };

export type TextStreamFactory = (
  request: ClaudeStreamRequest,
  signal?: AbortSignal,
) => AsyncIterable<TextStreamChunk>;

export interface ShortBriefResult {
  status: BriefStatus;
  tier: BriefTier;
  shortText: string;
  model: string;
  shortMs: number;
}

export interface DetailBriefResult {
  detailText: string;
  detailMs: number;
  usage: ClaudeUsage | null;
}

export interface BriefStreamHandle {
  paneId: string;
  label: string;
  spokenName: string;
  timestamp: number;
  short: Promise<ShortBriefResult>;
  detail: Promise<DetailBriefResult>;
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

export function normalizeBriefTier(
  raw: string | undefined | null,
  status: BriefStatus,
  briefText: string,
): BriefTier {
  const v = raw?.trim().toLowerCase() ?? "";
  if (v === "short") return "short";
  if (v === "medium" || v === "mid" || v === "normal") return "medium";
  if (status === "decision" || status === "blocked") return "medium";
  return briefText.length > 45 ? "medium" : "short";
}

export function inferStatusFromShortText(shortText: string, fallback: BriefStatus): BriefStatus {
  if (shortText.includes("需要你决定") || shortText.includes("等你拍板") || shortText.includes("等你决定")) {
    return "decision";
  }
  if (shortText.includes("卡住了")) return "blocked";
  if (shortText.includes("做完了")) return "done";
  return fallback;
}

export function formatFallbackShort(
  spokenName: string,
  reason: "done" | "blocked",
  backgroundPending?: BackgroundPendingInfo | null,
): string {
  if (reason === "blocked") {
    return `${spokenName}卡住了，正在等你确认或输入，细节请看屏幕。`;
  }
  if (backgroundPending) {
    const count = backgroundPending.tasks.filter((t) => t.trim().length > 0).length;
    if (count > 0) {
      return `${spokenName}这一轮做完了，后台还有${count}个任务在跑。`;
    }
    return `${spokenName}这一轮做完了，后台仍有任务在跑。`;
  }
  return `${spokenName}这一轮做完了。`;
}

export function formatFallbackDetail(
  spokenName: string,
  reason: "done" | "blocked",
  backgroundPending?: BackgroundPendingInfo | null,
): string {
  if (reason === "blocked") {
    return `${spokenName}现在卡住了，正在等你确认或者输入，细节请看屏幕。`;
  }
  if (backgroundPending) {
    const tasks = backgroundPending.tasks.map((t) => t.trim()).filter((t) => t.length > 0);
    if (tasks.length > 0) {
      return `${spokenName}这一轮已经答完了，不过后台还有${tasks.length}个任务在跑，细节请看屏幕。`;
    }
    return `${spokenName}这一轮已经答完了，后台还有任务在运行，细节请看屏幕。`;
  }
  return `${spokenName}刚完成了一轮回复，细节请看屏幕。`;
}

export const BRIEF_SYSTEM_PROMPT = [
  "你是语音播报员。下面是编程 agent 刚交出的回复，用户正坐在电脑前，不看屏幕，只听你说。",
  "你需要一次性按严格格式输出两份内容：第一份是立即播报的自适应口语稿（BRIEF），第二份是用户按需点播的完整中文口语详细播报稿（DETAIL）。",
  "",
  "严格输出格式（不要加代码块、不要加任何多余前后缀）：",
  "STATUS: <done|blocked|decision>",
  "TIER: <short|medium>",
  "---BRIEF---",
  "<自适应口语播报稿>",
  "---DETAIL---",
  "<完整中文口语详细播报稿>",
  "",
  "称呼规则：",
  "- 使用下面给出的「播报称呼」，只在开头自然带一次简短称呼，后文不要反复念称呼。",
  "- 不要念终端编号、不要把连字符或代码路径原样念出来。",
  "",
  "状态判定规则：",
  "- decision（需要你决定）：agent 提出了问题、方案选择、审批确认，或明确等待用户拍板。",
  "- blocked（卡住了）：遇到报错、权限/环境阻塞、测试或构建失败导致无法继续。",
  "- done（做完了）：本轮任务正常完成，无需阻塞决策。",
  "",
  "BRIEF 自适应分级规则：",
  "- 当且仅当任务单纯做完了、没有重要发现或复杂结论、也没有需要用户决定的事：设 TIER: short，写 1 句话（≤40 字），开头带一次称呼交代结果即可。",
  "- 只要有重要发现、回答了多个问题、修了 bug、给出结论或建议、需要用户决定、或者卡住了：设 TIER: medium，写中等长度中文口语稿，约 15～30 秒（约 80～150 字）。结构：先用一句带称呼的话交代做了什么或发现了什么，再说核心结论，最后把需要用户决定的问题和选项说清楚——原文有几个问题就都说，不要只挑最后一个。",
  "- 保留原文里的条件、例外和疑问，原文是问题就说成问题，不要替用户回答；原文没有的事不要编造；不念代码、文件路径、命令、长哈希、URL；不用列表和 markdown；不要换算日期（原文写 12/07 就说 12 月 7 日）；不要替用户提出原文没有的新问题。",
  "",
  "DETAIL 详细版规则：",
  "把它改写成一段中文口语播报稿。长度跟着内容复杂度走，先说结论；前因后果要讲到听的人能做判断为止；",
  "原文里的条件、例外、疑问都要保留，原文是问题就说成问题，不要替用户回答；原文没有的事不要说；",
  "不确定就说「细节请看屏幕」；不念代码、路径、命令、长哈希、URL；不用列表和 markdown；",
  "不要换算日期（原文写 12/07 就说 12 月 7 日）；不要替用户提出原文没有的新问题。",
].join("\n");

export function buildBriefUserPrompt(
  agent: Pick<HerdrAgent, "pane_id" | "agent" | "display_agent" | "cwd" | "labels" | "background_pending">,
  reason: "done" | "blocked",
  replyText: string,
): string {
  const spokenName = spokenAgentName(agent);
  const bg = agent.background_pending;
  const bgTasks = bg?.tasks.map((t) => t.trim()).filter((t) => t.length > 0) ?? [];
  const bgLine = bg
    ? bgTasks.length > 0
      ? `后台仍在运行：${bgTasks.join("、")}（${bg.msg}）`
      : `后台仍在运行：${bg.msg}`
    : null;

  return [
    `播报称呼：${spokenName}`,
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

function cleanBriefBody(raw: string, spokenName: string, status: BriefStatus): string {
  const stripped = cleanSpokenText(raw)
    .replace(/^["'「『]+|["'」』]+$/g, "")
    .replace(/\n+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!stripped) {
    return `${spokenName}${statusToChineseLabel(status)}，细节请看屏幕。`;
  }
  return stripped;
}

const BRIEF_DELIMITER_RE = /^-{3,}\s*BRIEF\s*-{3,}\s*$/im;
const DETAIL_DELIMITER_RE = /^-{3,}\s*DETAIL\s*-{3,}\s*$/im;

export interface ParsedBriefSections {
  status: BriefStatus;
  tier: BriefTier;
  shortText: string;
  detailText: string;
  hasBrief: boolean;
}

export function parseBriefOutput(
  raw: string,
  spokenName: string,
  fallbackStatus: BriefStatus,
): ParsedBriefSections {
  const cleaned = cleanSpokenText(raw);
  const detailMatch = DETAIL_DELIMITER_RE.exec(cleaned);
  const beforeDetail = detailMatch ? cleaned.slice(0, detailMatch.index) : cleaned;
  const detailPart = detailMatch ? cleaned.slice(detailMatch.index + detailMatch[0].length).trim() : "";

  const briefMatch = BRIEF_DELIMITER_RE.exec(beforeDetail);
  const headerPart = briefMatch ? beforeDetail.slice(0, briefMatch.index) : beforeDetail;
  const briefSectionBody = briefMatch ? beforeDetail.slice(briefMatch.index + briefMatch[0].length).trim() : "";

  let rawStatus: string | undefined;
  let rawTier: string | undefined;
  let rawLegacyShort: string | undefined;
  const extraLines: string[] = [];

  for (const line of headerPart.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const statusMatch = /^STATUS\s*[:：]\s*(.+)$/i.exec(trimmed);
    if (statusMatch) {
      rawStatus = statusMatch[1]!.trim();
      continue;
    }
    const tierMatch = /^TIER\s*[:：]\s*(.+)$/i.exec(trimmed);
    if (tierMatch) {
      rawTier = tierMatch[1]!.trim();
      continue;
    }
    const shortMatch = /^(?:SHORT|BRIEF)\s*[:：]\s*(.+)$/i.exec(trimmed);
    if (shortMatch) {
      rawLegacyShort = shortMatch[1]!.trim();
      continue;
    }
    extraLines.push(trimmed);
  }

  const rawBriefText = briefSectionBody || rawLegacyShort || extraLines.join(" ").trim();
  let status = normalizeBriefStatus(rawStatus, fallbackStatus);
  if (!rawStatus && rawBriefText) {
    status = inferStatusFromShortText(rawBriefText, status);
  }

  const shortText = rawBriefText
    ? cleanBriefBody(rawBriefText, spokenName, status)
    : formatFallbackShort(spokenName, fallbackStatus === "done" ? "done" : "blocked");

  const tier = normalizeBriefTier(rawTier, status, shortText);
  const detailText = detailPart || (extraLines.length > 1 ? extraLines.join("\n") : shortText);

  return {
    status,
    tier,
    shortText,
    detailText: cleanSpokenText(detailText),
    hasBrief: Boolean(briefSectionBody || rawLegacyShort),
  };
}

/**
 * Checks whether the buffered stream text has finished the `---BRIEF---` section
 * (signaled by the `---DETAIL---` delimiter line) or a legacy single-line `SHORT: ...\n`
 * so we can emit the auto-spoken brief immediately without waiting for `DETAIL` to finish.
 */
function tryExtractStreamingBrief(
  buffer: string,
  spokenName: string,
  fallbackStatus: BriefStatus,
): { status: BriefStatus; tier: BriefTier; shortText: string } | null {
  // Primary format: STATUS / TIER / ---BRIEF--- / <text> / ---DETAIL---\n
  const detailMatch = /^-{3,}\s*DETAIL\s*-{3,}\s*(?:\r?\n|$)/im.exec(buffer);
  if (detailMatch) {
    const beforeDetail = buffer.slice(0, detailMatch.index);
    const parsed = parseBriefOutput(beforeDetail, spokenName, fallbackStatus);
    if (parsed.shortText) {
      return {
        status: parsed.status,
        tier: parsed.tier,
        shortText: parsed.shortText,
      };
    }
  }

  // Legacy single-line format compatibility: SHORT: ...\n (only when no ---BRIEF--- block is used)
  if (!BRIEF_DELIMITER_RE.test(buffer)) {
    const shortLineMatch = /^SHORT\s*[:：]\s*([^\r\n]+)\r?\n/im.exec(buffer);
    if (shortLineMatch) {
      const statusLineMatch = /^STATUS\s*[:：]\s*([^\r\n]+)/im.exec(buffer);
      const tierLineMatch = /^TIER\s*[:：]\s*([^\r\n]+)/im.exec(buffer);
      const rawShort = shortLineMatch[1]!.trim();
      let status = normalizeBriefStatus(statusLineMatch?.[1], fallbackStatus);
      if (!statusLineMatch) {
        status = inferStatusFromShortText(rawShort, status);
      }
      const shortText = cleanBriefBody(rawShort, spokenName, status);
      const tier = normalizeBriefTier(tierLineMatch?.[1], status, shortText);
      return { status, tier, shortText };
    }
  }

  return null;
}

export function createAnthropicTextStream(apiKey: string): TextStreamFactory {
  const client = new Anthropic({ apiKey });
  return async function* (request: ClaudeStreamRequest, signal?: AbortSignal): AsyncIterable<TextStreamChunk> {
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
    const finalMessage = await stream.finalMessage();
    if (finalMessage?.usage) {
      yield {
        type: "usage",
        usage: { ...(finalMessage.usage as unknown as ClaudeUsage) },
      };
    }
  };
}

export interface BriefGeneratorOptions {
  streamText?: TextStreamFactory | null;
  now?: () => number;
}

/**
 * Streams a single Claude Sonnet 5.5 request that yields:
 *   1. `short` (adaptive short or medium brief) as soon as `---DETAIL---` starts streaming,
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
  const spokenName = spokenAgentName(agent);
  const fallbackStatus: BriefStatus = reason === "blocked" ? "blocked" : "done";
  const fallbackTier: BriefTier = reason === "blocked" ? "medium" : "short";
  const fallbackShort = formatFallbackShort(spokenName, reason, agent.background_pending);
  const fallbackDetail = formatFallbackDetail(spokenName, reason, agent.background_pending);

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
      spokenName,
      timestamp: startedAt,
      short: Promise.resolve({
        status: fallbackStatus,
        tier: fallbackTier,
        shortText: fallbackShort,
        model,
        shortMs: 0,
      }),
      detail: Promise.resolve({
        detailText: fallbackDetail,
        detailMs: 0,
        usage: null,
      }),
    };
  }

  let resolveShort!: (val: ShortBriefResult) => void;
  let resolveDetail!: (val: DetailBriefResult) => void;
  let shortResolved = false;

  const short = new Promise<ShortBriefResult>((resolve) => {
    resolveShort = (val) => {
      if (shortResolved) return;
      shortResolved = true;
      resolve(val);
    };
  });

  const detail = new Promise<DetailBriefResult>((resolve) => {
    resolveDetail = resolve;
  });

  const request: ClaudeStreamRequest = {
    model: config.summaryModel,
    max_tokens: 1536,
    system: BRIEF_SYSTEM_PROMPT,
    messages: [{ role: "user", content: buildBriefUserPrompt(agent, reason, trimmedReply) }],
    thinking: { type: "between_tools" },
    output_config: { effort: "low" },
  };

  void (async () => {
    let buffer = "";
    let usage: ClaudeUsage | null = null;
    try {
      for await (const chunk of streamText(request)) {
        if (typeof chunk === "string") {
          buffer += chunk;
        } else if (chunk.type === "text") {
          buffer += chunk.text;
        } else if (chunk.type === "usage") {
          usage = chunk.usage;
          continue;
        }
        if (!shortResolved) {
          const ready = tryExtractStreamingBrief(buffer, spokenName, fallbackStatus);
          if (ready) {
            resolveShort({
              status: ready.status,
              tier: ready.tier,
              shortText: ready.shortText,
              model: config.summaryModel,
              shortMs: Math.max(0, now() - startedAt),
            });
          }
        }
      }

      const parsed = parseBriefOutput(buffer, spokenName, fallbackStatus);
      const finishedMs = Math.max(0, now() - startedAt);
      if (!shortResolved) {
        resolveShort({
          status: parsed.status,
          tier: parsed.tier,
          shortText: parsed.shortText,
          model: config.summaryModel,
          shortMs: finishedMs,
        });
      }
      resolveDetail({
        detailText: parsed.detailText || fallbackDetail,
        detailMs: finishedMs,
        usage,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[whistle:claude] brief stream (${config.summaryModel}) failed: ${msg}`);
      const failedMs = Math.max(0, now() - startedAt);
      if (!shortResolved) {
        resolveShort({
          status: fallbackStatus,
          tier: fallbackTier,
          shortText: fallbackShort,
          model: `${config.summaryModel} (fallback)`,
          shortMs: failedMs,
        });
      }
      resolveDetail({
        detailText: fallbackDetail,
        detailMs: failedMs,
        usage,
      });
    }
  })();

  return {
    paneId: agent.pane_id,
    label,
    spokenName,
    timestamp: startedAt,
    short,
    detail,
  };
}
