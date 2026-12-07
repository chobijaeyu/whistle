import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import {
  AgentStateTracker,
  HerdrClient,
  agentLabel,
  matchAgent,
  type AgentRuntime,
  type AgentStatus,
  type HerdrAgent,
  type HerdrListeners,
} from "./herdr.ts";
import type { WhistleConfig } from "./config.ts";

export interface HcTerminalRow {
  address: string;
  agent?: string | null;
  name?: string | null;
  title?: string | null;
  cwd?: string | null;
  state?: string;
  status?: string | { state?: string; status?: string; msg?: string; kind?: string } | null;
  turn?: number | null;
}

const STATUS_ALIASES: Record<string, AgentStatus> = {
  idle: "idle",
  ready: "idle",
  working: "working",
  running: "working",
  busy: "working",
  thinking: "working",
  in_progress: "working",
  blocked: "blocked",
  error: "blocked",
  waiting: "blocked",
  needs_input: "blocked",
  approval: "blocked",
  permission: "blocked",
  attention: "blocked",
  done: "done",
  completed: "done",
  complete: "done",
  finished: "done",
  unknown: "unknown",
};

const warnedUnknownStatuses = new Set<string>();

export function normalizeHcStatus(raw: HcTerminalRow["status"]): AgentStatus {
  const s = typeof raw === "string" ? raw : (raw?.state ?? raw?.status);
  if (!s) return "unknown";
  const key = s.trim().toLowerCase();
  const mapped = STATUS_ALIASES[key];
  if (mapped) return mapped;
  if (!warnedUnknownStatuses.has(key)) {
    warnedUnknownStatuses.add(key);
    console.warn(`[whistle:hc] unrecognized raw status "${s}" — mapped to "unknown"`);
  }
  return "unknown";
}

export function mapHcTerminal(row: HcTerminalRow): HerdrAgent {
  const cwd = row.cwd ?? null;
  const fallbackTitle = cwd ? basename(cwd) : null;
  const status = normalizeHcStatus(row.status);
  return {
    pane_id: row.address,
    terminal_id: row.address,
    workspace_id: "default",
    tab_id: "default",
    agent: row.agent ?? null,
    display_agent: row.agent ?? null,
    name: row.name ?? null,
    title: row.title?.trim() || fallbackTitle,
    cwd,
    agent_status: status,
    completion_seq: typeof row.turn === "number" ? row.turn : null,
    focused: false,
  };
}

export interface ParsedHcEvent {
  kind: string;
  isHeartbeat: boolean;
  seq: number | null;
  terminal: string | null;
  state: string | null;
  summary: string;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function asString(v: unknown): string | null {
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : null;
}

export function parseHcEventLine(line: string): ParsedHcEvent {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return {
      kind: "raw",
      isHeartbeat: false,
      seq: null,
      terminal: null,
      state: null,
      summary: `non-json (${line.length} bytes)`,
    };
  }

  const obj = asRecord(raw);
  if (!obj) {
    return {
      kind: "raw",
      isHeartbeat: false,
      seq: null,
      terminal: null,
      state: null,
      summary: `non-object (${line.length} bytes)`,
    };
  }

  const params = asRecord(obj["params"]);
  const data = asRecord(params?.["data"] ?? obj["data"]);
  const rawKind =
    asString(obj["method"]) ??
    asString(obj["event"]) ??
    asString(obj["type"]) ??
    asString(params?.["type"]) ??
    asString(params?.["kind"]) ??
    "unknown";
  const kind = rawKind.toLowerCase();
  const isHeartbeat =
    kind === "heartbeat" ||
    asString(obj["type"])?.toLowerCase() === "heartbeat" ||
    asString(params?.["type"])?.toLowerCase() === "heartbeat";

  const seqVal = obj["seq"] ?? params?.["seq"];
  const seq = typeof seqVal === "number" && Number.isFinite(seqVal) ? seqVal : null;

  const terminal =
    asString(params?.["terminal"]) ??
    asString(obj["terminal"]) ??
    asString(params?.["address"]) ??
    asString(obj["address"]) ??
    asString(params?.["pane_id"]) ??
    asString(obj["pane_id"]);

  const statusObj = asRecord(data?.["status"] ?? params?.["status"] ?? obj["status"]);
  const state =
    asString(statusObj?.["state"]) ??
    asString(statusObj?.["status"]) ??
    asString(data?.["status"]) ??
    asString(params?.["status"]) ??
    asString(obj["status"]);

  const parts = [`kind=${kind}`];
  if (seq !== null) parts.push(`seq=${seq}`);
  if (terminal) parts.push(`terminal=${terminal}`);
  if (state) parts.push(`state=${state}`);

  return {
    kind,
    isHeartbeat,
    seq,
    terminal,
    state,
    summary: parts.join(" "),
  };
}

export function haveAgentsChanged(prev: ReadonlyMap<string, HerdrAgent>, next: HerdrAgent[]): boolean {
  if (prev.size !== next.length) return true;
  for (const a of next) {
    const p = prev.get(a.pane_id);
    if (!p) return true;
    if (
      p.agent_status !== a.agent_status ||
      p.completion_seq !== a.completion_seq ||
      p.name !== a.name ||
      p.title !== a.title ||
      p.cwd !== a.cwd ||
      p.agent !== a.agent ||
      p.display_agent !== a.display_agent
    ) {
      return true;
    }
  }
  return false;
}

