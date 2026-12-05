import {
  Behavior,
  GoogleGenAI,
  Modality,
  Type,
  type FunctionDeclaration,
  type LiveServerMessage,
  type Session,
} from "@google/genai";
import type { SpeechPace, WhistleConfig } from "./config.ts";
import { agentLabel, type AgentRuntime, type HerdrAgent } from "./herdr.ts";
import { cleanTranscript, type AgentBrief } from "./summarizer.ts";

export type LiveOutboundEvent =
  | { type: "live_ready"; model: string }
  | { type: "audio"; data: string; mimeType: string }
  | { type: "interrupted" }
  | { type: "turn_complete" }
  | { type: "transcript"; role: "user" | "assistant"; text: string }
  | { type: "tool_call"; name: string; args: Record<string, unknown>; status: "running" | "done" | "error"; summary?: string }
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
    name: "read_agent_detail",
    description:
      "Read recent terminal output from a specific herdr agent pane. Use ONLY when the user asks for details beyond the brief (such as a specific error line or file change).",
    behavior: Behavior.NON_BLOCKING,
    parameters: {
      type: Type.OBJECT,
      properties: {
        target: { type: Type.STRING, description: "pane_id, agent name, or pane title." },
        lines: { type: Type.INTEGER, description: "Number of recent lines to fetch (default 120, max 300)." },
      },
      required: ["target"],
    },
  },
  {
    name: "send_to_agent",
    description:
      "Send a clear, actionable text instruction to a specific herdr coding agent pane (which also appears live in Ovis). Always confirm destructive commands before sending.",
    behavior: Behavior.NON_BLOCKING,
    parameters: {
      type: Type.OBJECT,
      properties: {
        target: { type: Type.STRING, description: "pane_id, agent name, or pane title." },
        message: { type: Type.STRING, description: "The clean instruction to send into the agent's prompt box." },
      },
      required: ["target", "message"],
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

function buildSystemInstruction(config: WhistleConfig, agents: HerdrAgent[], pace: SpeechPace): string {
  const roster =
    agents.length === 0
      ? "None currently detected."
      : agents
          .map((a) => `- ${agentLabel(a)} | pane_id=${a.pane_id} | status=${a.agent_status} | cwd=${a.cwd ?? "-"}`)
          .join("\n");

  return [
    `You are Whistle, a calm, sharp, colleague-like voice companion helping a software engineer manage AI coding agents in herdr.`,
    `Always speak in ${config.language} unless the user switches languages.`,
    `Speaking pace: ${PACE_INSTRUCTIONS[pace]}`,
    `Core behavior:`,
    `1. Be brief and conversational — 1 to 3 short sentences per turn. Never read raw code, file paths, or stack traces verbatim unless explicitly asked.`,
    `2. When you receive an [AGENT UPDATE] brief, naturally announce what finished or what needs the user's decision, and wait for their reply.`,
    `3. When the user gives you an instruction for an agent, clarify if the target pane is ambiguous; otherwise call send_to_agent with a clean, well-structured prompt and briefly confirm you sent it.`,
    `4. Never auto-approve risky/destructive shell actions (e.g. force push, rm -rf, production deploy) without explicit spoken confirmation.`,
    `5. If the user asks "what happened" or about a specific error, call read_agent_detail to inspect the pane and summarize the exact point.`,
    ``,
    `Current herdr agents:`,
    roster,
  ].join("\n");
}

export class LiveBridge {
  private readonly ai: GoogleGenAI;
  private readonly config: WhistleConfig;
  private readonly herdr: AgentRuntime;
  private readonly emit: (event: LiveOutboundEvent) => void;
  private pace: SpeechPace;
  private session: Session | null = null;
  private closed = false;

  constructor(
    ai: GoogleGenAI,
    config: WhistleConfig,
    herdr: AgentRuntime,
    emit: (event: LiveOutboundEvent) => void,
    pace: SpeechPace = config.speechPace,
  ) {
    this.ai = ai;
    this.config = config;
    this.herdr = herdr;
    this.emit = emit;
    this.pace = pace;
  }

  isOpen(): boolean {
    return this.session !== null && !this.closed;
  }

  async connect(): Promise<void> {
    if (!this.config.geminiApiKey) {
      throw new Error("GEMINI_API_KEY is not set. Add it to .env and restart whistle.");
    }

    const agents = this.herdr.getCachedAgents();
    const speechConfig = this.config.liveVoice
      ? { voiceConfig: { prebuiltVoiceConfig: { voiceName: this.config.liveVoice } } }
      : undefined;

    this.session = await this.ai.live.connect({
      model: this.config.liveModel,
      config: {
        responseModalities: [Modality.AUDIO],
        ...(speechConfig ? { speechConfig } : {}),
        thinkingConfig: { thinkingLevel: this.config.liveThinking },
        contextWindowCompression: { slidingWindow: {} },
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        systemInstruction: buildSystemInstruction(this.config, agents, this.pace),
        tools: [{ functionDeclarations: TOOLS }],
      },
      callbacks: {
        onmessage: (message: LiveServerMessage) => {
          this.handleMessage(message);
        },
        onerror: (err: ErrorEvent) => {
          this.emit({ type: "error", message: err.message || "Gemini Live WebSocket error" });
        },
        onclose: (event: CloseEvent) => {
          this.session = null;
          if (!this.closed) {
            this.emit({ type: "live_closed", reason: event.reason || `code ${event.code}` });
          }
        },
      },
    });
    this.emit({ type: "live_ready", model: this.config.liveModel });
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

  announceBrief(brief: AgentBrief): void {
    if (!this.session || this.closed) return;
    const lines = [
      `[AGENT UPDATE]`,
      `Agent: ${brief.label} (pane_id=${brief.paneId})`,
      `Status: ${brief.status}`,
      `Summary: ${brief.spoken}`,
      brief.decision ? `Needs decision: ${brief.decision}` : null,
      `Please announce this update to the user concisely right now.`,
    ].filter((l): l is string => l !== null);

    this.session.sendClientContent({
      turns: [{ role: "user", parts: [{ text: lines.join("\n") }] }],
      turnComplete: true,
    });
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
    if (this.session) {
      try {
        this.session.close();
      } catch {
        // ignore close race
      }
      this.session = null;
    }
  }

  private handleMessage(message: LiveServerMessage): void {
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
        this.emit({ type: "turn_complete" });
      }
    }

    const calls = message.toolCall?.functionCalls ?? [];
    for (const call of calls) {
      if (!call.id || !call.name) continue;
      void this.executeTool(call.id, call.name, (call.args ?? {}) as Record<string, unknown>);
    }
  }

  private async executeTool(id: string, name: string, args: Record<string, unknown>): Promise<void> {
    this.emit({ type: "tool_call", name, args, status: "running" });
    let result: Record<string, unknown>;
    let summary = "";

    try {
      if (name === "list_agents") {
        const agents = await this.herdr.listAgents();
        result = {
          agents: agents.map((a) => ({
            pane_id: a.pane_id,
            label: agentLabel(a),
            status: a.agent_status,
            cwd: a.cwd,
          })),
        };
        summary = `${agents.length} agent(s)`;
      } else if (name === "read_agent_detail") {
        const target = String(args["target"] ?? "");
        const lines = Math.min(300, Math.max(20, Number(args["lines"] ?? 120)));
        const raw = await this.herdr.readAgent(target, lines);
        result = { target, excerpt: cleanTranscript(raw, 3500) };
        summary = `read ${target}`;
      } else if (name === "send_to_agent") {
        const target = String(args["target"] ?? "");
        const message = String(args["message"] ?? "").trim();
        if (!target || !message) throw new Error("target and message are required");
        const updated = await this.herdr.promptAgent(target, message);
        result = {
          ok: true,
          pane_id: updated?.pane_id ?? target,
          label: updated ? agentLabel(updated) : target,
          sent: message,
        };
        summary = `sent to ${updated ? agentLabel(updated) : target}`;
      } else {
        throw new Error(`Unknown tool: ${name}`);
      }

      this.emit({ type: "tool_call", name, args, status: "done", summary });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      result = { error: msg };
      this.emit({ type: "tool_call", name, args, status: "error", summary: msg });
    }

    if (this.session && !this.closed) {
      this.session.sendToolResponse({
        functionResponses: [{ id, name, response: result }],
      });
    }
  }
}
