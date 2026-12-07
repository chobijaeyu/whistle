import { GoogleGenAI, Type } from "@google/genai";
import type { WhistleConfig } from "./config.ts";
import { agentLabel, type BackgroundPendingInfo, type HerdrAgent } from "./herdr.ts";

export interface AgentBrief {
  paneId: string;
  label: string;
  status: "done" | "blocked" | "error";
  headline: string;
  decision: string | null;
  spoken: string;
  backgroundTasks?: string[];
  model: string;
  timestamp: number;
}

// Residual ANSI / OSC escape sequence stripper (defense-in-depth after strip_ansi: true).
const ANSI_RE = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007]*(?:\u0007|\u001b\\))/g;
const BOX_BORDER_RE = /^[─━═┄┅┈┉┌┐└┘├┤┬┴┼╭╮╯╰│┃\s]+$/;

/**
 * Deterministically strips terminal chrome and giant code blocks before sending
 * text to the summarizer so we don't pay tokens for ASCII boxes or 400-line diffs.
 */
export function cleanTranscript(raw: string, maxChars = 6000): string {
  const noAnsi = raw.replace(ANSI_RE, "").replace(/\r\n?/g, "\n");
  const lines = noAnsi.split("\n");
  const kept: string[] = [];
  let inFence = false;
  let fenceLines = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith("```")) {
      if (!inFence) {
        inFence = true;
        fenceLines = 0;
        kept.push("[code block]");
      } else {
        inFence = false;
      }
      continue;
    }
    if (inFence) {
      fenceLines++;
      if (fenceLines <= 3) kept.push(line);
      continue;
    }
    if (!trimmed || BOX_BORDER_RE.test(trimmed)) continue;
    kept.push(line.trimEnd());
  }

  const joined = kept.join("\n").trim();
  if (joined.length <= maxChars) return joined;
  return joined.slice(-maxChars);
}

const BRIEF_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    status: { type: Type.STRING, enum: ["done", "blocked", "error"] },
    headline: { type: Type.STRING, description: "One crisp sentence describing the outcome." },
    decision: {
      type: Type.STRING,
      nullable: true,
      description: "What needs the user's decision or approval, or null if none.",
    },
    spoken: {
      type: Type.STRING,
      description: "Natural conversational update (1-3 short sentences, <= 90 words) suitable to speak aloud.",
    },
  },
  required: ["status", "headline", "spoken"],
};

export function formatFallbackSpoken(
  label: string,
  reason: "done" | "blocked",
  backgroundPending?: BackgroundPendingInfo | null,
): string {
  if (reason === "blocked") {
    return `${label} 正等待你的确认或输入，请看下屏幕。`;
  }
  if (backgroundPending) {
    const tasks = backgroundPending.tasks.map((t) => t.trim()).filter((t) => t.length > 0);
    if (tasks.length > 0) {
      return `${label} 这一轮已答完，后台还有 ${tasks.length} 个任务在运行：${tasks.join("、")}。`;
    }
    return `${label} 这一轮已答完，后台仍有任务在运行（${backgroundPending.msg}）。`;
  }
  return `${label} 刚完成了一轮任务。`;
}

export function buildSummaryPrompt(
  config: Pick<WhistleConfig, "language">,
  agent: HerdrAgent,
  reason: "done" | "blocked",
  cleaned: string,
): string {
  const label = agentLabel(agent);
  const bg = agent.background_pending;
  const bgTasks = bg?.tasks.map((t) => t.trim()).filter((t) => t.length > 0) ?? [];
  const bgLine = bg
    ? bgTasks.length > 0
      ? `Background tasks still running (${bg.msg}): ${bgTasks.join("; ")}.`
      : `Background tasks still running: ${bg.msg}.`
    : null;

  return [
    `You are a concise briefing assistant for a software engineer managing coding agents.`,
    `Target spoken language: ${config.language}.`,
    `Agent: ${label} (status: ${reason}, cwd: ${agent.cwd ?? "unknown"}).`,
    bgLine,
    `Rules:`,
    `- Refer to the agent as "${label}" when naming it.`,
    `- Summarize ONLY the latest turn's outcome, any errors, and anything requiring the user's decision.`,
    bg
      ? `- Mention briefly that the turn finished while noting the remaining background task(s) by title.`
      : null,
    `- Never read code, diffs, file paths verbatim unless a filename/error is essential to decide.`,
    `- Keep 'spoken' natural, direct, and under 3 short sentences, as if talking to a colleague.`,
    ``,
    `Recent terminal output:`,
    cleaned,
  ]
    .filter((line): line is string => line !== null)
    .join("\n");
}

export async function summarizeAgentOutput(
  ai: GoogleGenAI,
  config: WhistleConfig,
  agent: HerdrAgent,
  reason: "done" | "blocked",
  rawText: string,
): Promise<AgentBrief> {
  const label = agentLabel(agent);
  const cleaned = cleanTranscript(rawText);
  const backgroundTasks =
    agent.background_pending?.tasks.map((t) => t.trim()).filter((t) => t.length > 0) ?? [];
  const bgMeta = backgroundTasks.length > 0 ? { backgroundTasks } : {};
  const fallbackSpoken = formatFallbackSpoken(label, reason, agent.background_pending);

  if (!cleaned) {
    return {
      paneId: agent.pane_id,
      label,
      status: reason,
      headline: fallbackSpoken,
      decision: reason === "blocked" ? "等待确认" : null,
      spoken: fallbackSpoken,
      ...bgMeta,
      model: "none",
      timestamp: Date.now(),
    };
  }

  const prompt = buildSummaryPrompt(config, agent, reason, cleaned);

  try {
    const response = await ai.models.generateContent({
      model: config.summaryModel,
      contents: prompt,
      config: {
        responseMimeType: "application/json",
        responseSchema: BRIEF_SCHEMA,
        thinkingConfig: { thinkingLevel: config.summaryThinking },
      },
    });

    const parsed = JSON.parse(response.text ?? "{}") as {
      status?: "done" | "blocked" | "error";
      headline?: string;
      decision?: string | null;
      spoken?: string;
    };

    const spoken = parsed.spoken?.trim() || parsed.headline?.trim() || fallbackSpoken;
    return {
      paneId: agent.pane_id,
      label,
      status: parsed.status ?? reason,
      headline: parsed.headline?.trim() || spoken,
      decision: parsed.decision?.trim() || null,
      spoken,
      ...bgMeta,
      model: config.summaryModel,
      timestamp: Date.now(),
    };
  } catch (err) {
    console.warn(`[whistle] summarizer (${config.summaryModel}) failed:`, err);
    return {
      paneId: agent.pane_id,
      label,
      status: reason,
      headline: fallbackSpoken,
      decision: reason === "blocked" ? "需要查看详情" : null,
      spoken: fallbackSpoken,
      ...bgMeta,
      model: `${config.summaryModel} (fallback)`,
      timestamp: Date.now(),
    };
  }
}
