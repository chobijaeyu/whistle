import { GoogleGenAI } from "@google/genai";
import { join } from "node:path";
import type { ServerWebSocket } from "bun";
import { parseSpeechPace, type SpeechPace, type WhistleConfig } from "./config.ts";
import type { HerdrAgent } from "./herdr.ts";
import { createRuntime } from "./herdr-core.ts";
import { LiveBridge, type LiveOutboundEvent } from "./live.ts";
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

interface ClientSocketData {
  bridge: LiveBridge | null;
  pace: SpeechPace;
}

type ServerMessage =
  | LiveOutboundEvent
  | { type: "status"; herdrConnected: boolean; herdrError?: string; agents: HerdrAgent[]; busyPanes: string[]; config: PublicConfig }
  | { type: "brief_state"; busyPanes: string[] }
  | { type: "brief"; brief: AgentBrief };

interface PublicConfig {
  runtime: "herdr-core" | "herdr";
  liveModel: string;
  summaryModel: string;
  speechPace: SpeechPace;
  language: string;
  hasApiKey: boolean;
}

type ClientMessage =
  | { type: "start_call"; pace?: string }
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
  const clients = new Set<ServerWebSocket<ClientSocketData>>();
  let lastHerdrError: string | undefined;

  const publicConfig: PublicConfig = {
    runtime: herdr.kind,
    liveModel: config.liveModel,
    summaryModel: config.summaryModel,
    speechPace: config.speechPace,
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
      config: publicConfig,
    });
  };

  const broadcastBriefState = () => {
    broadcast({ type: "brief_state", busyPanes: briefGate.busyPanes() });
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
      broadcast({ type: "brief", brief });
      for (const ws of clients) {
        ws.data.bridge?.announceBrief(brief);
      }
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
        if (srv.upgrade(req, { data: { bridge: null, pace: config.speechPace } })) return undefined;
        return new Response("WebSocket upgrade failed", { status: 400 });
      }

      if (url.pathname === "/api/health") {
        return Response.json({
          ok: true,
          herdrConnected: herdr.isConnected(),
          herdrSocket: config.herdrSocket,
          agents: herdr.getCachedAgents().length,
          ...publicConfig,
        });
      }

      if (url.pathname === "/api/agents") {
        try {
          const agents = herdr.isConnected() ? await herdr.listAgents() : [];
          return Response.json({ connected: herdr.isConnected(), agents });
        } catch (err) {
          return Response.json({ connected: false, error: String(err), agents: [] }, { status: 503 });
        }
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
          config: publicConfig,
        });
      },
      async message(ws, raw) {
        let msg: ClientMessage;
        try {
          msg = JSON.parse(typeof raw === "string" ? raw : Buffer.from(raw).toString("utf8")) as ClientMessage;
        } catch {
          return;
        }

        if (msg.type === "start_call") {
          ws.data.bridge?.close();
          if (!ai) {
            send(ws, { type: "error", message: "GEMINI_API_KEY is not set in .env" });
            return;
          }
          if (msg.pace) ws.data.pace = parseSpeechPace(msg.pace, ws.data.pace);
          const bridge = new LiveBridge(ai, config, herdr, (event) => send(ws, event), ws.data.pace);
          ws.data.bridge = bridge;
          try {
            await bridge.connect();
          } catch (err) {
            ws.data.bridge = null;
            send(ws, { type: "error", message: err instanceof Error ? err.message : String(err) });
          }
          return;
        }

        if (msg.type === "set_pace") {
          ws.data.pace = parseSpeechPace(msg.pace, ws.data.pace);
          ws.data.bridge?.setPace(ws.data.pace);
          return;
        }

        if (msg.type === "stop_call") {
          ws.data.bridge?.close();
          ws.data.bridge = null;
          send(ws, { type: "live_closed", reason: "user_stopped" });
          return;
        }

        if (msg.type === "audio") {
          ws.data.bridge?.pushAudio(msg.data);
          return;
        }

        if (msg.type === "audio_end") {
          ws.data.bridge?.endAudio();
          return;
        }

        if (msg.type === "text") {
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
        ws.data.bridge?.close();
        ws.data.bridge = null;
        clients.delete(ws);
      },
    },
  });

  const stop = () => {
    for (const ws of clients) {
      ws.data.bridge?.close();
      ws.close();
    }
    herdr.stop();
    server.stop(true);
  };

  return { server, runtimeKind: herdr.kind, stop };
}