export function resolveHcBin(env: Record<string, string | undefined> = process.env): string | null {
  const explicit = env["WHISTLE_HC_BIN"]?.trim() || env["OVIS_HC_BIN"]?.trim();
  if (explicit) return explicit;
  const onPath = Bun.which("hc");
  if (onPath) return onPath;
  const candidates = [
    join(homedir(), ".local", "bin", "hc"),
    "/opt/homebrew/bin/hc",
    "/usr/local/bin/hc",
  ];
  for (const path of candidates) {
    if (existsSync(path)) return path;
  }
  return null;
}

/**
 * Adapter for herdr-core (`hc` 0.1.x), the runtime used by the Herdr desktop app and Ovis.
 * Uses `hc ls --json`, `hc read`, `hc send`, and `hc events --json` with a periodic fallback poll
 * so status transitions are never silently missed if `hc events` buffers or omits status changes.
 */
export class HerdrCoreClient implements AgentRuntime {
  readonly kind = "herdr-core" as const;
  private readonly hcBin: string;
  private readonly pollMs: number;
  private readonly tracker = new AgentStateTracker();
  private readonly agents = new Map<string, HerdrAgent>();
  private eventsProc: Bun.Subprocess<"ignore", "pipe", "pipe"> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private syncTimer: ReturnType<typeof setTimeout> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private syncInFlight = false;
  private syncQueued = false;
  private seeded = false;
  private stopped = false;
  private connected = false;
  private listeners: HerdrListeners = {};

  constructor(hcBin: string, pollMs = 3000) {
    this.hcBin = hcBin;
    this.pollMs = pollMs;
  }

  isConnected(): boolean {
    return this.connected;
  }

  getCachedAgents(): HerdrAgent[] {
    return [...this.agents.values()];
  }

  getAgent(paneOrTarget: string): HerdrAgent | undefined {
    return matchAgent(this.agents, paneOrTarget);
  }

  private async runHc(args: string[], timeoutMs = 8000): Promise<string> {
    const proc = Bun.spawn([this.hcBin, ...args], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: timeoutMs,
    });
    const [code, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    if (code !== 0) {
      throw new Error(stderr.trim() || stdout.trim() || `hc ${args[0]} exited with code ${code}`);
    }
    return stdout;
  }

  async listAgents(): Promise<HerdrAgent[]> {
    const stdout = await this.runHc(["ls", "--json"]);
    const parsed = JSON.parse(stdout) as { terminals?: HcTerminalRow[] };
    const rows = Array.isArray(parsed.terminals) ? parsed.terminals : [];
    const list = rows.filter((r) => r.state !== "finished").map(mapHcTerminal);
    this.agents.clear();
    for (const a of list) this.agents.set(a.pane_id, a);
    return list;
  }

  async readAgent(target: string, lines = 160): Promise<string> {
    const resolved = this.getAgent(target)?.pane_id ?? target;
    return this.runHc(["read", resolved, "--lines", String(Math.max(0, Math.floor(lines)))]);
  }

  async promptAgent(target: string, text: string): Promise<HerdrAgent | null> {
    const resolved = this.getAgent(target)?.pane_id ?? target;
    await this.runHc(["send", resolved, text]);
    try {
      await this.listAgents();
    } catch {
      // return cached snapshot if immediate refresh fails
    }
    return this.agents.get(resolved) ?? null;
  }

  start(listeners: HerdrListeners): void {
    this.listeners = listeners;
    this.stopped = false;
    void this.connectEvents();
  }

