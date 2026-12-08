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

const PLACEHOLDER_DECISIONS = new Set(["等待确认", "需要查看详情"]);

function hasExplicitProposal(brief: Pick<AgentBrief, "decision" | "model">): boolean {
  const decision = brief.decision?.trim();
  if (!decision) return false;
  if (PLACEHOLDER_DECISIONS.has(decision)) return false;
  if (brief.model === "none" || brief.model.endsWith("(fallback)")) return false;
  return true;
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

export interface SendReceiptItem {
  callId: string;
  target: string;
  paneId?: string;
  label: string;
  message?: string;
  ok: boolean;
  reason?: string;
}

export interface InFlightSendCall {
  callId: string;
  target: string;
  message?: string;
  startedAt: number;
  pendingSendId?: string;
}

export interface ActiveProposal {
  id: string;
  paneId: string;
  label: string;
  summary: string;
  createdAt: number;
}

export interface PendingSendRequest {
  id: string;
  proposalId?: string;
  paneId: string;
  label: string;
  proposalSummary: string;
  userText: string;
  createdAt: number;
  boundCallIds: string[];
  called: boolean;
}

export interface RecentSpokenBrief {
  brief: AgentBrief;
  spokenAt: number;
  speakId?: number;
}

export interface PendingBriefPlayback {
  speakId: number;
  briefs: AgentBrief[];
  queueAdvanced: boolean;
  completedAt: number | null;
}

export function formatSendFailureReason(reason?: string): string {
  const trimmed = reason?.trim();
  if (!trimmed) return "未知原因";
  if (trimmed === "not_found") return "找不到目标";
  if (trimmed === "ambiguous") return "有多个同名目标";
  if (trimmed === "target and message are required") return "缺少目标或内容";
  return trimmed;
}

export function formatSendReceiptSpeech(items: readonly SendReceiptItem[]): string {
  if (items.length === 0) return "";
  if (items.length === 1) {
    const item = items[0]!;
    if (item.ok) {
      return `已发到 ${item.label}`;
    }
    return `发到 ${item.label} 失败，${formatSendFailureReason(item.reason)}`;
  }
  return items
    .map((item) =>
      item.ok
        ? `已发到 ${item.label}`
        : `发到 ${item.label} 失败，${formatSendFailureReason(item.reason)}`,
    )
    .join("；");
}

const PROPOSAL_REJECT_RE =
  /(?:不要|不用|不行|不同意|先别|别发|别改|别修|别动|算了|取消|跳过|不改了|不修了|不发了|不合并)/;

const PROPOSAL_EXACT_APPROVAL_RE =
  /^(?:好|好的|好啊|好呀|好吧|行|行的|行吧|可以|可以的|可以吧|同意|没问题|确认|批准|就这么办|照办|开始吧|执行吧|继续吧|发吧|发过去|发过去吧|发给[它他]吧?|去改|去改吧|去修改|去修改吧|去修|去修吧|去执行|去执行吧|去做吧|合并吧|改吧|修吧)$/;

export function classifyProposalResponse(text: string): "approve" | "reject" | "other" {
  const raw = text.trim();
  if (!raw || /[?？]/.test(raw)) return "other";
  if (PROPOSAL_REJECT_RE.test(raw)) return "reject";
  const normalized = raw.replace(/[。！!，,、.\s]+$/g, "").trim();
  if (!normalized) return "other";
  if (PROPOSAL_EXACT_APPROVAL_RE.test(normalized)) {
    return "approve";
  }
  return "other";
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
  recentSpokenBriefs: RecentSpokenBrief[];
  spokenBriefRecords: Map<number, PendingBriefPlayback>;
  speakingBrief: boolean;
  activeSpeakId: number;
  speakTimeoutTimer: ReturnType<typeof setTimeout> | null;
  pendingUserTranscript: string;
  pendingAssistantTranscript: string;
  inFlightSendCalls: Map<string, InFlightSendCall>;
  pendingReceiptItems: SendReceiptItem[];
  receiptBatchScheduled: boolean;
  receiptFlushTimer: ReturnType<typeof setTimeout> | null;
  receiptDispatchChain: Promise<void>;
  nextReceiptId: number;
  nextFallbackSendCallSeq: number;
  nextProposalSeq: number;
  nextPendingSendSeq: number;
  activeProposal: ActiveProposal | null;
  pendingSend: PendingSendRequest | null;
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
    spokenBriefRecords: new Map(),
    speakingBrief: false,
    activeSpeakId: 0,
    speakTimeoutTimer: null,
    pendingUserTranscript: "",
    pendingAssistantTranscript: "",
    inFlightSendCalls: new Map(),
    pendingReceiptItems: [],
    receiptBatchScheduled: false,
    receiptFlushTimer: null,
    receiptDispatchChain: Promise.resolve(),
    nextReceiptId: 0,
    nextFallbackSendCallSeq: 0,
    nextProposalSeq: 0,
    nextPendingSendSeq: 0,
    activeProposal: null,
    pendingSend: null,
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
  | {
      type: "send_receipt";
      receiptId: number;
      items: SendReceiptItem[];
      spokenText: string;
      audio: TtsAudio | null;
      audioPending?: boolean;
    }
  | {
      type: "send_receipt_audio";
      receiptId: number;
      audio: TtsAudio | null;
    }
  | {
      type: "warning";
      kind: string;
      message: string;
      spokenText?: string;
      audio?: TtsAudio | null;
    }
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
  receiptBatchWaitMs?: number;
  now?: () => number;
  sleepTimeoutMs?: number;
  sleepGraceMs?: number;
}

const RECENT_BRIEF_CONTEXT_TTL_MS = 10 * 60 * 1000;
const MAX_RECENT_SPOKEN_BRIEFS = 5;
const DEFAULT_BRIEF_SPEAK_TIMEOUT_MS = 90_000;
const DEFAULT_RECEIPT_BATCH_WAIT_MS = 1500;

export class VoiceCoordinator {
  readonly clients = new Set<VoiceClient>();
  private readonly cooldownSec: number;
  private readonly pendingBriefs: PendingBriefQueue;
  private readonly createBridge: BridgeFactory | null;
  private readonly synthesizeSpeech: TtsSynthesizer | null;
  private readonly mergeBriefs: BriefMerger | null;
  private readonly history: HistoryWriter | null;
  private readonly briefSpeakTimeoutMs: number;
  private readonly receiptBatchWaitMs: number;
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
    this.receiptBatchWaitMs = options.receiptBatchWaitMs ?? DEFAULT_RECEIPT_BATCH_WAIT_MS;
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

  private clearProposalState(ws: VoiceClient): void {
    ws.data.activeProposal = null;
    ws.data.pendingSend = null;
  }

  private settleReceiptsOnSessionEnd(ws: VoiceClient): void {
    this.clearProposalState(ws);
    if (ws.data.pendingReceiptItems.length > 0) {
      this.flushPendingReceipts(ws);
    }
  }

  registerPendingSend(
    ws: VoiceClient,
    req: { paneId: string; label: string; proposalSummary: string; userText: string; proposalId?: string },
  ): PendingSendRequest {
    const pending: PendingSendRequest = {
      id: `pending-${++ws.data.nextPendingSendSeq}`,
      ...(req.proposalId ? { proposalId: req.proposalId } : {}),
      paneId: req.paneId,
      label: req.label,
      proposalSummary: req.proposalSummary,
      userText: req.userText,
      createdAt: this.now(),
      boundCallIds: [],
      called: false,
    };
    ws.data.pendingSend = pending;
    return pending;
  }

  private setActiveProposalFromBriefs(
    ws: VoiceClient,
    briefs: readonly AgentBrief[],
    createdAt = this.now(),
  ): void {
    for (let i = briefs.length - 1; i >= 0; i--) {
      const b = briefs[i]!;
      if (hasExplicitProposal(b)) {
        ws.data.activeProposal = {
          id: `prop-${++ws.data.nextProposalSeq}`,
          paneId: b.paneId,
          label: b.label,
          summary: b.decision!.trim(),
          createdAt,
        };
        return;
      }
    }
  }

  private onUserUtterance(ws: VoiceClient, userText: string): void {
    const proposal = ws.data.activeProposal;
    if (!proposal) return;
    if (this.now() - proposal.createdAt > RECENT_BRIEF_CONTEXT_TTL_MS) {
      ws.data.activeProposal = null;
      return;
    }
    const kind = classifyProposalResponse(userText);
    if (kind === "reject") {
      ws.data.activeProposal = null;
      ws.data.pendingSend = null;
      return;
    }
    if (kind === "approve") {
      this.registerPendingSend(ws, {
        proposalId: proposal.id,
        paneId: proposal.paneId,
        label: proposal.label,
        proposalSummary: proposal.summary,
        userText,
      });
    }
  }

  private handleSendToAgentResult(
    ws: VoiceClient,
    event: Extract<LiveOutboundEvent, { type: "tool_call" }>,
  ): void {
    let callId = event.callId?.trim();
    let inFlight: InFlightSendCall | undefined;
    if (callId) {
      inFlight = ws.data.inFlightSendCalls.get(callId);
      if (inFlight) ws.data.inFlightSendCalls.delete(callId);
    } else {
      const argTarget = typeof event.args["target"] === "string" ? event.args["target"].trim() : "";
      const argMsg = typeof event.args["message"] === "string" ? event.args["message"].trim() : undefined;
      for (const [id, item] of ws.data.inFlightSendCalls.entries()) {
        if (item.target === argTarget && (!argMsg || item.message === argMsg)) {
          callId = id;
          inFlight = item;
          ws.data.inFlightSendCalls.delete(id);
          break;
        }
      }
      if (!callId) {
        callId = `send-${++ws.data.nextFallbackSendCallSeq}`;
      }
    }

    if (inFlight) {
      if (inFlight.pendingSendId && ws.data.pendingSend?.id === inFlight.pendingSendId) {
        ws.data.pendingSend.called = true;
      }
    } else {
      if (ws.data.pendingSend) {
        if (!ws.data.pendingSend.boundCallIds.includes(callId)) {
          ws.data.pendingSend.boundCallIds.push(callId);
        }
        ws.data.pendingSend.called = true;
      }
      ws.data.activeProposal = null;
    }

    const ok = event.status === "done" && event.result?.["ok"] === true;
    const target =
      (typeof event.args["target"] === "string" ? event.args["target"].trim() : "") ||
      (typeof event.result?.["target"] === "string" ? event.result["target"].trim() : "") ||
      inFlight?.target ||
      "";
    const paneId = typeof event.result?.["pane_id"] === "string" ? event.result["pane_id"].trim() : undefined;
    const label =
      (typeof event.result?.["label"] === "string" ? event.result["label"].trim() : "") ||
      paneId ||
      target ||
      "未知目标";
    const message =
      (typeof event.args["message"] === "string" ? event.args["message"].trim() : "") ||
      (typeof event.result?.["sent"] === "string" ? event.result["sent"].trim() : "") ||
      inFlight?.message ||
      undefined;
    const reason = !ok
      ? typeof event.result?.["reason"] === "string"
        ? event.result["reason"].trim()
        : event.summary?.trim() || "未知原因"
      : undefined;

    const receiptItem: SendReceiptItem = {
      callId,
      target: target || paneId || label,
      ...(paneId ? { paneId } : {}),
      label,
      ...(message ? { message } : {}),
      ok,
      ...(reason ? { reason } : {}),
    };

    ws.data.pendingReceiptItems.push(receiptItem);
    this.scheduleReceiptFlush(ws);
  }

  private scheduleReceiptFlush(ws: VoiceClient): void {
    if (ws.data.inFlightSendCalls.size === 0) {
      if (ws.data.receiptFlushTimer) {
        clearTimeout(ws.data.receiptFlushTimer);
        ws.data.receiptFlushTimer = null;
      }
      if (!ws.data.receiptBatchScheduled) {
        ws.data.receiptBatchScheduled = true;
        queueMicrotask(() => {
          ws.data.receiptBatchScheduled = false;
          if (ws.data.inFlightSendCalls.size === 0 && ws.data.pendingReceiptItems.length > 0) {
            this.flushPendingReceipts(ws);
          }
        });
      }
      return;
    }

    if (!ws.data.receiptFlushTimer) {
      ws.data.receiptFlushTimer = setTimeout(() => {
        ws.data.receiptFlushTimer = null;
        if (ws.data.pendingReceiptItems.length > 0) {
          this.flushPendingReceipts(ws);
        }
      }, this.receiptBatchWaitMs);
    }
  }

  private flushPendingReceipts(ws: VoiceClient): void {
    if (ws.data.receiptFlushTimer) {
      clearTimeout(ws.data.receiptFlushTimer);
      ws.data.receiptFlushTimer = null;
    }
    const items = ws.data.pendingReceiptItems.splice(0, ws.data.pendingReceiptItems.length);
    if (items.length === 0) return;

    const receiptId = ++ws.data.nextReceiptId;
    const spokenText = formatSendReceiptSpeech(items);
    const clientConnected = this.clients.has(ws);
    const audioPending = Boolean(clientConnected && this.synthesizeSpeech && spokenText);

    this.history?.append({
      type: "send_receipt",
      receiptId,
      items,
      spokenText,
      ...(!audioPending ? { ttsEngine: "browser_fallback" as const } : {}),
    });
    if (clientConnected) {
      this.send(ws, {
        type: "send_receipt",
        receiptId,
        items,
        spokenText,
        audio: null,
        audioPending,
      });
    }

    if (!audioPending) return;

    ws.data.receiptDispatchChain = ws.data.receiptDispatchChain
      .then(async () => {
        if (!this.clients.has(ws)) return;
        let audio: TtsAudio | null = null;
        try {
          audio = await this.synthesizeSpeech!(spokenText);
        } catch {
          audio = null;
        }
        if (!this.clients.has(ws)) return;
        this.history?.append({
          type: "send_receipt_audio",
          receiptId,
          ttsEngine: audio ? "gemini" : "browser_fallback",
        });
        this.send(ws, {
          type: "send_receipt_audio",
          receiptId,
          audio,
        });
      })
      .catch(() => {
        // Never break the per-client dispatch chain.
      });
  }

  private emitUnfulfilledPendingSendWarning(ws: VoiceClient, pending: PendingSendRequest): void {
    const spokenText = "这条没有发出";
    const message = `这条没有发出（目标：${pending.label}，已确认「${pending.userText}」，但本轮未调用 send_to_agent）。`;
    this.history?.append({
      type: "warning",
      kind: "pending_send_not_dispatched",
      message,
      details: {
        pendingSendId: pending.id,
        ...(pending.proposalId ? { proposalId: pending.proposalId } : {}),
        paneId: pending.paneId,
        label: pending.label,
        proposalSummary: pending.proposalSummary,
        userText: pending.userText,
      },
    });

    if (!this.synthesizeSpeech) {
      this.send(ws, {
        type: "warning",
        kind: "pending_send_not_dispatched",
        message,
        spokenText,
        audio: null,
      });
      return;
    }

    ws.data.receiptDispatchChain = ws.data.receiptDispatchChain
      .then(async () => {
        if (!this.clients.has(ws)) return;
        let audio: TtsAudio | null = null;
        try {
          audio = await this.synthesizeSpeech!(spokenText);
        } catch {
          audio = null;
        }
        if (!this.clients.has(ws)) return;
        this.send(ws, {
          type: "warning",
          kind: "pending_send_not_dispatched",
          message,
          spokenText,
          audio,
        });
      })
      .catch(() => {
        // Never break the per-client dispatch chain.
      });
  }

  removeClient(ws: VoiceClient): void {
    this.flushTranscripts(ws);
    if (this.clients.delete(ws)) {
      addUsage(this.archivedUsage, ws.data.usageTracker.snapshot());
    }
    this.settleReceiptsOnSessionEnd(ws);
    if (ws.data.receiptFlushTimer) {
      clearTimeout(ws.data.receiptFlushTimer);
      ws.data.receiptFlushTimer = null;
    }
    this.clearTimers(ws);
    ws.data.liveGen += 1;
    ws.data.connecting = false;
    ws.data.activeToolCount = 0;
    if (ws.data.bridge) {
      const old = ws.data.bridge;
      ws.data.bridge = null;
      old.close();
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
      const activeRecord = ws.data.spokenBriefRecords.get(ws.data.activeSpeakId);
      if (activeRecord) activeRecord.queueAdvanced = true;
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
    this.settleReceiptsOnSessionEnd(ws);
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
        this.onUserUtterance(ws, userText);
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

  private recordRecentSpokenBrief(ws: VoiceClient, brief: AgentBrief, spokenAt = this.now(), speakId?: number): void {
    const cutoff = this.now() - RECENT_BRIEF_CONTEXT_TTL_MS;
    ws.data.recentSpokenBriefs = ws.data.recentSpokenBriefs.filter((item) => item.spokenAt >= cutoff);
    ws.data.recentSpokenBriefs.push({
      brief,
      spokenAt,
      ...(speakId !== undefined ? { speakId } : {}),
    });
    while (ws.data.recentSpokenBriefs.length > MAX_RECENT_SPOKEN_BRIEFS) {
      const nonDecisionIdx = ws.data.recentSpokenBriefs.findIndex((item) => !isDecisionBrief(item.brief));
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
    const freshEntries = ws.data.recentSpokenBriefs.filter((item) => item.spokenAt >= cutoff);
    if (freshEntries.length === 0) {
      ws.data.recentSpokenBriefs = [];
      return;
    }
    const freshBriefs = freshEntries.map((item) => item.brief);
    try {
      if (bridge.seedBriefContext(freshBriefs)) {
        ws.data.recentSpokenBriefs = [];
        for (let i = freshEntries.length - 1; i >= 0; i--) {
          const entry = freshEntries[i]!;
          if (hasExplicitProposal(entry.brief)) {
            this.setActiveProposalFromBriefs(ws, [entry.brief], entry.spokenAt);
            break;
          }
        }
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
      this.finishBriefTts(ws, speakId, true);
    }, this.briefSpeakTimeoutMs);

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

    ws.data.spokenBriefRecords.set(speakId, {
      speakId,
      briefs: sorted,
      queueAdvanced: false,
      completedAt: null,
    });
    while (ws.data.spokenBriefRecords.size > 20) {
      const oldestKey = ws.data.spokenBriefRecords.keys().next().value;
      if (oldestKey === undefined) break;
      ws.data.spokenBriefRecords.delete(oldestKey);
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
    this.finishBriefTts(ws, speakId, false);
  }

  private finishBriefTts(ws: VoiceClient, speakId: number, timedOut: boolean): void {
    if (!this.clients.has(ws)) return;
    const record = ws.data.spokenBriefRecords.get(speakId);

    if (!timedOut && record && record.completedAt === null) {
      const finishedAt = this.now();
      record.completedAt = finishedAt;
      for (const brief of record.briefs) {
        this.recordRecentSpokenBrief(ws, brief, finishedAt, speakId);
      }
    }

    const canAdvanceQueue =
      ws.data.speakingBrief &&
      ws.data.activeSpeakId === speakId &&
      (!record || !record.queueAdvanced);
    if (!canAdvanceQueue) return;

    if (record) {
      record.queueAdvanced = true;
    }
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
    const isCurrentBridge = ws.data.liveGen === gen && ws.data.bridge === bridge && this.clients.has(ws);
    if (!isCurrentBridge) {
      if (event.type === "tool_call" && event.name === "send_to_agent" && event.status !== "running") {
        this.handleSendToAgentResult(ws, event);
        this.history?.append({
          type: "tool_call",
          name: event.name,
          args: event.args,
          status: event.status,
          summary: event.summary,
          result: event.result,
        });
        if (this.clients.has(ws)) {
          this.send(ws, event);
        }
      }
      return;
    }

    if (event.type === "tool_call") {
      if (event.status === "running") {
        this.flushTranscripts(ws);
        ws.data.activeToolCount += 1;
        if (event.name === "send_to_agent") {
          const callId = event.callId?.trim() || `send-${++ws.data.nextFallbackSendCallSeq}`;
          let boundPendingSendId: string | undefined;
          if (ws.data.pendingSend) {
            boundPendingSendId = ws.data.pendingSend.id;
            ws.data.pendingSend.boundCallIds.push(callId);
            ws.data.pendingSend.called = true;
          }
          ws.data.activeProposal = null;
          const target = typeof event.args["target"] === "string" ? event.args["target"].trim() : "";
          const message = typeof event.args["message"] === "string" ? event.args["message"].trim() : undefined;
          ws.data.inFlightSendCalls.set(callId, {
            callId,
            target,
            ...(message ? { message } : {}),
            startedAt: this.now(),
            ...(boundPendingSendId ? { pendingSendId: boundPendingSendId } : {}),
          });
        }
        if (event.name !== "sleep_companion") {
          this.cancelIdleTimers(ws);
        }
      } else {
        ws.data.activeToolCount = Math.max(0, ws.data.activeToolCount - 1);
        if (event.name === "send_to_agent") {
          this.handleSendToAgentResult(ws, event);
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
      ws.data.pendingSend = null;
      ws.data.activeProposal = null;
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
        if (ws.data.pendingReceiptItems.length > 0) {
          this.flushPendingReceipts(ws);
        }
        const pending = ws.data.pendingSend;
        ws.data.pendingSend = null;
        if (pending && !pending.called && !ws.data.sleepPending) {
          ws.data.activeProposal = null;
          this.emitUnfulfilledPendingSendWarning(ws, pending);
        }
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
      ws.data.pendingSend = null;
      this.cancelIdleTimers(ws);
    } else if (event.type === "transcript") {
      if (event.role === "user") {
        this.flushTranscripts(ws, "assistant");
        ws.data.pendingUserTranscript += event.text;
        this.cancelIdleTimers(ws);
      } else {
        this.flushTranscripts(ws, "user");
        ws.data.pendingAssistantTranscript += event.text;
      }
    } else if (event.type === "live_closed") {
      this.flushTranscripts(ws);
      this.settleReceiptsOnSessionEnd(ws);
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
      this.history?.append({ type: "user_transcript", text: trimmed, source: "text" });
      this.onUserUtterance(ws, trimmed);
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
