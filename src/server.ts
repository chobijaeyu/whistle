import { GoogleGenAI } from "@google/genai";
import { join } from "node:path";
import type { ServerWebSocket } from "bun";
import { parseSpeechPace, type SpeechPace, type WhistleConfig } from "./config.ts";
import { filterAgentTerminals, isAgentTerminal, type AgentRuntime, type HerdrAgent } from "./herdr.ts";
import { createRuntime } from "./herdr-core.ts";
import { JsonlHistoryLogger, type HistoryWriter } from "./history.ts";
import {
  LiveBridge,
  UsageTracker,
  type LiveBridgeOptions,
  type LiveOutboundEvent,
  type ResumptionState,
  type UsageSnapshot,
} from "./live.ts";
import {
  formatMergedBriefsFallback,
  isBriefTooOldToSpeak,
  mergeBriefsForSpeech,
  sortBriefsByPriority,
  summarizeAgentOutput,
  type AgentBrief,
  type BriefMerger,
} from "./summarizer.ts";
import {
  computeListenWindowMs,
  synthesizeBriefSpeech,
  type TtsAudio,
  type TtsSynthesizer,
} from "./tts.ts";

/**
 * Per-pane in-flight lock + cooldown gate to prevent duplicate summaries/briefings
 * from double-clicks or rapid back-to-back status events.
 */
export class BriefGate {
  private readonly inFlight = new Set<string>();
  private readonly lastFinishedAt = new Map<string, number>();
  private readonly cooldownMs: number;

  constructor(cooldownMs = 3000) {
    this.cooldownMs = cooldownMs;
  }

  tryAcquire(paneId: string, now = Date.now()): boolean {
    if (this.inFlight.has(paneId)) return false;
    const last = this.lastFinishedAt.get(paneId);
    if (last !== undefined && now - last < this.cooldownMs) return false;
    this.inFlight.add(paneId);
    return true;
  }

  release(paneId: string, now = Date.now()): void {
    this.inFlight.delete(paneId);
    this.lastFinishedAt.set(paneId, now);
  }

  busyPanes(): string[] {
    return [...this.inFlight];
  }
}

function isDecisionBrief(brief: Pick<AgentBrief, "status" | "decision">): boolean {
  return brief.status === "blocked" || Boolean(brief.decision?.trim());
}

/**
 * Bounded, pane-deduplicated queue for briefs generated while no client is active or armed in standby.
 * Newer briefs for the same pane supersede older ones of the same urgency class, while never letting
 * a non-decision brief overwrite an existing blocked/needs-decision brief for that pane.
 */
export class PendingBriefQueue {
  private readonly items: AgentBrief[] = [];
  private readonly maxSize: number;
  private readonly now: () => number;

  constructor(maxSize = 20, now: () => number = Date.now) {
    this.maxSize = maxSize;
    this.now = now;
  }

  private trimToMaxSize(): void {
    if (this.items.length <= this.maxSize) return;
    const now = this.now();
    while (this.items.length > this.maxSize) {
      const expiredIdx = this.items.findIndex((b) => isBriefTooOldToSpeak(b, now));
      if (expiredIdx !== -1) {
        this.items.splice(expiredIdx, 1);
        continue;
      }
      const nonDecisionIdx = this.items.findIndex((b) => !isDecisionBrief(b));
      if (nonDecisionIdx !== -1) {
        this.items.splice(nonDecisionIdx, 1);
      } else {
        this.items.shift();
      }
    }
  }

  enqueue(brief: AgentBrief): void {
    const incomingDecision = isDecisionBrief(brief);
    for (let i = this.items.length - 1; i >= 0; i--) {
      const existing = this.items[i]!;
      if (existing.paneId !== brief.paneId) continue;
      // Preserve an older blocked/decision brief when a non-decision brief arrives for the same pane.
      if (isDecisionBrief(existing) && !incomingDecision) continue;
      this.items.splice(i, 1);
    }
    this.items.push(brief);
    this.trimToMaxSize();
  }

  drain(): AgentBrief[] {
    return this.items.splice(0, this.items.length);
  }

  requeueIfAbsent(briefs: AgentBrief[]): void {
    for (let i = briefs.length - 1; i >= 0; i--) {
      const brief = briefs[i]!;
      const briefIsDecision = isDecisionBrief(brief);
      const hasSameClass = this.items.some(
        (b) => b.paneId === brief.paneId && (isDecisionBrief(b) || !briefIsDecision),
      );
      if (hasSameClass) continue;
      this.items.unshift(brief);
    }
    this.trimToMaxSize();
  }

  size(): number {
    return this.items.length;
  }

  peekAll(): AgentBrief[] {
    return [...this.items];
  }
}

export type VoiceMode = "idle" | "standby" | "active" | "cooldown";

export interface LiveBridgeLike {
  isOpen(): boolean;
  connect(): Promise<void>;
  close(): void;
  getResumptionState(): ResumptionState | null;
  pushAudio(base64Pcm16: string): void;
  endAudio(): void;
  sendText(text: string): void;
  announceBrief(brief: AgentBrief): boolean;
  announceBriefs(briefs: AgentBrief[]): boolean;
  seedBriefContext(briefs: AgentBrief[]): boolean;
  setPace(pace: SpeechPace): void;
  updateRoster(agents: HerdrAgent[]): void;
}

export type BridgeFactory = (
  emit: (event: LiveOutboundEvent) => void,
  options: LiveBridgeOptions,
) => LiveBridgeLike;

export interface TurnSendAttempt {
  target?: string;
  paneId?: string;
  label?: string;
  message?: string;
  ok: boolean;
  reason?: string;
  timestamp?: number;
}

