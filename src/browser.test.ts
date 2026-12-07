import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import vm from "node:vm";

interface MockElement {
  id: string;
  className: string;
  textContent: string;
  innerHTML: string;
  hidden: boolean;
  disabled: boolean;
  placeholder: string;
  title: string;
  value: string;
  width: number;
  height: number;
  scrollHeight: number;
  scrollTop: number;
  clientHeight: number;
  dataset: Record<string, string>;
  children: MockElement[];
  onclick: ((e?: unknown) => unknown) | null;
  onsubmit: ((e?: unknown) => unknown) | null;
  classList: { toggle: (name: string, force?: boolean) => void };
  setAttribute: (k: string, v: string) => void;
  querySelectorAll: () => MockElement[];
  querySelector: () => MockElement;
  contains: () => boolean;
  append: (...nodes: unknown[]) => void;
  appendChild: (node: unknown) => void;
  remove: () => void;
  getContext: () => Record<string, unknown>;
}

function makeElement(id = ""): MockElement {
  const self: MockElement = {
    id,
    className: "",
    textContent: "",
    innerHTML: "",
    hidden: false,
    disabled: false,
    placeholder: "",
    title: "",
    value: "",
    width: 160,
    height: 48,
    scrollHeight: 0,
    scrollTop: 0,
    clientHeight: 0,
    dataset: {},
    children: [],
    onclick: null,
    onsubmit: null,
    classList: { toggle: () => {} },
    setAttribute: () => {},
    querySelectorAll: () => [],
    querySelector: () => makeElement(),
    contains: () => false,
    append: (...nodes: unknown[]) => {
      for (const n of nodes) {
        if (n && typeof n === "object") self.children.push(n as MockElement);
      }
    },
    appendChild: (node: unknown) => {
      if (node && typeof node === "object") self.children.push(node as MockElement);
    },
    remove: () => {},
    getContext: () => ({
      clearRect: () => {},
      beginPath: () => {},
      roundRect: () => {},
      fill: () => {},
      fillStyle: "",
    }),
  };
  return self;
}

const INDEX_HTML = readFileSync(join(import.meta.dir, "..", "public", "index.html"), "utf8");
const SCRIPT_MATCH = /<script>([\s\S]*?)<\/script>/.exec(INDEX_HTML);
if (!SCRIPT_MATCH?.[1]) {
  throw new Error("Could not extract inline <script> from public/index.html");
}
const PAGE_SCRIPT = SCRIPT_MATCH[1];

