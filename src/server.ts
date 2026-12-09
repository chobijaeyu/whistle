import { createHash } from "node:crypto";
import {
  estimateClaudeCostUsd,
  estimateGeminiTtsCostUsd,
  type WhistleConfig,
} from "./config.ts";
import { TerminalSnapshotStore } from "./extractor.ts";
import {
  agentLabel,
  extractWhistleName,
  filterAgentTerminals,
  isAgentTerminal,
  spokenAgentName,
  type AgentReadyEvent,
  type AgentRuntime,
  type HerdrAgent,
} from "./herdr.ts";
import { createRuntime } from "./herdr-core.ts";
import {
  BriefJsonlLogger,
  type BriefLogger,
  type BriefStatus,
  type BriefTier,
  type TtsLogUsage,
  type TtsSentenceLog,
} from "./history.ts";
import {
  PlaybackQueue,
  playWavWithAfplay,
  type AudioPlayer,
  type PlaybackItem,
  type PlaybackSnapshot,
  type SentenceTtsMetric,
} from "./player.ts";
import {
  startStreamingBrief,
  type ClaudeUsage,
  type TextStreamFactory,
} from "./summarizer.ts";
import { synthesizeGeminiTtsDetailed, type TtsSynthesizer } from "./tts.ts";
import { renderStatusPageHtml } from "./ui.ts";

/**
 * Per-pane in-flight lock + cooldown gate to prevent duplicate briefings
 * from rapid back-to-back status events.
 */
export class BriefGate {
  private readonly inFlight = new Set<string>();
  private readonly lastFinishedAt = new Map<string, number>();
  private readonly cooldownMs: number;

  constructor(cooldownMs = 1500) {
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
}

export interface BriefRecord {
  id: string;
  paneId: string;
  label: string;
  spokenName: string;
  status: BriefStatus;
  tier: BriefTier;
  extractedText: string;
  shortText: string;
  detailText: string | null;
  detailPromise: Promise<string>;
  model: string;
  timestamp: number;
  turnEndedAt: number;
  extractMs: number;
  shortMs: number;
  detailMs: number | null;
  ttsFirstMs: number | null;
  firstAudioMs: number | null;
  played: boolean;
  interrupted: boolean;
  muted: boolean;
}

export interface PublicBriefSummary {
  id: string;
  paneId: string;
  label: string;
  spokenName: string;
  status: BriefStatus;
  tier: BriefTier;
  extractedText: string;
  shortText: string;
  detailText: string | null;
  detailReady: boolean;
  model: string;
  timestamp: number;
  extractMs: number;
  shortMs: number;
  detailMs: number | null;
  ttsFirstMs: number | null;
  firstAudioMs: number | null;
  played: boolean;
  interrupted: boolean;
  muted: boolean;
}

function toPublicBrief(record: BriefRecord): PublicBriefSummary {
  return {
    id: record.id,
    paneId: record.paneId,
    label: record.label,
    spokenName: record.spokenName,
    status: record.status,
    tier: record.tier,
    extractedText: record.extractedText,
    shortText: record.shortText,
    detailText: record.detailText,
    detailReady: record.detailText !== null,
    model: record.model,
    timestamp: record.timestamp,
    extractMs: record.extractMs,
    shortMs: record.shortMs,
    detailMs: record.detailMs,
    ttsFirstMs: record.ttsFirstMs,
    firstAudioMs: record.firstAudioMs,
    played: record.played,
    interrupted: record.interrupted,
    muted: record.muted,
  };
}

export const MAX_RECENT_BRIEFS = 50;

export class BriefStore {
  private readonly byId = new Map<string, BriefRecord>();
  private readonly byPane = new Map<string, BriefRecord>();
  private readonly recent: BriefRecord[] = [];

