import { GoogleGenAI } from "@google/genai";
import { join } from "node:path";
import type { ServerWebSocket } from "bun";
import { parseSpeechPace, type SpeechPace, type WhistleConfig } from "./config.ts";
import type { HerdrAgent } from "./herdr.ts";
import { createRuntime } from "./herdr-core.ts";
import {
  LiveBridge,
  UsageTracker,
  type LiveOutboundEvent,
  type ResumptionState,
  type UsageSnapshot,
} from "./live.ts";
import { summarizeAgentOutput, type AgentBrief } from "./summarizer.ts";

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

/**
 * Bounded, pane-deduplicated queue for briefs generated while no client is active or armed in standby.
 * Newer briefs for the same pane supersede older ones so the user always hears the latest state.
 */
export class PendingBriefQueue {
  private readonly items: AgentBrief[] = [];
  private readonly maxSize: number;

  constructor(maxSize = 20) {
    this.maxSize = maxSize;
  }

  enqueue(brief: AgentBrief): void {
    const existingIdx = this.items.findIndex((b) => b.paneId === brief.paneId);
    if (existingIdx !== -1) {
      this.items.splice(existingIdx, 1);
    }
    this.items.push(brief);
    while (this.items.length > this.maxSize) {
      this.items.shift();
    }
  }

  drain(): AgentBrief[] {
    return this.items.splice(0, this.items.length);
  }

  size(): number {
    return this.items.length;
  }

  peekAll(): AgentBrief[] {
    return [...this.items];
  }
}

export type VoiceMode = "idle" | "standby" | "active" | "cooldown";

interface ClientSocketData {
  bridge: LiveBridge | null;
  connecting: boolean;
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
}

type ServerMessage =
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
  | { type: "voice_state"; state: VoiceMode; cooldownEndsAt?: number | null; reason?: string }
  | { type: "wake_call"; reason: "agent_brief" | "remote"; briefLabel?: string }
  | { type: "remote_command"; action: "toggle" | "start" | "stop" };

interface PublicConfig {
  runtime: "herdr-core" | "herdr";
  liveModel: string;
  summaryModel: string;
  speechPace: SpeechPace;
  cooldownSec: number;
  language: string;
  hasApiKey: boolean;
}

type ClientMessage =
  | { type: "arm_standby"; pace?: string }
  | { type: "disarm" }
  | { type: "start_call"; pace?: string }
  | { type: "enter_standby"; reason?: string }
  | { type: "stop_call" }
  | { type: "set_pace"; pace: string }
  | { type: "audio"; data: string }
  | { type: "audio_end" }
  | { type: "text"; text: string }
  | { type: "brief_agent"; paneId: string };

