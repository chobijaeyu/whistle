import type { WhistleConfig } from "./config.ts";
import { TerminalSnapshotStore } from "./extractor.ts";
import {
  agentLabel,
  filterAgentTerminals,
  isAgentTerminal,
  type AgentReadyEvent,
  type AgentRuntime,
  type HerdrAgent,
} from "./herdr.ts";
import { createRuntime } from "./herdr-core.ts";
import { JsonlHistoryLogger, type BriefStatus, type HistoryWriter } from "./history.ts";
import {
  PlaybackQueue,
  playWavWithAfplay,
  type AudioPlayer,
  type PlaybackSnapshot,
} from "./player.ts";
import {
  startStreamingBrief,
  type TextStreamFactory,
} from "./summarizer.ts";
import { synthesizeGeminiTts, type TtsSynthesizer } from "./tts.ts";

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
  status: BriefStatus;
  shortText: string;
  detailText: string | null;
  detailPromise: Promise<string>;
  model: string;
  timestamp: number;
  turnEndedAt: number;
  shortMs: number;
  detailMs: number | null;
}

export interface PublicBriefSummary {
  id: string;
  paneId: string;
  label: string;
  status: BriefStatus;
  shortText: string;
  detailReady: boolean;
  model: string;
  timestamp: number;
  shortMs: number;
  detailMs: number | null;
}

function toPublicBrief(record: BriefRecord): PublicBriefSummary {
  return {
    id: record.id,
    paneId: record.paneId,
    label: record.label,
    status: record.status,
    shortText: record.shortText,
    detailReady: record.detailText !== null,
    model: record.model,
    timestamp: record.timestamp,
    shortMs: record.shortMs,
    detailMs: record.detailMs,
  };
}

const MAX_RECENT_BRIEFS = 20;

export class BriefStore {
  private readonly byPane = new Map<string, BriefRecord>();
  private readonly recent: BriefRecord[] = [];

  save(record: BriefRecord): void {
    this.byPane.set(record.paneId, record);
    this.recent.unshift(record);
    if (this.recent.length > MAX_RECENT_BRIEFS) {
      this.recent.length = MAX_RECENT_BRIEFS;
    }
  }

  latest(): BriefRecord | null {
    return this.recent[0] ?? null;
  }

  resolve(terminal?: string | null): BriefRecord | null {
    const query = terminal?.trim();
    if (!query) return this.latest();

    const exactPane = this.byPane.get(query);
    if (exactPane) return exactPane;

    const lower = query.toLowerCase();
    for (const rec of this.recent) {
      if (rec.paneId.toLowerCase() === lower || rec.label.toLowerCase() === lower) {
        return rec;
      }
    }
    for (const rec of this.recent) {
      if (rec.paneId.toLowerCase().startsWith(lower) || rec.label.toLowerCase().includes(lower)) {
        return rec;
      }
    }
    return null;
  }

  listRecent(): PublicBriefSummary[] {
    return this.recent.map(toPublicBrief);
  }
}

export interface VoiceBriefAppDeps {
  herdr?: AgentRuntime;
  streamText?: TextStreamFactory | null;
  synthesizeTts?: TtsSynthesizer;
  playAudio?: AudioPlayer;
  history?: HistoryWriter | null;
  now?: () => number;
  readLines?: number;
}