  save(record: BriefRecord): void {
    this.byId.set(record.id, record);
    this.byPane.set(record.paneId, record);
    this.recent.unshift(record);
    while (this.recent.length > MAX_RECENT_BRIEFS) {
      const removed = this.recent.pop();
      if (removed) {
        this.byId.delete(removed.id);
      }
    }
  }

  getById(id: string): BriefRecord | null {
    return this.byId.get(id.trim()) ?? null;
  }

  latest(): BriefRecord | null {
    return this.recent[0] ?? null;
  }

  resolve(selector?: { id?: string | null; terminal?: string | null } | string | null): BriefRecord | null {
    if (typeof selector === "string") {
      return this.resolveByTerminal(selector);
    }
    const id = selector?.id?.trim();
    if (id) {
      return this.byId.get(id) ?? null;
    }
    return this.resolveByTerminal(selector?.terminal);
  }

  private resolveByTerminal(terminal?: string | null): BriefRecord | null {
    const query = terminal?.trim();
    if (!query) return this.latest();

    const exactPane = this.byPane.get(query);
    if (exactPane) return exactPane;

    const lower = query.toLowerCase();
    for (const rec of this.recent) {
      if (
        rec.paneId.toLowerCase() === lower ||
        rec.spokenName.toLowerCase() === lower ||
        rec.label.toLowerCase() === lower
      ) {
        return rec;
      }
    }
    for (const rec of this.recent) {
      if (
        rec.paneId.toLowerCase().startsWith(lower) ||
        rec.spokenName.toLowerCase().includes(lower) ||
        rec.label.toLowerCase().includes(lower)
      ) {
        return rec;
      }
    }
    return null;
  }

  listRecent(): PublicBriefSummary[] {
    return this.recent.map(toPublicBrief);
  }
}

interface TurnFingerprint {
  turn: number | null;
  contentHash: string;
}

function hashNormalizedContent(text: string): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  return createHash("sha256").update(normalized).digest("hex");
}

/**
 * Deduplicates repeated events for the same terminal & same turn with identical extracted content.
 */
export class TurnDeduplicator {
  private readonly lastByPane = new Map<string, TurnFingerprint>();

  isDuplicate(paneId: string, turn: number | null, extractedText: string): boolean {
    const prev = this.lastByPane.get(paneId);
    if (!prev) return false;
    const contentHash = hashNormalizedContent(extractedText);
    if (contentHash !== prev.contentHash) return false;
    if (turn === null || prev.turn === null) return true;
    return turn === prev.turn;
  }

  record(paneId: string, turn: number | null, extractedText: string): void {
    this.lastByPane.set(paneId, {
      turn,
      contentHash: hashNormalizedContent(extractedText),
    });
  }

  prune(activePaneIds: Iterable<string>): void {
    const keep = new Set(activePaneIds);
    for (const id of this.lastByPane.keys()) {
      if (!keep.has(id)) this.lastByPane.delete(id);
    }
  }
}

function roundUsd(amount: number): number {
  return Math.round(amount * 1e8) / 1e8;
}

function roundSec(sec: number): number {
  return Math.round(sec * 1000) / 1000;
}

interface PlaybackOutcome {
  played: boolean;
  interrupted: boolean;
  ttsFirstMs: number | null;
  firstAudioMs: number | null;
  sentences: TtsSentenceLog[];
}

interface PendingPlaybackTracker {
  kind: "brief" | "detail" | "repeat";
  record: BriefRecord;
  text: string;
  sentences: TtsSentenceLog[];
  played: boolean;
  ttsFirstMs: number | null;
  firstAudioMs: number | null;
  settled: boolean;
  resolve: (outcome: PlaybackOutcome) => void;
}

export interface VoiceBriefAppDeps {
  herdr?: AgentRuntime;
  streamText?: TextStreamFactory | null;
  synthesizeTts?: TtsSynthesizer;
  playAudio?: AudioPlayer;
  briefLogger?: BriefLogger | null;
  now?: () => number;
  readLines?: number;
  cooldownMs?: number;
}

