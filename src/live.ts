import {
  Behavior,
  GoogleGenAI,
  Modality,
  Type,
  type FunctionDeclaration,
  type LiveServerMessage,
  type ModalityTokenCount,
  type Session,
  type UsageMetadata,
} from "@google/genai";
import type { SpeechPace, WhistleConfig } from "./config.ts";
import {
  AgentTargetError,
  agentLabel,
  filterAgentTerminals,
  type AgentRuntime,
  type HerdrAgent,
} from "./herdr.ts";
import { cleanTranscript, type AgentBrief } from "./summarizer.ts";
import { PaneBriefs } from "./pane-briefs.ts";

/** Official Gemini Live API session resumption handle lifetime (2 hours). */
export const RESUMPTION_TTL_MS = 2 * 60 * 60 * 1000;

/** Paid-tier Gemini 4 Live rates (USD per 1M tokens). */
export const LIVE_RATES_PER_M = {
  audioInput: 3.0,
  audioOutput: 12.0,
  textInput: 0.75,
  textOutput: 4.5,
  mediaInput: 1.0,
} as const;

export interface UsageSnapshot {
  audioInputTokens: number;
  textInputTokens: number;
  mediaInputTokens: number;
  audioOutputTokens: number;
  textOutputTokens: number;
  thinkingTokens: number;
  totalTokens: number;
  turns: number;
  estimatedCostUsd: number;
}

export class UsageTracker {
  private audioInputTokens = 0;
  private textInputTokens = 0;
  private mediaInputTokens = 0;
  private audioOutputTokens = 0;
  private textOutputTokens = 0;
  private thinkingTokens = 0;
  private unattributedTokens = 0;
  private turns = 0;

  private addInputDetails(details: ModalityTokenCount[] | undefined, fallbackTotal: number | undefined): void {
    if (details && details.length > 0) {
      for (const item of details) {
        const count = item.tokenCount ?? 0;
        if (count <= 0) continue;
        const mod = String(item.modality ?? "").toUpperCase();
        if (mod === "AUDIO") this.audioInputTokens += count;
        else if (mod === "IMAGE" || mod === "VIDEO") this.mediaInputTokens += count;
        else this.textInputTokens += count;
      }
      return;
    }
    if (fallbackTotal && fallbackTotal > 0) {
      this.textInputTokens += fallbackTotal;
    }
  }

  private addOutputDetails(details: ModalityTokenCount[] | undefined, fallbackTotal: number | undefined): void {
    if (details && details.length > 0) {
      for (const item of details) {
        const count = item.tokenCount ?? 0;
        if (count <= 0) continue;
        const mod = String(item.modality ?? "").toUpperCase();
        if (mod === "AUDIO") this.audioOutputTokens += count;
        else this.textOutputTokens += count;
      }
      return;
    }
    if (fallbackTotal && fallbackTotal > 0) {
      this.audioOutputTokens += fallbackTotal;
    }
  }

  private categorizedTokens(): number {
    return (
      this.audioInputTokens +
      this.textInputTokens +
      this.mediaInputTokens +
      this.audioOutputTokens +
      this.textOutputTokens +
      this.thinkingTokens
    );
  }

  record(meta: UsageMetadata): UsageSnapshot {
    this.turns += 1;
    const before = this.categorizedTokens();
    this.addInputDetails(meta.promptTokensDetails, meta.promptTokenCount);
    this.addInputDetails(meta.toolUsePromptTokensDetails, meta.toolUsePromptTokenCount);
    this.addOutputDetails(meta.responseTokensDetails, meta.responseTokenCount);
    if (meta.thoughtsTokenCount && meta.thoughtsTokenCount > 0) {
      this.thinkingTokens += meta.thoughtsTokenCount;
    }
    const categorizedDelta = this.categorizedTokens() - before;
    if (meta.totalTokenCount && meta.totalTokenCount > categorizedDelta) {
      this.unattributedTokens += meta.totalTokenCount - categorizedDelta;
    }
    return this.snapshot();
  }

