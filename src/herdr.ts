import { createConnection, type Socket } from "node:net";
import { basename } from "node:path";

export type AgentStatus = "idle" | "working" | "blocked" | "done" | "unknown";

export interface BackgroundPendingInfo {
  msg: string;
  tasks: string[];
  status_ms: number | null;
}

export interface HerdrAgent {
  pane_id: string;
  terminal_id: string;
  workspace_id: string;
  tab_id: string;
  agent: string | null;
  display_agent: string | null;
  name: string | null;
  title: string | null;
  cwd: string | null;
  labels?: Record<string, unknown> | null;
  agent_status: AgentStatus;
  completion_seq: number | null;
  focused: boolean;
  background_pending?: BackgroundPendingInfo | null;
}

export interface AgentReadyEvent {
  agent: HerdrAgent;
  reason: "done" | "blocked";
}

export interface HerdrListeners {
  onConnectionChange?: (connected: boolean, error?: string) => void;
  onAgentsChange?: (agents: HerdrAgent[]) => void;
  onAgentWorking?: (agent: HerdrAgent) => void;
  onAgentReady?: (event: AgentReadyEvent) => void;
}

export interface AgentRuntime {
  readonly kind: "herdr-core" | "herdr";
  isConnected(): boolean;
  getCachedAgents(): HerdrAgent[];
  getAgent(paneOrTarget: string): HerdrAgent | undefined;
  listAgents(): Promise<HerdrAgent[]>;
  getTerminalDetail?(paneId: string): Promise<HerdrAgent | null>;
  readAgent(target: string, lines?: number): Promise<string>;
  promptAgent(target: string, text: string): Promise<HerdrAgent | null>;
  start(listeners: HerdrListeners): void;
  stop(): void;
}

export interface AgentCandidate {
  pane_id: string;
  label: string;
  status: AgentStatus;
  cwd: string | null;
}

export type ResolveAgentResult =
  | { kind: "match"; agent: HerdrAgent }
  | { kind: "not_found" }
  | { kind: "ambiguous"; candidates: AgentCandidate[] };

export class AgentTargetError extends Error {
  readonly reason: "not_found" | "ambiguous";
  readonly target: string;
  readonly candidates: AgentCandidate[];

  constructor(reason: "not_found" | "ambiguous", target: string, candidates: AgentCandidate[] = []) {
    const msg =
      reason === "ambiguous"
        ? `ambiguous target: ${target} (${candidates.map((c) => `${c.label} [${c.pane_id}]`).join(", ")})`
        : `target not found: ${target}`;
    super(msg);
    this.name = "AgentTargetError";
    this.reason = reason;
    this.target = target;
    this.candidates = candidates;
  }
}

function toAgentCandidate(agent: HerdrAgent): AgentCandidate {
  return {
    pane_id: agent.pane_id,
    label: agentLabel(agent),
    status: agent.agent_status,
    cwd: agent.cwd,
  };
}

/**
 * Resolves a target string strictly against AI coding agents (excluding plain shells).
 * Returns a match ONLY when uniquely identified; otherwise returns not_found or ambiguous with candidates.
 */
export function resolveAgentTarget(agents: Iterable<HerdrAgent>, rawTarget: string): ResolveAgentResult {
  const target = rawTarget.trim();
  if (!target) return { kind: "not_found" };
  const pool = filterAgentTerminals([...agents]);
  if (pool.length === 0) return { kind: "not_found" };

  const exactId = pool.filter((a) => a.pane_id === target || a.terminal_id === target);
  if (exactId.length === 1) return { kind: "match", agent: exactId[0]! };
  if (exactId.length > 1) return { kind: "ambiguous", candidates: exactId.map(toAgentCandidate) };

  const needle = target.toLowerCase();

  const exactLabel = pool.filter((a) => agentLabel(a).toLowerCase() === needle);
  if (exactLabel.length === 1) return { kind: "match", agent: exactLabel[0]! };
  if (exactLabel.length > 1) return { kind: "ambiguous", candidates: exactLabel.map(toAgentCandidate) };

  const fuzzy = pool.filter(
    (a) =>
      a.pane_id.toLowerCase().startsWith(needle) ||
      agentLabel(a).toLowerCase().includes(needle) ||
      (a.display_agent && a.display_agent.toLowerCase().includes(needle)) ||
      (a.agent && a.agent.toLowerCase().includes(needle)),
  );
  if (fuzzy.length === 1) return { kind: "match", agent: fuzzy[0]! };
  if (fuzzy.length > 1) return { kind: "ambiguous", candidates: fuzzy.map(toAgentCandidate) };

  return { kind: "not_found" };
}