export interface VoiceBriefApp {
  readonly runtimeKind: "herdr-core" | "herdr";
  readonly briefStore: BriefStore;
  readonly player: PlaybackQueue;
  isMuted(): boolean;
  setMuted(muted: boolean): { muted: boolean; stopped: boolean; cleared: number };
  setMicBusy(busy: boolean): void;
  isMicBusy(): boolean;
  handleFetch(req: Request): Promise<Response>;
  handleAgentReady(event: AgentReadyEvent): Promise<BriefRecord | null>;
  stop(): void;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

async function extractBriefSelector(
  req: Request,
  url: URL,
): Promise<{ id: string | null; terminal: string | null }> {
  const idFromQuery = url.searchParams.get("id")?.trim() || null;
  const terminalFromQuery = url.searchParams.get("terminal")?.trim() || null;
  if (idFromQuery || terminalFromQuery) {
    return { id: idFromQuery, terminal: terminalFromQuery };
  }

  const contentType = req.headers.get("content-type") ?? "";
  if (!contentType.includes("application/json")) return { id: null, terminal: null };
  try {
    const raw = await req.text();
    if (!raw.trim()) return { id: null, terminal: null };
    const parsed = JSON.parse(raw) as { id?: unknown; terminal?: unknown };
    return {
      id: typeof parsed?.id === "string" && parsed.id.trim() ? parsed.id.trim() : null,
      terminal: typeof parsed?.terminal === "string" && parsed.terminal.trim() ? parsed.terminal.trim() : null,
    };
  } catch {
    return { id: null, terminal: null };
  }
}

export function createVoiceBriefApp(config: WhistleConfig, deps: VoiceBriefAppDeps = {}): VoiceBriefApp {
  const now = deps.now ?? Date.now;
  const readLines = deps.readLines ?? 160;
  const herdr = deps.herdr ?? createRuntime(config);
  const snapshots = new TerminalSnapshotStore();
  const briefGate = new BriefGate(deps.cooldownMs ?? 1500);
  const deduplicator = new TurnDeduplicator();
  const briefStore = new BriefStore();
  const seededPanes = new Set<string>();
  const statusPageHtml = renderStatusPageHtml();
  let briefSeq = 0;
  let replaySeq = 0;
  let muted = false;
  let micBusy = false;

  const briefLogger: BriefLogger | null =
    deps.briefLogger !== undefined
      ? deps.briefLogger
      : config.logDir
        ? new BriefJsonlLogger({
            dir: config.logDir,
            redactValues: [config.anthropicApiKey, config.geminiApiKey],
          })
        : null;

  const synthesize: TtsSynthesizer =
    deps.synthesizeTts ??
    ((text, signal) => synthesizeGeminiTtsDetailed(config, text, { signal }));

  const pendingPlayback = new Map<string, PendingPlaybackTracker>();

  const buildTtsLogUsage = (sentences: TtsSentenceLog[]): TtsLogUsage => {
    const totalAudioSec = roundSec(sentences.reduce((sum, s) => sum + s.audio_sec, 0));
    const costUsd = roundUsd(sentences.reduce((sum, s) => sum + s.cost_usd, 0));
    return {
      model: config.ttsModel,
      voice: config.ttsVoice,
      sentences,
      total_audio_sec: totalAudioSec,
      cost_usd: costUsd,
    };
  };

  const settlePlayback = (id: string, interrupted: boolean) => {
    const tracker = pendingPlayback.get(id);
    if (!tracker || tracker.settled) return;
    tracker.settled = true;
    pendingPlayback.delete(id);

    if (tracker.kind === "brief") {
      tracker.record.interrupted = interrupted;
    }

    tracker.resolve({
      played: tracker.played,
      interrupted,
      ttsFirstMs: tracker.ttsFirstMs,
      firstAudioMs: tracker.firstAudioMs,
      sentences: tracker.sentences,
    });
  };

  const player = new PlaybackQueue({
    synthesize,
    playAudio: deps.playAudio ?? playWavWithAfplay,
    now,
    events: {
      onSentenceSynthesized: (item: PlaybackItem, metric: SentenceTtsMetric) => {
        const tracker = pendingPlayback.get(item.id);
        if (!tracker) return;
        const sentenceCost = estimateGeminiTtsCostUsd(metric.usageMetadata, config.pricing);
        tracker.sentences.push({
          index: metric.index,
          chars: metric.chars,
          audio_sec: metric.audioSec,
          usageMetadata: metric.usageMetadata,
          cost_usd: sentenceCost,
        });
      },
      onFirstAudio: (item: PlaybackItem, ttsFirstMs: number) => {
        const tracker = pendingPlayback.get(item.id);
        let totalPart = "";
        if (tracker) {
          tracker.played = true;
          tracker.ttsFirstMs = ttsFirstMs;
          if (tracker.kind === "brief") {
            const firstAudioMs = Math.max(0, now() - tracker.record.turnEndedAt);
            tracker.firstAudioMs = firstAudioMs;
            tracker.record.played = true;
            tracker.record.ttsFirstMs = ttsFirstMs;
            tracker.record.firstAudioMs = firstAudioMs;
            totalPart = ` total=${firstAudioMs}ms`;
          }
        }
        console.log(
          `[whistle] speaking (${item.kind}) ${item.paneId} (${item.label}): tts=${ttsFirstMs}ms${totalPart} | "${item.text.slice(0, 80)}"`,
        );
      },
      onFinish: (item: PlaybackItem) => {
        settlePlayback(item.id, false);
      },
      onError: (item: PlaybackItem, err: Error) => {
        console.warn(`[whistle:player] failed (${item.kind}) ${item.paneId}: ${err.message}`);
        settlePlayback(item.id, false);
      },
      onStop: (stoppedItem, clearedCount, clearedItems) => {
        if (stoppedItem) {
          settlePlayback(stoppedItem.id, true);
        }
        for (const cleared of clearedItems) {
          settlePlayback(cleared.id, true);
        }
        if (stoppedItem || clearedCount > 0) {
          console.log(
            `[whistle] playback stopped (active=${stoppedItem?.id ?? "none"}, cleared=${clearedCount})`,
          );
        }
      },
    },
  });

  let herdrConnected = herdr.isConnected();
  let herdrError: string | null = null;

  const seedIdleSnapshot = (agent: HerdrAgent) => {
    if (!isAgentTerminal(agent) || agent.agent_status === "working" || seededPanes.has(agent.pane_id)) {
      return;
    }
    seededPanes.add(agent.pane_id);
    void herdr
      .readAgent(agent.pane_id, readLines)
      .then((raw) => {
        if (!snapshots.get(agent.pane_id)) {
          snapshots.recordRaw(agent.pane_id, raw);
        }
      })
      .catch(() => {
        // Best-effort baseline; structural extraction remains fallback.
      });
  };

  const writeBriefLog = (
    record: BriefRecord,
    detailText: string,
    detailMs: number,
    claudeUsage: ClaudeUsage | null,
    outcome: PlaybackOutcome,
  ) => {
    const claudeCostUsd = estimateClaudeCostUsd(claudeUsage, config.pricing);
    const ttsUsage = buildTtsLogUsage(outcome.sentences);
    const totalCostUsd = roundUsd(claudeCostUsd + ttsUsage.cost_usd);

    briefLogger?.logBrief({
      type: "brief",
      id: record.id,
      terminal: record.paneId,
      spokenName: record.spokenName,
      status: record.status,
      tier: record.tier,
      extractedText: record.extractedText,
      shortText: record.shortText,
      detailText,
      timings: {
        extractMs: record.extractMs,
        claudeShortMs: record.shortMs,
        claudeDetailMs: detailMs,
        ttsFirstMs: outcome.ttsFirstMs,
        firstAudioMs: outcome.firstAudioMs,
      },
      played: outcome.played,
      interrupted: outcome.interrupted,
      muted: record.muted,
      model: record.model,
      claude: {
        model: record.model,
        usage: claudeUsage,
        cost_usd: claudeCostUsd,
      },
      tts: ttsUsage,
      cost_usd: totalCostUsd,
    });
  };

  const enqueueReplayWithLogging = (
    kind: "detail" | "repeat",
    record: BriefRecord,
    text: string,
  ): void => {
    const playId = `${kind}-${++replaySeq}`;
    const playbackDone = new Promise<PlaybackOutcome>((resolve) => {
      pendingPlayback.set(playId, {
        kind,
        record,
        text,
        sentences: [],
        played: false,
        ttsFirstMs: null,
        firstAudioMs: null,
        settled: false,
        resolve,
      });
    });

    player.enqueue({
      id: playId,
      kind,
      status: record.status,
      paneId: record.paneId,
      label: record.spokenName,
      text,
    });

    void playbackDone.then((outcome) => {
      const ttsUsage = buildTtsLogUsage(outcome.sentences);
      briefLogger?.logBrief({
        type: kind,
        id: playId,
        briefId: record.id,
        terminal: record.paneId,
        spokenName: record.spokenName,
        status: record.status,
        text,
        timings: {
          ttsFirstMs: outcome.ttsFirstMs,
        },
        played: outcome.played,
        interrupted: outcome.interrupted,
        tts: ttsUsage,
        cost_usd: ttsUsage.cost_usd,
      });
    });
  };

  const handleAgentReady = async ({ agent, reason }: AgentReadyEvent): Promise<BriefRecord | null> => {
    if (!isAgentTerminal(agent)) return null;
    const turnEndedAt = now();
    if (!briefGate.tryAcquire(agent.pane_id, turnEndedAt)) {
      return null;
    }

    try {
      let resolvedAgent = agent;
      if (!extractWhistleName(agent.labels) && typeof herdr.getTerminalDetail === "function") {
        const detailed = await herdr.getTerminalDetail(agent.pane_id).catch(() => null);
        if (detailed) {
          resolvedAgent = detailed;
        }
      }

      const extractStart = now();
      let raw = "";
      try {
        raw = await herdr.readAgent(resolvedAgent.pane_id, readLines);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`[whistle] failed to read ${resolvedAgent.pane_id}: ${msg}`);
      }

      const extracted = snapshots.extractAndUpdate(resolvedAgent.pane_id, raw);
      const extractMs = Math.max(0, now() - extractStart);

      const turn = resolvedAgent.completion_seq ?? null;
      if (deduplicator.isDuplicate(resolvedAgent.pane_id, turn, extracted.text)) {
        console.log(
          `[whistle] skipped duplicate brief for ${resolvedAgent.pane_id} (turn=${turn ?? "-"})`,
        );
        return null;
      }
      deduplicator.record(resolvedAgent.pane_id, turn, extracted.text);

      const handle = startStreamingBrief(config, resolvedAgent, reason, extracted.text, {
        streamText: deps.streamText,
        now,
      });

      const shortRes = await handle.short;
      const id = `brief-${++briefSeq}`;
      const isMutedNow = muted || micBusy;

      let record!: BriefRecord;
      const detailResultPromise = handle.detail.then((res) => {
        record.detailText = res.detailText;
        record.detailMs = res.detailMs;
        return res;
      });
      const detailPromise = detailResultPromise.then((res) => res.detailText);

      record = {
        id,
        paneId: resolvedAgent.pane_id,
        label: handle.label,
        spokenName: handle.spokenName,
        status: shortRes.status,
        tier: shortRes.tier,
        extractedText: extracted.text,
        shortText: shortRes.shortText,
        detailText: null,
        detailPromise,
        model: shortRes.model,
        timestamp: handle.timestamp,
        turnEndedAt,
        extractMs,
        shortMs: shortRes.shortMs,
        detailMs: null,
        ttsFirstMs: null,
        firstAudioMs: null,
        played: false,
        interrupted: false,
        muted: isMutedNow,
      };

      briefStore.save(record);
      console.log(
        `[whistle] brief ${record.paneId} (${record.spokenName}) [${record.status}/${record.tier}] ` +
          `ext=${record.extractMs}ms short=${record.shortMs}ms tokens~${extracted.estimatedTokens}` +
          `${isMutedNow ? " (muted)" : ""}: ${record.shortText}`,
      );

      let playbackDonePromise: Promise<PlaybackOutcome>;
      if (isMutedNow) {
        playbackDonePromise = Promise.resolve({
          played: false,
          interrupted: false,
          ttsFirstMs: null,
          firstAudioMs: null,
          sentences: [],
        });
      } else {
        playbackDonePromise = new Promise<PlaybackOutcome>((resolve) => {
          pendingPlayback.set(id, {
            kind: "brief",
            record,
            text: record.shortText,
            sentences: [],
            played: false,
            ttsFirstMs: null,
            firstAudioMs: null,
            settled: false,
            resolve,
          });
        });
        player.enqueue({
          id,
          kind: "short",
          status: record.status,
          paneId: record.paneId,
          label: record.spokenName,
          text: record.shortText,
        });
      }

      void Promise.all([detailResultPromise, playbackDonePromise]).then(([detailRes, outcome]) => {
        writeBriefLog(record, detailRes.detailText, detailRes.detailMs, detailRes.usage, outcome);
      });

      return record;
    } finally {
      briefGate.release(agent.pane_id, now());
    }
  };