const NEGATED_ACTION_RE =
  /(?:没有发|没发|还没发|未发送|发送失败|没能发|无法发送|发不出去|没有执行|没执行|未执行|执行失败|没有转达|未转达|\b(?:not|never|wasn't|was not|didn't|did not|couldn't|could not|unable to|failed to)\s+(?:send|sent|dispatch|dispatched|forward|forwarded|execute|executed)\b)/i;

const ACTION_COMPLETION_CLAIM_RE =
  /(?:已发送|已经发送|已经发给|已发给|发给了|发过去了|已经发过去了|发出去了|发给[^，。！？\n]{1,16}了|已经发了|(?<![开触引爆挥颁转研])发了|让[它他]去?执行了|让[它他]去做了|叫[它他]去?(?:做|执行)了|已执行|已经执行|已转达|已经转达|已下发|已经下发|\b(?:sent|dispatched|forwarded)\b)/i;

const ACTION_PROMISE_CLAIM_RE =
  /(?:(?:(?:我)?(?:现在)?这就|马上|立刻|我去)(?:(?:去)?(?:让|叫|发|转达|转给|通知|告诉|派|安排)|把[^，。！？\n]{1,24}(?:发|转|传|告诉|通知|同步|提交|交))|\b(?:i(?:'ll| will)|let me)\s+(?:send|dispatch|forward|relay|pass|tell|ask|have)\b)/i;

export interface ActionClaimMatch {
  kind: "completed" | "promised";
  phrase: string;
}

const CLAUSE_SPLIT_RE = /[，,。！？!?;；\n]+/;

const FAILURE_REPORT_RE =
  /(?:找不到|没找到|未找到|不存在|失败|没有发|没发|还没发|未发送|无法发送|发不出去|没有执行|没执行|未执行|有歧义|同名|选哪|\b(?:not found|failed|couldn't|could not|didn't|did not|unable to|ambiguous)\b)/i;

function splitClauses(text: string): string[] {
  return text
    .split(CLAUSE_SPLIT_RE)
    .map((c) => c.trim())
    .filter((c) => c.length > 0);
}

export function detectActionClaim(text: string): ActionClaimMatch | null {
  const clauses = splitClauses(text);
  if (clauses.length === 0) return null;
  let promisedMatch: ActionClaimMatch | null = null;
  for (const clause of clauses) {
    if (NEGATED_ACTION_RE.test(clause)) continue;
    const completed = ACTION_COMPLETION_CLAIM_RE.exec(clause);
    if (completed) return { kind: "completed", phrase: completed[0] };
    if (!promisedMatch) {
      const promised = ACTION_PROMISE_CLAIM_RE.exec(clause);
      if (promised) promisedMatch = { kind: "promised", phrase: promised[0] };
    }
  }
  return promisedMatch;
}

function attemptOutcomeKey(attempt: TurnSendAttempt): string {
  const targetKey = (attempt.paneId || attempt.target || "__unknown__").trim().toLowerCase();
  const msgKey = (attempt.message || "").trim().toLowerCase();
  return `${targetKey}::${msgKey}`;
}

function matchesResolvedSend(failed: TurnSendAttempt, succeeded: TurnSendAttempt): boolean {
  const failMsg = (failed.message || "").trim().toLowerCase();
  const okMsg = (succeeded.message || "").trim().toLowerCase();
  if (failMsg !== okMsg) return false;
  const failTarget = (failed.paneId || failed.target || "").trim().toLowerCase();
  if (!failTarget) return false;
  const okPane = (succeeded.paneId || "").trim().toLowerCase();
  const okTarget = (succeeded.target || "").trim().toLowerCase();
  const okLabel = (succeeded.label || "").trim().toLowerCase();
  return failTarget === okPane || failTarget === okTarget || (okLabel.length > 0 && (failTarget === okLabel || okLabel.includes(failTarget)));
}

function isFailureHonestlyReported(assistantText: string, failed: TurnSendAttempt): boolean {
  const names = [failed.target, failed.paneId, failed.label]
    .map((s) => s?.trim().toLowerCase())
    .filter((s): s is string => Boolean(s));
  if (names.length === 0) return false;
  const clauses = splitClauses(assistantText);
  let reportedFailure = false;
  for (const clause of clauses) {
    const lower = clause.toLowerCase();
    if (!names.some((n) => lower.includes(n))) continue;
    if (FAILURE_REPORT_RE.test(clause)) {
      reportedFailure = true;
    } else if (!NEGATED_ACTION_RE.test(clause) && ACTION_COMPLETION_CLAIM_RE.test(clause)) {
      return false;
    }
  }
  return reportedFailure;
}

export function detectActionCompletionClaim(text: string): string | null {
  const match = detectActionClaim(text);
  return match && match.kind === "completed" ? match.phrase : null;
}

export interface ClientSocketData {
  bridge: LiveBridgeLike | null;
  connecting: boolean;
  liveGen: number;
  lastActiveSeq: number;
  pace: SpeechPace;
  voiceMode: VoiceMode;
  armed: boolean;
  resumption: ResumptionState | null;
  usageTracker: UsageTracker;
  cooldownTimer: ReturnType<typeof setTimeout> | null;
  cooldownEndsAt: number | null;
  sleepPending: boolean;
  sleepTimer: ReturnType<typeof setTimeout> | null;
  activeToolCount: number;
  recentSpokenBriefs: AgentBrief[];
  speakingBrief: boolean;
  activeSpeakId: number;
  speakTimeoutTimer: ReturnType<typeof setTimeout> | null;
  pendingUserTranscript: string;
  pendingAssistantTranscript: string;
  turnAssistantTranscript: string;
  turnSendToAgentAttempts: TurnSendAttempt[];
  turnSendOutcomes: Map<string, TurnSendAttempt>;
  turnPrematureClaimPhrase: string | null;
  pendingUnconfirmedSends: TurnSendAttempt[];
}

export interface VoiceClient {
  data: ClientSocketData;
  send(raw: string): unknown;
}

export function createClientSocketData(pace: SpeechPace, lastActiveSeq = 0): ClientSocketData {
  return {
    bridge: null,
    connecting: false,
    liveGen: 0,
    lastActiveSeq,
    pace,
    voiceMode: "idle",
    armed: false,
    resumption: null,
    usageTracker: new UsageTracker(),
    cooldownTimer: null,
    cooldownEndsAt: null,
    sleepPending: false,
    sleepTimer: null,
    activeToolCount: 0,
    recentSpokenBriefs: [],
    speakingBrief: false,
    activeSpeakId: 0,
    speakTimeoutTimer: null,
    pendingUserTranscript: "",
    pendingAssistantTranscript: "",
    turnAssistantTranscript: "",
    turnSendToAgentAttempts: [],
    turnSendOutcomes: new Map(),
    turnPrematureClaimPhrase: null,
    pendingUnconfirmedSends: [],
  };
}

function pickMostRecentlyActive<T extends VoiceClient>(candidates: T[]): T | null {
  let best: T | null = null;
  for (const c of candidates) {
    if (!best || c.data.lastActiveSeq > best.data.lastActiveSeq) {
      best = c;
    }
  }
  return best;
}

export type BriefDeliveryTarget<T extends VoiceClient = VoiceClient> =
  | { kind: "open"; client: T }
  | { kind: "connecting"; client: T }
  | { kind: "speaking"; client: T }
  | { kind: "standby"; client: T }
  | { kind: "none" };

export function selectBriefDeliveryTarget<T extends VoiceClient>(clients: Iterable<T>): BriefDeliveryTarget<T> {
  const list = [...clients];
  const open = pickMostRecentlyActive(list.filter((c) => c.data.bridge?.isOpen()));
  if (open) return { kind: "open", client: open };

  const connecting = pickMostRecentlyActive(list.filter((c) => c.data.connecting));
  if (connecting) return { kind: "connecting", client: connecting };

  const speaking = pickMostRecentlyActive(list.filter((c) => c.data.speakingBrief));
  if (speaking) return { kind: "speaking", client: speaking };

  const standby = pickMostRecentlyActive(
    list.filter((c) => c.data.armed && c.data.voiceMode === "standby" && !c.data.connecting),
  );
  if (standby) return { kind: "standby", client: standby };

  return { kind: "none" };
}

export function selectRemoteCommandTargets<T extends VoiceClient>(
  clients: Iterable<T>,
  action: "toggle" | "start" | "stop",
): T[] {
  const list = [...clients];
  if (list.length === 0) return [];
  if (action === "stop") {
    // Send stop to every tab so any tab waiting on browser mic permission cancels before start_call.
    return list;
  }

  const active = list.filter(
    (c) =>
      c.data.connecting ||
      c.data.voiceMode === "active" ||
      c.data.voiceMode === "cooldown" ||
      Boolean(c.data.bridge?.isOpen()),
  );

  if (action === "toggle") {
    if (active.length > 0) return active;
    const preferred =
      pickMostRecentlyActive(list.filter((c) => c.data.armed || c.data.voiceMode === "standby")) ??
      pickMostRecentlyActive(list);
    return preferred ? [preferred] : [];
  }

  // action === "start"
  const existing = pickMostRecentlyActive(active);
  if (existing) return [existing];
  const preferred =
    pickMostRecentlyActive(list.filter((c) => c.data.armed || c.data.voiceMode === "standby")) ??
    pickMostRecentlyActive(list);
  return preferred ? [preferred] : [];
}

function emptyUsage(): UsageSnapshot {
  return {
    audioInputTokens: 0,
    textInputTokens: 0,
    mediaInputTokens: 0,
    audioOutputTokens: 0,
    textOutputTokens: 0,
    thinkingTokens: 0,
    totalTokens: 0,
    turns: 0,
    estimatedCostUsd: 0,
  };
}

function addUsage(target: UsageSnapshot, delta: UsageSnapshot): void {
  target.audioInputTokens += delta.audioInputTokens;
  target.textInputTokens += delta.textInputTokens;
  target.mediaInputTokens += delta.mediaInputTokens;
  target.audioOutputTokens += delta.audioOutputTokens;
  target.textOutputTokens += delta.textOutputTokens;
  target.thinkingTokens += delta.thinkingTokens;
  target.totalTokens += delta.totalTokens;
  target.turns += delta.turns;
  target.estimatedCostUsd += delta.estimatedCostUsd;
}

export type ServerMessage =
  | LiveOutboundEvent
  | {
      type: "status";
      herdrConnected: boolean;
      herdrError?: string;
      agents: HerdrAgent[];
      busyPanes: string[];
      pendingBriefs: number;
      config: PublicConfig;
    }
  | { type: "brief_state"; busyPanes: string[] }
  | { type: "pending_briefs"; count: number }
  | { type: "brief"; brief: AgentBrief }
  | {
      type: "speak_brief";
      speakId: number;
      brief: AgentBrief;
      briefs: AgentBrief[];
      spokenText: string;
      audio: TtsAudio | null;
      listenWindowMs: number;
    }
  | { type: "brief_tts_idle"; speakId: number }
  | { type: "warning"; kind: string; message: string }
  | {
      type: "voice_state";
      state: VoiceMode;
      cooldownEndsAt?: number | null;
      cooldownMs?: number | null;
      reason?: string;
    }
  | { type: "wake_call"; reason: "agent_brief" | "remote"; briefLabel?: string }
  | { type: "remote_command"; action: "toggle" | "start" | "stop" };

interface PublicConfig {
  runtime: "herdr-core" | "herdr";
  liveModel: string;
  summaryModel: string;
  ttsModel: string;
  speechPace: SpeechPace;
  cooldownSec: number;
  language: string;
  hasApiKey: boolean;
}

export type ClientMessage =
  | { type: "arm_standby"; pace?: string }
  | { type: "disarm" }
  | { type: "start_call"; pace?: string; trigger?: "manual" | "voice_followup" }
  | { type: "enter_standby"; reason?: string }
  | { type: "stop_call" }
  | { type: "set_pace"; pace: string }
  | { type: "audio"; data: string; speech?: boolean }
  | { type: "audio_end" }
  | { type: "text"; text: string }
  | { type: "brief_agent"; paneId: string }
  | { type: "brief_tts_done"; speakId: number };

export interface VoiceCoordinatorOptions {
  cooldownSec: number;
  pendingBriefs: PendingBriefQueue;
  createBridge: BridgeFactory | null;
  synthesizeSpeech?: TtsSynthesizer | null;
  mergeBriefs?: BriefMerger | null;
  history?: HistoryWriter | null;
  briefSpeakTimeoutMs?: number;
  now?: () => number;
  sleepTimeoutMs?: number;
  sleepGraceMs?: number;
}

const RECENT_BRIEF_CONTEXT_TTL_MS = 10 * 60 * 1000;
const MAX_RECENT_SPOKEN_BRIEFS = 5;
const DEFAULT_BRIEF_SPEAK_TIMEOUT_MS = 90_000;
const RECENT_SEND_SUCCESS_WINDOW_MS = 30_000;

export class VoiceCoordinator {
  readonly clients = new Set<VoiceClient>();
  private readonly cooldownSec: number;
  private readonly pendingBriefs: PendingBriefQueue;
  private readonly createBridge: BridgeFactory | null;
  private readonly synthesizeSpeech: TtsSynthesizer | null;
  private readonly mergeBriefs: BriefMerger | null;
  private readonly history: HistoryWriter | null;
  private readonly briefSpeakTimeoutMs: number;
  private readonly now: () => number;
  private readonly sleepTimeoutMs: number;
  private readonly sleepGraceMs: number;
  private readonly archivedUsage: UsageSnapshot = emptyUsage();
  private activitySeq = 0;

  constructor(options: VoiceCoordinatorOptions) {
    this.cooldownSec = options.cooldownSec;
    this.pendingBriefs = options.pendingBriefs;
    this.createBridge = options.createBridge;
    this.synthesizeSpeech = options.synthesizeSpeech ?? null;
    this.mergeBriefs = options.mergeBriefs ?? null;
    this.history = options.history ?? null;
    this.briefSpeakTimeoutMs = options.briefSpeakTimeoutMs ?? DEFAULT_BRIEF_SPEAK_TIMEOUT_MS;
    this.now = options.now ?? Date.now;
    this.sleepTimeoutMs = options.sleepTimeoutMs ?? 3500;
    this.sleepGraceMs = options.sleepGraceMs ?? 900;
  }

  touch(ws: VoiceClient): void {
    ws.data.lastActiveSeq = ++this.activitySeq;
  }

  addClient(ws: VoiceClient): void {
    this.touch(ws);
    this.clients.add(ws);
  }

  private resetTurnActionTracking(ws: VoiceClient): void {
    ws.data.turnAssistantTranscript = "";
    ws.data.turnSendToAgentAttempts = [];
    ws.data.turnSendOutcomes.clear();
    ws.data.turnPrematureClaimPhrase = null;
  }

  private prunePendingUnconfirmedSends(ws: VoiceClient): void {
    const cutoff = this.now() - RECENT_SEND_SUCCESS_WINDOW_MS;
    ws.data.pendingUnconfirmedSends = ws.data.pendingUnconfirmedSends.filter((a) => (a.timestamp ?? 0) >= cutoff);
  }

  private checkTurnActionConsistency(ws: VoiceClient): void {
    const assistantText = ws.data.turnAssistantTranscript.trim();
    const attempts = [...ws.data.turnSendToAgentAttempts];
    const outcomes = [...ws.data.turnSendOutcomes.values()];
    const prematurePhrase = ws.data.turnPrematureClaimPhrase;
    this.resetTurnActionTracking(ws);
    this.prunePendingUnconfirmedSends(ws);

    const failedOutcomes = outcomes.filter((a) => !a.ok);
    const succeededOutcomes = outcomes.filter((a) => a.ok);
    const claim = assistantText ? detectActionClaim(assistantText) : null;

    if (prematurePhrase && succeededOutcomes.length > 0 && failedOutcomes.length === 0) {
      const message = `模型在 send_to_agent 成功返回前就声称已发送（"${prematurePhrase}"），请核实指令执行顺序。`;
      this.history?.append({
        type: "warning",
        kind: "unverified_send_claim",
        message,
        details: {
          claimKind: "premature",
          matchedPhrase: prematurePhrase,
          assistantText,
          sendAttempts: attempts,
        },
      });
      this.send(ws, {
        type: "warning",
        kind: "unverified_send_claim",
        message,
      });
      return;
    }

    if (!claim) {
      if (failedOutcomes.length === 0 && succeededOutcomes.length > 0) {
        ws.data.pendingUnconfirmedSends.push(...succeededOutcomes);
      }
      return;
    }

    const unacknowledgedFailures = failedOutcomes.filter((f) => !isFailureHonestlyReported(assistantText, f));
    if (unacknowledgedFailures.length === 0) {
      if (succeededOutcomes.length > 0) {
        return;
      }
      if (claim.kind === "completed" && ws.data.pendingUnconfirmedSends.length > 0) {
        ws.data.pendingUnconfirmedSends = [];
        return;
      }
    }

    const failedSummary = unacknowledgedFailures
      .map((f) => `${f.target ?? f.paneId ?? "未知目标"}（${f.reason ?? "未知原因"}）`)
      .join("、");
    const message =
      claim.kind === "promised"
        ? unacknowledgedFailures.length > 0
          ? `模型许诺要发送指令但未成功执行，本轮有 send_to_agent 调用失败：${failedSummary}，相关指令并未送达。`
          : `模型许诺要发送指令但未实际执行，本轮没有调用 send_to_agent，指令并未发出。`
        : unacknowledgedFailures.length > 0
          ? `模型声称已发送，但本轮有 send_to_agent 调用失败：${failedSummary}，相关指令并未送达。`
          : `模型声称已发送，但本轮没有成功的 send_to_agent 调用，指令可能并未送达。`;

    this.history?.append({
      type: "warning",
      kind: "unverified_send_claim",
      message,
      details: {
        claimKind: claim.kind,
        matchedPhrase: claim.phrase,
        assistantText,
        sendAttempts: attempts,
      },
    });
    this.send(ws, {
      type: "warning",
      kind: "unverified_send_claim",
      message,
    });
  }

  removeClient(ws: VoiceClient): void {
    this.flushTranscripts(ws);
    this.resetTurnActionTracking(ws);
    ws.data.pendingUnconfirmedSends = [];
    this.clearTimers(ws);
    ws.data.liveGen += 1;
    ws.data.connecting = false;
    ws.data.activeToolCount = 0;
    if (ws.data.bridge) {
      const old = ws.data.bridge;
      ws.data.bridge = null;
      old.close();
    }
    if (this.clients.delete(ws)) {
      addUsage(this.archivedUsage, ws.data.usageTracker.snapshot());
    }
  }

  send(ws: VoiceClient, payload: ServerMessage): void {
    try {
      ws.send(JSON.stringify(payload));
    } catch {
      // socket closing
    }
  }

  broadcast(payload: ServerMessage): void {
    const raw = JSON.stringify(payload);
    for (const ws of this.clients) {
      try {
        ws.send(raw);
      } catch {
        // ignore dropped client
      }
    }
  }

  broadcastPendingCount(): void {
    this.broadcast({ type: "pending_briefs", count: this.pendingBriefs.size() });
  }

  clearTimers(ws: VoiceClient): void {
    if (ws.data.cooldownTimer) {
      clearTimeout(ws.data.cooldownTimer);
      ws.data.cooldownTimer = null;
    }
    ws.data.cooldownEndsAt = null;
    if (ws.data.sleepTimer) {
      clearTimeout(ws.data.sleepTimer);
      ws.data.sleepTimer = null;
    }
    ws.data.sleepPending = false;
    this.clearSpeakState(ws);
  }

  private clearSpeakState(ws: VoiceClient): void {
    if (ws.data.speakTimeoutTimer) {
      clearTimeout(ws.data.speakTimeoutTimer);
      ws.data.speakTimeoutTimer = null;
    }
    if (ws.data.speakingBrief) {
      ws.data.speakingBrief = false;
      ws.data.activeSpeakId += 1;
    }
  }

  cancelIdleTimers(ws: VoiceClient): void {
    if (ws.data.sleepTimer) {
      clearTimeout(ws.data.sleepTimer);
      ws.data.sleepTimer = null;
    }
    ws.data.sleepPending = false;
    if (ws.data.cooldownTimer) {
      clearTimeout(ws.data.cooldownTimer);
      ws.data.cooldownTimer = null;
    }
    ws.data.cooldownEndsAt = null;
    if (ws.data.voiceMode === "cooldown") {
      ws.data.voiceMode = "active";
      this.send(ws, { type: "voice_state", state: "active", cooldownEndsAt: null, cooldownMs: null });
    }
  }

  enterStandby(ws: VoiceClient, reason?: string): void {
    this.flushTranscripts(ws);
    this.resetTurnActionTracking(ws);
    ws.data.pendingUnconfirmedSends = [];
    this.clearTimers(ws);
    ws.data.activeToolCount = 0;
    ws.data.connecting = false;
    ws.data.liveGen += 1;
    if (ws.data.bridge) {
      const saved = ws.data.bridge.getResumptionState();
      if (saved) ws.data.resumption = saved;
      const old = ws.data.bridge;
      ws.data.bridge = null;
      old.close();
    }
    const nextMode: VoiceMode = ws.data.armed ? "standby" : "idle";
    ws.data.voiceMode = nextMode;
    this.send(ws, { type: "voice_state", state: nextMode, cooldownEndsAt: null, cooldownMs: null, reason });
  }

  startCooldown(ws: VoiceClient): void {
    if (this.cooldownSec <= 0) return;
    if (!ws.data.bridge?.isOpen() || ws.data.activeToolCount > 0) return;
    if (ws.data.cooldownTimer) clearTimeout(ws.data.cooldownTimer);
    const cooldownMs = this.cooldownSec * 1000;
    const endsAt = Date.now() + cooldownMs;
    const gen = ws.data.liveGen;
    ws.data.voiceMode = "cooldown";
    ws.data.cooldownEndsAt = endsAt;
    this.send(ws, { type: "voice_state", state: "cooldown", cooldownEndsAt: endsAt, cooldownMs });
    ws.data.cooldownTimer = setTimeout(() => {
      if (ws.data.liveGen !== gen) return;
      ws.data.cooldownTimer = null;
      ws.data.cooldownEndsAt = null;
      console.log("[whistle] cooldown expired -> entering zero-cost standby");
      this.enterStandby(ws, "cooldown_expired");
    }, cooldownMs);
  }

  private flushTranscripts(ws: VoiceClient, role?: "user" | "assistant"): void {
    if (!role || role === "user") {
      const userText = ws.data.pendingUserTranscript.trim();
      ws.data.pendingUserTranscript = "";
      if (userText) {
        this.history?.append({ type: "user_transcript", text: userText, source: "voice" });
      }
    }
    if (!role || role === "assistant") {
      const assistantText = ws.data.pendingAssistantTranscript.trim();
      ws.data.pendingAssistantTranscript = "";
      if (assistantText) {
        this.history?.append({ type: "assistant_transcript", text: assistantText });
      }
    }
  }

  private recordRecentSpokenBrief(ws: VoiceClient, brief: AgentBrief): void {
    ws.data.recentSpokenBriefs.push(brief);
    while (ws.data.recentSpokenBriefs.length > MAX_RECENT_SPOKEN_BRIEFS) {
      const nonDecisionIdx = ws.data.recentSpokenBriefs.findIndex((b) => !isDecisionBrief(b));
      if (nonDecisionIdx !== -1) {
        ws.data.recentSpokenBriefs.splice(nonDecisionIdx, 1);
      } else {
        ws.data.recentSpokenBriefs.shift();
      }
    }
  }

  private seedRecentBriefContext(ws: VoiceClient, bridge: LiveBridgeLike): void {
    if (!bridge.isOpen() || ws.data.recentSpokenBriefs.length === 0) return;
    const cutoff = this.now() - RECENT_BRIEF_CONTEXT_TTL_MS;
    const fresh = ws.data.recentSpokenBriefs.filter((b) => b.timestamp >= cutoff);
    if (fresh.length === 0) {
      ws.data.recentSpokenBriefs = [];
      return;
    }
    try {
      if (bridge.seedBriefContext(fresh)) {
        ws.data.recentSpokenBriefs = [];
      }
    } catch {
      // Keep context for retry if bridge failed mid-send.
    }
  }

  async speakBriefsToClient(ws: VoiceClient, briefs: AgentBrief[], spokenTextOverride?: string): Promise<boolean> {
    const now = this.now();
    const fresh = briefs.filter((b) => !isBriefTooOldToSpeak(b, now));
    if (fresh.length === 0) return false;

    const sorted = sortBriefsByPriority(fresh);
    if (ws.data.speakTimeoutTimer) {
      clearTimeout(ws.data.speakTimeoutTimer);
      ws.data.speakTimeoutTimer = null;
    }
    const speakId = ++ws.data.activeSpeakId;
    ws.data.speakingBrief = true;
    ws.data.speakTimeoutTimer = setTimeout(() => {
      if (ws.data.activeSpeakId !== speakId || !ws.data.speakingBrief) return;
      console.warn(`[whistle] brief TTS completion timed out (speakId=${speakId}) — advancing backlog`);
      this.handleBriefTtsDone(ws, speakId);
    }, this.briefSpeakTimeoutMs);

    for (const brief of sorted) {
      this.recordRecentSpokenBrief(ws, brief);
    }

    let spokenText: string;
    if (spokenTextOverride !== undefined) {
      spokenText = spokenTextOverride.trim();
    } else if (sorted.length === 1) {
      spokenText = sorted[0]!.spoken.trim();
    } else if (this.mergeBriefs) {
      try {
        spokenText = (await this.mergeBriefs(sorted)).trim() || formatMergedBriefsFallback(sorted);
      } catch {
        spokenText = formatMergedBriefsFallback(sorted);
      }
    } else {
      spokenText = formatMergedBriefsFallback(sorted);
    }

    if (
      !this.clients.has(ws) ||
      ws.data.activeSpeakId !== speakId ||
      ws.data.voiceMode !== "standby" ||
      ws.data.connecting ||
      Boolean(ws.data.bridge?.isOpen())
    ) {
      if (ws.data.activeSpeakId === speakId) this.clearSpeakState(ws);
      return false;
    }

    const listenWindowMs = Math.max(...sorted.map((b) => computeListenWindowMs(b)));

    let audio: TtsAudio | null = null;
    if (this.synthesizeSpeech && spokenText) {
      try {
        audio = await this.synthesizeSpeech(spokenText);
      } catch {
        audio = null;
      }
    }

    if (
      !this.clients.has(ws) ||
      ws.data.activeSpeakId !== speakId ||
      ws.data.voiceMode !== "standby" ||
      ws.data.connecting ||
      Boolean(ws.data.bridge?.isOpen())
    ) {
      if (ws.data.activeSpeakId === speakId) this.clearSpeakState(ws);
      return false;
    }

    this.history?.append({
      type: "brief_spoken",
      speakId,
      mode: "tts",
      paneIds: sorted.map((b) => b.paneId),
      labels: sorted.map((b) => b.label),
      spokenText,
      ttsEngine: audio ? "gemini" : "browser_fallback",
    });

    this.send(ws, {
      type: "speak_brief",
      speakId,
      brief: sorted[0]!,
      briefs: sorted,
      spokenText,
      audio,
      listenWindowMs,
    });
    return true;
  }

  handleBriefTtsDone(ws: VoiceClient, speakId: number): void {
    if (!this.clients.has(ws) || ws.data.activeSpeakId !== speakId) return;
    if (ws.data.speakTimeoutTimer) {
      clearTimeout(ws.data.speakTimeoutTimer);
      ws.data.speakTimeoutTimer = null;
    }
    ws.data.speakingBrief = false;

    if (ws.data.voiceMode !== "standby" || ws.data.connecting || ws.data.bridge?.isOpen()) {
      return;
    }

    const queued = this.pendingBriefs.drain();
    if (queued.length > 0) {
      this.broadcastPendingCount();
    }
    const now = this.now();
    const fresh = queued.filter((b) => !isBriefTooOldToSpeak(b, now));
    if (fresh.length > 0) {
      void this.speakBriefsToClient(ws, fresh);
      return;
    }
    this.send(ws, { type: "brief_tts_idle", speakId });
  }

  deliverPendingBriefsViaTts(ws: VoiceClient): void {
    if (!this.clients.has(ws) || ws.data.voiceMode !== "standby" || ws.data.speakingBrief) return;
    const queued = this.pendingBriefs.drain();
    if (queued.length === 0) return;
    this.broadcastPendingCount();
    const now = this.now();
    const fresh = queued.filter((b) => !isBriefTooOldToSpeak(b, now));
    if (fresh.length === 0) return;
    void this.speakBriefsToClient(ws, fresh);
  }

  private flushPendingBriefs(ws: VoiceClient, bridge: LiveBridgeLike): void {
    if (!bridge.isOpen()) return;
    const queued = this.pendingBriefs.drain();
    if (queued.length === 0) return;
    this.broadcastPendingCount();
    const now = this.now();
    const fresh = sortBriefsByPriority(queued.filter((b) => !isBriefTooOldToSpeak(b, now)));
    if (fresh.length === 0) return;
    try {
      const sent = bridge.announceBriefs(fresh);
      if (sent) {
        this.history?.append({
          type: "brief_spoken",
          mode: "live",
          paneIds: fresh.map((b) => b.paneId),
          labels: fresh.map((b) => b.label),
          spokenText: fresh.map((b) => b.spoken).join(" "),
        });
      } else {
        this.pendingBriefs.requeueIfAbsent(fresh);
        this.broadcastPendingCount();
      }
    } catch {
      this.pendingBriefs.requeueIfAbsent(fresh);
      this.broadcastPendingCount();
    }
  }

  private handleBridgeEvent(ws: VoiceClient, bridge: LiveBridgeLike, gen: number, event: LiveOutboundEvent): void {
    if (ws.data.liveGen !== gen || ws.data.bridge !== bridge || !this.clients.has(ws)) {
      return;
    }

    if (event.type === "tool_call") {
      if (event.status === "running") {
        this.flushTranscripts(ws);
        ws.data.activeToolCount += 1;
        if (event.name !== "sleep_companion") {
          this.cancelIdleTimers(ws);
        }
      } else {
        ws.data.activeToolCount = Math.max(0, ws.data.activeToolCount - 1);
        if (event.name === "send_to_agent") {
          const ok = event.status === "done" && event.result?.["ok"] === true;
          const target = typeof event.args["target"] === "string" ? event.args["target"].trim() : undefined;
          const paneId = typeof event.result?.["pane_id"] === "string" ? event.result["pane_id"] : undefined;
          const label = typeof event.result?.["label"] === "string" ? event.result["label"] : undefined;
          const message =
            typeof event.args["message"] === "string"
              ? event.args["message"].trim()
              : typeof event.result?.["sent"] === "string"
                ? event.result["sent"].trim()
                : undefined;
          const reason =
            typeof event.result?.["reason"] === "string"
              ? event.result["reason"]
              : event.status === "error"
                ? event.summary
                : undefined;
          const attempt: TurnSendAttempt = {
            ...(target ? { target } : {}),
            ...(paneId ? { paneId } : {}),
            ...(label ? { label } : {}),
            ...(message ? { message } : {}),
            ok,
            ...(reason ? { reason } : {}),
            timestamp: this.now(),
          };
          ws.data.turnSendToAgentAttempts.push(attempt);
          if (ok) {
            for (const [existingKey, existing] of ws.data.turnSendOutcomes.entries()) {
              if (!existing.ok && matchesResolvedSend(existing, attempt)) {
                ws.data.turnSendOutcomes.delete(existingKey);
              }
            }
          }
          ws.data.turnSendOutcomes.set(attemptOutcomeKey(attempt), attempt);
        }
        this.history?.append({
          type: "tool_call",
          name: event.name,
          args: event.args,
          status: event.status,
          summary: event.summary,
          result: event.result,
        });
      }
    } else if (event.type === "sleep_requested") {
      ws.data.sleepPending = true;
      if (ws.data.sleepTimer) clearTimeout(ws.data.sleepTimer);
      ws.data.sleepTimer = setTimeout(() => {
        if (ws.data.liveGen === gen && ws.data.sleepPending) {
          console.log(`[whistle] sleep_companion timeout -> entering standby`);
          this.enterStandby(ws, event.reason ?? "sleep_tool");
        }
      }, this.sleepTimeoutMs);
    } else if (event.type === "turn_complete") {
      if (event.interactionStatus === "IN_PROGRESS") {
        // Model is still performing background reasoning; keep session active.
      } else {
        this.flushTranscripts(ws);
        this.checkTurnActionConsistency(ws);
        if (ws.data.sleepPending) {
          // Brief grace period so final audio chunks finish playing on the client.
          if (ws.data.sleepTimer) clearTimeout(ws.data.sleepTimer);
          ws.data.sleepTimer = setTimeout(() => {
            if (ws.data.liveGen === gen && ws.data.sleepPending) {
              this.enterStandby(ws, "sleep_tool");
            }
          }, this.sleepGraceMs);
        } else {
          this.startCooldown(ws);
        }
      }
    } else if (event.type === "interrupted") {
      this.flushTranscripts(ws);
      this.resetTurnActionTracking(ws);
      ws.data.pendingUnconfirmedSends = [];
      this.cancelIdleTimers(ws);
    } else if (event.type === "transcript") {
      if (event.role === "user") {
        this.flushTranscripts(ws, "assistant");
        if (ws.data.turnAssistantTranscript || ws.data.turnSendToAgentAttempts.length > 0) {
          this.resetTurnActionTracking(ws);
        }
        ws.data.pendingUnconfirmedSends = [];
        ws.data.pendingUserTranscript += event.text;
        this.cancelIdleTimers(ws);
      } else {
        this.flushTranscripts(ws, "user");
        ws.data.pendingAssistantTranscript += event.text;
        ws.data.turnAssistantTranscript += event.text;
        if (!ws.data.turnPrematureClaimPhrase) {
          this.prunePendingUnconfirmedSends(ws);
          const hasSuccessSoFar =
            ws.data.pendingUnconfirmedSends.length > 0 ||
            [...ws.data.turnSendOutcomes.values()].some((a) => a.ok);
          if (!hasSuccessSoFar) {
            const c = detectActionClaim(ws.data.turnAssistantTranscript);
            if (c && c.kind === "completed") {
              ws.data.turnPrematureClaimPhrase = c.phrase;
            }
          }
        }
      }
    } else if (event.type === "live_closed") {
      this.flushTranscripts(ws);
      this.resetTurnActionTracking(ws);
      ws.data.pendingUnconfirmedSends = [];
      this.clearTimers(ws);
      ws.data.bridge = null;
      ws.data.connecting = false;
      ws.data.activeToolCount = 0;
      ws.data.voiceMode = ws.data.armed ? "standby" : "idle";
      this.send(ws, event);
      this.send(ws, {
        type: "voice_state",
        state: ws.data.voiceMode,
        cooldownEndsAt: null,
        cooldownMs: null,
        reason: event.reason,
      });
      return;
    }

    this.send(ws, event);
  }

  async openLiveForClient(ws: VoiceClient): Promise<void> {
    if (!this.createBridge) {
      this.send(ws, { type: "error", message: "GEMINI_API_KEY is not set in .env" });
      return;
    }
    if (!this.clients.has(ws)) return;
    ws.data.armed = true;
    this.clearTimers(ws);

    if (ws.data.bridge?.isOpen()) {
      ws.data.voiceMode = "active";
      this.send(ws, { type: "voice_state", state: "active", cooldownEndsAt: null, cooldownMs: null });
      this.seedRecentBriefContext(ws, ws.data.bridge);
      this.flushPendingBriefs(ws, ws.data.bridge);
      return;
    }

    if (ws.data.connecting) return;
    ws.data.connecting = true;
    const gen = ++ws.data.liveGen;

    const bridge = this.createBridge(
      (event) => {
        this.handleBridgeEvent(ws, bridge, gen, event);
      },
      {
        pace: ws.data.pace,
        resumption: ws.data.resumption,
        usageTracker: ws.data.usageTracker,
        onResumptionUpdate: (state) => {
          if (ws.data.liveGen !== gen || ws.data.bridge !== bridge) return;
          ws.data.resumption = state;
        },
        onReconnected: () => {
          if (ws.data.liveGen !== gen || ws.data.bridge !== bridge || !this.clients.has(ws)) return;
          if (this.pendingBriefs.size() > 0 && bridge.isOpen()) {
            this.cancelIdleTimers(ws);
            this.flushPendingBriefs(ws, bridge);
          }
        },
      },
    );

    ws.data.bridge = bridge;
    try {
      await bridge.connect();
      if (ws.data.liveGen !== gen || ws.data.bridge !== bridge || !this.clients.has(ws) || !bridge.isOpen()) {
        return;
      }
      ws.data.connecting = false;
      ws.data.voiceMode = "active";
      this.send(ws, { type: "voice_state", state: "active", cooldownEndsAt: null, cooldownMs: null });
      this.send(ws, { type: "usage", usage: ws.data.usageTracker.snapshot() });
      this.seedRecentBriefContext(ws, bridge);
      this.flushPendingBriefs(ws, bridge);
    } catch (err) {
      if (ws.data.liveGen !== gen || ws.data.bridge !== bridge) {
        return;
      }
      ws.data.bridge = null;
      ws.data.connecting = false;
      ws.data.voiceMode = ws.data.armed ? "standby" : "idle";
      this.send(ws, { type: "error", message: err instanceof Error ? err.message : String(err) });
      this.send(ws, {
        type: "voice_state",
        state: ws.data.voiceMode,
        cooldownEndsAt: null,
        cooldownMs: null,
        reason: "connect_failed",
      });
    }
  }

  deliverBrief(brief: AgentBrief): void {
    this.broadcast({ type: "brief", brief });
    this.history?.append({
      type: "brief",
      paneId: brief.paneId,
      label: brief.label,
      status: brief.status,
      headline: brief.headline,
      spoken: brief.spoken,
      decision: brief.decision,
      ...(brief.backgroundTasks?.length ? { backgroundTasks: brief.backgroundTasks } : {}),
      model: brief.model,
      briefTimestamp: brief.timestamp,
    });

    if (isBriefTooOldToSpeak(brief, this.now())) {
      console.log(`[whistle] brief for ${brief.paneId} is older than 2h — displayed only, not spoken`);
      return;
    }

    const target = selectBriefDeliveryTarget(this.clients);
    if (target.kind === "open") {
      this.cancelIdleTimers(target.client);
      try {
        const sent = target.client.data.bridge!.announceBrief(brief);
        if (sent) {
          this.history?.append({
            type: "brief_spoken",
            mode: "live",
            paneIds: [brief.paneId],
            labels: [brief.label],
            spokenText: brief.spoken,
          });
          return;
        }
      } catch {
        // Fall through to queue if send fails on closing socket.
      }
    }

    if (target.kind === "standby") {
      void this.speakBriefsToClient(target.client, [brief]);
      return;
    }

    this.pendingBriefs.enqueue(brief);
    this.broadcastPendingCount();

    if (target.kind === "connecting" || target.kind === "speaking") {
      return;
    }

    console.log(
      `[whistle] no active/standby client — queued brief for ${brief.paneId} (pending=${this.pendingBriefs.size()})`,
    );
  }

  dispatchRemoteCommand(action: "toggle" | "start" | "stop"): { ok: boolean; targeted: number } {
    if (this.clients.size === 0) {
      return { ok: false, targeted: 0 };
    }
    const targets = selectRemoteCommandTargets(this.clients, action);
    for (const ws of targets) {
      this.send(ws, { type: "remote_command", action });
    }
    return { ok: true, targeted: targets.length };
  }

  handleAudio(ws: VoiceClient, data: string, speech?: boolean): void {
    if (speech !== false) {
      this.touch(ws);
      this.cancelIdleTimers(ws);
    }
    ws.data.bridge?.pushAudio(data);
  }

  handleText(ws: VoiceClient, text: string): void {
    this.touch(ws);
    this.cancelIdleTimers(ws);
    const trimmed = text.trim();
    if (trimmed) {
      this.flushTranscripts(ws);
      this.resetTurnActionTracking(ws);
      ws.data.pendingUnconfirmedSends = [];
      this.history?.append({ type: "user_transcript", text: trimmed, source: "text" });
    }
    ws.data.bridge?.sendText(text);
  }

  getAggregatedUsage(): UsageSnapshot {
    const total: UsageSnapshot = { ...this.archivedUsage };
    for (const ws of this.clients) {
      addUsage(total, ws.data.usageTracker.snapshot());
    }
    return total;
  }
}

export function createServerApp(config: WhistleConfig, deps?: { herdr?: AgentRuntime }) {
  const ai = config.geminiApiKey
    ? new GoogleGenAI({
        apiKey: config.geminiApiKey,
        httpOptions: { apiVersion: config.apiVersion },
      })
    : null;
  const herdr = deps?.herdr ?? createRuntime(config);
  const briefGate = new BriefGate(3000);
  const pendingBriefs = new PendingBriefQueue(20);
  const history = config.historyDir
    ? new JsonlHistoryLogger({
        dir: config.historyDir,
        redactValues: config.geminiApiKey ? [config.geminiApiKey] : [],
      })
    : null;
  const hub = new VoiceCoordinator({
    cooldownSec: config.cooldownSec,
    pendingBriefs,
    createBridge: ai ? (emit, options) => new LiveBridge(ai, config, herdr, emit, options) : null,
    synthesizeSpeech: ai ? (text) => synthesizeBriefSpeech(ai, config, text) : null,
    mergeBriefs: ai ? (briefs) => mergeBriefsForSpeech(ai, config, briefs) : null,
    history,
  });
  let lastHerdrError: string | undefined;

  const publicConfig: PublicConfig = {
    runtime: herdr.kind,
    liveModel: config.liveModel,
    summaryModel: config.summaryModel,
    ttsModel: config.ttsModel,
    speechPace: config.speechPace,
    cooldownSec: config.cooldownSec,
    language: config.language,
    hasApiKey: Boolean(config.geminiApiKey),
  };

  const broadcastStatus = () => {
    hub.broadcast({
      type: "status",
      herdrConnected: herdr.isConnected(),
      herdrError: lastHerdrError,
      agents: filterAgentTerminals(herdr.getCachedAgents()),
      busyPanes: briefGate.busyPanes(),
      pendingBriefs: pendingBriefs.size(),
      config: publicConfig,
    });
  };

  const broadcastBriefState = () => {
    hub.broadcast({ type: "brief_state", busyPanes: briefGate.busyPanes() });
  };

  async function briefAndAnnounce(agent: HerdrAgent, reason: "done" | "blocked"): Promise<AgentBrief | null> {
    if (!ai) {
      throw new Error("GEMINI_API_KEY is not configured");
    }
    if (!briefGate.tryAcquire(agent.pane_id)) {
      return null;
    }
    broadcastBriefState();
    try {
      const raw = await herdr.readAgent(agent.pane_id, 180);
      const brief = await summarizeAgentOutput(ai, config, agent, reason, raw);
      hub.deliverBrief(brief);
      return brief;
    } finally {
      briefGate.release(agent.pane_id);
      broadcastBriefState();
    }
  }

  herdr.start({
    onConnectionChange: (connected, error) => {
      lastHerdrError = connected ? undefined : error;
      if (connected) console.log(`[whistle] connected to ${herdr.kind}`);
      else if (error) console.warn(`[whistle] ${herdr.kind} disconnected: ${error}`);
      broadcastStatus();
    },
    onAgentsChange: (agents) => {
      broadcastStatus();
      const aiAgents = filterAgentTerminals(agents);
      for (const ws of hub.clients) {
        ws.data.bridge?.updateRoster(aiAgents);
      }
    },
    onAgentReady: ({ agent, reason }) => {
      console.log(`[whistle] agent ${agent.pane_id} -> ${reason}`);
      if (!ai) return;
      void briefAndAnnounce(agent, reason).catch((err) => {
        console.warn("[whistle] brief failed:", err);
      });
    },
  });

  const indexPath = join(import.meta.dir, "..", "public", "index.html");

  async function handleFetch(
    req: Request,
    srv?: { upgrade: (r: Request, opts: { data: ClientSocketData }) => boolean },
  ): Promise<Response | undefined> {
      const url = new URL(req.url);

      if (url.pathname === "/ws") {
        if (
          srv?.upgrade(req, {
            data: createClientSocketData(config.speechPace),
          })
        ) {
          return undefined;
        }
        return new Response("WebSocket upgrade failed", { status: 400 });
      }

      if (req.method === "GET" && url.pathname === "/api/health") {
        return Response.json({
          ok: true,
          herdrConnected: herdr.isConnected(),
          herdrSocket: config.herdrSocket,
          agents: filterAgentTerminals(herdr.getCachedAgents()).length,
          clients: hub.clients.size,
          pendingBriefs: pendingBriefs.size(),
          ...publicConfig,
        });
      }

      if (req.method === "GET" && url.pathname === "/api/usage") {
        return Response.json({ clients: hub.clients.size, usage: hub.getAggregatedUsage() });
      }

      if (req.method === "GET" && url.pathname === "/api/agents") {
        try {
          const agents = herdr.isConnected() ? filterAgentTerminals(await herdr.listAgents()) : [];
          return Response.json({ connected: herdr.isConnected(), agents });
        } catch (err) {
          return Response.json({ connected: false, error: String(err), agents: [] }, { status: 503 });
        }
      }

      // Local shortcut endpoints for Raycast / Hammerspoon / curl (no browser window switch needed).
      if (
        req.method === "POST" &&
        (url.pathname === "/api/voice/toggle" || url.pathname === "/api/voice/start" || url.pathname === "/api/voice/stop")
      ) {
        const action =
          url.pathname === "/api/voice/start"
            ? "start"
            : url.pathname === "/api/voice/stop"
              ? "stop"
              : "toggle";
        const result = hub.dispatchRemoteCommand(action);
        if (!result.ok) {
          return Response.json(
            { ok: false, action, clients: 0, error: "No whistle browser tab is currently connected." },
            { status: 409 },
          );
        }
        return Response.json({ ok: true, action, clients: hub.clients.size, targeted: result.targeted });
      }

      const briefMatch = /^\/api\/agents\/([^/]+)\/brief$/.exec(url.pathname);
      if (briefMatch && req.method === "POST") {
        const paneId = decodeURIComponent(briefMatch[1] ?? "");
        const agent = herdr.getAgent(paneId);
        if (!agent) return Response.json({ error: `Agent not found: ${paneId}` }, { status: 404 });
        if (!isAgentTerminal(agent)) {
          return Response.json({ error: `Target is not an AI agent: ${paneId}` }, { status: 400 });
        }
        try {
          const reason = agent.agent_status === "blocked" ? "blocked" : "done";
          const brief = await briefAndAnnounce(agent, reason);
          if (!brief) return Response.json({ skipped: true, reason: "debounced" }, { status: 202 });
          return Response.json({ brief });
        } catch (err) {
          return Response.json({ error: err instanceof Error ? err.message : String(err) }, { status: 500 });
        }
      }

      if (url.pathname === "/" || url.pathname === "/index.html") {
        return new Response(Bun.file(indexPath), {
          headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
        });
      }

      return new Response("Not Found", { status: 404 });
  }

  const websocket = {
      open(ws: VoiceClient) {
        hub.addClient(ws);
        hub.send(ws, {
          type: "status",
          herdrConnected: herdr.isConnected(),
          herdrError: lastHerdrError,
          agents: filterAgentTerminals(herdr.getCachedAgents()),
          busyPanes: briefGate.busyPanes(),
          pendingBriefs: pendingBriefs.size(),
          config: publicConfig,
        });
        hub.send(ws, { type: "voice_state", state: ws.data.voiceMode });
        hub.send(ws, { type: "usage", usage: ws.data.usageTracker.snapshot() });
      },
      async message(ws: VoiceClient, raw: string | Buffer) {
        let msg: ClientMessage;
        try {
          msg = JSON.parse(typeof raw === "string" ? raw : Buffer.from(raw).toString("utf8")) as ClientMessage;
        } catch {
          return;
        }

        if (msg.type === "arm_standby") {
          hub.touch(ws);
          if (msg.pace) ws.data.pace = parseSpeechPace(msg.pace, ws.data.pace);
          ws.data.armed = true;
          hub.enterStandby(ws, "armed");
          hub.deliverPendingBriefsViaTts(ws);
          return;
        }

        if (msg.type === "disarm" || msg.type === "stop_call") {
          hub.touch(ws);
          ws.data.armed = false;
          hub.enterStandby(ws, "user_stopped");
          hub.send(ws, { type: "live_closed", reason: "user_stopped" });
          return;
        }

        if (msg.type === "enter_standby") {
          hub.touch(ws);
          ws.data.armed = true;
          hub.enterStandby(ws, msg.reason ?? "user_standby");
          return;
        }

        if (msg.type === "start_call") {
          hub.touch(ws);
          if (msg.pace) ws.data.pace = parseSpeechPace(msg.pace, ws.data.pace);
          await hub.openLiveForClient(ws);
          return;
        }

        if (msg.type === "set_pace") {
          hub.touch(ws);
          ws.data.pace = parseSpeechPace(msg.pace, ws.data.pace);
          ws.data.bridge?.setPace(ws.data.pace);
          return;
        }

        if (msg.type === "audio") {
          hub.handleAudio(ws, msg.data, msg.speech);
          return;
        }

        if (msg.type === "audio_end") {
          ws.data.bridge?.endAudio();
          return;
        }

        if (msg.type === "text") {
          hub.handleText(ws, msg.text);
          return;
        }

        if (msg.type === "brief_tts_done") {
          hub.handleBriefTtsDone(ws, Number(msg.speakId));
          return;
        }

        if (msg.type === "brief_agent") {
          hub.touch(ws);
          const agent = herdr.getAgent(msg.paneId);
          if (!agent) {
            hub.send(ws, { type: "error", message: `Agent not found: ${msg.paneId}` });
            return;
          }
          if (!isAgentTerminal(agent)) {
            hub.send(ws, { type: "error", message: `Target is not an AI agent: ${msg.paneId}` });
            return;
          }
          try {
            await briefAndAnnounce(agent, agent.agent_status === "blocked" ? "blocked" : "done");
          } catch (err) {
            hub.send(ws, { type: "error", message: err instanceof Error ? err.message : String(err) });
          }
        }
      },
      close(ws: VoiceClient) {
        hub.removeClient(ws);
      },
  };

  const stopApp = () => {
    for (const ws of [...hub.clients]) {
      hub.removeClient(ws);
      if (typeof (ws as ServerWebSocket<ClientSocketData>).close === "function") {
        (ws as ServerWebSocket<ClientSocketData>).close();
      }
    }
    herdr.stop();
  };

  return { handleFetch, websocket, runtimeKind: herdr.kind, stop: stopApp };
}

export function startServer(config: WhistleConfig, deps?: { herdr?: AgentRuntime }) {
  const app = createServerApp(config, deps);
  const server = Bun.serve<ClientSocketData>({
    hostname: config.host,
    port: config.port,
    fetch(req, srv) {
      return app.handleFetch(req, srv);
    },
    websocket: app.websocket,
  });

  const stop = () => {
    app.stop();
    server.stop(true);
  };

  return { server, runtimeKind: app.runtimeKind, stop };
}
