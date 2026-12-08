import type { GoogleGenAI } from "@google/genai";
import type { WhistleConfig } from "./config.ts";
import { AgentTargetError, resolveAgentTarget, type AgentRuntime, type HerdrAgent } from "./herdr.ts";
import { answerAgentQuestion, readAgentTranscript, summarizeAgentOutput, type AgentBrief } from "./summarizer.ts";

export class PaneBriefs {
  private readonly latest = new Map<string, { brief: AgentBrief; transcript: string }>();

  constructor(
    private readonly ai: GoogleGenAI,
    private readonly config: WhistleConfig,
    private readonly runtime: AgentRuntime,
  ) {}

  get(paneId: string) {
    return this.latest.get(paneId);
  }

  async generate(agent: HerdrAgent, reason: "done" | "blocked"): Promise<AgentBrief> {
    const transcript = await readAgentTranscript(this.runtime, agent.pane_id);
    const brief = await summarizeAgentOutput(this.ai, this.config, agent, reason, transcript);
    this.latest.set(agent.pane_id, { brief, transcript });
    return brief;
  }

  async ask(target: string, question: string) {
    if (!target || !question) throw new Error("target and question are required");
    let resolved = resolveAgentTarget(this.runtime.getCachedAgents(), target);
    if (resolved.kind === "not_found") {
      resolved = resolveAgentTarget(await this.runtime.listAgents(), target);
    }
    if (resolved.kind !== "match") {
      throw new AgentTargetError(resolved.kind, target, resolved.kind === "ambiguous" ? resolved.candidates : []);
    }
    const paneId = resolved.agent.pane_id;
    const saved = this.get(paneId);
    const transcript = saved?.transcript || await readAgentTranscript(this.runtime, paneId);
    return answerAgentQuestion(this.ai, this.config, question, transcript, saved?.brief ?? null);
  }
}