  herdr.start({
    onConnectionChange: (connected, error) => {
      herdrConnected = connected;
      herdrError = error ?? null;
      if (connected) {
        console.log(`[whistle] connected to ${herdr.kind}`);
      } else if (error) {
        console.warn(`[whistle] ${herdr.kind} disconnected: ${error}`);
      }
    },
    onAgentsChange: (agents) => {
      const ids = agents.map((a) => a.pane_id);
      snapshots.prune(ids);
      deduplicator.prune(ids);
      for (const id of [...seededPanes]) {
        if (!agents.some((a) => a.pane_id === id)) seededPanes.delete(id);
      }
      for (const agent of agents) {
        seedIdleSnapshot(agent);
      }
    },
    onAgentReady: (event) => {
      void handleAgentReady(event);
    },
  });

  const setMuted = (nextMuted: boolean): { muted: boolean; stopped: boolean; cleared: number } => {
    muted = nextMuted;
    if (nextMuted) {
      const stopRes = player.stop();
      console.log(`[whistle] muted (stopped=${stopRes.stopped}, cleared=${stopRes.cleared})`);
      return { muted, ...stopRes };
    }
    console.log("[whistle] unmuted");
    return { muted, stopped: false, cleared: 0 };
  };

  const setMicBusy = (busy: boolean): void => {
    if (busy === micBusy) return;
    micBusy = busy;
    if (busy) {
      const stopRes = player.stop();
      console.log(`[whistle] microphone in use: auto-muted (stopped=${stopRes.stopped}, cleared=${stopRes.cleared})`);
    } else {
      console.log("[whistle] microphone released: auto-mute off");
    }
  };