export function matchAgent(agents: Map<string, HerdrAgent>, paneOrTarget: string): HerdrAgent | undefined {
  const direct = agents.get(paneOrTarget);
  if (direct) return direct;
  const needle = paneOrTarget.toLowerCase();
  return [...agents.values()].find(
    (a) =>
      a.terminal_id === paneOrTarget ||
      a.pane_id.startsWith(paneOrTarget) ||
      agentLabel(a).toLowerCase().includes(needle) ||
      (a.display_agent && a.display_agent.toLowerCase().includes(needle)) ||
      (a.agent && a.agent.toLowerCase().includes(needle)),
  );
}

interface TrackedState {
  status: AgentStatus;
  completionSeq: number | null;
}

/**
 * Pure transition detector: determines whether a pane update represents a new
 * user-relevant milestone (finished work or blocked waiting for approval/input).
 */
export class AgentStateTracker {
  private readonly seen = new Map<string, TrackedState>();

  seed(agents: HerdrAgent[]): void {
    this.seen.clear();
    for (const a of agents) {
      this.seen.set(a.pane_id, { status: a.agent_status, completionSeq: a.completion_seq });
    }
  }

  remove(paneId: string): void {
    this.seen.delete(paneId);
  }

  getTracked(paneId: string): TrackedState | undefined {
    return this.seen.get(paneId);
  }

  prune(activePaneIds: Iterable<string>): number {
    const keep = new Set(activePaneIds);
    let removed = 0;
    for (const id of this.seen.keys()) {
      if (!keep.has(id)) {
        this.seen.delete(id);
        removed += 1;
      }
    }
    return removed;
  }

  observe(agent: HerdrAgent): "done" | "blocked" | null {
    const prev = this.seen.get(agent.pane_id);
    const next: TrackedState = { status: agent.agent_status, completionSeq: agent.completion_seq };
    this.seen.set(agent.pane_id, next);
    if (!prev) return null;

    if (agent.agent_status === "blocked" && prev.status !== "blocked") {
      return "blocked";
    }
    if (agent.agent_status === "done" && prev.status !== "done") {
      return "done";
    }
    // Standard CLI agent lifecycle (e.g. herdr-core): working -> idle means the turn completed,
    // even when turn/completion_seq was incremented at prompt submission rather than completion.
    if (prev.status === "working" && agent.agent_status === "idle") {
      return "done";
    }
    // Fast turns may not be caught in "working" between polls, but completion_seq still advances.
    if (
      agent.completion_seq !== null &&
      agent.completion_seq !== prev.completionSeq &&
      (agent.agent_status === "done" || agent.agent_status === "idle")
    ) {
      return "done";
    }
    return null;
  }
}

const AGENT_KIND_MAP: Record<string, string> = {
  claude: "Claude",
  claudecode: "Claude",
  codex: "Codex",
  codexcli: "Codex",
  gemini: "Gemini",
  geminicli: "Gemini",
  opencode: "OpenCode",
  aider: "Aider",
  cursor: "Cursor",
  cursoragent: "Cursor",
  amp: "Amp",
  goose: "Goose",
};

const PLAIN_SHELL_NAMES = new Set([
  "sh",
  "bash",
  "zsh",
  "fish",
  "dash",
  "ash",
  "ksh",
  "csh",
  "tcsh",
  "nu",
  "nushell",
  "pwsh",
  "powershell",
  "cmd",
  "elvish",
  "xonsh",
]);

function normalizeTerminalProgramName(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  const base = basename(trimmed.replace(/\\/g, "/"))
    .replace(/^-+/, "")
    .replace(/\.exe$/i, "")
    .toLowerCase();
  return base || null;
}

export function isAgentTerminal(agent: Pick<HerdrAgent, "agent" | "display_agent">): boolean {
  const raw = agent.display_agent ?? agent.agent;
  const program = normalizeTerminalProgramName(raw);
  if (!program) return false;
  return !PLAIN_SHELL_NAMES.has(program);
}

export function filterAgentTerminals<T extends Pick<HerdrAgent, "agent" | "display_agent">>(agents: T[]): T[] {
  return agents.filter(isAgentTerminal);
}

export function formatAgentKind(raw: string | null | undefined): string {
  const trimmed = raw?.trim();
  if (!trimmed) return "agent";
  const key = trimmed.toLowerCase().replace(/[\s_-]+/g, "");
  return AGENT_KIND_MAP[key] ?? trimmed;
}

function dirNameFromPath(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  const cleaned = trimmed.replace(/\/+$/, "");
  if (!cleaned) return null;
  const name = basename(cleaned);
  return name && name !== "." && name !== "/" ? name : null;
}

