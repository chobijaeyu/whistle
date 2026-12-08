import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MediaModality } from "@google/genai";
import { loadConfig } from "./config.ts";
import { HerdrCoreClient } from "./herdr-core.ts";
import type { HistoryEventPayload, HistoryWriter } from "./history.ts";
import type { LiveBridgeOptions, LiveOutboundEvent } from "./live.ts";
import {
  BriefGate,
  PendingBriefQueue,
  VoiceCoordinator,
  classifyProposalResponse,
  createClientSocketData,
  createServerApp,
  formatSendReceiptSpeech,
  selectRemoteCommandTargets,
  type BridgeFactory,
  type LiveBridgeLike,
  type ServerMessage,
  type VoiceClient,
} from "./server.ts";
import type { AgentBrief } from "./summarizer.ts";

function makeBrief(paneId: string, spoken: string, overrides: Partial<AgentBrief> = {}): AgentBrief {
  return {
    paneId,
    label: `agent (${paneId})`,
    status: "done",
    headline: spoken,
    spoken,
    decision: null,
    model: "gemini-4-hydrogen",
    timestamp: Date.now(),
    ...overrides,
  };
}

interface MockClient extends VoiceClient {
  messages: ServerMessage[];
}

function makeClient(pace: "normal" | "brisk" | "fast" = "brisk"): MockClient {
  const messages: ServerMessage[] = [];
  return {
    data: createClientSocketData(pace),
    messages,
    send(raw: string) {
      messages.push(JSON.parse(raw) as ServerMessage);
    },
  };
}

interface MockBridgeRecord {
  bridge: LiveBridgeLike;
  emit: (ev: LiveOutboundEvent) => void;
  options: LiveBridgeOptions;
  announced: AgentBrief[][];
  seededContexts: AgentBrief[][];
  open: boolean;
  closed: boolean;
}

function createControllableBridgeFactory(
  connectHandler?: (rec: MockBridgeRecord, index: number) => Promise<void>,
) {
  const created: MockBridgeRecord[] = [];
  const factory: BridgeFactory = (emit, options) => {
    const idx = created.length;
    const rec: MockBridgeRecord = {
      emit,
      options,
      announced: [],
      seededContexts: [],
      open: false,
      closed: false,
      bridge: {
        isOpen: () => rec.open && !rec.closed,
        connect: async () => {
          if (connectHandler) {
            await connectHandler(rec, idx);
          } else {
            rec.open = true;
            emit({ type: "live_ready", model: "gemini-4-live", resumed: false });
          }
        },
        close: () => {
          rec.closed = true;
          rec.open = false;
        },
        getResumptionState: () => null,
        pushAudio: () => {},
        endAudio: () => {},
        sendText: () => {},
        announceBrief: (b) => {
          if (!rec.open || rec.closed) return false;
          rec.announced.push([b]);
          return true;
        },
        announceBriefs: (bs) => {
          if (!rec.open || rec.closed || bs.length === 0) return false;
          rec.announced.push(bs);
          return true;
        },
        seedBriefContext: (bs) => {
          if (!rec.open || rec.closed || bs.length === 0) return false;
          rec.seededContexts.push(bs);
          return true;
        },
        setPace: () => {},
        updateRoster: () => {},
      },
    };
    created.push(rec);
    return rec.bridge;
  };
  return { factory, created };
}

describe("BriefGate", () => {
  test("blocks duplicate requests while in-flight", () => {
    const gate = new BriefGate(3000);
    expect(gate.tryAcquire("t1", 1000)).toBe(true);
    expect(gate.tryAcquire("t1", 1100)).toBe(false);
    expect(gate.busyPanes()).toEqual(["t1"]);
    // Different pane is unaffected
    expect(gate.tryAcquire("t2", 1100)).toBe(true);
  });

  test("enforces cooldown window after release", () => {
    const gate = new BriefGate(3000);
    expect(gate.tryAcquire("t1", 1000)).toBe(true);
    gate.release("t1", 2000);
    expect(gate.busyPanes()).toEqual([]);
    expect(gate.tryAcquire("t1", 4999)).toBe(false);
    expect(gate.tryAcquire("t1", 5000)).toBe(true);
  });
});

describe("PendingBriefQueue", () => {
  test("deduplicates by paneId keeping the latest brief and drains cleanly", () => {
    const q = new PendingBriefQueue(5);
    q.enqueue(makeBrief("t1", "first"));
    q.enqueue(makeBrief("t2", "second"));
    q.enqueue(makeBrief("t1", "updated"));
    expect(q.size()).toBe(2);
    const drained = q.drain();
    expect(drained.map((b) => `${b.paneId}:${b.spoken}`)).toEqual(["t2:second", "t1:updated"]);
    expect(q.size()).toBe(0);
  });

  test("caps queue size by dropping oldest entries", () => {
    const q = new PendingBriefQueue(2);
    q.enqueue(makeBrief("t1", "a"));
    q.enqueue(makeBrief("t2", "b"));
    q.enqueue(makeBrief("t3", "c"));
    expect(q.size()).toBe(2);
    expect(q.peekAll().map((b) => b.paneId)).toEqual(["t2", "t3"]);
  });

  test("requeueIfAbsent restores failed briefs without overwriting newer pane briefs", () => {
    const q = new PendingBriefQueue(5);
    q.enqueue(makeBrief("t1", "newer-t1"));
    q.requeueIfAbsent([makeBrief("t1", "stale-t1"), makeBrief("t2", "failed-t2")]);
    expect(q.peekAll().map((b) => `${b.paneId}:${b.spoken}`)).toEqual(["t2:failed-t2", "t1:newer-t1"]);
  });

  test("M3: preserves decision/blocked brief when a newer non-decision brief arrives for the same pane", () => {
    const q = new PendingBriefQueue(5);
    const blocked = makeBrief("t1", "需要确认是否删除", { status: "blocked", decision: "是否删除旧表？" });
    const doneFollowup = makeBrief("t1", "后台日志刷新完成", { status: "done", decision: null });
    const doneFollowup2 = makeBrief("t1", "后台日志再次刷新", { status: "done", decision: null });

    q.enqueue(blocked);
    q.enqueue(doneFollowup);
    q.enqueue(doneFollowup2);

    const items = q.peekAll();
    expect(items.some((b) => b.decision === "是否删除旧表？")).toBe(true);
    expect(items.filter((b) => b.paneId === "t1").map((b) => b.spoken)).toEqual([
      "需要确认是否删除",
      "后台日志再次刷新",
    ]);

    const newerBlocked = makeBrief("t1", "新的审批请求", { status: "blocked", decision: "是否发布？" });
    q.enqueue(newerBlocked);
    expect(q.peekAll().filter((b) => b.paneId === "t1" && b.decision).map((b) => b.decision)).toEqual([
      "是否发布？",
    ]);
  });
});