export interface VoiceBriefApp {
  readonly runtimeKind: "herdr-core" | "herdr";
  readonly briefStore: BriefStore;
  readonly player: PlaybackQueue;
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

async function extractTerminalParam(req: Request, url: URL): Promise<string | null> {
  const fromQuery = url.searchParams.get("terminal")?.trim();
  if (fromQuery) return fromQuery;

  const contentType = req.headers.get("content-type") ?? "";
  if (!contentType.includes("application/json")) return null;
  try {
    const raw = await req.text();
    if (!raw.trim()) return null;
    const parsed = JSON.parse(raw) as { terminal?: unknown };
    return typeof parsed?.terminal === "string" && parsed.terminal.trim() ? parsed.terminal.trim() : null;
  } catch {
    return null;
  }
}

export function createVoiceBriefApp(config: WhistleConfig, deps: VoiceBriefAppDeps = {}): VoiceBriefApp {
  const now = deps.now ?? Date.now;
  const readLines = deps.readLines ?? 160;
  const herdr = deps.herdr ?? createRuntime(config);
  const snapshots = new TerminalSnapshotStore();
  const briefGate = new BriefGate(1500);
  const briefStore = new BriefStore();
  const seededPanes = new Set<string>();
  let briefSeq = 0;

  const history: HistoryWriter | null =
    deps.history !== undefined
      ? deps.history
      : config.historyDir
        ? new JsonlHistoryLogger({
            dir: config.historyDir,
            redactValues: [config.anthropicApiKey, config.geminiApiKey],
          })
        : null;

  const synthesize: TtsSynthesizer =
    deps.synthesizeTts ??
    ((text, signal) => synthesizeGeminiTts(config, text, { signal }));

  const turnEndTimestamps = new Map<string, number>();

  const player = new PlaybackQueue({
    synthesize,
    playAudio: deps.playAudio ?? playWavWithAfplay,
    now,
    events: {
      onStart: (item) => {
        history?.append({
          type: "playback",
          action: "start",
          kind: item.kind,
          paneId: item.paneId,
          label: item.label,
          text: item.text,
        });
      },
      onFirstAudio: (item, firstAudioMs) => {
        const turnEndedAt = turnEndTimestamps.get(item.id);
        const totalMs = turnEndedAt !== undefined ? Math.max(0, now() - turnEndedAt) : null;
        turnEndTimestamps.delete(item.id);
        const totalPart = totalMs !== null ? ` total=${totalMs}ms` : "";
        console.log(
          `[whistle] speaking (${item.kind}) ${item.paneId} (${item.label}): tts=${firstAudioMs}ms${totalPart} | "${item.text.slice(0, 60)}"`,
        );
        history?.append({
          type: "playback",
          action: "finish",
          kind: item.kind,
          paneId: item.paneId,
          label: item.label,
          firstAudioMs,
        });
      },
      onError: (item, err) => {
        console.warn(`[whistle:player] failed (${item.kind}) ${item.paneId}: ${err.message}`);
        history?.append({
          type: "warning",
          kind: "playback_error",
          message: err.message,
          details: { paneId: item.paneId, kind: item.kind },
        });
      },
      onStop: (stoppedItem, clearedCount) => {
        if (stoppedItem || clearedCount > 0) {
          console.log(
            `[whistle] playback stopped (active=${stoppedItem?.id ?? "none"}, cleared=${clearedCount})`,
          );
          history?.append({
            type: "playback",
            action: "stop",
            kind: stoppedItem?.kind ?? "short",
            paneId: stoppedItem?.paneId,
            label: stoppedItem?.label,
          });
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

  const handleAgentReady = async ({ agent, reason }: AgentReadyEvent): Promise<BriefRecord | null> => {
    if (!isAgentTerminal(agent)) return null;
    const turnEndedAt = now();
    if (!briefGate.tryAcquire(agent.pane_id, turnEndedAt)) {
      return null;
    }

    try {
      let raw = "";
      try {
        raw = await herdr.readAgent(agent.pane_id, readLines);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`[whistle] failed to read ${agent.pane_id}: ${msg}`);
      }

      const extracted = snapshots.extractAndUpdate(agent.pane_id, raw);
      const handle = startStreamingBrief(config, agent, reason, extracted.text, {
        streamText: deps.streamText,
        now,
      });

      const shortRes = await handle.short;
      const id = `brief-${++briefSeq}`;

      let record!: BriefRecord;
      const detailPromise = handle.detail.then(({ detailText, detailMs }) => {
        record.detailText = detailText;
        record.detailMs = detailMs;
        history?.append({
          type: "brief",
          id,
          paneId: agent.pane_id,
          label: handle.label,
          status: shortRes.status,
          shortText: shortRes.shortText,
          detailText,
          model: shortRes.model,
          shortMs: shortRes.shortMs,
          detailMs,
        });
        return detailText;
      });

      record = {
        id,
        paneId: agent.pane_id,
        label: handle.label,
        status: shortRes.status,
        shortText: shortRes.shortText,
        detailText: null,
        detailPromise,
        model: shortRes.model,
        timestamp: handle.timestamp,
        turnEndedAt,
        shortMs: shortRes.shortMs,
        detailMs: null,
      };

      briefStore.save(record);
      console.log(
        `[whistle] brief ${record.paneId} (${record.label}) [${record.status}] short=${record.shortMs}ms tokens~${extracted.estimatedTokens}: ${record.shortText}`,
      );

      turnEndTimestamps.set(id, turnEndedAt);
      player.enqueue({
        id,
        kind: "short",
        status: record.status,
        paneId: record.paneId,
        label: record.label,
        text: record.shortText,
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
      snapshots.prune(agents.map((a) => a.pane_id));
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

  const handleFetch = async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    if (path === "/status") {
      if (req.method !== "GET") {
        return jsonResponse({ ok: false, error: "method not allowed" }, 405);
      }
      const agents = filterAgentTerminals(herdr.getCachedAgents()).map((a) => ({
        paneId: a.pane_id,
        label: agentLabel(a),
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

    if (path === "/detail") {
      if (req.method !== "POST") {
        return jsonResponse({ ok: false, error: "method not allowed" }, 405);
      }
      const terminal = await extractTerminalParam(req, url);
      const record = briefStore.resolve(terminal);
      if (!record) {
        return jsonResponse(
          { ok: false, error: terminal ? `no brief found for terminal: ${terminal}` : "no brief available" },
          404,
        );
      }
      const detailText = record.detailText ?? (await record.detailPromise);
      player.enqueue({
        kind: "detail",
        status: record.status,
        paneId: record.paneId,
        label: record.label,
        text: detailText,
      });
      return jsonResponse({
        ok: true,
        id: record.id,
        paneId: record.paneId,
        label: record.label,
        status: record.status,
        detailText,
      });
    }

    if (path === "/repeat") {
      if (req.method !== "POST") {
        return jsonResponse({ ok: false, error: "method not allowed" }, 405);
      }
      const terminal = await extractTerminalParam(req, url);
      const record = briefStore.resolve(terminal);
      if (!record) {
        return jsonResponse(
          { ok: false, error: terminal ? `no brief found for terminal: ${terminal}` : "no brief available" },
          404,
        );
      }
      player.enqueue({
        kind: "repeat",
        status: record.status,
        paneId: record.paneId,
        label: record.label,
        text: record.shortText,
      });
      return jsonResponse({
        ok: true,
        id: record.id,
        paneId: record.paneId,
        label: record.label,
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