export function extractOvisWorkspace(labels: Record<string, unknown> | null | undefined): string | null {
  if (!labels || typeof labels !== "object" || Array.isArray(labels)) return null;
  const direct = labels["ovis.workspace"];
  if (typeof direct === "string") {
    const dir = dirNameFromPath(direct);
    if (dir) return dir;
  }
  const ovis = labels["ovis"];
  if (ovis && typeof ovis === "object" && !Array.isArray(ovis)) {
    const ws = (ovis as Record<string, unknown>)["workspace"];
    if (typeof ws === "string") {
      const dir = dirNameFromPath(ws);
      if (dir) return dir;
    }
  }
  return null;
}

export function agentWorkspaceName(agent: Pick<HerdrAgent, "cwd" | "labels">): string | null {
  return dirNameFromPath(agent.cwd) ?? extractOvisWorkspace(agent.labels);
}

export function extractWhistleName(labels: Record<string, unknown> | null | undefined): string | null {
  if (!labels || typeof labels !== "object" || Array.isArray(labels)) return null;
  const direct = labels["whistle.name"];
  if (typeof direct === "string" && direct.trim()) {
    return direct.trim();
  }
  const nested = labels["whistle"];
  if (nested && typeof nested === "object" && !Array.isArray(nested)) {
    const name = (nested as Record<string, unknown>)["name"];
    if (typeof name === "string" && name.trim()) {
      return name.trim();
    }
  }
  return null;
}

/**
 * Normalizes a raw directory or workspace identifier into a TTS-friendly spoken phrase
 * (e.g. "daily-work" -> "daily work", "personal_context_server" -> "personal context server").
 */