  stop(): void {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.syncTimer) {
      clearTimeout(this.syncTimer);
      this.syncTimer = null;
    }
    this.stopPoll();
    if (this.eventsProc) {
      try {
        this.eventsProc.kill();
      } catch {
        // ignore already exited
      }
      this.eventsProc = null;
    }
    this.setConnected(false);
  }

  private setConnected(value: boolean, error?: string): void {
    if (this.connected === value && !error) return;
    this.connected = value;
    this.listeners.onConnectionChange?.(value, error);
  }

  private startPoll(): void {
    if (this.pollTimer || this.pollMs <= 0) return;
    this.pollTimer = setInterval(() => {
      if (this.stopped || !this.connected) return;
      void this.syncAndDetectTransitions("poll");
    }, this.pollMs);
  }

  private stopPoll(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connectEvents();
    }, 3000);
  }

  private scheduleSync(source: "event" | "poll" = "event"): void {
    if (this.stopped || this.syncTimer) return;
    this.syncTimer = setTimeout(() => {
      this.syncTimer = null;
      void this.syncAndDetectTransitions(source);
    }, 150);
  }

  private async connectEvents(): Promise<void> {
    if (this.stopped) return;
    try {
      const prevAgents = new Map(this.agents);
      const initial = await this.listAgents();
      if (this.stopped) return;
      this.setConnected(true);
      if (!this.seeded) {
        this.tracker.seed(initial);
        this.seeded = true;
        this.listeners.onAgentsChange?.(initial);
        console.log(
          `[whistle:hc] seeded ${initial.length} agent(s): ${
            initial.map((a) => `${a.pane_id}:${a.agent_status}(turn=${a.completion_seq ?? "-"})`).join(", ") || "none"
          }`,
        );
      } else {
        this.reconcileAgents(prevAgents, initial, "reconnect");
      }
      this.startPoll();
    } catch (err) {
      if (this.stopped) return;
      this.setConnected(false, err instanceof Error ? err.message : String(err));
      this.scheduleReconnect();
      return;
    }

    if (this.stopped) return;
    let proc: Bun.Subprocess<"ignore", "pipe", "pipe">;
    try {
      proc = Bun.spawn([this.hcBin, "events", "--json"], {
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
    } catch (err) {
      if (this.stopped) return;
      console.warn(`[whistle:hc] failed to spawn hc events (${String(err)}); relying on ${this.pollMs}ms fallback poll`);
      return;
    }
    this.eventsProc = proc;

    void this.readEventStream(proc);
    void proc.exited.then(async (code) => {
      if (this.eventsProc === proc) this.eventsProc = null;
      if (this.stopped) return;
      const errText = await new Response(proc.stderr).text().catch(() => "");
      console.warn(`[whistle:hc] hc events exited (code=${code})${errText.trim() ? `: ${errText.trim()}` : ""}`);
      // Keep fallback poll running while scheduling event-stream reconnect so transitions aren't missed.
      this.scheduleReconnect();
    });
  }

  private async readEventStream(proc: Bun.Subprocess<"ignore", "pipe", "pipe">): Promise<void> {
    const reader = proc.stdout.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done || this.stopped) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        const nonEmpty = lines.map((l) => l.trim()).filter((l) => l.length > 0);
        if (nonEmpty.length > 0) {
          let shouldSync = false;
          for (const line of nonEmpty) {
            const parsed = parseHcEventLine(line);
            if (parsed.isHeartbeat) continue;
            console.log(`[whistle:hc] event: ${parsed.summary}`);
            shouldSync = true;
          }
          if (shouldSync) {
            this.scheduleSync("event");
          }
        }
      }
    } catch {
      // process closed; exited handler triggers reconnect
    } finally {
      reader.releaseLock();
    }
  }

  private reconcileAgents(
    prevAgents: ReadonlyMap<string, HerdrAgent>,
    list: HerdrAgent[],
    source: "event" | "poll" | "reconnect",
  ): void {
    const pruned = this.tracker.prune(list.map((a) => a.pane_id));
    let changed = pruned > 0 || haveAgentsChanged(prevAgents, list);

    for (const agent of list) {
      const prev = this.tracker.getTracked(agent.pane_id);
      const reason = this.tracker.observe(agent);
      const statusChanged = !prev || prev.status !== agent.agent_status || prev.completionSeq !== agent.completion_seq;
      if (statusChanged) {
        changed = true;
        console.log(
          `[whistle:hc] ${source} ${agent.pane_id} (${agentLabel(agent)}): ` +
            `${prev ? `${prev.status}(turn=${prev.completionSeq ?? "-"})` : "new"} -> ` +
            `${agent.agent_status}(turn=${agent.completion_seq ?? "-"})` +
            `${reason ? ` => READY(${reason})` : ""}`,
        );
      }
      if (reason) {
        this.listeners.onAgentReady?.({ agent, reason });
      }
    }

    if (changed) {
      this.listeners.onAgentsChange?.(list);
    }
  }

  private async syncAndDetectTransitions(source: "event" | "poll"): Promise<void> {
    if (this.stopped) return;
    if (this.syncInFlight) {
      this.syncQueued = true;
      return;
    }
    this.syncInFlight = true;
    try {
      const prevAgents = new Map(this.agents);
      let list: HerdrAgent[];
      try {
        list = await this.listAgents();
      } catch (err) {
        console.warn(`[whistle:hc] listAgents failed (${source}):`, err instanceof Error ? err.message : String(err));
        return;
      }

      this.reconcileAgents(prevAgents, list, source);
    } finally {
      this.syncInFlight = false;
      if (this.syncQueued && !this.stopped) {
        this.syncQueued = false;
        void this.syncAndDetectTransitions("event");
      }
    }
  }
}

export function createRuntime(config: WhistleConfig): AgentRuntime {
  if (config.runtime === "herdr") {
    return new HerdrClient(config.herdrSocket);
  }
  if (config.runtime === "herdr-core") {
    const bin = config.hcBin ?? resolveHcBin();
    if (!bin) throw new Error("WHISTLE_RUNTIME=herdr-core was requested, but hc binary was not found");
    return new HerdrCoreClient(bin, config.hcPollMs);
  }
  // auto: prefer herdr-core (hc) when present, matching Ovis default for Herdr desktop users
  const bin = config.hcBin ?? resolveHcBin();
  if (bin) return new HerdrCoreClient(bin, config.hcPollMs);
  return new HerdrClient(config.herdrSocket);
}