describe("VoiceCoordinator multi-tab targeting, TTS-only briefs, and session ownership", () => {
  test("delivers standby briefs via TTS to only the most recently active tab without opening Live", async () => {
    const queue = new PendingBriefQueue(10);
    const { factory, created } = createControllableBridgeFactory();
    const ttsCalls: string[] = [];
    const hub = new VoiceCoordinator({
      cooldownSec: 25,
      pendingBriefs: queue,
      createBridge: factory,
      synthesizeSpeech: async (text) => {
        ttsCalls.push(text);
        return { data: "PCM_BASE64", mimeType: "audio/pcm;rate=24000" };
      },
    });

    const tabA = makeClient();
    const tabB = makeClient();
    hub.addClient(tabA);
    hub.addClient(tabB);

    tabA.data.armed = true;
    tabA.data.voiceMode = "standby";
    tabB.data.armed = true;
    tabB.data.voiceMode = "standby";
    hub.touch(tabA);

    const brief = makeBrief("t1", "build finished");
    hub.deliverBrief(brief);
    await Bun.sleep(10);

    // Both receive text brief card, ONLY tabA receives speak_brief, and NO Live bridge is created.
    expect(tabA.messages.some((m) => m.type === "brief")).toBe(true);
    expect(tabB.messages.some((m) => m.type === "brief")).toBe(true);
    expect(tabA.messages.some((m) => m.type === "wake_call")).toBe(false);
    expect(tabB.messages.some((m) => m.type === "speak_brief")).toBe(false);
    expect(created.length).toBe(0);
    expect(ttsCalls).toEqual(["build finished"]);

    const speakMsg = tabA.messages.find((m) => m.type === "speak_brief");
    expect(speakMsg).toEqual({
      type: "speak_brief",
      speakId: 1,
      brief,
      briefs: [brief],
      spokenText: "build finished",
      audio: { data: "PCM_BASE64", mimeType: "audio/pcm;rate=24000" },
      listenWindowMs: 5000,
    });

    // Finish first TTS utterance before next brief arrives.
    hub.handleBriefTtsDone(tabA, 1);

    // Blocked / needs-decision briefs use an 8s listen window.
    const blockedBrief = makeBrief("t2", "waiting for approval", { status: "blocked", decision: "Approve rm?" });
    hub.deliverBrief(blockedBrief);
    await Bun.sleep(10);
    const speakMsgs = tabA.messages.filter((m) => m.type === "speak_brief");
    expect(speakMsgs.length).toBe(2);
    expect(speakMsgs[1]?.type === "speak_brief" ? speakMsgs[1].listenWindowMs : null).toBe(8000);

    // Finish second TTS utterance before opening Live.
    hub.handleBriefTtsDone(tabA, 2);

    // When user subsequently opens Live, the recently spoken briefs are injected as silent context.
    await hub.openLiveForClient(tabA);
    expect(created.length).toBe(1);
    expect(created[0]!.seededContexts).toEqual([[brief, blockedBrief]]);
    expect(created[0]!.announced).toEqual([]);
  });

  test("delivers queued pending briefs via TTS on arm_standby without opening Live", async () => {
    const queue = new PendingBriefQueue(10);
    const { factory, created } = createControllableBridgeFactory();
    const hub = new VoiceCoordinator({
      cooldownSec: 25,
      pendingBriefs: queue,
      createBridge: factory,
      synthesizeSpeech: async () => ({ data: "TTS_DATA", mimeType: "audio/pcm;rate=24000" }),
    });

    const b1 = makeBrief("t1", "first done", { label: "api Codex" });
    const b2 = makeBrief("t2", "needs approval", { label: "whistle Claude", status: "blocked" });
    hub.deliverBrief(b1);
    hub.deliverBrief(b2);
    expect(queue.size()).toBe(2);

    const tab = makeClient();
    hub.addClient(tab);
    tab.data.armed = true;
    hub.enterStandby(tab, "armed");
    hub.deliverPendingBriefsViaTts(tab);
    await Bun.sleep(10);

    expect(created.length).toBe(0);
    expect(queue.size()).toBe(0);
    const speakMsg = tab.messages.find((m) => m.type === "speak_brief");
    expect(speakMsg && speakMsg.type === "speak_brief" ? speakMsg.listenWindowMs : null).toBe(8000);
    expect(speakMsg && speakMsg.type === "speak_brief" ? speakMsg.spokenText : "").toBe(
      "needs approval 另外api Codex已完成。",
    );
  });

  test("speaks first brief immediately, queues new briefs without interrupting, then merges backlog on brief_tts_done", async () => {
    const queue = new PendingBriefQueue(10);
    const { factory } = createControllableBridgeFactory();
    const mergedInputs: AgentBrief[][] = [];
    const ttsInputs: string[] = [];

    const hub = new VoiceCoordinator({
      cooldownSec: 25,
      pendingBriefs: queue,
      createBridge: factory,
      synthesizeSpeech: async (text) => {
        ttsInputs.push(text);
        return { data: "AUDIO", mimeType: "audio/pcm;rate=24000" };
      },
      mergeBriefs: async (briefs) => {
        mergedInputs.push(briefs);
        return `合并播报：先处理 ${briefs[0]!.label}，其余已完成。`;
      },
    });

    const tabA = makeClient();
    const tabB = makeClient();
    hub.addClient(tabA);
    hub.addClient(tabB);
    tabA.data.armed = true;
    tabA.data.voiceMode = "standby";
    tabB.data.armed = true;
    tabB.data.voiceMode = "standby";
    hub.touch(tabA);

    // 1. First brief speaks immediately with no delay.
    const b1 = makeBrief("t1", "whistle Claude 完成了", { label: "whistle Claude" });
    hub.deliverBrief(b1);
    await Bun.sleep(10);
    expect(tabA.messages.filter((m) => m.type === "speak_brief").length).toBe(1);
    expect(ttsInputs).toEqual(["whistle Claude 完成了"]);

    // 2. Two more briefs arrive while b1 is still speaking -> NOT interrupted, NOT sent to tabB, queued instead.
    const b2 = makeBrief("t2", "api Codex 完成了", { label: "api Codex", status: "done" });
    const b3 = makeBrief("t3", "web Claude 报错了", {
      label: "web Claude",
      status: "blocked",
      decision: "是否回滚？",
    });
    hub.deliverBrief(b2);
    hub.deliverBrief(b3);
    await Bun.sleep(10);

    expect(tabA.messages.filter((m) => m.type === "speak_brief").length).toBe(1);
    expect(tabB.messages.filter((m) => m.type === "speak_brief").length).toBe(0);
    expect(queue.size()).toBe(2);

    // 3. Client finishes speaking b1 -> backlog is merged with priority (blocked first) and spoken immediately.
    hub.handleBriefTtsDone(tabA, 1);
    await Bun.sleep(10);

    expect(queue.size()).toBe(0);
    expect(mergedInputs.length).toBe(1);
    expect(mergedInputs[0]!.map((b) => b.paneId)).toEqual(["t3", "t2"]);
    expect(ttsInputs).toEqual(["whistle Claude 完成了", "合并播报：先处理 web Claude，其余已完成。"]);

    const speakMsgs = tabA.messages.filter((m) => m.type === "speak_brief");
    expect(speakMsgs.length).toBe(2);
    expect(speakMsgs[1]?.type === "speak_brief" ? speakMsgs[1].listenWindowMs : null).toBe(8000);
    expect(speakMsgs[1]?.type === "speak_brief" ? speakMsgs[1].speakId : null).toBe(2);
  });

  test("displays briefs older than 2 hours on page without speaking, queueing, or sending to Live", async () => {
    let clock = 20_000_000;
    const queue = new PendingBriefQueue(10);
    const { factory, created } = createControllableBridgeFactory();
    const ttsCalls: string[] = [];

    const hub = new VoiceCoordinator({
      cooldownSec: 25,
      pendingBriefs: queue,
      createBridge: factory,
      now: () => clock,
      synthesizeSpeech: async (text) => {
        ttsCalls.push(text);
        return { data: "AUDIO", mimeType: "audio/pcm;rate=24000" };
      },
    });

    const tab = makeClient();
    hub.addClient(tab);
    tab.data.armed = true;
    tab.data.voiceMode = "standby";

    const staleBrief = makeBrief("t-old", "两小时前的旧简报", {
      timestamp: clock - 2 * 60 * 60 * 1000 - 1000,
    });
    hub.deliverBrief(staleBrief);
    await Bun.sleep(10);

    // Displayed on page, NOT spoken, NOT queued.
    expect(tab.messages.some((m) => m.type === "brief" && m.brief.paneId === "t-old")).toBe(true);
    expect(tab.messages.some((m) => m.type === "speak_brief")).toBe(false);
    expect(ttsCalls).toEqual([]);
    expect(queue.size()).toBe(0);

    // Also test a brief that was queued while fresh, then aged past 2h before TTS finishes -> pruned, emits brief_tts_idle.
    const fresh1 = makeBrief("t1", "当前简报", { timestamp: clock });
    const agedLater = makeBrief("t2", "后来过期的积压简报", { timestamp: clock });
    hub.deliverBrief(fresh1);
    await Bun.sleep(10);
    hub.deliverBrief(agedLater);
    expect(queue.size()).toBe(1);

    clock += 2 * 60 * 60 * 1000 + 5000;
    hub.handleBriefTtsDone(tab, 1);
    await Bun.sleep(10);

    expect(queue.size()).toBe(0);
    expect(tab.messages.filter((m) => m.type === "speak_brief").length).toBe(1);
    expect(tab.messages).toContainEqual({ type: "brief_tts_idle", speakId: 1 });
    expect(created.length).toBe(0);
  });

  test("briefSpeakTimeoutMs advances wedged speaking state if client never sends brief_tts_done", async () => {
    const queue = new PendingBriefQueue(10);
    const { factory } = createControllableBridgeFactory();
    const hub = new VoiceCoordinator({
      cooldownSec: 25,
      pendingBriefs: queue,
      createBridge: factory,
      briefSpeakTimeoutMs: 35,
      synthesizeSpeech: async () => ({ data: "AUDIO", mimeType: "audio/pcm;rate=24000" }),
    });

    const tab = makeClient();
    hub.addClient(tab);
    tab.data.armed = true;
    tab.data.voiceMode = "standby";

    hub.deliverBrief(makeBrief("t1", "first"));
    await Bun.sleep(5);
    hub.deliverBrief(makeBrief("t2", "second"));
    expect(queue.size()).toBe(1);

    await Bun.sleep(50);
    expect(queue.size()).toBe(0);
    expect(tab.messages.filter((m) => m.type === "speak_brief").length).toBe(2);
    hub.removeClient(tab);
  });

  test("announces brief to only the most recently active open client when multiple tabs are live", async () => {
    const queue = new PendingBriefQueue(10);
    const { factory, created } = createControllableBridgeFactory();
    const hub = new VoiceCoordinator({ cooldownSec: 25, pendingBriefs: queue, createBridge: factory });

    const tabA = makeClient();
    const tabB = makeClient();
    hub.addClient(tabA);
    hub.addClient(tabB);
    await hub.openLiveForClient(tabA);
    await hub.openLiveForClient(tabB);
    hub.touch(tabA);

    const brief = makeBrief("t3", "lint clean");
    hub.deliverBrief(brief);

    expect(created[0]!.announced).toEqual([[brief]]);
    expect(created[1]!.announced).toEqual([]);
  });

  test("drains briefs in chronological order in one batch when Live connect succeeds", async () => {
    const queue = new PendingBriefQueue(10);
    let resolveConnect!: () => void;
    const { factory, created } = createControllableBridgeFactory((rec) => {
      return new Promise<void>((resolve) => {
        resolveConnect = () => {
          rec.open = true;
          resolve();
        };
      });
    });
    const hub = new VoiceCoordinator({ cooldownSec: 25, pendingBriefs: queue, createBridge: factory });

    const tab = makeClient();
    hub.addClient(tab);
    const openPromise = hub.openLiveForClient(tab);

    const b1 = makeBrief("t1", "first");
    const b2 = makeBrief("t2", "second");
    hub.deliverBrief(b1);
    hub.deliverBrief(b2);
    resolveConnect();
    await openPromise;

    expect(queue.size()).toBe(0);
    expect(created.length).toBe(1);
    expect(created[0]!.announced).toEqual([[b1, b2]]);
  });

  test("keeps brief queued when Live connect fails", async () => {
    const queue = new PendingBriefQueue(10);
    const { factory, created } = createControllableBridgeFactory(async () => {
      throw new Error("gemini unavailable");
    });
    const hub = new VoiceCoordinator({ cooldownSec: 25, pendingBriefs: queue, createBridge: factory });

    const brief = makeBrief("t1", "tests passed");
    hub.deliverBrief(brief);
    expect(queue.size()).toBe(1);

    const tab = makeClient();
    hub.addClient(tab);
    tab.data.armed = true;
    tab.data.voiceMode = "standby";
    await hub.openLiveForClient(tab);

    expect(created.length).toBe(1);
    expect(queue.size()).toBe(1);
    expect(queue.peekAll()[0]?.paneId).toBe("t1");
    expect(tab.data.voiceMode).toBe("standby");
    expect(tab.messages.some((m) => m.type === "error" && m.message.includes("gemini unavailable"))).toBe(true);
  });

  test("preserves brief order and does not drain queue if client stops while connecting", async () => {
    const queue = new PendingBriefQueue(10);
    let resolveConnect!: () => void;
    const { factory, created } = createControllableBridgeFactory((rec) => {
      return new Promise<void>((resolve) => {
        resolveConnect = () => {
          rec.open = true;
          resolve();
        };
      });
    });
    const hub = new VoiceCoordinator({ cooldownSec: 25, pendingBriefs: queue, createBridge: factory });

    const tab = makeClient();
    hub.addClient(tab);
    const openPromise = hub.openLiveForClient(tab);

    const b1 = makeBrief("t1", "first");
    const b2 = makeBrief("t2", "second");
    hub.deliverBrief(b1);
    hub.deliverBrief(b2);
    expect(created.length).toBe(1);
    expect(queue.size()).toBe(2);

    // User stops before connect resolves.
    tab.data.armed = false;
    hub.enterStandby(tab, "user_stopped");
    resolveConnect();
    await openPromise;

    expect(String(tab.data.voiceMode)).toBe("idle");
    expect(tab.data.bridge).toBeNull();
    expect(queue.peekAll().map((b) => b.paneId)).toEqual(["t1", "t2"]);
  });

  test("ignores stale live_closed from replaced bridge and flushes briefs on reconnect", async () => {
    const queue = new PendingBriefQueue(10);
    const { factory, created } = createControllableBridgeFactory();
    const hub = new VoiceCoordinator({ cooldownSec: 25, pendingBriefs: queue, createBridge: factory });

    const tab = makeClient();
    hub.addClient(tab);
    await hub.openLiveForClient(tab);
    const oldBridge = created[0]!;

    // Replace bridge by cycling standby -> open
    hub.enterStandby(tab, "restart");
    await hub.openLiveForClient(tab);
    const newBridge = created[1]!;

    // Late live_closed from old bridge must NOT clear new bridge.
    oldBridge.emit({ type: "live_closed", reason: "late_old" });
    expect(tab.data.bridge).toBe(newBridge.bridge);
    expect(tab.data.voiceMode).toBe("active");

    // Simulate brief arriving while newBridge is temporarily not open (mid-reconnect), then onReconnected fires.
    newBridge.open = false;
    const queuedBrief = makeBrief("t9", "during reconnect");
    hub.deliverBrief(queuedBrief);
    expect(queue.size()).toBe(1);

    newBridge.open = true;
    newBridge.options.onReconnected?.();
    expect(queue.size()).toBe(0);
    expect(newBridge.announced).toEqual([[queuedBrief]]);
  });

  test("remote toggle stops active tab without starting idle tab; stop reaches all tabs", () => {
    const activeTab = makeClient();
    activeTab.data.voiceMode = "active";
    activeTab.data.lastActiveSeq = 1;

    const idleTab = makeClient();
    idleTab.data.voiceMode = "idle";
    idleTab.data.lastActiveSeq = 2;

    expect(selectRemoteCommandTargets([activeTab, idleTab], "toggle")).toEqual([activeTab]);
    expect(selectRemoteCommandTargets([activeTab, idleTab], "stop")).toEqual([activeTab, idleTab]);

    // When both idle/standby, toggle and start target only the single preferred tab.
    activeTab.data.voiceMode = "standby";
    activeTab.data.armed = true;
    expect(selectRemoteCommandTargets([activeTab, idleTab], "toggle")).toEqual([activeTab]);
    expect(selectRemoteCommandTargets([activeTab, idleTab], "start")).toEqual([activeTab]);
  });

  test("silence audio frames (speech=false) do not cancel cooldown, while speech cancels cooldown and pending sleep", async () => {
    const queue = new PendingBriefQueue(10);
    const { factory, created } = createControllableBridgeFactory();
    const hub = new VoiceCoordinator({
      cooldownSec: 5,
      pendingBriefs: queue,
      createBridge: factory,
      sleepTimeoutMs: 60,
      sleepGraceMs: 40,
    });

    const tab = makeClient();
    hub.addClient(tab);
    await hub.openLiveForClient(tab);
    const rec = created[0]!;

    // IN_PROGRESS turn_complete must NOT start cooldown.
    rec.emit({ type: "turn_complete", interactionStatus: "IN_PROGRESS" });
    expect(tab.data.voiceMode).toBe("active");

    // Normal turn_complete starts cooldown with cooldownMs.
    rec.emit({ type: "turn_complete" });
    expect(tab.data.voiceMode).toBe("cooldown");
    const cooldownMsg = [...tab.messages].reverse().find((m) => m.type === "voice_state" && m.state === "cooldown");
    expect(cooldownMsg && cooldownMsg.type === "voice_state" ? cooldownMsg.cooldownMs : null).toBe(5000);

    // Silence frame (Noise Gate off) keeps cooldown running.
    hub.handleAudio(tab, "AAAA", false);
    expect(tab.data.voiceMode).toBe("cooldown");

    // Actual speech cancels cooldown.
    hub.handleAudio(tab, "BBBB", true);
    expect(tab.data.voiceMode).toBe("active");

    // Pending sleep timer is cancelled by new user speech/text before firing.
    rec.emit({ type: "sleep_requested", reason: "done" });
    rec.emit({ type: "turn_complete" });
    hub.handleText(tab, "wait one more thing");
    await Bun.sleep(80);
    expect(tab.data.voiceMode).toBe("active");
    expect(tab.data.bridge).toBe(rec.bridge);

    hub.removeClient(tab);
  });

  test("preserves closed tab usage in aggregated usage", () => {
    const queue = new PendingBriefQueue(10);
    const hub = new VoiceCoordinator({ cooldownSec: 25, pendingBriefs: queue, createBridge: null });
    const tab = makeClient();
    hub.addClient(tab);
    tab.data.usageTracker.record({
      promptTokensDetails: [{ modality: MediaModality.TEXT, tokenCount: 1000 }],
      responseTokensDetails: [{ modality: MediaModality.AUDIO, tokenCount: 500 }],
    });

    const beforeClose = hub.getAggregatedUsage();
    hub.removeClient(tab);
    const afterClose = hub.getAggregatedUsage();

    expect(afterClose.totalTokens).toBe(beforeClose.totalTokens);
    expect(afterClose.totalTokens).toBe(1500);
    expect(afterClose.estimatedCostUsd).toBeCloseTo(beforeClose.estimatedCostUsd, 8);
  });

  test("logs aggregated transcripts, briefs, spoken broadcasts, and tool results to history without audio", async () => {
    const queue = new PendingBriefQueue(10);
    const { factory, created } = createControllableBridgeFactory();
    const entries: HistoryEventPayload[] = [];
    const hub = new VoiceCoordinator({
      cooldownSec: 25,
      pendingBriefs: queue,
      createBridge: factory,
      synthesizeSpeech: async () => ({ data: "BASE64_AUDIO_BYTES", mimeType: "audio/pcm;rate=24000" }),
      history: { append: (e) => entries.push(e) },
    });

    const tab = makeClient();
    hub.addClient(tab);
    tab.data.armed = true;
    tab.data.voiceMode = "standby";

    // 1. Standby brief -> logs brief + brief_spoken (tts), no audio bytes.
    const b1 = makeBrief("t1", "whistle Claude 测试通过了", { label: "whistle Claude" });
    hub.deliverBrief(b1);
    await Bun.sleep(10);

    // 2. Open Live -> stream audio (ignored by history), incremental transcripts, tool call, text input.
    await hub.openLiveForClient(tab);
    const rec = created[0]!;

    hub.handleAudio(tab, "USER_PCM_BYTES", true);
    rec.emit({ type: "audio", data: "MODEL_PCM_BYTES", mimeType: "audio/pcm;rate=24000" });

    rec.emit({ type: "transcript", role: "user", text: "帮我" });
    rec.emit({ type: "transcript", role: "user", text: "让它跑一下 lint" });
    rec.emit({
      type: "tool_call",
      name: "send_to_agent",
      args: { target: "t1", message: "run lint" },
      status: "running",
    });
    rec.emit({
      type: "tool_call",
      name: "send_to_agent",
      args: { target: "t1", message: "run lint" },
      status: "done",
      summary: "sent to whistle Claude",
      result: { ok: true, pane_id: "t1" },
    });
    rec.emit({ type: "transcript", role: "assistant", text: "好的，" });
    rec.emit({ type: "transcript", role: "assistant", text: "已发给 whistle Claude。" });
    rec.emit({ type: "turn_complete" });

    hub.handleText(tab, "谢谢");

    const serialized = JSON.stringify(entries);
    expect(serialized).not.toContain("BASE64_AUDIO_BYTES");
    expect(serialized).not.toContain("USER_PCM_BYTES");
    expect(serialized).not.toContain("MODEL_PCM_BYTES");

    expect(entries.map((e) => e.type)).toEqual([
      "brief",
      "brief_spoken",
      "user_transcript",
      "tool_call",
      "assistant_transcript",
      "send_receipt",
      "user_transcript",
    ]);
    expect(entries[1]).toEqual({
      type: "brief_spoken",
      speakId: 1,
      mode: "tts",
      paneIds: ["t1"],
      labels: ["whistle Claude"],
      spokenText: "whistle Claude 测试通过了",
      ttsEngine: "gemini",
    });
    expect(entries[2]).toEqual({
      type: "user_transcript",
      text: "帮我让它跑一下 lint",
      source: "voice",
    });
    expect(entries[3]).toEqual({
      type: "tool_call",
      name: "send_to_agent",
      args: { target: "t1", message: "run lint" },
      status: "done",
      summary: "sent to whistle Claude",
      result: { ok: true, pane_id: "t1" },
    });
    expect(entries[4]).toEqual({
      type: "assistant_transcript",
      text: "好的，已发给 whistle Claude。",
    });
    expect(entries[5]?.type).toBe("send_receipt");
    expect(entries[6]).toEqual({
      type: "user_transcript",
      text: "谢谢",
      source: "text",
    });

    hub.removeClient(tab);
  });

  test("send receipts: single success says only '已发到 <标签>', preserves tool_call history format, and records send_receipt", async () => {
    const entries: HistoryEventPayload[] = [];
    const ttsCalls: string[] = [];
    const { factory, created } = createControllableBridgeFactory();
    const hub = new VoiceCoordinator({
      cooldownSec: 0,
      pendingBriefs: new PendingBriefQueue(20),
      createBridge: factory,
      history: { append: (e) => entries.push(e) },
      synthesizeSpeech: async (text) => {
        ttsCalls.push(text);
        return { data: "RECEIPT_PCM", mimeType: "audio/pcm;rate=24000" };
      },
    });

    const tab = makeClient();
    hub.addClient(tab);
    await hub.openLiveForClient(tab);

    // Real history-2026-12-07.jsonl line 26: send_to_agent succeeds for t4n / daily-work Claude.
    const msg = "请修复 Codex 审查出的 3 个高危问题（发消息前未刷新列表、接通 Live 丢首句）以及 3 个中委问题。";
    created[0]!.emit({
      type: "tool_call",
      callId: "call-26",
      name: "send_to_agent",
      args: { target: "t4n", message: msg },
      status: "running",
    });
    created[0]!.emit({
      type: "tool_call",
      callId: "call-26",
      name: "send_to_agent",
      args: { target: "t4n", message: msg },
      status: "done",
      summary: "sent to daily-work Claude",
      result: { ok: true, pane_id: "t4n", label: "daily-work Claude", sent: msg },
    });
    await Bun.sleep(10);

    const receipts = tab.messages.filter((m) => m.type === "send_receipt");
    expect(receipts.length).toBe(1);
    expect(receipts[0]).toEqual({
      type: "send_receipt",
      receiptId: 1,
      items: [
        {
          callId: "call-26",
          target: "t4n",
          paneId: "t4n",
          label: "daily-work Claude",
          message: msg,
          ok: true,
        },
      ],
      spokenText: "已发到 daily-work Claude",
      audio: null,
      audioPending: true,
    });
    expect(tab.messages.filter((m) => m.type === "send_receipt_audio")).toEqual([
      {
        type: "send_receipt_audio",
        receiptId: 1,
        audio: { data: "RECEIPT_PCM", mimeType: "audio/pcm;rate=24000" },
      },
    ]);
    expect(ttsCalls).toEqual(["已发到 daily-work Claude"]);

    // Existing tool_call history entry keeps exact unchanged format; new send_receipt entry is appended without audio.
    expect(entries).toContainEqual({
      type: "tool_call",
      name: "send_to_agent",
      args: { target: "t4n", message: msg },
      status: "done",
      summary: "sent to daily-work Claude",
      result: { ok: true, pane_id: "t4n", label: "daily-work Claude", sent: msg },
    });
    expect(entries).toContainEqual({
      type: "send_receipt",
      receiptId: 1,
      items: [
        {
          callId: "call-26",
          target: "t4n",
          paneId: "t4n",
          label: "daily-work Claude",
          message: msg,
          ok: true,
        },
      ],
      spokenText: "已发到 daily-work Claude",
    });
    expect(entries).toContainEqual({
      type: "send_receipt_audio",
      receiptId: 1,
      ttsEngine: "gemini",
    });
    expect(JSON.stringify(entries)).not.toContain("RECEIPT_PCM");

    // Ambiguous failure keeps tool_call history format unchanged and speaks failure reason + target.
    const candidates = [
      { pane_id: "t4n", label: "daily-work Claude", status: "working", cwd: "/Users/yu/bravestudio/daily-work" },
      { pane_id: "t4w", label: "daily-work Claude", status: "done", cwd: "/Users/yu/bravestudio/daily-work" },
    ];
    created[0]!.emit({
      type: "tool_call",
      callId: "call-amb",
      name: "send_to_agent",
      args: { target: "daily-work Claude", message: "run test" },
      status: "running",
    });
    created[0]!.emit({
      type: "tool_call",
      callId: "call-amb",
      name: "send_to_agent",
      args: { target: "daily-work Claude", message: "run test" },
      status: "error",
      summary: "ambiguous target: daily-work Claude (daily-work Claude [t4n], daily-work Claude [t4w])",
      result: { ok: false, reason: "ambiguous", candidates },
    });
    await Bun.sleep(10);

    expect(entries).toContainEqual({
      type: "tool_call",
      name: "send_to_agent",
      args: { target: "daily-work Claude", message: "run test" },
      status: "error",
      summary: "ambiguous target: daily-work Claude (daily-work Claude [t4n], daily-work Claude [t4w])",
      result: { ok: false, reason: "ambiguous", candidates },
    });
    const receipts2 = tab.messages.filter((m) => m.type === "send_receipt");
    expect(receipts2.length).toBe(2);
    expect(receipts2[1]?.type === "send_receipt" ? receipts2[1].spokenText : "").toBe(
      "发到 daily-work Claude 失败，有多个同名目标",
    );

    hub.removeClient(tab);
  });

  test("send receipts: two targets (one succeeds, one fails) announce each target and outcome separately", async () => {
    const entries: HistoryEventPayload[] = [];
    const ttsCalls: string[] = [];
    const { factory, created } = createControllableBridgeFactory();
    const hub = new VoiceCoordinator({
      cooldownSec: 0,
      pendingBriefs: new PendingBriefQueue(20),
      createBridge: factory,
      history: { append: (e) => entries.push(e) },
      synthesizeSpeech: async (text) => {
        ttsCalls.push(text);
        return { data: "PCM", mimeType: "audio/pcm;rate=24000" };
      },
    });

    const tab = makeClient();
    hub.addClient(tab);
    await hub.openLiveForClient(tab);

    // Two targets invoked in parallel: t1 succeeds, t2 fails (not_found).
    created[0]!.emit({
      type: "tool_call",
      callId: "c-a",
      name: "send_to_agent",
      args: { target: "t1", message: "run test" },
      status: "running",
    });
    created[0]!.emit({
      type: "tool_call",
      callId: "c-b",
      name: "send_to_agent",
      args: { target: "web Claude", message: "run test" },
      status: "running",
    });
    created[0]!.emit({
      type: "tool_call",
      callId: "c-a",
      name: "send_to_agent",
      args: { target: "t1", message: "run test" },
      status: "done",
      summary: "sent to api Claude",
      result: { ok: true, pane_id: "t1", label: "api Claude", sent: "run test" },
    });
    created[0]!.emit({
      type: "tool_call",
      callId: "c-b",
      name: "send_to_agent",
      args: { target: "web Claude", message: "run test" },
      status: "error",
      summary: "target not found: web Claude",
      result: { ok: false, reason: "not_found" },
    });
    await Bun.sleep(10);

    const receipts = tab.messages.filter((m) => m.type === "send_receipt");
    expect(receipts.length).toBe(1);
    const receipt = receipts[0]!;
    expect(receipt.type).toBe("send_receipt");
    if (receipt.type === "send_receipt") {
      expect(receipt.spokenText).toBe("已发到 api Claude；发到 web Claude 失败，找不到目标");
      expect(receipt.items).toEqual([
        {
          callId: "c-a",
          target: "t1",
          paneId: "t1",
          label: "api Claude",
          message: "run test",
          ok: true,
        },
        {
          callId: "c-b",
          target: "web Claude",
          label: "web Claude",
          message: "run test",
          ok: false,
          reason: "not_found",
        },
      ]);
    }
    expect(ttsCalls).toEqual(["已发到 api Claude；发到 web Claude 失败，找不到目标"]);

    // Pure formatter check for two targets both succeeding: still names each target.
    expect(
      formatSendReceiptSpeech([
        { callId: "1", target: "t1", paneId: "t1", label: "api Claude", ok: true },
        { callId: "2", target: "t2", paneId: "t2", label: "web Codex", ok: true },
      ]),
    ).toBe("已发到 api Claude；已发到 web Codex");

    hub.removeClient(tab);
  });

  test("send receipts: late tool result after turn_complete and another send matches its original callId", async () => {
    let clock = 2_000_000;
    const entries: HistoryEventPayload[] = [];
    const { factory, created } = createControllableBridgeFactory();
    const hub = new VoiceCoordinator({
      cooldownSec: 0,
      pendingBriefs: new PendingBriefQueue(20),
      createBridge: factory,
      history: { append: (e) => entries.push(e) },
      now: () => clock,
      receiptBatchWaitMs: 50,
    });

    const tab = makeClient();
    hub.addClient(tab);
    await hub.openLiveForClient(tab);

    // Turn 1 starts a slow non-blocking send_to_agent (call-slow-1), then turn completes before it returns.
    created[0]!.emit({
      type: "tool_call",
      callId: "call-slow-1",
      name: "send_to_agent",
      args: { target: "t4n", message: "检查分支 Release" },
      status: "running",
    });
    created[0]!.emit({ type: "turn_complete" });

    // Turn 2 sends a fast call (call-fast-2) to a different target and completes first.
    clock += 2_000;
    created[0]!.emit({
      type: "tool_call",
      callId: "call-fast-2",
      name: "send_to_agent",
      args: { target: "t4w", message: "检查分支 release" },
      status: "running",
    });
    created[0]!.emit({
      type: "tool_call",
      callId: "call-fast-2",
      name: "send_to_agent",
      args: { target: "t4w", message: "检查分支 release" },
      status: "done",
      summary: "sent to whistle Codex",
      result: { ok: true, pane_id: "t4w", label: "whistle Codex", sent: "检查分支 release" },
    });
    created[0]!.emit({ type: "turn_complete" });
    await Bun.sleep(10);

    const afterFast = tab.messages.filter((m) => m.type === "send_receipt");
    expect(afterFast.length).toBe(1);
    expect(afterFast[0]?.type === "send_receipt" ? afterFast[0].items.map((i) => i.callId) : []).toEqual([
      "call-fast-2",
    ]);

    // 10.5 seconds later, the original call-slow-1 finally finishes (even with minimal args echoed back).
    clock += 10_500;
    created[0]!.emit({
      type: "tool_call",
      callId: "call-slow-1",
      name: "send_to_agent",
      args: {},
      status: "done",
      summary: "sent to daily-work Claude",
      result: { ok: true, pane_id: "t4n", label: "daily-work Claude" },
    });
    await Bun.sleep(10);

    const allReceipts = tab.messages.filter((m) => m.type === "send_receipt");
    expect(allReceipts.length).toBe(2);
    const lateReceipt = allReceipts[1]!;
    expect(lateReceipt.type).toBe("send_receipt");
    if (lateReceipt.type === "send_receipt") {
      expect(lateReceipt.spokenText).toBe("已发到 daily-work Claude");
      expect(lateReceipt.items).toEqual([
        {
          callId: "call-slow-1",
          target: "t4n",
          paneId: "t4n",
          label: "daily-work Claude",
          message: "检查分支 Release",
          ok: true,
        },
      ]);
    }

    const histReceipts = entries.filter((e) => e.type === "send_receipt");
    expect(histReceipts.length).toBe(2);
    expect(histReceipts[1]?.type === "send_receipt" ? histReceipts[1].items[0]?.callId : null).toBe("call-slow-1");
    expect(entries.filter((e) => e.type === "warning").length).toBe(0);

    hub.removeClient(tab);
  });

  test("zero-call fallback: warns aloud '这条没有发出' and writes history warning when user approves a clear proposal without send_to_agent", async () => {
    let clock = 5_000_000;
    const entries: HistoryEventPayload[] = [];
    const ttsCalls: string[] = [];
    const { factory, created } = createControllableBridgeFactory();
    const hub = new VoiceCoordinator({
      cooldownSec: 0,
      pendingBriefs: new PendingBriefQueue(20),
      createBridge: factory,
      history: { append: (e) => entries.push(e) },
      now: () => clock,
      synthesizeSpeech: async (text) => {
        ttsCalls.push(text);
        return { data: "WARN_PCM", mimeType: "audio/pcm;rate=24000" };
      },
    });

    const tab = makeClient();
    hub.addClient(tab);
    tab.data.armed = true;
    tab.data.voiceMode = "standby";

    // 1. Standby TTS decision brief finishes playing (brief_tts_done) -> wake Live -> user says "好的。" with ZERO send_to_agent calls.
    await hub.speakBriefsToClient(tab, [
      makeBrief("t4n", "daily-work Claude 核实了 bug，建议追加给 Gemini 修。", {
        label: "daily-work Claude",
        status: "done",
        decision: "是否把补充的 B1、B2 修复提示词贴给 Gemini 一起修改。",
        timestamp: clock,
      }),
    ]);
    hub.handleBriefTtsDone(tab, tab.data.activeSpeakId);
    await hub.openLiveForClient(tab);

    clock += 4_000;
    created[0]!.emit({ type: "transcript", role: "user", text: "好的。" });
    created[0]!.emit({
      type: "transcript",
      role: "assistant",
      text: "那请把这套补充提示词发送给 Gemini，一并完成修复。",
    });
    created[0]!.emit({ type: "turn_complete" });
    await Bun.sleep(10);

    const histWarnings1 = entries.filter((e) => e.type === "warning");
    expect(histWarnings1.length).toBe(1);
    expect(histWarnings1[0]).toMatchObject({
      type: "warning",
      kind: "pending_send_not_dispatched",
    });
    if (histWarnings1[0]?.type === "warning") {
      expect(histWarnings1[0].message).toContain("这条没有发出");
      expect(histWarnings1[0].details?.["paneId"]).toBe("t4n");
      expect(histWarnings1[0].details?.["userText"]).toBe("好的。");
    }

    const uiWarnings1 = tab.messages.filter((m) => m.type === "warning");
    expect(uiWarnings1.length).toBe(1);
    expect(uiWarnings1[0]).toMatchObject({
      type: "warning",
      kind: "pending_send_not_dispatched",
      spokenText: "这条没有发出",
      audio: { data: "WARN_PCM", mimeType: "audio/pcm;rate=24000" },
    });
    expect(ttsCalls).toEqual(["daily-work Claude 核实了 bug，建议追加给 Gemini 修。", "这条没有发出"]);

    // 2. Open conversation without an active proposal: saying "好的。" must NOT falsely warn.
    clock += 3_000;
    created[0]!.emit({ type: "transcript", role: "user", text: "好的。" });
    created[0]!.emit({ type: "transcript", role: "assistant", text: "随时待命。" });
    created[0]!.emit({ type: "turn_complete" });
    await Bun.sleep(10);
    expect(entries.filter((e) => e.type === "warning").length).toBe(1);

    // 3. Sleep phrase ("好的，退一下吧。", real line 71) even after a played proposal must NOT warn.
    hub.enterStandby(tab, "test");
    tab.data.armed = true;
    tab.data.voiceMode = "standby";
    await hub.speakBriefsToClient(tab, [
      makeBrief("t4n", "需要确认下一步", {
        label: "daily-work Claude",
        status: "blocked",
        decision: "是否合并分支？",
        timestamp: clock,
      }),
    ]);
    hub.handleBriefTtsDone(tab, tab.data.activeSpeakId);
    await hub.openLiveForClient(tab);

    created[1]!.emit({ type: "transcript", role: "user", text: "好的，退一下吧。" });
    created[1]!.emit({ type: "transcript", role: "assistant", text: "好的，这就休息。" });
    created[1]!.emit({ type: "turn_complete" });
    await Bun.sleep(10);
    expect(entries.filter((e) => e.type === "warning").length).toBe(1);

    // 4. User approves and model DOES call send_to_agent -> no warning, emits normal send_receipt instead.
    created[1]!.emit({ type: "transcript", role: "user", text: "去修改。" });
    created[1]!.emit({
      type: "tool_call",
      callId: "call-ok-after-approve",
      name: "send_to_agent",
      args: { target: "t4n", message: "同意合并分支" },
      status: "running",
    });
    created[1]!.emit({
      type: "tool_call",
      callId: "call-ok-after-approve",
      name: "send_to_agent",
      args: { target: "t4n", message: "同意合并分支" },
      status: "done",
      summary: "sent to daily-work Claude",
      result: { ok: true, pane_id: "t4n", label: "daily-work Claude", sent: "同意合并分支" },
    });
    created[1]!.emit({ type: "turn_complete" });
    await Bun.sleep(10);
    expect(entries.filter((e) => e.type === "warning").length).toBe(1);
    expect(tab.messages.filter((m) => m.type === "send_receipt").length).toBe(1);

    // 5. Standby TTS decision brief (brief_tts_done) -> wake Live -> user says "去修改。" (real lines 20-23) with zero calls -> warns!
    hub.enterStandby(tab, "test");
    tab.data.armed = true;
    tab.data.voiceMode = "standby";
    clock += 5_000;
    await hub.speakBriefsToClient(tab, [
      makeBrief("t4n", "建议先把 6 个问题修完再合并。", {
        label: "daily-work Claude",
        status: "done",
        decision: "是否同意先修复这 3 个高危和 3 个中危问题，再合并分支？",
        timestamp: clock,
      }),
    ]);
    hub.handleBriefTtsDone(tab, tab.data.activeSpeakId);
    await hub.openLiveForClient(tab);
    created[2]!.emit({ type: "transcript", role: "user", text: "去修改。" });
    created[2]!.emit({ type: "transcript", role: "assistant", text: "没问题，我这就让 Gemini 接手。" });
    created[2]!.emit({ type: "turn_complete" });
    await Bun.sleep(10);
    expect(entries.filter((e) => e.type === "warning").length).toBe(2);

    // Pure classifier sanity checks
    expect(classifyProposalResponse("好的。")).toBe("approve");
    expect(classifyProposalResponse("去修改。")).toBe("approve");
    expect(classifyProposalResponse("好的，退一下吧。")).toBe("other");
    expect(classifyProposalResponse("算了，不用发了。")).toBe("reject");
    expect(classifyProposalResponse("好，但是为什么报错？")).toBe("other");

    hub.removeClient(tab);
  });

  test("M1: /api/agents, /api/health, and manual brief filter out plain shells and reject non-agent brief requests", async () => {
    const hcLsRaw = readFileSync(join(import.meta.dir, "fixtures", "hc-ls.json"), "utf8");
    const runtime = new HerdrCoreClient("hc", {
      runHc: async (args) => {
        if (args[0] === "ls") return hcLsRaw;
        if (args[0] === "get") {
          return JSON.stringify({
            address: args[1],
            state: "live",
            turn: 822,
            status: { app: "claude-code", state: "working", msg: "Running task" },
            records: {},
          });
        }
        throw new Error(`unexpected hc args: ${args.join(" ")}`);
      },
    });
    await runtime.listAgents();
    const stubRuntime = Object.assign(Object.create(Object.getPrototypeOf(runtime)), runtime, {
      isConnected: () => true,
      start: () => {},
      stop: () => {},
    }) as HerdrCoreClient;

    const cfg = loadConfig({ WHISTLE_HOST: "127.0.0.1", WHISTLE_HISTORY_DIR: "off" });
    const app = createServerApp(cfg, { herdr: stubRuntime });
    try {
      const agentsRes = await app.handleFetch(new Request("http://localhost/api/agents"));
      const agentsBody = (await agentsRes!.json()) as { connected: boolean; agents: Array<{ pane_id: string }> };
      expect(agentsBody.agents.map((a) => a.pane_id)).toEqual(["t4n", "t4v", "t4w"]);

      const healthRes = await app.handleFetch(new Request("http://localhost/api/health"));
      const healthBody = (await healthRes!.json()) as { agents: number };
      expect(healthBody.agents).toBe(3);

      const briefShellRes = await app.handleFetch(new Request("http://localhost/api/agents/t2q/brief", { method: "POST" }));
      expect(briefShellRes!.status).toBe(400);
      const briefShellBody = (await briefShellRes!.json()) as { error: string };
      expect(briefShellBody.error).toContain("not an AI agent");

      // WebSocket initial status filters out shells, and manual brief_agent rejects zsh pane.
      const tab = makeClient();
      app.websocket.open(tab);
      const statusMsg = tab.messages.find((m) => m.type === "status");
      expect(statusMsg && statusMsg.type === "status" ? statusMsg.agents.map((a) => a.pane_id) : []).toEqual([
        "t4n",
        "t4v",
        "t4w",
      ]);
      await app.websocket.message(tab, JSON.stringify({ type: "brief_agent", paneId: "t2q" }));
      expect(tab.messages.some((m) => m.type === "error" && m.message.includes("not an AI agent"))).toBe(true);
    } finally {
      app.stop();
    }
  });

  test("M3 (review2): preserves spoken decision brief in Live seed context and evicts expired (>2h) decisions before fresh briefs", async () => {
    let clock = 50_000_000;
    const queue = new PendingBriefQueue(20, () => clock);
    const { factory, created } = createControllableBridgeFactory();
    const hub = new VoiceCoordinator({
      cooldownSec: 25,
      pendingBriefs: queue,
      createBridge: factory,
      now: () => clock,
      synthesizeSpeech: async () => ({ data: "AUDIO", mimeType: "audio/pcm;rate=24000" }),
    });

    // (a) Same pane has a decision brief + a normal done brief spoken together -> Live seedBriefContext must keep the decision!
    const tab = makeClient();
    hub.addClient(tab);
    tab.data.armed = true;
    tab.data.voiceMode = "standby";

    const decisionBrief = makeBrief("t1", "需要确认合并 PR", {
      status: "blocked",
      decision: "是否立即合并 PR？",
      timestamp: clock,
    });
    const normalBrief = makeBrief("t1", "后台日志刷新完成", {
      status: "done",
      decision: null,
      timestamp: clock + 1000,
    });

    await hub.speakBriefsToClient(tab, [decisionBrief, normalBrief]);
    hub.handleBriefTtsDone(tab, tab.data.activeSpeakId);
    await hub.openLiveForClient(tab);
    expect(created.length).toBe(1);
    const seeded = created[0]!.seededContexts.flat();
    expect(seeded.some((b) => b.decision === "是否立即合并 PR？")).toBe(true);
    expect(seeded.length).toBe(2);

    // (b) 20 expired (>2h) decision briefs in PendingBriefQueue must NOT evict a newly arrived fresh brief.
    const expiredTs = clock - 2 * 60 * 60 * 1000 - 10_000;
    for (let i = 0; i < 20; i++) {
      queue.enqueue(
        makeBrief(`old-${i}`, `过期决定 ${i}`, {
          status: "blocked",
          decision: `旧决定 ${i}`,
          timestamp: expiredTs,
        }),
      );
    }
    expect(queue.size()).toBe(20);

    const freshBrief = makeBrief("fresh-1", "刚刚完成的任务", {
      status: "done",
      decision: null,
      timestamp: clock,
    });
    queue.enqueue(freshBrief);
    expect(queue.peekAll().some((b) => b.paneId === "fresh-1")).toBe(true);

    hub.removeClient(tab);
  });

  test("M3 (review3): decision brief queued for 11 minutes retains Live seed context after playback, and expired decisions do not evict fresh briefs", async () => {
    let clock = 100_000_000;
    const queue = new PendingBriefQueue(20, () => clock);
    const { factory, created } = createControllableBridgeFactory();
    const hub = new VoiceCoordinator({
      cooldownSec: 25,
      pendingBriefs: queue,
      createBridge: factory,
      now: () => clock,
      synthesizeSpeech: async () => ({ data: "AUDIO", mimeType: "audio/pcm;rate=24000" }),
    });

    // (a) Decision brief is generated while no client is in standby -> queued for 11 minutes.
    const queuedDecision = makeBrief("t4n", "是否合并 PR？", {
      label: "daily-work Claude",
      status: "blocked",
      decision: "是否合并 PR？",
      timestamp: clock,
    });
    hub.deliverBrief(queuedDecision);
    expect(queue.size()).toBe(1);

    // User returns 11 minutes later and arms standby -> queued decision is played via TTS.
    clock += 11 * 60 * 1000;
    const tab = makeClient();
    hub.addClient(tab);
    tab.data.armed = true;
    tab.data.voiceMode = "standby";
    hub.deliverPendingBriefsViaTts(tab);
    await Bun.sleep(10);

    const speakMsg = tab.messages.find((m) => m.type === "speak_brief");
    expect(speakMsg?.type).toBe("speak_brief");
    const speakId = speakMsg && speakMsg.type === "speak_brief" ? speakMsg.speakId : 0;

    // Playback completes 5 seconds later, and user immediately opens Live 5 seconds after that.
    clock += 5_000;
    hub.handleBriefTtsDone(tab, speakId);
    clock += 5_000;
    await hub.openLiveForClient(tab);

    expect(created.length).toBe(1);
    const seeded1 = created[0]!.seededContexts.flat();
    expect(seeded1.length).toBe(1);
    expect(seeded1[0]?.decision).toBe("是否合并 PR？");

    // (b) 5 decision briefs spoken at t0, then 11 minutes later 1 fresh non-decision brief is spoken ->
    // the 5 expired decisions must be pruned first instead of evicting the fresh brief.
    hub.enterStandby(tab, "test");
    tab.data.armed = true;
    tab.data.voiceMode = "standby";
    for (let i = 0; i < 5; i++) {
      await hub.speakBriefsToClient(tab, [
        makeBrief("t4n", `旧决定 ${i}`, {
          status: "blocked",
          decision: `旧决定 ${i}`,
          timestamp: clock,
        }),
      ]);
      hub.handleBriefTtsDone(tab, tab.data.activeSpeakId);
    }

    clock += 11 * 60 * 1000;
    const freshUpdate = makeBrief("t4n", "最新进展已完成", {
      status: "done",
      decision: null,
      timestamp: clock,
    });
    await hub.speakBriefsToClient(tab, [freshUpdate]);
    hub.handleBriefTtsDone(tab, tab.data.activeSpeakId);

    clock += 5_000;
    await hub.openLiveForClient(tab);
    expect(created.length).toBe(2);
    const seeded2 = created[1]!.seededContexts.flat();
    expect(seeded2.map((b) => b.spoken)).toEqual(["最新进展已完成"]);

    hub.removeClient(tab);
  });

  test("review4 高1: late completion of an earlier send_to_agent does NOT offset a newer approved proposal's zero-call warning", async () => {
    let clock = 200_000_000;
    const entries: HistoryEventPayload[] = [];
    const { factory, created } = createControllableBridgeFactory();
    const hub = new VoiceCoordinator({
      cooldownSec: 0,
      pendingBriefs: new PendingBriefQueue(20),
      createBridge: factory,
      history: { append: (e) => entries.push(e) },
      now: () => clock,
    });

    const tab = makeClient();
    hub.addClient(tab);
    await hub.openLiveForClient(tab);

    // Turn 1: A starts sending (still in-flight).
    created[0]!.emit({
      type: "tool_call",
      callId: "call-old-A",
      name: "send_to_agent",
      args: { target: "t1", message: "任务 A" },
      status: "running",
    });

    // Pending send for B is registered AFTER A already started in-flight.
    clock += 2_000;
    hub.registerPendingSend(tab, {
      paneId: "t2",
      label: "web Claude",
      proposalSummary: "是否让 web Claude 合并修复？",
      userText: "好的。",
    });
    created[0]!.emit({ type: "transcript", role: "assistant", text: "好的，我来安排。" });

    // Old call A finishes AFTER user approved B — must NOT mark B's pendingSend as called!
    clock += 1_000;
    created[0]!.emit({
      type: "tool_call",
      callId: "call-old-A",
      name: "send_to_agent",
      args: { target: "t1", message: "任务 A" },
      status: "done",
      summary: "sent to api Claude",
      result: { ok: true, pane_id: "t1", label: "api Claude", sent: "任务 A" },
    });

    // Turn ends with ZERO send_to_agent calls for B.
    created[0]!.emit({ type: "turn_complete" });
    await Bun.sleep(10);

    // Receipt for A is emitted, AND zero-call warning for B MUST still fire!
    const receipts = tab.messages.filter((m) => m.type === "send_receipt");
    expect(receipts.length).toBe(1);
    expect(receipts[0]?.type === "send_receipt" ? receipts[0].items[0]?.callId : null).toBe("call-old-A");

    const histWarnings = entries.filter((e) => e.type === "warning");
    expect(histWarnings.length).toBe(1);
    expect(histWarnings[0]).toMatchObject({
      type: "warning",
      kind: "pending_send_not_dispatched",
    });
    const uiWarnings = tab.messages.filter((m) => m.type === "warning");
    expect(uiWarnings.length).toBe(1);
    expect(uiWarnings[0]?.type === "warning" ? uiWarnings[0].spokenText : null).toBe("这条没有发出");

    hub.removeClient(tab);
  });

  test("review4 中1: send_receipt is persisted to history and pushed to UI before TTS completes, then audio is sent by receiptId", async () => {
    const entries: HistoryEventPayload[] = [];
    let resolveTts!: (audio: { data: string; mimeType: string } | null) => void;
    const ttsPromise = new Promise<{ data: string; mimeType: string } | null>((resolve) => {
      resolveTts = resolve;
    });
    const { factory, created } = createControllableBridgeFactory();
    const hub = new VoiceCoordinator({
      cooldownSec: 0,
      pendingBriefs: new PendingBriefQueue(20),
      createBridge: factory,
      history: { append: (e) => entries.push(e) },
      synthesizeSpeech: () => ttsPromise,
    });

    const tab = makeClient();
    hub.addClient(tab);
    await hub.openLiveForClient(tab);

    created[0]!.emit({
      type: "tool_call",
      callId: "call-imm",
      name: "send_to_agent",
      args: { target: "t4n", message: "run tests" },
      status: "running",
    });
    created[0]!.emit({
      type: "tool_call",
      callId: "call-imm",
      name: "send_to_agent",
      args: { target: "t4n", message: "run tests" },
      status: "done",
      summary: "sent to daily-work Claude",
      result: { ok: true, pane_id: "t4n", label: "daily-work Claude", sent: "run tests" },
    });

    // Yield microtask ONLY (TTS is still unresolved!).
    await Bun.sleep(5);

    // Page and history MUST already have send_receipt immediately without waiting for TTS!
    const receiptsBeforeTts = tab.messages.filter((m) => m.type === "send_receipt");
    expect(receiptsBeforeTts.length).toBe(1);
    expect(receiptsBeforeTts[0]).toMatchObject({
      type: "send_receipt",
      receiptId: 1,
      spokenText: "已发到 daily-work Claude",
      audio: null,
      audioPending: true,
    });
    const histReceiptsBeforeTts = entries.filter((e) => e.type === "send_receipt");
    expect(histReceiptsBeforeTts.length).toBe(1);

    // Once TTS finishes, audio is pushed separately keyed by receiptId.
    resolveTts({ data: "LATE_TTS_PCM", mimeType: "audio/pcm;rate=24000" });
    await Bun.sleep(10);

    const audioFollowups = tab.messages.filter((m) => m.type === "send_receipt_audio");
    expect(audioFollowups).toEqual([
      {
        type: "send_receipt_audio",
        receiptId: 1,
        audio: { data: "LATE_TTS_PCM", mimeType: "audio/pcm;rate=24000" },
      },
    ]);

    hub.removeClient(tab);
  });

  test("review4 中3: blocked brief without decision does not register proposal after brief_tts_done", async () => {
    let clock = 300_000_000;
    const entries: HistoryEventPayload[] = [];
    const { factory, created } = createControllableBridgeFactory();
    const hub = new VoiceCoordinator({
      cooldownSec: 0,
      pendingBriefs: new PendingBriefQueue(20),
      createBridge: factory,
      history: { append: (e) => entries.push(e) },
      now: () => clock,
      synthesizeSpeech: async () => ({ data: "AUDIO", mimeType: "audio/pcm;rate=24000" }),
    });

    const tab = makeClient();
    hub.addClient(tab);
    tab.data.armed = true;
    tab.data.voiceMode = "standby";

    // blocked brief with decision: null ("等待网络恢复") played via TTS -> saying "好的。" must NOT trigger zero-call warning.
    await hub.speakBriefsToClient(tab, [
      makeBrief("t4n", "daily-work Claude 正在等待网络恢复。", {
        label: "daily-work Claude",
        status: "blocked",
        decision: null,
        timestamp: clock,
      }),
    ]);
    hub.handleBriefTtsDone(tab, tab.data.activeSpeakId);
    await hub.openLiveForClient(tab);
    created[0]!.emit({ type: "transcript", role: "user", text: "好的。" });
    created[0]!.emit({ type: "transcript", role: "assistant", text: "好的，网络恢复后再继续。" });
    created[0]!.emit({ type: "turn_complete" });
    await Bun.sleep(10);
    expect(entries.filter((e) => e.type === "warning").length).toBe(0);

    hub.removeClient(tab);
  });

  test("review4 低1: each speakId accepts only one real completion and timeout does not refresh spokenAt", async () => {
    let clock = 400_000_000;
    const queue = new PendingBriefQueue(20, () => clock);
    const { factory, created } = createControllableBridgeFactory();
    const hub = new VoiceCoordinator({
      cooldownSec: 25,
      pendingBriefs: queue,
      createBridge: factory,
      now: () => clock,
      briefSpeakTimeoutMs: 20,
      synthesizeSpeech: async () => ({ data: "AUDIO", mimeType: "audio/pcm;rate=24000" }),
    });

    const tab = makeClient();
    hub.addClient(tab);
    tab.data.armed = true;
    tab.data.voiceMode = "standby";

    // (a) Brief spoken at t=0, client never sends brief_tts_done; clock advances 11 minutes before timeout fires.
    // Timeout advances queue / clears speakingBrief, but MUST NOT refresh spokenAt!
    await hub.speakBriefsToClient(tab, [
      makeBrief("t1", "是否部署？", { status: "blocked", decision: "是否部署？", timestamp: clock }),
    ]);
    clock += 11 * 60 * 1000;
    await Bun.sleep(35);
    expect(tab.data.speakingBrief).toBe(false);

    await hub.openLiveForClient(tab);
    expect(created[0]!.seededContexts.flat().length).toBe(0);

    // (b) Brief spoken at t0, real completion at t0+5s, then DUPLICATE brief_tts_done for same speakId 11 minutes later
    // MUST NOT refresh spokenAt to revive an expired brief!
    hub.enterStandby(tab, "test");
    tab.data.armed = true;
    tab.data.voiceMode = "standby";
    await hub.speakBriefsToClient(tab, [
      makeBrief("t2", "是否合并？", { status: "blocked", decision: "是否合并？", timestamp: clock }),
    ]);
    const speakId = tab.data.activeSpeakId;
    clock += 5_000;
    hub.handleBriefTtsDone(tab, speakId);

    clock += 11 * 60 * 1000;
    hub.handleBriefTtsDone(tab, speakId); // duplicate completion!

    await hub.openLiveForClient(tab);
    expect(created[1]!.seededContexts.flat().length).toBe(0);

    hub.removeClient(tab);
  });

  test("review5 1: manual hangup (enterStandby) during in-flight send and concurrent A+B batch still delivers receipts to page and history", async () => {
    const entries: HistoryEventPayload[] = [];
    const { factory, created } = createControllableBridgeFactory();
    const hub = new VoiceCoordinator({
      cooldownSec: 0,
      pendingBriefs: new PendingBriefQueue(20),
      createBridge: factory,
      history: { append: (e) => entries.push(e) },
      receiptBatchWaitMs: 5000,
    });

    const tab = makeClient();
    hub.addClient(tab);
    await hub.openLiveForClient(tab);

    // A and B start concurrently; A finishes (buffered waiting for B), then user manually hangs up to standby!
    created[0]!.emit({
      type: "tool_call",
      callId: "call-A",
      name: "send_to_agent",
      args: { target: "t1", message: "task A" },
      status: "running",
    });
    created[0]!.emit({
      type: "tool_call",
      callId: "call-B",
      name: "send_to_agent",
      args: { target: "t2", message: "task B" },
      status: "running",
    });
    created[0]!.emit({
      type: "tool_call",
      callId: "call-A",
      name: "send_to_agent",
      args: { target: "t1", message: "task A" },
      status: "done",
      summary: "sent to api Claude",
      result: { ok: true, pane_id: "t1", label: "api Claude", sent: "task A" },
    });

    // Manual hangup to standby BEFORE batch receipt is sent and while B is still in-flight.
    hub.enterStandby(tab, "user_standby");
    await Bun.sleep(10);

    // A's receipt must NOT be dropped on hangup!
    const receiptsAfterHangup = tab.messages.filter((m) => m.type === "send_receipt");
    expect(receiptsAfterHangup.length).toBe(1);
    expect(receiptsAfterHangup[0]?.type === "send_receipt" ? receiptsAfterHangup[0].items.map((i) => i.callId) : []).toEqual([
      "call-A",
    ]);

    // Later, B finishes on the closed bridge -> page (still connected in standby) and history MUST receive B's receipt too!
    created[0]!.emit({
      type: "tool_call",
      callId: "call-B",
      name: "send_to_agent",
      args: { target: "t2", message: "task B" },
      status: "done",
      summary: "sent to web Claude",
      result: { ok: true, pane_id: "t2", label: "web Claude", sent: "task B" },
    });
    await Bun.sleep(10);

    const allUiReceipts = tab.messages.filter((m) => m.type === "send_receipt");
    expect(allUiReceipts.length).toBe(2);
    expect(allUiReceipts[1]?.type === "send_receipt" ? allUiReceipts[1].items.map((i) => i.callId) : []).toEqual([
      "call-B",
    ]);

    const histReceipts = entries.filter((e) => e.type === "send_receipt");
    expect(histReceipts.length).toBe(2);
    const histCallIds = histReceipts.flatMap((e) => (e.type === "send_receipt" ? e.items.map((i) => i.callId) : []));
    expect(histCallIds).toEqual(["call-A", "call-B"]);

    hub.removeClient(tab);
  });

  test("review5 3: history records actual ttsEngine after synthesis resolves (browser_fallback on null, gemini on audio)", async () => {
    const entries: HistoryEventPayload[] = [];
    let callCount = 0;
    const { factory, created } = createControllableBridgeFactory();
    const hub = new VoiceCoordinator({
      cooldownSec: 0,
      pendingBriefs: new PendingBriefQueue(20),
      createBridge: factory,
      history: { append: (e) => entries.push(e) },
      synthesizeSpeech: async () => {
        callCount += 1;
        return callCount === 1 ? null : { data: "VALID_PCM", mimeType: "audio/pcm;rate=24000" };
      },
    });

    const tab = makeClient();
    hub.addClient(tab);
    await hub.openLiveForClient(tab);

    // 1. TTS returns null -> history must NOT record ttsEngine: "gemini", and must record actual browser_fallback.
    created[0]!.emit({ type: "tool_call", callId: "c-null", name: "send_to_agent", args: { target: "t1", message: "m1" }, status: "running" });
    created[0]!.emit({
      type: "tool_call",
      callId: "c-null",
      name: "send_to_agent",
      args: { target: "t1", message: "m1" },
      status: "done",
      summary: "sent to api Claude",
      result: { ok: true, pane_id: "t1", label: "api Claude", sent: "m1" },
    });
    await Bun.sleep(15);

    const receipt1 = entries.find((e) => e.type === "send_receipt" && e.receiptId === 1);
    expect(receipt1?.type === "send_receipt" ? receipt1.ttsEngine : "unexpected").not.toBe("gemini");
    expect(entries).toContainEqual({
      type: "send_receipt_audio",
      receiptId: 1,
      ttsEngine: "browser_fallback",
    });

    // 2. TTS returns audio -> history records actual ttsEngine: "gemini" (and no raw audio bytes).
    created[0]!.emit({ type: "tool_call", callId: "c-ok", name: "send_to_agent", args: { target: "t1", message: "m2" }, status: "running" });
    created[0]!.emit({
      type: "tool_call",
      callId: "c-ok",
      name: "send_to_agent",
      args: { target: "t1", message: "m2" },
      status: "done",
      summary: "sent to api Claude",
      result: { ok: true, pane_id: "t1", label: "api Claude", sent: "m2" },
    });
    await Bun.sleep(15);

    expect(entries).toContainEqual({
      type: "send_receipt_audio",
      receiptId: 2,
      ttsEngine: "gemini",
    });
    expect(JSON.stringify(entries)).not.toContain("VALID_PCM");

    hub.removeClient(tab);
  });

  test("review5 4: M3 tracks queue advancement and first real brief_tts_done separately, counting TTL from first real completion", async () => {
    let clock = 500_000_000;
    const queue = new PendingBriefQueue(20, () => clock);
    const { factory, created } = createControllableBridgeFactory();
    const hub = new VoiceCoordinator({
      cooldownSec: 25,
      pendingBriefs: queue,
      createBridge: factory,
      now: () => clock,
      briefSpeakTimeoutMs: 20,
      synthesizeSpeech: async () => ({ data: "AUDIO", mimeType: "audio/pcm;rate=24000" }),
    });

    const tab = makeClient();
    hub.addClient(tab);
    tab.data.armed = true;
    tab.data.voiceMode = "standby";

    // Speak decision brief at t = 0; timeout fires at 20ms (simulating 90s timeout advancing queue).
    await hub.speakBriefsToClient(tab, [
      makeBrief("t4n", "是否合并发布分支？", {
        label: "daily-work Claude",
        status: "blocked",
        decision: "是否合并发布分支？",
        timestamp: clock,
      }),
    ]);
    const speakId = tab.data.activeSpeakId;
    clock += 90_000;
    await Bun.sleep(35);
    expect(tab.data.speakingBrief).toBe(false);

    // At t = 100s (AFTER timeout), browser sends the FIRST real brief_tts_done(speakId).
    clock += 10_000;
    hub.handleBriefTtsDone(tab, speakId);

    // 505 seconds after real completion (t = 605s, > 10m since dispatch at t = 0, but only 8m25s since real playback!),
    // Live MUST still receive the decision brief!
    clock += 505_000;
    await hub.openLiveForClient(tab);
    const seeded = created[0]!.seededContexts.flat();
    expect(seeded.length).toBe(1);
    expect(seeded[0]?.decision).toBe("是否合并发布分支？");

    hub.removeClient(tab);
  });

  test("review5 5: zero-call fallback only triggers after brief_tts_done decision brief + exact Chinese approval; excludes unplayed, Live, placeholder, and Japanese", async () => {
    let clock = 600_000_000;
    const entries: HistoryEventPayload[] = [];
    const { factory, created } = createControllableBridgeFactory();
    const hub = new VoiceCoordinator({
      cooldownSec: 0,
      pendingBriefs: new PendingBriefQueue(20),
      createBridge: factory,
      history: { append: (e) => entries.push(e) },
      now: () => clock,
      synthesizeSpeech: async () => ({ data: "AUDIO", mimeType: "audio/pcm;rate=24000" }),
    });

    const tab = makeClient();
    hub.addClient(tab);
    tab.data.armed = true;
    tab.data.voiceMode = "standby";

    // (a) Standby decision brief dispatched WITHOUT brief_tts_done (unplayed!) -> NOT treated as heard, 0 warnings!
    await hub.speakBriefsToClient(tab, [
      makeBrief("t4n", "未播放的提议", {
        label: "daily-work Claude",
        status: "done",
        decision: "是否把修复提交到主分支？",
        timestamp: clock,
      }),
    ]);
    await hub.openLiveForClient(tab);
    expect(created[0]!.seededContexts.flat().length).toBe(0);
    created[0]!.emit({ type: "transcript", role: "user", text: "好的。" });
    created[0]!.emit({ type: "transcript", role: "assistant", text: "好的。" });
    created[0]!.emit({ type: "turn_complete" });
    await Bun.sleep(10);
    expect(entries.filter((e) => e.type === "warning").length).toBe(0);

    // (b) Live-injected decision brief (no brief_tts_done) -> 0 warnings!
    hub.deliverBrief(
      makeBrief("t4n", "通话中到达的提议", {
        label: "daily-work Claude",
        status: "done",
        decision: "是否执行迁移？",
        timestamp: clock,
      }),
    );
    created[0]!.emit({ type: "transcript", role: "user", text: "好的。" });
    created[0]!.emit({ type: "transcript", role: "assistant", text: "请你自己执行。" });
    created[0]!.emit({ type: "turn_complete" });
    await Bun.sleep(10);
    expect(entries.filter((e) => e.type === "warning").length).toBe(0);

    // (c) Played (brief_tts_done) decision brief with placeholder decision "等待确认" -> 0 warnings!
    hub.enterStandby(tab, "test");
    tab.data.armed = true;
    tab.data.voiceMode = "standby";
    await hub.speakBriefsToClient(tab, [
      makeBrief("t4n", "正等待你的确认或输入", {
        label: "daily-work Claude",
        status: "blocked",
        decision: "等待确认",
        model: "none",
        timestamp: clock,
      }),
    ]);
    hub.handleBriefTtsDone(tab, tab.data.activeSpeakId);
    await hub.openLiveForClient(tab);
    created[1]!.emit({ type: "transcript", role: "user", text: "好的。" });
    created[1]!.emit({ type: "turn_complete" });
    await Bun.sleep(10);
    expect(entries.filter((e) => e.type === "warning").length).toBe(0);

    // (d) Played (brief_tts_done) real decision brief -> Japanese or non-whole-sentence Chinese -> 0 warnings!
    hub.enterStandby(tab, "test");
    tab.data.armed = true;
    tab.data.voiceMode = "standby";
    await hub.speakBriefsToClient(tab, [
      makeBrief("t4n", "是否合并修复分支？", {
        label: "daily-work Claude",
        status: "done",
        decision: "是否合并修复分支？",
        timestamp: clock,
      }),
    ]);
    hub.handleBriefTtsDone(tab, tab.data.activeSpeakId);
    await hub.openLiveForClient(tab);
    created[2]!.emit({ type: "transcript", role: "user", text: "はい、お願いします" });
    created[2]!.emit({ type: "turn_complete" });
    created[2]!.emit({ type: "transcript", role: "user", text: "はい、今回は見送ります。" });
    created[2]!.emit({ type: "turn_complete" });
    created[2]!.emit({ type: "transcript", role: "user", text: "好的，这次先不做。" });
    created[2]!.emit({ type: "turn_complete" });
    await Bun.sleep(10);
    expect(entries.filter((e) => e.type === "warning").length).toBe(0);

    // (e) Same played decision brief -> exact Chinese approval ("好的。" / "可以" / "发吧" / "行") -> MUST warn on zero calls!
    created[2]!.emit({ type: "transcript", role: "user", text: "好的。" });
    created[2]!.emit({ type: "transcript", role: "assistant", text: "好的，那你自己发一下。" });
    created[2]!.emit({ type: "turn_complete" });
    await Bun.sleep(10);
    expect(entries.filter((e) => e.type === "warning").length).toBe(1);
    expect(tab.messages.some((m) => m.type === "warning" && m.spokenText === "这条没有发出")).toBe(true);

    expect(classifyProposalResponse("好的。")).toBe("approve");
    expect(classifyProposalResponse("可以")).toBe("approve");
    expect(classifyProposalResponse("发吧")).toBe("approve");
    expect(classifyProposalResponse("行")).toBe("approve");
    expect(classifyProposalResponse("はい、お願いします")).toBe("other");
    expect(classifyProposalResponse("はい、今回は見送ります。")).toBe("other");
    expect(classifyProposalResponse("好的，这次先不做")).toBe("other");

    hub.removeClient(tab);
  });
});