export function normalizeSpokenName(raw: string): string {
  return raw
    .replace(/[-_./]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Returns a human-friendly spoken name for TTS and UI display:
 *   1. `labels["whistle.name"]` (or nested `labels.whistle.name`) if set,
 *   2. normalized workspace/directory name (hyphens/underscores -> spaces, preserving English words),
 *   3. normalized agent kind (e.g. "Claude", "Codex") — never raw terminal addresses.
 */
export function spokenAgentName(
  agent: Pick<HerdrAgent, "agent" | "display_agent" | "cwd" | "labels">,
): string {
  const explicit = extractWhistleName(agent.labels);
  if (explicit) return explicit;
  const ws = agentWorkspaceName(agent);
  if (ws) {
    const normalized = normalizeSpokenName(ws);
    if (normalized) return normalized;
  }
  return formatAgentKind(agent.display_agent ?? agent.agent);
}

export function agentLabel(
  agent: Pick<HerdrAgent, "pane_id" | "agent" | "display_agent" | "cwd" | "labels">,
): string {
  const dir = agentWorkspaceName(agent);
  const kind = formatAgentKind(agent.display_agent ?? agent.agent);
  return dir ? `${dir} ${kind}` : `${kind} [${agent.pane_id.slice(0, 6)}]`;
}

/**
 * Minimal newline-delimited JSON client for the local herdr Unix socket (protocol 22).
 */
export class HerdrClient implements AgentRuntime {
  readonly kind = "herdr" as const;
  private readonly socketPath: string;
  private readonly tracker = new AgentStateTracker();
  private readonly agents = new Map<string, HerdrAgent>();
  private subSocket: Socket | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private connected = false;
  private listeners: HerdrListeners = {};
  private reqCounter = 0;

  constructor(socketPath: string) {
    this.socketPath = socketPath;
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

  async request<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = `w-${++this.reqCounter}`;
    const payload = `${JSON.stringify({ id, method, params })}\n`;

    return new Promise<T>((resolve, reject) => {
      const socket = createConnection(this.socketPath);
      let buffer = "";
      let settled = false;

      const finish = (err: Error | null, value?: T) => {
        if (settled) return;
        settled = true;
        socket.destroy();
        if (err) reject(err);
        else resolve(value as T);
      };

      const timeout = setTimeout(() => finish(new Error(`herdr request ${method} timed out`)), 8000);

      socket.on("connect", () => {
        socket.write(payload);
      });

      socket.on("data", (chunk) => {
        buffer += chunk.toString("utf8");
        const nl = buffer.indexOf("\n");
        if (nl === -1) return;
        clearTimeout(timeout);
        const line = buffer.slice(0, nl).trim();
        try {
          const msg = JSON.parse(line) as { result?: T; error?: { message?: string; code?: string } };
          if (msg.error) {
            finish(new Error(msg.error.message ?? msg.error.code ?? `herdr error on ${method}`));
            return;
          }
          finish(null, msg.result as T);
        } catch (err) {
          finish(err instanceof Error ? err : new Error(String(err)));
        }
      });

      socket.on("error", (err) => {
        clearTimeout(timeout);
        finish(err);
      });
    });
  }

  async listAgents(): Promise<HerdrAgent[]> {
    const res = await this.request<{ type: string; agents?: HerdrAgent[] }>("agent.list", {});
    const list = Array.isArray(res.agents) ? res.agents : [];
    this.agents.clear();
    for (const a of list) this.agents.set(a.pane_id, a);
    return list;
  }

  async readAgent(target: string, lines = 160): Promise<string> {
    const trimmed = target.trim();
    const exactCached = trimmed ? this.agents.get(trimmed) : undefined;
    let paneId: string;
    if (exactCached && isAgentTerminal(exactCached)) {
      paneId = exactCached.pane_id;
    } else {
      try {
        await this.listAgents();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(`failed to refresh agent list: ${msg}`);
      }
      const resolved = resolveAgentTarget(this.agents.values(), trimmed);
      if (resolved.kind === "not_found") {
        throw new AgentTargetError("not_found", trimmed);
      }
      if (resolved.kind === "ambiguous") {
        throw new AgentTargetError("ambiguous", trimmed, resolved.candidates);
      }
      paneId = resolved.agent.pane_id;
    }
    const res = await this.request<{ type: string; read?: { text?: string } }>("agent.read", {
      target: paneId,
      source: "recent_unwrapped",
      format: "text",
      strip_ansi: true,
      lines,
    });
    return res.read?.text ?? "";
  }

  async promptAgent(target: string, text: string): Promise<HerdrAgent | null> {
    const trimmed = target.trim();
    const exactCached = trimmed ? this.agents.get(trimmed) : undefined;
    let targetAgent: HerdrAgent;
    if (exactCached && isAgentTerminal(exactCached)) {
      targetAgent = exactCached;
    } else {
      try {
        await this.listAgents();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(`failed to refresh agent list: ${msg}`);
      }
      const resolved = resolveAgentTarget(this.agents.values(), trimmed);
      if (resolved.kind === "not_found") {
        throw new AgentTargetError("not_found", trimmed);
      }
      if (resolved.kind === "ambiguous") {
        throw new AgentTargetError("ambiguous", trimmed, resolved.candidates);
      }
      targetAgent = resolved.agent;
    }
    const paneId = targetAgent.pane_id;
    const res = await this.request<{ type: string; agent?: HerdrAgent }>("agent.prompt", {
      target: paneId,
      text,
    });
    if (res.agent) {
      this.agents.set(res.agent.pane_id, res.agent);
      return res.agent;
    }
    return this.agents.get(paneId) ?? targetAgent;
  }

  start(listeners: HerdrListeners): void {
    this.listeners = listeners;
    this.stopped = false;
    void this.connectSubscription();
  }

  stop(): void {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.subSocket) {
      this.subSocket.destroy();
      this.subSocket = null;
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
      void this.connectSubscription();
    }, 3000);
  }

  private async connectSubscription(): Promise<void> {
    if (this.stopped) return;
    try {
      const initial = await this.listAgents();
      if (this.stopped) return;
      this.tracker.seed(initial);
      this.listeners.onAgentsChange?.(initial);
    } catch (err) {
      if (this.stopped) return;
      this.setConnected(false, err instanceof Error ? err.message : String(err));
      this.scheduleReconnect();
      return;
    }

    if (this.stopped) return;
    const socket = createConnection(this.socketPath);
    this.subSocket = socket;
    let buffer = "";

    socket.on("connect", () => {
      this.setConnected(true);
      const subscribeReq = {
        id: `sub-${++this.reqCounter}`,
        method: "events.subscribe",
        params: {
          subscriptions: [
            { type: "pane.created" },
            { type: "pane.updated" },
            { type: "pane.closed" },
            { type: "pane.exited" },
            { type: "pane.agent_detected" },
          ],
        },
      };
      socket.write(`${JSON.stringify(subscribeReq)}\n`);
    });

    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        this.handleStreamLine(line);
      }
    });

    socket.on("error", (err) => {
      this.setConnected(false, err.message);
    });

    socket.on("close", () => {
      if (this.subSocket === socket) this.subSocket = null;
      this.setConnected(false);
      this.scheduleReconnect();
    });
  }

  private handleStreamLine(line: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    const event = msg["event"];
    if (typeof event !== "string") return;
    const data = (msg["data"] ?? {}) as Record<string, unknown>;

    if (event === "pane_closed" || event === "pane_exited") {
      const paneId = typeof data["pane_id"] === "string" ? data["pane_id"] : null;
      if (paneId) {
        this.agents.delete(paneId);
        this.tracker.remove(paneId);
        this.listeners.onAgentsChange?.(this.getCachedAgents());
      }
      return;
    }

    if (event === "pane_created" || event === "pane_updated" || event === "pane_agent_detected") {
      void this.syncAndDetectTransitions();
    }
  }

  private async syncAndDetectTransitions(): Promise<void> {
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