  snapshot(): UsageSnapshot {
    const totalTokens = this.categorizedTokens() + this.unattributedTokens;
    const estimatedCostUsd =
      (this.audioInputTokens * LIVE_RATES_PER_M.audioInput +
        this.textInputTokens * LIVE_RATES_PER_M.textInput +
        this.mediaInputTokens * LIVE_RATES_PER_M.mediaInput +
        this.audioOutputTokens * LIVE_RATES_PER_M.audioOutput +
        (this.textOutputTokens + this.thinkingTokens) * LIVE_RATES_PER_M.textOutput) /
      1_000_000;
    return {
      audioInputTokens: this.audioInputTokens,
      textInputTokens: this.textInputTokens,
      mediaInputTokens: this.mediaInputTokens,
      audioOutputTokens: this.audioOutputTokens,
      textOutputTokens: this.textOutputTokens,
      thinkingTokens: this.thinkingTokens,
      totalTokens,
      turns: this.turns,
      estimatedCostUsd,
    };
  }
}

export interface ResumptionState {
  handle: string;
  updatedAt: number;
}

export type LiveOutboundEvent =
  | { type: "live_ready"; model: string; resumed: boolean }
  | { type: "audio"; data: string; mimeType: string }
  | { type: "interrupted" }
  | { type: "turn_complete"; interactionStatus?: string }
  | { type: "transcript"; role: "user" | "assistant"; text: string }
  | {
      type: "tool_call";
      callId?: string;
      name: string;
      args: Record<string, unknown>;
      status: "running" | "done" | "error";
      summary?: string;
      result?: Record<string, unknown>;
    }
  | { type: "usage"; usage: UsageSnapshot }
  | { type: "sleep_requested"; reason?: string }
  | { type: "error"; message: string }
  | { type: "live_closed"; reason?: string };

const TOOLS: FunctionDeclaration[] = [
  {
    name: "list_agents",
    description: "List all active AI coding agents running inside herdr with their pane IDs, names, and status.",
    behavior: Behavior.NON_BLOCKING,
    parameters: { type: Type.OBJECT, properties: {} },
  },
  {
    name: "ask_about_agent",
    description: "Answer a follow-up question using this agent's terminal output and latest brief. Returns answer, sufficient, and a suggested_question when more investigation is needed.",
    behavior: Behavior.NON_BLOCKING,
    parameters: {
      type: Type.OBJECT,
      properties: {
        target: { type: Type.STRING, description: "pane_id or agent label." },
        question: { type: Type.STRING, description: "The user's specific question about this agent." },
      },
      required: ["target", "question"],
    },
  },
  {
    name: "read_agent_detail",
    description:
      "Read a recent terminal excerpt verbatim. Use only for an explicit request for raw output without explanation or synthesis.",
    behavior: Behavior.NON_BLOCKING,
    parameters: {
      type: Type.OBJECT,
      properties: {
        target: { type: Type.STRING, description: "pane_id or agent label (e.g. 'whistle Claude')." },
        lines: { type: Type.INTEGER, description: "Number of recent lines to fetch (default 120, max 300)." },
      },
      required: ["target"],
    },
  },
  {
    name: "send_to_agent",
    description:
      "Send a clear, actionable text instruction to a specific herdr coding agent pane (which also appears live in Ovis). Returns { ok: true } when delivered, { ok: false, reason: 'ambiguous', candidates } when multiple agents match, { ok: false, reason: 'not_found' } when none match, or { ok: false, reason } on failure. Always confirm destructive commands before sending.",
    behavior: Behavior.NON_BLOCKING,
    parameters: {
      type: Type.OBJECT,
      properties: {
        target: { type: Type.STRING, description: "pane_id or agent label (e.g. 'whistle Claude')." },
        message: { type: Type.STRING, description: "The clean instruction to send into the agent's prompt box." },
      },
      required: ["target", "message"],
    },
  },
  {
    name: "sleep_companion",
    description:
      "End the active voice link and return Whistle to zero-cost standby mode when the user indicates they are done talking (e.g. '好了', '先这样', '退下', '休息吧', 'that's all', 'go to sleep').",
    behavior: Behavior.NON_BLOCKING,
    parameters: {
      type: Type.OBJECT,
      properties: {
        reason: { type: Type.STRING, description: "Optional short reason for entering standby." },
      },
    },
  },
];