  const handleFetch = async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    if (path === "/") {
      if (req.method !== "GET") {
        return jsonResponse({ ok: false, error: "method not allowed" }, 405);
      }
      return new Response(statusPageHtml, {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }

    if (path === "/status") {
      if (req.method !== "GET") {
        return jsonResponse({ ok: false, error: "method not allowed" }, 405);
      }
      const agents = filterAgentTerminals(herdr.getCachedAgents()).map((a) => ({
        paneId: a.pane_id,
        label: agentLabel(a),
        spokenName: spokenAgentName(a),
        status: a.agent_status,
        turn: a.completion_seq,
      }));
      const latest = briefStore.latest();
      const playing: PlaybackSnapshot | null = player.getPlaying();
      const queue: PlaybackSnapshot[] = player.getQueue();
      return jsonResponse({
        ok: true,
        runtime: herdr.kind,
        herdrConnected,
        herdrError,
        muted,
        micBusy,
        playing,
        queueLength: queue.length,
        queue,
        latestBrief: latest ? toPublicBrief(latest) : null,
        recentBriefs: briefStore.listRecent(),
        agents,
        config: {
          summaryModel: config.summaryModel,
          ttsModel: config.ttsModel,
          ttsVoice: config.ttsVoice,
          logDir: config.logDir,
          host: config.host,
          port: config.port,
        },
      });
    }

    if (path === "/stop") {
      if (req.method !== "POST") {
        return jsonResponse({ ok: false, error: "method not allowed" }, 405);
      }
      const res = player.stop();
      return jsonResponse({ ok: true, ...res });
    }

    if (path === "/mute") {
      if (req.method !== "POST") {
        return jsonResponse({ ok: false, error: "method not allowed" }, 405);
      }
      return jsonResponse({ ok: true, ...setMuted(true) });
    }

    if (path === "/unmute") {
      if (req.method !== "POST") {
        return jsonResponse({ ok: false, error: "method not allowed" }, 405);
      }
      return jsonResponse({ ok: true, ...setMuted(false) });
    }

    if (path === "/detail") {
      if (req.method !== "POST") {
        return jsonResponse({ ok: false, error: "method not allowed" }, 405);
      }
      const selector = await extractBriefSelector(req, url);
      const record = briefStore.resolve(selector);
      if (!record) {
        const targetDesc = selector.id ?? selector.terminal;
        return jsonResponse(
          { ok: false, error: targetDesc ? `no brief found for: ${targetDesc}` : "no brief available" },
          404,
        );
      }
      const detailText = record.detailText ?? (await record.detailPromise);
      enqueueReplayWithLogging("detail", record, detailText);
      return jsonResponse({
        ok: true,
        id: record.id,
        paneId: record.paneId,
        label: record.label,
        spokenName: record.spokenName,
        status: record.status,
        detailText,
      });
    }

    if (path === "/repeat") {
      if (req.method !== "POST") {
        return jsonResponse({ ok: false, error: "method not allowed" }, 405);
      }
      const selector = await extractBriefSelector(req, url);
      const record = briefStore.resolve(selector);
      if (!record) {
        const targetDesc = selector.id ?? selector.terminal;
        return jsonResponse(
          { ok: false, error: targetDesc ? `no brief found for: ${targetDesc}` : "no brief available" },
          404,
        );
      }
      enqueueReplayWithLogging("repeat", record, record.shortText);
      return jsonResponse({
        ok: true,
        id: record.id,
        paneId: record.paneId,
        label: record.label,
        spokenName: record.spokenName,
        status: record.status,
        shortText: record.shortText,
      });
    }

    return jsonResponse({ ok: false, error: "not found" }, 404);
  };

  const stop = () => {
    player.stop();
    herdr.stop();
  };

  return {
    runtimeKind: herdr.kind,
    briefStore,
    player,
    isMuted: () => muted,
    setMuted,
    setMicBusy,
    isMicBusy: () => micBusy,
    handleFetch,
    handleAgentReady,
    stop,
  };
}

export function startServer(config: WhistleConfig, deps?: VoiceBriefAppDeps) {
  const app = createVoiceBriefApp(config, deps);
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: config.port,
    fetch(req) {
      return app.handleFetch(req);
    },
  });

  const stop = () => {
    app.stop();
    server.stop(true);
  };

  return { server, app, runtimeKind: app.runtimeKind, stop };
}