function createBrowserHarness() {
  const elements = new Map<string, MockElement>();
  const getEl = (id: string) => {
    let el = elements.get(id);
    if (!el) {
      el = makeElement(id);
      elements.set(id, el);
    }
    return el;
  };

  const sentMessages: Array<Record<string, unknown>> = [];
  const wsRef: {
    current: {
      readyState: number;
      onopen: (() => void) | null;
      onmessage: ((ev: { data: string }) => void) | null;
      onclose: (() => void) | null;
      send: (raw: string) => void;
    } | null;
  } = { current: null };

  class MockWebSocket {
    static OPEN = 1;
    readyState = 1;
    onopen: (() => void) | null = null;
    onmessage: ((ev: { data: string }) => void) | null = null;
    onclose: (() => void) | null = null;
    constructor(_url: string) {
      wsRef.current = this;
    }
    send(raw: string) {
      sentMessages.push(JSON.parse(raw) as Record<string, unknown>);
    }
  }

  let pendingMic:
    | {
        resolve: (stream: { getTracks: () => Array<{ stop: () => void }> }) => void;
        reject: (err: Error) => void;
      }
    | null = null;
  let micRequests = 0;
  let tracksStopped = 0;
  let lastWorkletNode: { port: { onmessage: ((ev: { data: { pcm: ArrayBuffer; rms: number } }) => void) | null } } | null =
    null;

  class MockAudioContext {
    state = "running";
    currentTime = 0;
    destination = {};
    audioWorklet = {
      addModule: async () => {},
    };
    resume = async () => {};
    close = async () => {};
    createMediaStreamSource = () => ({ connect: () => {} });
    createAnalyser = () => ({
      fftSize: 256,
      smoothingTimeConstant: 0.72,
      frequencyBinCount: 128,
      connect: () => {},
      getByteTimeDomainData: () => {},
    });
    createOscillator = () => ({
      type: "sine",
      frequency: { setValueAtTime: () => {} },
      connect: () => {},
      start: () => {},
      stop: () => {},
    });
    createGain = () => ({
      gain: { setValueAtTime: () => {}, exponentialRampToValueAtTime: () => {} },
      connect: () => {},
    });
    createBuffer = () => ({ duration: 0.1, copyToChannel: () => {} });
    createBufferSource = () => ({
      buffer: null,
      playbackRate: { value: 1 },
      connect: () => {},
      start: () => {},
      stop: () => {},
      onended: null,
    });
  }

  class MockAudioWorkletNode {
    port = { onmessage: null as ((ev: { data: { pcm: ArrayBuffer; rms: number } }) => void) | null };
    connect() {}
    disconnect() {}
    constructor() {
      lastWorkletNode = this;
    }
  }

  const context = vm.createContext({
    document: {
      getElementById: getEl,
      createElement: () => makeElement(),
      createTextNode: () => ({}),
      addEventListener: () => {},
      activeElement: null,
    },
    location: { protocol: "http:", host: "127.0.0.1:7327" },
    localStorage: {
      getItem: () => null,
      setItem: () => {},
    },
    navigator: {
      mediaDevices: {
        getUserMedia: () => {
          micRequests += 1;
          return new Promise((resolve, reject) => {
            pendingMic = { resolve, reject };
          });
        },
      },
    },
    WebSocket: MockWebSocket,
    AudioContext: MockAudioContext,
    AudioWorkletNode: MockAudioWorkletNode,
    URL: {
      createObjectURL: () => "blob:mock",
      revokeObjectURL: () => {},
    },
    Blob,
    Int16Array,
    Float32Array,
    Uint8Array,
    btoa,
    atob,
    performance,
    Date,
    Math,
    JSON,
    Number,
    String,
    Boolean,
    Set,
    Map,
    Array,
    Error,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    requestAnimationFrame: () => 0,
  });

  vm.runInContext(
    `${PAGE_SCRIPT}\n;globalThis.__testState = state;`,
    context,
  );

  wsRef.current?.onopen?.();

  const receive = (msg: Record<string, unknown>) => {
    wsRef.current?.onmessage?.({ data: JSON.stringify(msg) });
  };

  const resolveMic = () => {
    const p = pendingMic;
    pendingMic = null;
    p?.resolve({
      getTracks: () => [
        {
          stop: () => {
            tracksStopped += 1;
          },
        },
      ],
    });
  };

  const rejectMic = (message = "Permission denied") => {
    const p = pendingMic;
    pendingMic = null;
    p?.reject(new Error(message));
  };

  return {
    get state() {
      return context.__testState as {
        callPhase: string;
        voiceMode: string;
        noiseGate: boolean;
      };
    },
    sentMessages,
    getEl,
    receive,
    resolveMic,
    rejectMic,
    get micRequests() {
      return micRequests;
    },
    get tracksStopped() {
      return tracksStopped;
    },
    get workletNode() {
      return lastWorkletNode;
    },
  };
}