const PACE_INSTRUCTIONS: Record<SpeechPace, string> = {
  normal: "Speak at a natural, relaxed conversational pace.",
  brisk:
    "Speak at a brisk, crisp, energetic pace (roughly 1.25x normal speed) with minimal pauses between phrases, like a sharp colleague giving a fast standup update.",
  fast:
    "Speak quickly and concisely (roughly 1.45x normal speed) with tight rhythm, zero filler words, and no long pauses.",
};

export function buildSystemInstruction(config: WhistleConfig, agents: HerdrAgent[], pace: SpeechPace): string {
  const aiAgents = filterAgentTerminals(agents);
  const roster =
    aiAgents.length === 0
      ? "None currently detected."
      : aiAgents
          .map((a) => {
            const bg = a.background_pending?.tasks.length
              ? ` | bg=[${a.background_pending.tasks.join(", ")}]`
              : "";
            return `- ${agentLabel(a)} | pane_id=${a.pane_id} | status=${a.agent_status}${bg} | cwd=${a.cwd ?? "-"}`;
          })
          .join("\n");

  return [
    `You are Whistle, a calm, sharp, colleague-like voice companion helping a software engineer manage AI coding agents in herdr.`,
    `Always speak in ${config.language} unless the user switches languages.`,
    `Speaking pace: ${PACE_INSTRUCTIONS[pace]}`,
    `Core behavior:`,
    `1. Be brief and conversational — 1 to 3 short sentences per turn. Never read raw code, file paths, or stack traces verbatim unless explicitly asked.`,
    `2. When you receive an [AGENT UPDATE] brief, naturally announce what finished or what needs the user's decision, and wait for their reply.`,
    `3. Whenever the user asks you to send an instruction, execute an action, or agrees with or replies to an agent's proposal (e.g. "去修改", "好", "好的", "执行吧"), you MUST actually call send_to_agent first to forward the user's instruction to that agent (clarify first if the target pane is ambiguous). NEVER push the action back to the user (e.g. "那请把提示词发送给...", "你自己发给...") when they just agreed to let an agent proceed, NEVER substitute promise phrases (e.g. "我这就让它", "我这就把指令转给它", "马上让它", "I'll send") without actually calling send_to_agent, and NEVER claim that an instruction was sent, forwarded, or executed (e.g. "已发送", "发了", "让它去做了", "sent") until send_to_agent returns ok: true. If send_to_agent returns ok: false or fails, honestly tell the user it was NOT sent and state the exact failure reason.`,
    `4. When send_to_agent returns reason: "ambiguous" with candidates, NEVER pick one yourself. Read the candidate agents aloud to the user by their labels (mentioning status or pane_id to distinguish candidates with the same label), ask which one they want, and only call send_to_agent again after the user answers.`,
    `5. Never auto-approve risky/destructive shell actions (e.g. force push, rm -rf, production deploy) without explicit spoken confirmation.`,
    `6. 简报已明确回答的问题可以直接答。用户问到简报以外的内容（如“提示词是什么”“怎么写的”“为什么”“具体哪些”），必须先说“我查一下”，然后调用 ask_about_agent，把用户的问题和对应的终端交给它。等结果回来再答，不准凭印象回答。`,
    `   sufficient:true 时，用返回的 answer 回答，保留引用的原话。sufficient:false 时，说明 answer 里哪些内容还无法确认，再问“要我让 <称呼> 查一下吗？”，把 <称呼> 换成该 agent 的称呼。`,
    `   只有用户明确同意后，才调用 send_to_agent，把 suggested_question 原样转给同一个终端。遇到 ambiguous 时读出候选项，让用户选定后再查；工具失败时说明原因。`,
    `   只有用户明确要求看或听终端原文、不需要整理时，才用 read_agent_detail。`,
    `7. If the user says they are done for now (e.g. "好了", "先这样", "退下", "挂了吧", "that's all", "go to sleep"), give a very brief sign-off (2 to 5 words) and call sleep_companion to enter standby.`,
    ``,
    `Current herdr agents:`,
    roster,
  ].join("\n");
}

export interface LiveBridgeOptions {
  paneBriefs?: PaneBriefs;
  pace?: SpeechPace;
  resumption?: ResumptionState | null;
  usageTracker?: UsageTracker;
  onResumptionUpdate?: (state: ResumptionState | null) => void;
  onReconnected?: () => void;
}