export function startServer(config: WhistleConfig) {
  const ai = config.geminiApiKey
    ? new GoogleGenAI({
        apiKey: config.geminiApiKey,
        httpOptions: { apiVersion: config.apiVersion },
      })
    : null;
  const herdr = createRuntime(config);
  const briefGate = new BriefGate(3000);
  const pendingBriefs = new PendingBriefQueue(20);
  const clients = new Set<ServerWebSocket<ClientSocketData>>();
  let lastHerdrError: string | undefined;

  const publicConfig: PublicConfig = {
    runtime: herdr.kind,
    liveModel: config.liveModel,
    summaryModel: config.summaryModel,
    speechPace: config.speechPace,
    cooldownSec: config.cooldownSec,
    language: config.language,
    hasApiKey: Boolean(config.geminiApiKey),
  };

  const send = (ws: ServerWebSocket<ClientSocketData>, payload: ServerMessage) => {
    try {
      ws.send(JSON.stringify(payload));
    } catch {
      // socket closing
    }
  };

  const broadcast = (payload: ServerMessage) => {
    const raw = JSON.stringify(payload);
    for (const ws of clients) {
      try {
        ws.send(raw);
      } catch {
        // ignore dropped client
      }
    }
  };

  const broadcastStatus = () => {
    broadcast({
      type: "status",
      herdrConnected: herdr.isConnected(),
      herdrError: lastHerdrError,
      agents: herdr.getCachedAgents(),
      busyPanes: briefGate.busyPanes(),
      pendingBriefs: pendingBriefs.size(),
      config: publicConfig,
    });
  };

  const broadcastBriefState = () => {
    broadcast({ type: "brief_state", busyPanes: briefGate.busyPanes() });
  };

  const broadcastPendingCount = () => {
    broadcast({ type: "pending_briefs", count: pendingBriefs.size() });
  };

  const clearTimers = (ws: ServerWebSocket<ClientSocketData>) => {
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
  };

  const cancelCooldown = (ws: ServerWebSocket<ClientSocketData>) => {
    if (ws.data.cooldownTimer) {
      clearTimeout(ws.data.cooldownTimer);
      ws.data.cooldownTimer = null;
    }
    ws.data.cooldownEndsAt = null;
    if (ws.data.voiceMode === "cooldown") {
      ws.data.voiceMode = "active";
      send(ws, { type: "voice_state", state: "active" });
    }
  };

  const enterStandby = (ws: ServerWebSocket<ClientSocketData>, reason?: string) => {
    clearTimers(ws);
    ws.data.activeToolCount = 0;
    ws.data.connecting = false;
    if (ws.data.bridge) {
      const saved = ws.data.bridge.getResumptionState();
      if (saved) ws.data.resumption = saved;
      ws.data.bridge.close();
      ws.data.bridge = null;
    }
    const nextMode: VoiceMode = ws.data.armed ? "standby" : "idle";
    ws.data.voiceMode = nextMode;
    send(ws, { type: "voice_state", state: nextMode, cooldownEndsAt: null, reason });
  };

  const startCooldown = (ws: ServerWebSocket<ClientSocketData>) => {
    if (config.cooldownSec <= 0) return;
    if (!ws.data.bridge?.isOpen() || ws.data.activeToolCount > 0) return;
    if (ws.data.cooldownTimer) clearTimeout(ws.data.cooldownTimer);
    const endsAt = Date.now() + config.cooldownSec * 1000;
    ws.data.voiceMode = "cooldown";
    ws.data.cooldownEndsAt = endsAt;
    send(ws, { type: "voice_state", state: "cooldown", cooldownEndsAt: endsAt });
    ws.data.cooldownTimer = setTimeout(() => {
      ws.data.cooldownTimer = null;
      ws.data.cooldownEndsAt = null;
      console.log("[whistle] cooldown expired -> entering zero-cost standby");
      enterStandby(ws, "cooldown_expired");
    }, config.cooldownSec * 1000);
  };

  async function openLiveForClient(
    ws: ServerWebSocket<ClientSocketData>,
    briefsToAnnounce: AgentBrief[] = [],
  ): Promise<void> {
    if (!ai) {
      send(ws, { type: "error", message: "GEMINI_API_KEY is not set in .env" });
      return;
    }
    ws.data.armed = true;
    clearTimers(ws);

    if (ws.data.bridge?.isOpen()) {
      ws.data.voiceMode = "active";
      send(ws, { type: "voice_state", state: "active" });
      for (const b of briefsToAnnounce) ws.data.bridge.announceBrief(b);
      return;
    }

    if (ws.data.connecting) return;
    ws.data.connecting = true;

    const bridge = new LiveBridge(
      ai,
      config,
      herdr,
      (event) => {
        if (event.type === "tool_call") {
          if (event.status === "running") {
            ws.data.activeToolCount += 1;
            cancelCooldown(ws);
          } else {
            ws.data.activeToolCount = Math.max(0, ws.data.activeToolCount - 1);
          }
        } else if (event.type === "sleep_requested") {
          ws.data.sleepPending = true;
          if (ws.data.sleepTimer) clearTimeout(ws.data.sleepTimer);
          ws.data.sleepTimer = setTimeout(() => {
            if (ws.data.sleepPending) {
              console.log(`[whistle] sleep_companion timeout -> entering standby`);
              enterStandby(ws, event.reason ?? "sleep_tool");
            }
          }, 3500);
        } else if (event.type === "turn_complete") {
          if (ws.data.sleepPending) {
            // Brief grace period so final audio chunks finish playing on the client.
            if (ws.data.sleepTimer) clearTimeout(ws.data.sleepTimer);
            ws.data.sleepTimer = setTimeout(() => {
              enterStandby(ws, "sleep_tool");
            }, 900);
          } else {
            startCooldown(ws);
          }
        } else if (event.type === "interrupted" || (event.type === "transcript" && event.role === "user")) {
          cancelCooldown(ws);
        } else if (event.type === "live_closed") {
          clearTimers(ws);
          ws.data.bridge = null;
          ws.data.connecting = false;
          ws.data.activeToolCount = 0;
          ws.data.voiceMode = ws.data.armed ? "standby" : "idle";
          send(ws, event);
          send(ws, { type: "voice_state", state: ws.data.voiceMode, reason: event.reason });
          return;
        }
        send(ws, event);
      },
      {
        pace: ws.data.pace,
        resumption: ws.data.resumption,
        usageTracker: ws.data.usageTracker,
        onResumptionUpdate: (state) => {
          ws.data.resumption = state;
        },
      },
    );

    ws.data.bridge = bridge;
    try {
      await bridge.connect();
      ws.data.connecting = false;
      ws.data.voiceMode = "active";
      send(ws, { type: "voice_state", state: "active" });
      send(ws, { type: "usage", usage: ws.data.usageTracker.snapshot() });

      const queued = pendingBriefs.drain();
      if (queued.length > 0) broadcastPendingCount();
      const allToAnnounce = [...queued, ...briefsToAnnounce];
      for (const b of allToAnnounce) {
        bridge.announceBrief(b);
      }
    } catch (err) {
      ws.data.bridge = null;
      ws.data.connecting = false;
      ws.data.voiceMode = ws.data.armed ? "standby" : "idle";
      send(ws, { type: "error", message: err instanceof Error ? err.message : String(err) });
      send(ws, { type: "voice_state", state: ws.data.voiceMode, reason: "connect_failed" });
    }
  }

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
      broadcast({ type: "brief", brief });

      let delivered = false;
      for (const ws of clients) {
        if (ws.data.bridge?.isOpen()) {
          cancelCooldown(ws);
          ws.data.bridge.announceBrief(brief);
          delivered = true;
        }
      }

      if (!delivered) {
        // Auto-wake any client armed in zero-cost standby.
        for (const ws of clients) {
          if (ws.data.armed && ws.data.voiceMode === "standby" && !ws.data.connecting) {
            send(ws, { type: "wake_call", reason: "agent_brief", briefLabel: brief.label });
            void openLiveForClient(ws, [brief]);
            delivered = true;
          }
        }
      }

      if (!delivered) {
        pendingBriefs.enqueue(brief);
        broadcastPendingCount();
        console.log(`[whistle] no active/standby client — queued brief for ${brief.paneId} (pending=${pendingBriefs.size()})`);
      }

      return brief;
    } finally {
      briefGate.release(agent.pane_id);
      broadcastBriefState();
    }
  }

  function getAggregatedUsage(): UsageSnapshot {
    let audioInputTokens = 0;
    let textInputTokens = 0;
    let mediaInputTokens = 0;
    let audioOutputTokens = 0;
    let textOutputTokens = 0;
    let thinkingTokens = 0;
    let totalTokens = 0;
    let turns = 0;
    let estimatedCostUsd = 0;
    for (const ws of clients) {
      const s = ws.data.usageTracker.snapshot();
      audioInputTokens += s.audioInputTokens;
      textInputTokens += s.textInputTokens;
      mediaInputTokens += s.mediaInputTokens;
      audioOutputTokens += s.audioOutputTokens;
      textOutputTokens += s.textOutputTokens;
      thinkingTokens += s.thinkingTokens;
      totalTokens += s.totalTokens;
      turns += s.turns;
      estimatedCostUsd += s.estimatedCostUsd;
    }
    return {
      audioInputTokens,
      textInputTokens,
      mediaInputTokens,
      audioOutputTokens,
      textOutputTokens,
      thinkingTokens,
      totalTokens,
      turns,
      estimatedCostUsd,
    };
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
      for (const ws of clients) {
        ws.data.bridge?.updateRoster(agents);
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

  const server = Bun.serve<ClientSocketData>({
    hostname: config.host,
    port: config.port,
    async fetch(req, srv) {
      const url = new URL(req.url);

      if (url.pathname === "/ws") {
        if (
          srv.upgrade(req, {
            data: {
              bridge: null,
              connecting: false,
              pace: config.speechPace,
              voiceMode: "idle",
              armed: false,
              resumption: null,
              usageTracker: new UsageTracker(),
              cooldownTimer: null,
              cooldownEndsAt: null,
              sleepPending: false,
              sleepTimer: null,
              activeToolCount: 0,
            },
          })
        ) {
          return undefined;
        }
        return new Response("WebSocket upgrade failed", { status: 400 });
      }

      if (url.pathname === "/api/health") {
        return Response.json({
          ok: true,
          herdrConnected: herdr.isConnected(),
          herdrSocket: config.herdrSocket,
          agents: herdr.getCachedAgents().length,
          clients: clients.size,
          pendingBriefs: pendingBriefs.size(),
          ...publicConfig,
        });
      }

      if (url.pathname === "/api/usage") {
        return Response.json({ clients: clients.size, usage: getAggregatedUsage() });
      }

      if (url.pathname === "/api/agents") {
        try {
          const agents = herdr.isConnected() ? await herdr.listAgents() : [];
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
        if (clients.size === 0) {
          return Response.json(
            { ok: false, action, clients: 0, error: "No whistle browser tab is currently connected." },
            { status: 409 },
          );
        }
        broadcast({ type: "remote_command", action });
        return Response.json({ ok: true, action, clients: clients.size });
      }

      const briefMatch = /^\/api\/agents\/([^/]+)\/brief$/.exec(url.pathname);
      if (briefMatch && req.method === "POST") {
        const paneId = decodeURIComponent(briefMatch[1] ?? "");
        const agent = herdr.getAgent(paneId);
        if (!agent) return Response.json({ error: `Agent not found: ${paneId}` }, { status: 404 });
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
    },
    websocket: {
      open(ws) {
        clients.add(ws);
        send(ws, {
          type: "status",
          herdrConnected: herdr.isConnected(),
          herdrError: lastHerdrError,
          agents: herdr.getCachedAgents(),
          busyPanes: briefGate.busyPanes(),
          pendingBriefs: pendingBriefs.size(),
          config: publicConfig,
        });
        send(ws, { type: "voice_state", state: ws.data.voiceMode });
        send(ws, { type: "usage", usage: ws.data.usageTracker.snapshot() });
      },
      async message(ws, raw) {
        let msg: ClientMessage;
        try {
          msg = JSON.parse(typeof raw === "string" ? raw : Buffer.from(raw).toString("utf8")) as ClientMessage;
        } catch {
          return;
        }

        if (msg.type === "arm_standby") {
          if (msg.pace) ws.data.pace = parseSpeechPace(msg.pace, ws.data.pace);
          ws.data.armed = true;
          if (pendingBriefs.size() > 0) {
            send(ws, { type: "wake_call", reason: "agent_brief" });
            await openLiveForClient(ws);
          } else {
            enterStandby(ws, "armed");
          }
          return;
        }

        if (msg.type === "disarm" || msg.type === "stop_call") {
          ws.data.armed = false;
          enterStandby(ws, "user_stopped");
          send(ws, { type: "live_closed", reason: "user_stopped" });
          return;
        }

        if (msg.type === "enter_standby") {
          ws.data.armed = true;
          enterStandby(ws, msg.reason ?? "user_standby");
          return;
        }

        if (msg.type === "start_call") {
          if (msg.pace) ws.data.pace = parseSpeechPace(msg.pace, ws.data.pace);
          await openLiveForClient(ws);
          return;
        }

        if (msg.type === "set_pace") {
          ws.data.pace = parseSpeechPace(msg.pace, ws.data.pace);
          ws.data.bridge?.setPace(ws.data.pace);
          return;
        }

        if (msg.type === "audio") {
          cancelCooldown(ws);
          ws.data.bridge?.pushAudio(msg.data);
          return;
        }

        if (msg.type === "audio_end") {
          ws.data.bridge?.endAudio();
          return;
        }

        if (msg.type === "text") {
          cancelCooldown(ws);
          ws.data.bridge?.sendText(msg.text);
          return;
        }

        if (msg.type === "brief_agent") {
          const agent = herdr.getAgent(msg.paneId);
          if (!agent) {
            send(ws, { type: "error", message: `Agent not found: ${msg.paneId}` });
            return;
          }
          try {
            await briefAndAnnounce(agent, agent.agent_status === "blocked" ? "blocked" : "done");
          } catch (err) {
            send(ws, { type: "error", message: err instanceof Error ? err.message : String(err) });
          }
        }
      },
      close(ws) {
        clearTimers(ws);
        ws.data.bridge?.close();
        ws.data.bridge = null;
        clients.delete(ws);
      },
    },
  });

  const stop = () => {
    for (const ws of clients) {
      clearTimers(ws);
      ws.data.bridge?.close();
      ws.close();
    }
    herdr.stop();
    server.stop(true);
  };

  return { server, runtimeKind: herdr.kind, stop };
}