describe("public/index.html call startup cancellation and mic lifecycle", () => {
  test("remote stop during mic permission wait cancels startup and stops late mic tracks without sending start_call", async () => {
    const h = createBrowserHarness();

    // Start call remotely -> browser awaits getUserMedia in "connecting" phase.
    h.receive({ type: "remote_command", action: "start" });
    await Bun.sleep(5);
    expect(h.state.callPhase).toBe("connecting");
    expect(h.micRequests).toBe(1);
    expect(h.getEl("callBtn").disabled).toBe(false);
    expect(h.getEl("standbyBtn").disabled).toBe(false);

    // Receive /api/voice/stop while still awaiting mic permission.
    h.receive({ type: "remote_command", action: "stop" });
    expect(h.state.callPhase).toBe("standby");
    expect(h.sentMessages).toContainEqual({ type: "enter_standby" });

    // User subsequently grants mic permission -> track must be stopped immediately and start_call must NOT be sent.
    h.resolveMic();
    await Bun.sleep(10);

    expect(h.tracksStopped).toBe(1);
    expect(h.sentMessages.some((m) => m.type === "start_call")).toBe(false);
    expect(h.state.callPhase).toBe("standby");
  });

  test("clicking Cancel/Talk button while connecting cancels startup", async () => {
    const h = createBrowserHarness();

    void h.getEl("callBtn").onclick?.();
    await Bun.sleep(5);
    expect(h.state.callPhase).toBe("connecting");
    expect(h.getEl("callBtn").disabled).toBe(false);

    // Click callBtn again to cancel while connecting.
    void h.getEl("callBtn").onclick?.();
    expect(h.state.callPhase).toBe("standby");

    h.resolveMic();
    await Bun.sleep(10);

    expect(h.tracksStopped).toBe(1);
    expect(h.sentMessages.some((m) => m.type === "start_call")).toBe(false);
  });

  test("auto-wake mic rejection notifies server and ignores stale live_ready", async () => {
    const h = createBrowserHarness();
    h.state.callPhase = "standby";
    h.state.voiceMode = "standby";

    h.receive({ type: "wake_call", reason: "agent_brief", briefLabel: "claude" });
    await Bun.sleep(5);
    expect(h.state.callPhase).toBe("connecting");

    h.rejectMic("NotAllowedError");
    await Bun.sleep(10);

    expect(h.state.callPhase).toBe("standby");
    expect(h.sentMessages).toContainEqual({ type: "enter_standby", reason: "mic_error" });

    // Stale live_ready arriving after mic rejection must not falsely mark page as live.
    h.receive({ type: "live_ready", model: "gemini-4-live", resumed: false });
    expect(h.state.callPhase).toBe("standby");
  });

  test("tags audio frames with speech=false for silence when noise gate is off", async () => {
    const h = createBrowserHarness();
    h.state.noiseGate = false;

    h.receive({ type: "remote_command", action: "start" });
    await Bun.sleep(5);
    h.resolveMic();
    await Bun.sleep(10);
    h.receive({ type: "live_ready", model: "gemini-4-live", resumed: false });
    expect(h.state.callPhase).toBe("live");

    const pcm = new Int16Array([0, 0, 0, 0]).buffer;
    h.workletNode?.port.onmessage?.({ data: { pcm, rms: 0.001 } });
    h.workletNode?.port.onmessage?.({ data: { pcm, rms: 0.05 } });

    const audioMsgs = h.sentMessages.filter((m) => m.type === "audio");
    expect(audioMsgs.length).toBe(2);
    expect(audioMsgs[0]?.speech).toBe(false);
    expect(audioMsgs[1]?.speech).toBe(true);
  });

  test("renders sidebar agent labels using cwd basename or labels.ovis.workspace + kind, never stale title", () => {
    const h = createBrowserHarness();
    h.receive({
      type: "status",
      herdrConnected: true,
      agents: [
        {
          pane_id: "t4n",
          terminal_id: "t4n",
          workspace_id: "default",
          tab_id: "default",
          agent: "claude-code",
          display_agent: "claude-code",
          name: null,
          title: "128与AVP CSV任务分派",
          cwd: "/Users/yu/dev/whistle",
          agent_status: "working",
          completion_seq: 1,
          focused: false,
        },
        {
          pane_id: "t5a",
          terminal_id: "t5a",
          workspace_id: "default",
          tab_id: "default",
          agent: "codex",
          display_agent: "codex",
          name: null,
          title: "旧会话标题",
          cwd: null,
          labels: { "ovis.workspace": "billing" },
          agent_status: "idle",
          completion_seq: 2,
          focused: false,
        },
      ],
      busyPanes: [],
      pendingBriefs: 0,
      config: { runtime: "herdr-core", liveModel: "gemini-4-live", summaryModel: "gemini-4-hydrogen", hasApiKey: true },
    });

    const cards = h.getEl("agentsList").children;
    expect(cards.length).toBe(2);
    const names = cards.map((card) => card.children[0]?.children[0]?.textContent ?? "");
    expect(names).toEqual(["whistle Claude", "billing Codex"]);
    expect(names.join(" ")).not.toContain("128与AVP CSV任务分派");
    expect(names.join(" ")).not.toContain("旧会话标题");
  });
});