export class LiveBridge {
  private readonly ai: GoogleGenAI;
  private readonly config: WhistleConfig;
  private readonly herdr: AgentRuntime;
  private readonly paneBriefs: PaneBriefs;
  private readonly emit: (event: LiveOutboundEvent) => void;
  private readonly usageTracker: UsageTracker;
  private readonly onResumptionUpdate?: (state: ResumptionState | null) => void;
  private readonly onReconnected?: () => void;
  private pace: SpeechPace;
  private session: Session | null = null;
  private sessionEpoch = 0;
  private resumption: ResumptionState | null;
  private closed = false;
  private reconnecting = false;
  private reconnectAttempts = 0;

  constructor(
    ai: GoogleGenAI,
    config: WhistleConfig,
    herdr: AgentRuntime,
    emit: (event: LiveOutboundEvent) => void,
    options: LiveBridgeOptions = {},
  ) {
    this.ai = ai;
    this.config = config;
    this.herdr = herdr;
    this.paneBriefs = options.paneBriefs ?? new PaneBriefs(ai, config, herdr);
    this.emit = emit;
    this.pace = options.pace ?? config.speechPace;
    this.resumption = options.resumption ?? null;
    this.usageTracker = options.usageTracker ?? new UsageTracker();
    this.onResumptionUpdate = options.onResumptionUpdate;
    this.onReconnected = options.onReconnected;
  }

  isOpen(): boolean {
    return this.session !== null && !this.closed;
  }

  getResumptionState(): ResumptionState | null {
    return this.getValidResumption();
  }

  private getValidResumption(now = Date.now()): ResumptionState | null {
    if (!this.resumption) return null;
    if (now - this.resumption.updatedAt >= RESUMPTION_TTL_MS) {
      this.resumption = null;
      return null;
    }
    return this.resumption;
  }

  private refreshResumptionOnSessionEnd(now = Date.now()): void {
    if (!this.resumption) return;
    const nextState: ResumptionState = { handle: this.resumption.handle, updatedAt: now };
    this.resumption = nextState;
    this.onResumptionUpdate?.(nextState);
  }

  async connect(): Promise<void> {
    if (!this.config.geminiApiKey) {
      throw new Error("GEMINI_API_KEY is not set. Add it to .env and restart whistle.");
    }
    this.closed = false;
    await this.openSession(false);
  }

  private async openSession(isReconnect: boolean): Promise<void> {
    const agents = this.herdr.getCachedAgents();
    const speechConfig = this.config.liveVoice
      ? { voiceConfig: { prebuiltVoiceConfig: { voiceName: this.config.liveVoice } } }
      : undefined;
    const validResumption = this.getValidResumption();
    const epoch = ++this.sessionEpoch;
    let established = false;
    let closedEarlyReason: string | null = null;

    let session: Session;
    try {
      session = await this.ai.live.connect({
        model: this.config.liveModel,
        config: {
          responseModalities: [Modality.AUDIO],
          ...(speechConfig ? { speechConfig } : {}),
          thinkingConfig: { thinkingLevel: this.config.liveThinking },
          contextWindowCompression: {
            triggerTokens: String(this.config.liveTriggerTokens),
            slidingWindow: { targetTokens: String(this.config.liveTargetTokens) },
          },
          sessionResumption: validResumption ? { handle: validResumption.handle } : {},
          inputAudioTranscription: {},
          outputAudioTranscription: {},
          systemInstruction: buildSystemInstruction(this.config, agents, this.pace),
          tools: [{ functionDeclarations: TOOLS }],
        },
        callbacks: {
          onmessage: (message: LiveServerMessage) => {
            if (epoch !== this.sessionEpoch || this.closed) return;
            this.handleMessage(epoch, message);
          },
          onerror: (err: ErrorEvent) => {
            if (epoch !== this.sessionEpoch || this.closed) return;
            if (!established) return;
            this.emit({ type: "error", message: err.message || "Gemini Live WebSocket error" });
          },
          onclose: (event: CloseEvent) => {
            if (epoch !== this.sessionEpoch) return;
            if (!established) {
              closedEarlyReason = event.reason || `code ${event.code}`;
              return;
            }
            if (this.session !== null) {
              this.refreshResumptionOnSessionEnd();
            }
            this.session = null;
            if (this.closed || this.reconnecting) return;
            if (this.getValidResumption() && this.reconnectAttempts < 2) {
              console.warn(
                `[whistle:live] unexpected close (${event.reason || `code ${event.code}`}), attempting seamless resume...`,
              );
              void this.reconnectSeamlessly("unexpected_close");
              return;
            }
            this.emit({ type: "live_closed", reason: event.reason || `code ${event.code}` });
          },
        },
      });
    } catch (err) {
      if (validResumption && this.resumption?.handle === validResumption.handle) {
        this.resumption = null;
        this.onResumptionUpdate?.(null);
      }
      throw err;
    }

    if (this.closed || epoch !== this.sessionEpoch) {
      try {
        session.close();
      } catch {
        // ignore
      }
      return;
    }

    if (closedEarlyReason !== null) {
      try {
        session.close();
      } catch {
        // ignore
      }
      if (validResumption && this.resumption?.handle === validResumption.handle) {
        this.resumption = null;
        this.onResumptionUpdate?.(null);
      }
      throw new Error(`Live connection closed before setup completed (${closedEarlyReason})`);
    }

    established = true;
    this.session = session;
    this.reconnectAttempts = 0;
    if (isReconnect) {
      this.onReconnected?.();
    } else {
      this.emit({ type: "live_ready", model: this.config.liveModel, resumed: Boolean(validResumption) });
    }
  }

