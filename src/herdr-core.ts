import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import {
  AgentStateTracker,
  HerdrClient,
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
  status?: string | { state?: string; msg?: string; kind?: string } | null;
  turn?: number | null;
}

const VALID_STATUS = new Set<AgentStatus>(["idle", "working", "blocked", "done", "unknown"]);

export function normalizeHcStatus(raw: HcTerminalRow["status"]): AgentStatus {
  const s = typeof raw === "string" ? raw : raw?.state;
  if (!s) return "unknown";
  if (s === "error") return "blocked";
  return VALID_STATUS.has(s as AgentStatus) ? (s as AgentStatus) : "unknown";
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
 * Uses `hc ls --json`, `hc read`, `hc send`, and `hc events --json`.
 */
export class HerdrCoreClient implements AgentRuntime {
  readonly kind = "herdr-core" as const;
  private readonly hcBin: string;
  private readonly tracker = new AgentStateTracker();
  private readonly agents = new Map<string, HerdrAgent>();
  private eventsProc: Bun.Subprocess<"ignore", "pipe", "pipe"> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private syncTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private connected = false;
  private listeners: HerdrListeners = {};

  constructor(hcBin: string) {
    this.hcBin = hcBin;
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

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connectEvents();
    }, 3000);
  }

  private scheduleSync(): void {
    if (this.stopped || this.syncTimer) return;
    this.syncTimer = setTimeout(() => {
      this.syncTimer = null;
      void this.syncAndDetectTransitions();
    }, 150);
  }

  private async connectEvents(): Promise<void> {
    if (this.stopped) return;
    try {
      const initial = await this.listAgents();
      if (this.stopped) return;
      this.tracker.seed(initial);
      this.setConnected(true);
      this.listeners.onAgentsChange?.(initial);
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
      this.setConnected(false, err instanceof Error ? err.message : String(err));
      this.scheduleReconnect();
      return;
    }
    this.eventsProc = proc;

    void this.readEventStream(proc);
    void proc.exited.then(async (code) => {
      if (this.eventsProc === proc) this.eventsProc = null;
      if (this.stopped) return;
      const errText = await new Response(proc.stderr).text().catch(() => "");
      this.setConnected(false, errText.trim() || `hc events exited (${code})`);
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
        if (lines.some((l) => l.trim().length > 0)) {
          this.scheduleSync();
        }
      }
    } catch {
      // process closed; exited handler triggers reconnect
    } finally {
      reader.releaseLock();
    }
  }

  private async syncAndDetectTransitions(): Promise<void> {
    if (this.stopped) return;
    let list: HerdrAgent[];
    try {
      list = await this.listAgents();
    } catch {
      return;
    }
    this.listeners.onAgentsChange?.(list);

    for (const agent of list) {
      const reason = this.tracker.observe(agent);
      if (reason) {
        this.listeners.onAgentReady?.({ agent, reason });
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
    return new HerdrCoreClient(bin);
  }
  // auto: prefer herdr-core (hc) when present, matching Ovis default for Herdr desktop users
  const bin = config.hcBin ?? resolveHcBin();
  if (bin) return new HerdrCoreClient(bin);
  return new HerdrClient(config.herdrSocket);
}
