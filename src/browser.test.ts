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
  type MockBufferSource = {
    buffer: unknown;
    playbackRate: { value: number };
    connect: () => void;
    start: () => void;
    stop: () => void;
    stopped: boolean;
    onended: (() => void) | null;
  };
  let lastBufferSource: MockBufferSource | null = null;
  const bufferSources: MockBufferSource[] = [];
  const spokenUtterances: Array<{
    text: string;
    lang: string;
    rate: number;
    onend: (() => void) | null;
    onerror: (() => void) | null;
  }> = [];
  let speechSynthesisCancelCount = 0;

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
    createBufferSource = () => {
      const src = {
        buffer: null,
        playbackRate: { value: 1 },
        connect: () => {},
        start: () => {},
        stopped: false,
        stop: () => {
          src.stopped = true;
        },
        onended: null as (() => void) | null,
      };
      lastBufferSource = src;
      bufferSources.push(src);
      return src;
    };
  }

  class MockSpeechSynthesisUtterance {
    text: string;
    lang = "";
    rate = 1;
    onend: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor(text: string) {
      this.text = text;
    }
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
    SpeechSynthesisUtterance: MockSpeechSynthesisUtterance,
    speechSynthesis: {
      speak: (utt: MockSpeechSynthesisUtterance) => {
        spokenUtterances.push(utt);
      },
      cancel: () => {
        speechSynthesisCancelCount += 1;
      },
    },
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
        aiSpeaking: boolean;
        briefSpeaking: boolean;
        receiptSpeaking: boolean;
        briefListening: boolean;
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
    get bufferSource() {
      return lastBufferSource;
    },
    bufferSources,
    spokenUtterances,
    get speechSynthesisCancelCount() {
      return speechSynthesisCancelCount;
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

  test("speak_brief plays TTS without opening mic or Live, then runs local listen window and closes mic on timeout", async () => {
    const h = createBrowserHarness();
    h.state.callPhase = "standby";
    h.state.voiceMode = "standby";

    h.receive({
      type: "speak_brief",
      brief: { paneId: "t1", label: "whistle Claude", status: "done", spoken: "测试通过了" },
      spokenText: "测试通过了",
      audio: { data: "AAAAAA==", mimeType: "audio/pcm;rate=24000" },
      listenWindowMs: 40,
    });
    await Bun.sleep(5);

    // During TTS playback: no mic requested, no start_call sent, Live stays closed.
    expect(h.state.briefSpeaking).toBe(true);
    expect(h.state.briefListening).toBe(false);
    expect(h.micRequests).toBe(0);
    expect(h.sentMessages.some((m) => m.type === "start_call")).toBe(false);

    // Finish TTS playback -> local energy listen window starts (still no start_call!).
    h.bufferSource?.onended?.();
    await Bun.sleep(5);
    expect(h.state.briefSpeaking).toBe(false);
    expect(h.state.briefListening).toBe(true);
    expect(h.micRequests).toBe(1);
    h.resolveMic();
    await Bun.sleep(5);

    // Silent frame during local listen must NOT send audio or start Live.
    const pcm = new Int16Array([0, 0, 0, 0]).buffer;
    h.workletNode?.port.onmessage?.({ data: { pcm, rms: 0.001 } });
    expect(h.sentMessages.some((m) => m.type === "audio")).toBe(false);
    expect(h.sentMessages.some((m) => m.type === "start_call")).toBe(false);

    // After listen window expires with silence -> mic closes and stays in standby.
    await Bun.sleep(55);
    expect(h.state.briefListening).toBe(false);
    expect(h.state.callPhase).toBe("standby");
    expect(h.tracksStopped).toBe(1);
    expect(h.sentMessages.some((m) => m.type === "start_call")).toBe(false);
  });

  test("local speech detection during post-TTS listen window promotes seamlessly to Live reusing open mic", async () => {
    const h = createBrowserHarness();
    h.state.callPhase = "standby";
    h.state.voiceMode = "standby";

    h.receive({
      type: "speak_brief",
      brief: { paneId: "t2", label: "whistle Claude", status: "blocked", spoken: "需要确认部署" },
      spokenText: "需要确认部署",
      audio: { data: "AAAAAA==", mimeType: "audio/pcm;rate=24000" },
      listenWindowMs: 500,
    });
    await Bun.sleep(5);
    h.bufferSource?.onended?.();
    await Bun.sleep(5);
    h.resolveMic();
    await Bun.sleep(5);

    expect(h.state.briefListening).toBe(true);
    expect(h.micRequests).toBe(1);

    // Two frames above RMS_THRESHOLD trigger local speech wakeup -> start_call sent, mic reused!
    const pcm = new Int16Array([1000, 1000, 1000, 1000]).buffer;
    h.workletNode?.port.onmessage?.({ data: { pcm, rms: 0.015 } });
    expect(h.sentMessages.some((m) => m.type === "start_call")).toBe(false);
    h.workletNode?.port.onmessage?.({ data: { pcm, rms: 0.015 } });

    expect(h.state.briefListening).toBe(false);
    expect(h.state.callPhase).toBe("connecting");
    expect(h.micRequests).toBe(1);
    expect(h.tracksStopped).toBe(0);
    expect(h.sentMessages).toContainEqual({
      type: "start_call",
      pace: "brisk",
      trigger: "voice_followup",
    });
  });

  test("remote toggle during TTS playback stops TTS and opens Live", async () => {
    const h = createBrowserHarness();
    h.state.callPhase = "standby";
    h.state.voiceMode = "standby";

    h.receive({
      type: "speak_brief",
      brief: { paneId: "t1", label: "whistle Claude", status: "done", spoken: "完成" },
      spokenText: "完成",
      audio: { data: "AAAAAA==", mimeType: "audio/pcm;rate=24000" },
      listenWindowMs: 5000,
    });
    await Bun.sleep(5);
    const src = h.bufferSource;
    expect(h.state.briefSpeaking).toBe(true);

    h.receive({ type: "remote_command", action: "toggle" });
    await Bun.sleep(5);
    expect(src?.stopped).toBe(true);
    expect(h.state.briefSpeaking).toBe(false);
    expect(h.state.callPhase).toBe("connecting");
    h.resolveMic();
    await Bun.sleep(5);
    expect(h.sentMessages).toContainEqual({
      type: "start_call",
      pace: "brisk",
      trigger: "manual",
    });
  });

  test("falls back to browser speechSynthesis when speak_brief audio is null", async () => {
    const h = createBrowserHarness();
    h.state.callPhase = "standby";
    h.state.voiceMode = "standby";

    h.receive({
      type: "speak_brief",
      brief: { paneId: "t3", label: "api Codex", status: "done", spoken: "编译完成" },
      spokenText: "编译完成",
      audio: null,
      listenWindowMs: 40,
    });
    await Bun.sleep(5);

    expect(h.spokenUtterances.length).toBe(1);
    expect(h.spokenUtterances[0]?.text).toBe("编译完成");
    expect(h.micRequests).toBe(0);

    h.spokenUtterances[0]?.onend?.();
    await Bun.sleep(5);
    expect(h.state.briefSpeaking).toBe(false);
    expect(h.state.briefListening).toBe(true);
    expect(h.micRequests).toBe(1);

    h.resolveMic();
    await Bun.sleep(55);
    expect(h.state.briefListening).toBe(false);
    expect(h.tracksStopped).toBe(1);
  });

  test("sends brief_tts_done and defers local listen window while pendingBriefs > 0 until merged brief finishes", async () => {
    const h = createBrowserHarness();
    h.state.callPhase = "standby";
    h.state.voiceMode = "standby";

    h.receive({
      type: "speak_brief",
      speakId: 1,
      brief: { paneId: "t1", label: "whistle Claude", status: "done", spoken: "第一条" },
      spokenText: "第一条",
      audio: { data: "AAAAAA==", mimeType: "audio/pcm;rate=24000" },
      listenWindowMs: 5000,
    });
    await Bun.sleep(5);

    // While first brief is playing, server reports 2 queued briefs.
    h.receive({ type: "pending_briefs", count: 2 });
    h.bufferSource?.onended?.();
    await Bun.sleep(5);

    // Client notifies brief_tts_done and does NOT prematurely open mic between back-to-back utterances.
    expect(h.sentMessages).toContainEqual({ type: "brief_tts_done", speakId: 1 });
    expect(h.state.briefListening).toBe(false);
    expect(h.micRequests).toBe(0);

    // Server drains backlog and sends merged speak_brief (#2).
    h.receive({ type: "pending_briefs", count: 0 });
    h.receive({
      type: "speak_brief",
      speakId: 2,
      brief: { paneId: "t2", label: "web Claude", status: "blocked", spoken: "合并简报" },
      spokenText: "合并简报",
      audio: { data: "AAAAAA==", mimeType: "audio/pcm;rate=24000" },
      listenWindowMs: 40,
    });
    await Bun.sleep(5);
    expect(h.state.briefSpeaking).toBe(true);

    // When merged brief finishes with pendingBriefs === 0, client sends brief_tts_done and opens local listen window.
    h.bufferSource?.onended?.();
    await Bun.sleep(5);
    expect(h.sentMessages).toContainEqual({ type: "brief_tts_done", speakId: 2 });
    expect(h.state.briefListening).toBe(true);
    expect(h.micRequests).toBe(1);
    h.resolveMic();
    await Bun.sleep(55);
    expect(h.state.briefListening).toBe(false);
    expect(h.tracksStopped).toBe(1);
  });

  test("opens deferred listen window when server replies brief_tts_idle after pruning stale backlog", async () => {
    const h = createBrowserHarness();
    h.state.callPhase = "standby";
    h.state.voiceMode = "standby";

    h.receive({
      type: "speak_brief",
      speakId: 7,
      brief: { paneId: "t1", label: "whistle Claude", status: "done", spoken: "完成" },
      spokenText: "完成",
      audio: { data: "AAAAAA==", mimeType: "audio/pcm;rate=24000" },
      listenWindowMs: 40,
    });
    await Bun.sleep(5);
    h.receive({ type: "pending_briefs", count: 1 });
    h.bufferSource?.onended?.();
    await Bun.sleep(5);
    expect(h.state.briefListening).toBe(false);
    expect(h.micRequests).toBe(0);

    h.receive({ type: "brief_tts_idle", speakId: 7 });
    await Bun.sleep(5);
    expect(h.state.briefListening).toBe(true);
    expect(h.micRequests).toBe(1);
    h.resolveMic();
    await Bun.sleep(55);
    expect(h.state.briefListening).toBe(false);
  });

  test("renders warning banner in conversation stream when server emits warning message", () => {
    const h = createBrowserHarness();
    h.receive({
      type: "warning",
      kind: "unverified_send_claim",
      message: "模型回复似乎表示已发送，但本轮没有成功的 send_to_agent 调用。",
    });
    const stream = h.getEl("stream");
    const banner = stream.children.find((c) => c.className === "warning-banner");
    expect(banner).toBeDefined();
    expect(banner?.textContent).toContain("模型回复似乎表示已发送");
  });

  test("H2: buffers ~0.5s pre-roll + trigger + connecting audio and flushes in order on live_ready; clears on cancel/error", async () => {
    const frameBase64 = (val: number) => {
      const buf = new Int16Array([val, val, val, val]).buffer;
      const bytes = new Uint8Array(buf);
      let bin = "";
      for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
      return { buf, b64: btoa(bin) };
    };

    const h = createBrowserHarness();
    h.state.noiseGate = false;
    h.state.callPhase = "standby";
    h.state.voiceMode = "standby";

    h.receive({
      type: "speak_brief",
      brief: { paneId: "t1", label: "whistle Claude", status: "done", spoken: "完成" },
      spokenText: "完成",
      audio: { data: "AAAAAA==", mimeType: "audio/pcm;rate=24000" },
      listenWindowMs: 5000,
    });
    await Bun.sleep(5);
    h.bufferSource?.onended?.();
    await Bun.sleep(5);
    h.resolveMic();
    await Bun.sleep(5);

    // Feed 4 quiet pre-roll frames (only last 3 + 2 trigger frames = 5 frames = ~0.5s should be kept)
    const f0 = frameBase64(10);
    const f1 = frameBase64(20);
    const f2 = frameBase64(30);
    const f3 = frameBase64(40);
    const t1 = frameBase64(1000);
    const t2 = frameBase64(1100);
    const c1 = frameBase64(1200);
    const c2 = frameBase64(1300);

    h.workletNode?.port.onmessage?.({ data: { pcm: f0.buf, rms: 0.002 } });
    h.workletNode?.port.onmessage?.({ data: { pcm: f1.buf, rms: 0.003 } });
    h.workletNode?.port.onmessage?.({ data: { pcm: f2.buf, rms: 0.004 } });
    h.workletNode?.port.onmessage?.({ data: { pcm: f3.buf, rms: 0.005 } });
    // Two loud trigger frames promote to connecting
    h.workletNode?.port.onmessage?.({ data: { pcm: t1.buf, rms: 0.02 } });
    h.workletNode?.port.onmessage?.({ data: { pcm: t2.buf, rms: 0.02 } });
    expect(h.state.callPhase).toBe("connecting");

    // Frames captured while connecting are buffered, not sent yet
    h.workletNode?.port.onmessage?.({ data: { pcm: c1.buf, rms: 0.025 } });
    h.workletNode?.port.onmessage?.({ data: { pcm: c2.buf, rms: 0.02 } });
    expect(h.sentMessages.filter((m) => m.type === "audio").length).toBe(0);

    // On live_ready, all buffered frames flush in exact FIFO order
    h.receive({ type: "live_ready", model: "gemini-4-live", resumed: false });
    const flushed = h.sentMessages.filter((m) => m.type === "audio").map((m) => m.data);
    expect(flushed).toEqual([f1.b64, f2.b64, f3.b64, t1.b64, t2.b64, c1.b64, c2.b64]);

    // Now verify cancel/error while connecting clears buffered audio so next live_ready doesn't replay stale frames
    const h2 = createBrowserHarness();
    h2.state.callPhase = "standby";
    h2.state.voiceMode = "standby";
    h2.receive({
      type: "speak_brief",
      brief: { paneId: "t2", label: "whistle Claude", status: "done", spoken: "完成" },
      spokenText: "完成",
      audio: { data: "AAAAAA==", mimeType: "audio/pcm;rate=24000" },
      listenWindowMs: 5000,
    });
    await Bun.sleep(5);
    h2.bufferSource?.onended?.();
    await Bun.sleep(5);
    h2.resolveMic();
    await Bun.sleep(5);

    h2.workletNode?.port.onmessage?.({ data: { pcm: t1.buf, rms: 0.03 } }); // >= 2x threshold -> promotes immediately
    expect(h2.state.callPhase).toBe("connecting");
    h2.workletNode?.port.onmessage?.({ data: { pcm: c1.buf, rms: 0.02 } });
    // Connect fails -> clears buffer
    h2.receive({ type: "error", message: "connect failed" });
    expect(h2.state.callPhase).toBe("standby");

    // Start a fresh manual call and open live_ready -> stale frames must NOT be sent
    h2.receive({ type: "remote_command", action: "start" });
    await Bun.sleep(5);
    h2.resolveMic();
    await Bun.sleep(10);
    h2.receive({ type: "live_ready", model: "gemini-4-live", resumed: false });
    expect(h2.sentMessages.filter((m) => m.type === "audio").length).toBe(0);
  });

  test("H2 (review2): drops quiet frames before speech on buffer overflow and respects Noise Gate during flush", async () => {
    const frameBase64 = (val: number) => {
      const buf = new Int16Array([val, val, val, val]).buffer;
      const bytes = new Uint8Array(buf);
      let bin = "";
      for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
      return { buf, b64: btoa(bin) };
    };

    // (a) 105 frames: 3 quiet pre-roll + 2 loud speech frames (4, 5) + 100 quiet frames while connecting.
    const h = createBrowserHarness();
    h.state.noiseGate = false;
    h.state.callPhase = "standby";
    h.state.voiceMode = "standby";
    h.receive({
      type: "speak_brief",
      brief: { paneId: "t1", label: "whistle Claude", status: "done", spoken: "完成" },
      spokenText: "完成",
      audio: { data: "AAAAAA==", mimeType: "audio/pcm;rate=24000" },
      listenWindowMs: 5000,
    });
    await Bun.sleep(5);
    h.bufferSource?.onended?.();
    await Bun.sleep(5);
    h.resolveMic();
    await Bun.sleep(5);

    for (let i = 1; i <= 3; i++) {
      h.workletNode?.port.onmessage?.({ data: { pcm: frameBase64(i).buf, rms: 0.002 } });
    }
    const speech4 = frameBase64(4000);
    const speech5 = frameBase64(5000);
    h.workletNode?.port.onmessage?.({ data: { pcm: speech4.buf, rms: 0.02 } });
    h.workletNode?.port.onmessage?.({ data: { pcm: speech5.buf, rms: 0.02 } });
    expect(h.state.callPhase).toBe("connecting");

    for (let i = 6; i <= 105; i++) {
      h.workletNode?.port.onmessage?.({ data: { pcm: frameBase64(i).buf, rms: 0.001 } });
    }
    h.receive({ type: "live_ready", model: "gemini-4-live", resumed: false });
    const flushedOverflow = h.sentMessages.filter((m) => m.type === "audio").map((m) => m.data);
    expect(flushedOverflow).toContain(speech4.b64);
    expect(flushedOverflow).toContain(speech5.b64);

    // (b) With Noise Gate ON, manual start + 20 quiet frames during connecting must send 0 frames on live_ready.
    const hGate = createBrowserHarness();
    hGate.state.noiseGate = true;
    hGate.receive({ type: "remote_command", action: "start" });
    await Bun.sleep(5);
    hGate.resolveMic();
    await Bun.sleep(10);
    expect(hGate.state.callPhase).toBe("connecting");
    for (let i = 0; i < 20; i++) {
      hGate.workletNode?.port.onmessage?.({ data: { pcm: frameBase64(i + 1).buf, rms: 0.001 } });
    }
    hGate.receive({ type: "live_ready", model: "gemini-4-live", resumed: false });
    expect(hGate.sentMessages.filter((m) => m.type === "audio").length).toBe(0);
  });

  test("send_receipt plays during active Live call without overlapping model speech, and defers mid-receipt model audio", async () => {
    const h = createBrowserHarness();

    // Connect Live call.
    h.receive({ type: "remote_command", action: "start" });
    await Bun.sleep(5);
    h.resolveMic();
    await Bun.sleep(10);
    h.receive({ type: "live_ready", model: "gemini-4-live", resumed: false });
    expect(h.state.callPhase).toBe("live");

    // 1. Model is speaking (audio chunk active).
    h.receive({ type: "audio", data: "AAAAAA==", mimeType: "audio/pcm;rate=24000" });
    expect(h.state.aiSpeaking).toBe(true);
    expect(h.bufferSources.length).toBe(1);
    const modelSrc1 = h.bufferSources[0]!;

    // Two-target receipt (one ok, one failed) arrives while model is speaking.
    h.receive({
      type: "send_receipt",
      receiptId: 1,
      items: [
        { callId: "c-1", target: "t1", paneId: "t1", label: "api Claude", ok: true },
        { callId: "c-2", target: "web Claude", label: "web Claude", ok: false, reason: "not_found" },
      ],
      spokenText: "已发到 api Claude；发到 web Claude 失败，找不到目标",
      audio: { data: "AAAAAA==", mimeType: "audio/pcm;rate=24000" },
    });
    await Bun.sleep(5);

    // UI banner appears immediately with callIds, while receipt audio WAITS for model to finish!
    const receiptBanner = h.getEl("stream").children.find((c) => c.className.startsWith("receipt-banner"));
    expect(receiptBanner).toBeDefined();
    expect(receiptBanner?.className).toBe("receipt-banner mixed");
    expect(receiptBanner?.dataset.callIds).toBe("c-1,c-2");
    expect(receiptBanner?.textContent).toContain("已发到 api Claude；发到 web Claude 失败，找不到目标");
    expect(h.state.receiptSpeaking).toBe(false);
    expect(h.bufferSources.length).toBe(1);

    // Even if model chunk 1 ends BEFORE turn_complete, receipt still waits for turn_complete.
    modelSrc1.onended?.();
    await Bun.sleep(5);
    expect(h.state.aiSpeaking).toBe(false);
    expect(h.state.receiptSpeaking).toBe(false);
    expect(h.bufferSources.length).toBe(1);

    // Once turn_complete arrives, receipt immediately plays during the active Live call!
    h.receive({ type: "turn_complete" });
    await Bun.sleep(5);
    expect(h.state.receiptSpeaking).toBe(true);
    expect(h.bufferSources.length).toBe(2);
    const receiptSrc1 = h.bufferSources[1]!;

    // 2. If model starts sending audio while receipt is still playing, model audio is deferred (no overlap!).
    h.receive({ type: "audio", data: "AAAAAA==", mimeType: "audio/pcm;rate=24000" });
    expect(h.state.aiSpeaking).toBe(false);
    expect(h.bufferSources.length).toBe(2);

    // When receipt finishes, deferred model audio starts playing cleanly.
    receiptSrc1.onended?.();
    await Bun.sleep(5);
    expect(h.state.receiptSpeaking).toBe(false);
    expect(h.state.aiSpeaking).toBe(true);
    expect(h.bufferSources.length).toBe(3);

    h.bufferSources[2]!.onended?.();
    h.receive({ type: "turn_complete" });
    expect(h.state.aiSpeaking).toBe(false);
  });

  test("review4 中1 & 中2: deferred receipt audio plays by receiptId, and standby brief vs receipt playback are mutually exclusive in both directions", async () => {
    // (a) 中1: send_receipt with audioPending=true renders immediately, then send_receipt_audio starts playback by receiptId.
    const h0 = createBrowserHarness();
    h0.receive({ type: "remote_command", action: "start" });
    await Bun.sleep(5);
    h0.resolveMic();
    await Bun.sleep(10);
    h0.receive({ type: "live_ready", model: "gemini-4-live", resumed: false });

    h0.receive({
      type: "send_receipt",
      receiptId: 9,
      items: [{ callId: "c-9", target: "t4n", paneId: "t4n", label: "daily-work Claude", ok: true }],
      spokenText: "已发到 daily-work Claude",
      audio: null,
      audioPending: true,
    });
    await Bun.sleep(5);

    const banner0 = h0.getEl("stream").children.find((c) => c.className.startsWith("receipt-banner"));
    expect(banner0?.textContent).toContain("已发到 daily-work Claude");
    expect(h0.state.receiptSpeaking).toBe(false);
    expect(h0.bufferSources.length).toBe(0);
    expect(h0.spokenUtterances.length).toBe(0);

    h0.receive({
      type: "send_receipt_audio",
      receiptId: 9,
      audio: { data: "AAAAAA==", mimeType: "audio/pcm;rate=24000" },
    });
    await Bun.sleep(5);
    expect(h0.state.receiptSpeaking).toBe(true);
    expect(h0.bufferSources.length).toBe(1);
    h0.bufferSources[0]!.onended?.();
    expect(h0.state.receiptSpeaking).toBe(false);

    // (b) 中2 Direction A: receipt playing in standby -> speak_brief arrives -> brief WAITS until receipt ends!
    const h1 = createBrowserHarness();
    h1.state.callPhase = "standby";
    h1.state.voiceMode = "standby";

    h1.receive({
      type: "send_receipt",
      receiptId: 1,
      items: [{ callId: "c-1", target: "t1", paneId: "t1", label: "api Claude", ok: true }],
      spokenText: "已发到 api Claude",
      audio: { data: "AAAAAA==", mimeType: "audio/pcm;rate=24000" },
    });
    await Bun.sleep(5);
    expect(h1.state.receiptSpeaking).toBe(true);
    expect(h1.bufferSources.length).toBe(1);

    h1.receive({
      type: "speak_brief",
      speakId: 1,
      brief: { paneId: "t2", label: "web Claude", status: "done", spoken: "测试通过" },
      spokenText: "测试通过",
      audio: { data: "AAAAAA==", mimeType: "audio/pcm;rate=24000" },
      listenWindowMs: 5000,
    });
    await Bun.sleep(5);
    expect(h1.state.briefSpeaking).toBe(false);
    expect(h1.bufferSources.length).toBe(1);

    // Once receipt finishes, deferred standby brief begins playing!
    h1.bufferSources[0]!.onended?.();
    await Bun.sleep(5);
    expect(h1.state.receiptSpeaking).toBe(false);
    expect(h1.state.briefSpeaking).toBe(true);
    expect(h1.bufferSources.length).toBe(2);

    // (c) 中2 Direction B: standby brief playing -> receipt arrives (queued) -> manual connect stops brief -> queued receipt starts!
    const h2 = createBrowserHarness();
    h2.state.callPhase = "standby";
    h2.state.voiceMode = "standby";

    h2.receive({
      type: "speak_brief",
      speakId: 2,
      brief: { paneId: "t2", label: "web Claude", status: "done", spoken: "正在播简报" },
      spokenText: "正在播简报",
      audio: { data: "AAAAAA==", mimeType: "audio/pcm;rate=24000" },
      listenWindowMs: 5000,
    });
    await Bun.sleep(5);
    expect(h2.state.briefSpeaking).toBe(true);
    expect(h2.bufferSources.length).toBe(1);

    h2.receive({
      type: "send_receipt",
      receiptId: 2,
      items: [{ callId: "c-2", target: "t1", paneId: "t1", label: "api Claude", ok: true }],
      spokenText: "已发到 api Claude",
      audio: { data: "AAAAAA==", mimeType: "audio/pcm;rate=24000" },
    });
    await Bun.sleep(5);
    expect(h2.state.receiptSpeaking).toBe(false);
    expect(h2.bufferSources.length).toBe(1);

    // Manual connect stops brief and stays quiet -> queued receipt MUST start playing!
    h2.receive({ type: "remote_command", action: "start" });
    await Bun.sleep(5);
    expect(h2.state.briefSpeaking).toBe(false);
    expect(h2.state.receiptSpeaking).toBe(true);
    expect(h2.bufferSources.length).toBe(2);
  });

  test("review5 2 & 3: multiple deferred standby briefs queue by speakId without overwriting, and late receipt audio plays once after speechSynthesis error", async () => {
    // (a) Item 2: while receipt is playing, speakId=1 and speakId=2 arrive -> both play in order and send brief_tts_done!
    const h = createBrowserHarness();
    h.state.callPhase = "standby";
    h.state.voiceMode = "standby";

    h.receive({
      type: "send_receipt",
      receiptId: 1,
      items: [{ callId: "c-1", target: "t1", paneId: "t1", label: "api Claude", ok: true }],
      spokenText: "已发到 api Claude",
      audio: { data: "AAAAAA==", mimeType: "audio/pcm;rate=24000" },
    });
    await Bun.sleep(5);
    expect(h.state.receiptSpeaking).toBe(true);
    expect(h.bufferSources.length).toBe(1);

    h.receive({
      type: "speak_brief",
      speakId: 1,
      brief: { paneId: "t1", label: "api Claude", status: "done", spoken: "第一条简报" },
      spokenText: "第一条简报",
      audio: { data: "AAAAAA==", mimeType: "audio/pcm;rate=24000" },
      listenWindowMs: 5000,
    });
    h.receive({
      type: "speak_brief",
      speakId: 2,
      brief: { paneId: "t2", label: "web Claude", status: "done", spoken: "第二条简报" },
      spokenText: "第二条简报",
      audio: { data: "AAAAAA==", mimeType: "audio/pcm;rate=24000" },
      listenWindowMs: 5000,
    });
    await Bun.sleep(5);
    expect(h.state.briefSpeaking).toBe(false);
    expect(h.bufferSources.length).toBe(1);

    // Receipt ends -> brief 1 starts.
    h.bufferSources[0]!.onended?.();
    await Bun.sleep(5);
    expect(h.state.briefSpeaking).toBe(true);
    expect(h.bufferSources.length).toBe(2);

    // Brief 1 ends -> sends brief_tts_done(1) and immediately starts brief 2!
    h.bufferSources[1]!.onended?.();
    await Bun.sleep(5);
    expect(h.sentMessages).toContainEqual({ type: "brief_tts_done", speakId: 1 });
    expect(h.state.briefSpeaking).toBe(true);
    expect(h.bufferSources.length).toBe(3);

    // Brief 2 ends -> sends brief_tts_done(2)!
    h.bufferSources[2]!.onended?.();
    await Bun.sleep(5);
    expect(h.sentMessages).toContainEqual({ type: "brief_tts_done", speakId: 2 });

    // (b) Item 3: fallback speechSynthesis errors -> late valid send_receipt_audio plays ONCE!
    const h2 = createBrowserHarness();
    h2.receive({ type: "remote_command", action: "start" });
    await Bun.sleep(5);
    h2.resolveMic();
    await Bun.sleep(10);
    h2.receive({ type: "live_ready", model: "gemini-4-live", resumed: false });

    h2.receive({
      type: "send_receipt",
      receiptId: 5,
      items: [{ callId: "c-5", target: "t1", paneId: "t1", label: "api Claude", ok: true }],
      spokenText: "已发到 api Claude",
      audio: null,
      audioPending: true,
      audioFallbackMs: 20,
    });
    await Bun.sleep(35);
    // Fallback timer triggered browser speechSynthesis.
    expect(h2.spokenUtterances.length).toBe(1);
    expect(h2.bufferSources.length).toBe(0);

    // Browser speechSynthesis fails (onerror).
    h2.spokenUtterances[0]!.onerror?.();
    await Bun.sleep(5);
    expect(h2.state.receiptSpeaking).toBe(false);

    // Late valid audio arrives for receiptId 5 -> MUST play once!
    h2.receive({
      type: "send_receipt_audio",
      receiptId: 5,
      audio: { data: "AAAAAA==", mimeType: "audio/pcm;rate=24000" },
    });
    await Bun.sleep(5);
    expect(h2.bufferSources.length).toBe(1);
    expect(h2.state.receiptSpeaking).toBe(true);
    h2.bufferSources[0]!.onended?.();
    expect(h2.state.receiptSpeaking).toBe(false);

    // Duplicate send_receipt_audio for receiptId 5 -> must NOT replay!
    h2.receive({
      type: "send_receipt_audio",
      receiptId: 5,
      audio: { data: "AAAAAA==", mimeType: "audio/pcm;rate=24000" },
    });
    await Bun.sleep(5);
    expect(h2.bufferSources.length).toBe(1);

    // Contrast: when speechSynthesis fallback SUCCEEDS (onend), late audio must NOT replay.
    h2.receive({
      type: "send_receipt",
      receiptId: 6,
      items: [{ callId: "c-6", target: "t1", paneId: "t1", label: "api Claude", ok: true }],
      spokenText: "已发到 api Claude",
      audio: null,
      audioPending: true,
      audioFallbackMs: 20,
    });
    await Bun.sleep(35);
    expect(h2.spokenUtterances.length).toBe(2);
    h2.spokenUtterances[1]!.onend?.();
    await Bun.sleep(5);

    h2.receive({
      type: "send_receipt_audio",
      receiptId: 6,
      audio: { data: "AAAAAA==", mimeType: "audio/pcm;rate=24000" },
    });
    await Bun.sleep(5);
    expect(h2.bufferSources.length).toBe(1);
  });

  test("review6 中1: late send_receipt_audio arriving while receipt is still queued behind a brief (after fallback timeout) is preserved and played", async () => {
    const h = createBrowserHarness();
    h.state.callPhase = "standby";
    h.state.voiceMode = "standby";

    // Standby brief is currently playing.
    h.receive({
      type: "speak_brief",
      speakId: 1,
      brief: { paneId: "t1", label: "api Claude", status: "done", spoken: "正在播简报" },
      spokenText: "正在播简报",
      audio: { data: "AAAAAA==", mimeType: "audio/pcm;rate=24000" },
      listenWindowMs: 5000,
    });
    await Bun.sleep(5);
    expect(h.state.briefSpeaking).toBe(true);
    expect(h.bufferSources.length).toBe(1);

    // Receipt arrives while brief is playing, with audioPending=true and short fallback timeout.
    h.receive({
      type: "send_receipt",
      receiptId: 11,
      items: [{ callId: "c-11", target: "t2", paneId: "t2", label: "web Claude", ok: true }],
      spokenText: "已发到 web Claude",
      audio: null,
      audioPending: true,
      audioFallbackMs: 20,
    });

    // Wait past fallback timeout while brief is STILL playing -> item.pending flips false while still queued!
    await Bun.sleep(35);
    expect(h.state.receiptSpeaking).toBe(false);
    expect(h.spokenUtterances.length).toBe(0);

    // Late valid audio arrives for receiptId 11 while it is STILL waiting in receiptQueue!
    h.receive({
      type: "send_receipt_audio",
      receiptId: 11,
      audio: { data: "AAAAAA==", mimeType: "audio/pcm;rate=24000" },
    });
    await Bun.sleep(5);

    // Brief finishes -> receipt MUST play via Web Audio (server audio), NOT browser speechSynthesis!
    h.bufferSources[0]!.onended?.();
    await Bun.sleep(5);
    expect(h.state.receiptSpeaking).toBe(true);
    expect(h.bufferSources.length).toBe(2);
    expect(h.spokenUtterances.length).toBe(0);
  });

  test("review6 中2: post-brief listen window is restored after a queued receipt finishes playing", async () => {
    const h = createBrowserHarness();
    h.state.callPhase = "standby";
    h.state.voiceMode = "standby";

    // Decision brief plays in standby.
    h.receive({
      type: "speak_brief",
      speakId: 1,
      brief: { paneId: "t1", label: "daily-work Claude", status: "blocked", spoken: "是否合并？", decision: "是否合并？" },
      spokenText: "是否合并？",
      audio: { data: "AAAAAA==", mimeType: "audio/pcm;rate=24000" },
      listenWindowMs: 80,
    });
    await Bun.sleep(5);
    expect(h.state.briefSpeaking).toBe(true);

    // Receipt arrives during brief playback (queued).
    h.receive({
      type: "send_receipt",
      receiptId: 1,
      items: [{ callId: "c-1", target: "t2", paneId: "t2", label: "web Claude", ok: true }],
      spokenText: "已发到 web Claude",
      audio: { data: "AAAAAA==", mimeType: "audio/pcm;rate=24000" },
    });
    await Bun.sleep(5);

    // Brief finishes -> sends brief_tts_done(1), starts playing receipt (no listen window yet).
    h.bufferSources[0]!.onended?.();
    await Bun.sleep(5);
    expect(h.sentMessages).toContainEqual({ type: "brief_tts_done", speakId: 1 });
    expect(h.state.receiptSpeaking).toBe(true);
    expect(h.state.briefListening).toBe(false);
    expect(h.micRequests).toBe(0);

    // Server sends brief_tts_idle(1) while receipt is playing.
    h.receive({ type: "brief_tts_idle", speakId: 1 });
    await Bun.sleep(5);
    expect(h.state.briefListening).toBe(false);
    expect(h.micRequests).toBe(0);

    // Receipt finishes -> listen window MUST now open and request mic!
    h.bufferSources[1]!.onended?.();
    await Bun.sleep(5);
    expect(h.state.receiptSpeaking).toBe(false);
    expect(h.state.briefListening).toBe(true);
    expect(h.micRequests).toBe(1);

    h.resolveMic();
    await Bun.sleep(95);
    expect(h.state.briefListening).toBe(false);
    expect(h.tracksStopped).toBe(1);
  });

  test("review7 3: live_closed preserves queued receipts and plays late send_receipt_audio", async () => {
    const h = createBrowserHarness();

    // Open Live call (not armed in standby -> live_closed transitions to idle).
    h.receive({ type: "remote_command", action: "start" });
    await Bun.sleep(5);
    h.resolveMic();
    await Bun.sleep(10);
    h.receive({ type: "live_ready", model: "gemini-4-live", resumed: false });
    expect(h.state.callPhase).toBe("live");

    // Receive text receipt while audio synthesis is still pending.
    h.receive({
      type: "send_receipt",
      receiptId: 7,
      items: [{ callId: "c-7", target: "t4n", paneId: "t4n", label: "daily-work Claude", ok: true }],
      spokenText: "已发到 daily-work Claude",
      audio: null,
      audioPending: true,
    });
    await Bun.sleep(5);
    expect(h.state.receiptSpeaking).toBe(false);
    expect(h.bufferSources.length).toBe(0);

    // Live session drops (resume failed), page WebSocket remains open -> live_closed + voice_state(idle).
    h.receive({ type: "live_closed", reason: "resume_failed" });
    h.receive({ type: "voice_state", state: "idle", reason: "resume_failed" });
    expect(h.state.callPhase).toBe("idle");

    // Late valid audio arrives for receiptId 7 -> MUST still play!
    h.receive({
      type: "send_receipt_audio",
      receiptId: 7,
      audio: { data: "AAAAAA==", mimeType: "audio/pcm;rate=24000" },
    });
    await Bun.sleep(5);
    expect(h.state.receiptSpeaking).toBe(true);
    expect(h.bufferSources.length).toBe(1);

    h.bufferSources[0]!.onended?.();
    expect(h.state.receiptSpeaking).toBe(false);
  });
});