  private async reconnectSeamlessly(reason: "go_away" | "unexpected_close"): Promise<void> {
    if (this.closed || this.reconnecting) return;
    this.reconnecting = true;
    this.reconnectAttempts += 1;
    const hadHandle = Boolean(this.getValidResumption());
    this.sessionEpoch += 1;
    const oldSession = this.session;
    if (oldSession) {
      this.refreshResumptionOnSessionEnd();
      this.session = null;
      try {
        oldSession.close();
      } catch {
        // ignore close race
      }
    }
    try {
      await this.openSession(true);
      if (this.isOpen()) {
        console.log(
          `[whistle:live] ${hadHandle ? "seamlessly resumed" : "reconnected (fresh session)"} after ${reason}`,
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[whistle:live] seamless resume failed after ${reason}:`, msg);
      if (!this.closed) {
        this.emit({ type: "live_closed", reason: `resume_failed: ${msg}` });
      }
    } finally {
      this.reconnecting = false;
    }
  }

  pushAudio(base64Pcm16: string): void {
    if (!this.session || this.closed) return;
    this.session.sendRealtimeInput({
      audio: { data: base64Pcm16, mimeType: "audio/pcm;rate=16000" },
    });
  }

  endAudio(): void {
    if (!this.session || this.closed) return;
    this.session.sendRealtimeInput({ audioStreamEnd: true });
  }

  sendText(text: string): void {
    if (!this.session || this.closed || !text.trim()) return;
    this.session.sendClientContent({
      turns: [{ role: "user", parts: [{ text: text.trim() }] }],
      turnComplete: true,
    });
  }

  announceBrief(brief: AgentBrief): boolean {
    return this.announceBriefs([brief]);
  }

  announceBriefs(briefs: AgentBrief[]): boolean {
    if (!this.session || this.closed || briefs.length === 0) return false;
    const text =
      briefs.length === 1
        ? [
            `[AGENT UPDATE]`,
            `Agent: ${briefs[0]!.label} (pane_id=${briefs[0]!.paneId})`,
            `Status: ${briefs[0]!.status}`,
            `Summary: ${briefs[0]!.spoken}`,
            briefs[0]!.backgroundTasks?.length
              ? `Background still running: ${briefs[0]!.backgroundTasks.join("; ")}`
              : null,
            briefs[0]!.decision ? `Needs decision: ${briefs[0]!.decision}` : null,
            `Please announce this update to the user concisely right now.`,
          ]
            .filter((l): l is string => l !== null)
            .join("\n")
        : [
            `[AGENT UPDATES (${briefs.length})]`,
            ...briefs.flatMap((b, i) =>
              [
                `${i + 1}. Agent: ${b.label} (pane_id=${b.paneId}) | Status: ${b.status}`,
                `   Summary: ${b.spoken}`,
                b.backgroundTasks?.length
                  ? `   Background still running: ${b.backgroundTasks.join("; ")}`
                  : null,
                b.decision ? `   Needs decision: ${b.decision}` : null,
              ].filter((l): l is string => l !== null),
            ),
            `Please announce these updates to the user concisely in one short summary right now.`,
          ].join("\n");

    this.session.sendClientContent({
      turns: [{ role: "user", parts: [{ text }] }],
      turnComplete: true,
    });
    return true;
  }

  seedBriefContext(briefs: AgentBrief[]): boolean {
    if (!this.session || this.closed || briefs.length === 0) return false;
    const text = [
      `[RECENTLY SPOKEN BRIEF CONTEXT — DO NOT REPEAT ALOUD UNLESS ASKED]`,
      `The user already heard these brief(s) via TTS right before opening this voice session. Keep them as context and wait for the user's question or instruction:`,
      ...briefs.flatMap((b, i) =>
        [
          `${i + 1}. Agent: ${b.label} (pane_id=${b.paneId}) | Status: ${b.status}`,
          `   Summary: ${b.spoken}`,
          b.backgroundTasks?.length
            ? `   Background still running: ${b.backgroundTasks.join("; ")}`
            : null,
          b.decision ? `   Needs decision: ${b.decision}` : null,
        ].filter((l): l is string => l !== null),
      ),
    ].join("\n");

    this.session.sendClientContent({
      turns: [{ role: "user", parts: [{ text }] }],
      turnComplete: false,
    });
    return true;
  }

  setPace(pace: SpeechPace): void {
    this.pace = pace;
    this.updateRoster(this.herdr.getCachedAgents());
  }

  updateRoster(agents: HerdrAgent[]): void {
    if (!this.session || this.closed) return;
    try {
      this.session.sendContextUpdate({
        systemInstruction: buildSystemInstruction(this.config, agents, this.pace),
      });
    } catch {
      // Older preview endpoints may ignore mid-session context updates; list_agents remains authoritative.
    }
  }

  close(): void {
    this.closed = true;
    this.sessionEpoch += 1;
    if (this.session) {
      this.refreshResumptionOnSessionEnd();
      const s = this.session;
      this.session = null;
      try {
        s.close();
      } catch {
        // ignore close race
      }
    }
  }

  private handleMessage(epoch: number, message: LiveServerMessage): void {
    if (epoch !== this.sessionEpoch || this.closed) return;
    if (message.sessionResumptionUpdate?.newHandle) {
      const nextState: ResumptionState = {
        handle: message.sessionResumptionUpdate.newHandle,
        updatedAt: Date.now(),
      };
      this.resumption = nextState;
      this.onResumptionUpdate?.(nextState);
    }

    if (message.goAway) {
      console.log(`[whistle:live] GoAway received (timeLeft=${message.goAway.timeLeft ?? "unknown"}), reconnecting...`);
      void this.reconnectSeamlessly("go_away");
    }

    if (message.usageMetadata) {
      const usage = this.usageTracker.record(message.usageMetadata);
      this.emit({ type: "usage", usage });
    }

    const content = message.serverContent;
    if (content) {
      if (content.interrupted) {
        this.emit({ type: "interrupted" });
      }
      if (content.inputTranscription?.text) {
        this.emit({ type: "transcript", role: "user", text: content.inputTranscription.text });
      }
      if (content.outputTranscription?.text) {
        this.emit({ type: "transcript", role: "assistant", text: content.outputTranscription.text });
      }
      const parts = content.modelTurn?.parts ?? [];
      for (const part of parts) {
        if (part.inlineData?.data) {
          this.emit({
            type: "audio",
            data: part.inlineData.data,
            mimeType: part.inlineData.mimeType ?? "audio/pcm;rate=24000",
          });
        }
      }
      if (content.turnComplete) {
        this.emit({ type: "turn_complete", interactionStatus: content.interactionStatus });
      }
    }

    const calls = message.toolCall?.functionCalls ?? [];
    for (const call of calls) {
      if (!call.id || !call.name) continue;
      void this.executeTool(epoch, call.id, call.name, (call.args ?? {}) as Record<string, unknown>);
    }
  }

  private async executeTool(
    epoch: number,
    id: string,
    name: string,
    args: Record<string, unknown>,
  ): Promise<void> {
    if (epoch !== this.sessionEpoch || this.closed) return;
    this.emit({ type: "tool_call", callId: id, name, args, status: "running" });
    let result: Record<string, unknown>;
    let summary = "";

    try {
      if (name === "list_agents") {
        const agents = filterAgentTerminals(await this.herdr.listAgents());
        result = {
          agents: agents.map((a) => ({
            pane_id: a.pane_id,
            label: agentLabel(a),
            status: a.agent_status,
            ...(a.background_pending?.tasks.length ? { background_tasks: a.background_pending.tasks } : {}),
            cwd: a.cwd,
          })),
        };
        summary = `${agents.length} agent(s)`;
      } else if (name === "ask_about_agent") {
        const target = typeof args.target === "string" ? args.target.trim() : "";
        const question = typeof args.question === "string" ? args.question.trim() : "";
        result = await this.paneBriefs.ask(target, question);
        summary = `asked about ${target}`;
      } else if (name === "read_agent_detail") {
        const target = String(args["target"] ?? "");
        const lines = Math.min(300, Math.max(20, Number(args["lines"] ?? 120)));
        const raw = await this.herdr.readAgent(target, lines);
        result = { target, excerpt: cleanTranscript(raw, Infinity).slice(-3500) };
        summary = `read ${target}`;
      } else if (name === "send_to_agent") {
        const target = String(args["target"] ?? "").trim();
        const message = String(args["message"] ?? "").trim();
        if (!target || !message) {
          const reason = "target and message are required";
          result = { ok: false, target, reason, error: reason };
          this.emit({ type: "tool_call", callId: id, name, args, status: "error", summary: reason, result });
          if (epoch === this.sessionEpoch && this.session && !this.closed) {
            this.session.sendToolResponse({
              functionResponses: [{ id, name, response: result }],
            });
          }
          return;
        }
        const updated = await this.herdr.promptAgent(target, message);
        result = {
          ok: true,
          pane_id: updated?.pane_id ?? target,
          label: updated ? agentLabel(updated) : target,
          sent: message,
        };
        summary = `sent to ${updated ? agentLabel(updated) : target}`;
      } else if (name === "sleep_companion") {
        const reason = typeof args["reason"] === "string" ? args["reason"].trim() : undefined;
        result = { ok: true, mode: "standby" };
        summary = reason ? `standby (${reason})` : "entering standby";
        if (epoch !== this.sessionEpoch || this.closed) return;
        this.emit({ type: "tool_call", callId: id, name, args, status: "done", summary, result });
        if (this.session) {
          this.session.sendToolResponse({
            functionResponses: [{ id, name, response: result }],
          });
        }
        this.emit({ type: "sleep_requested", reason });
        return;
      } else {
        throw new Error(`Unknown tool: ${name}`);
      }

      if (name !== "send_to_agent" && (this.closed || epoch !== this.sessionEpoch)) return;
      this.emit({ type: "tool_call", callId: id, name, args, status: "done", summary, result });
    } catch (err) {
      if (name !== "send_to_agent" && (this.closed || epoch !== this.sessionEpoch)) return;
      if ((name === "send_to_agent" || name === "read_agent_detail" || name === "ask_about_agent") && err instanceof AgentTargetError) {
        result =
          err.reason === "ambiguous"
            ? { ok: false, reason: "ambiguous", candidates: err.candidates }
            : { ok: false, reason: "not_found" };
        this.emit({ type: "tool_call", callId: id, name, args, status: "error", summary: err.message, result });
      } else {
        const msg = err instanceof Error ? err.message : String(err);
        result =
          name === "send_to_agent"
            ? { ok: false, target: String(args["target"] ?? "").trim(), reason: msg, error: msg }
            : { ok: false, reason: msg, error: msg };
        this.emit({ type: "tool_call", callId: id, name, args, status: "error", summary: msg, result });
      }
    }

    if (epoch === this.sessionEpoch && this.session && !this.closed) {
      this.session.sendToolResponse({
        functionResponses: [{ id, name, response: result }],
      });
    }
  }
}
