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
  createClientSocketData,
  detectActionCompletionClaim,
  createServerApp,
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
    expect(entries[5]).toEqual({
      type: "user_transcript",
      text: "谢谢",
      source: "text",
    });

    hub.removeClient(tab);
  });

  test("detectActionCompletionClaim flags sent/executed claims while ignoring negations and unrelated words", () => {
    expect(detectActionCompletionClaim("我让它去执行了。")).not.toBeNull();
    expect(detectActionCompletionClaim("已经发给 whistle Claude 了")).not.toBeNull();
    expect(detectActionCompletionClaim("好的，发了")).not.toBeNull();
    expect(detectActionCompletionClaim("I already sent the instruction.")).not.toBeNull();

    expect(detectActionCompletionClaim("发送失败，没有发出去，找不到目标。")).toBeNull();
    expect(detectActionCompletionClaim("Not sent because hc send exited with code 1.")).toBeNull();
    expect(detectActionCompletionClaim("它刚开发了一个新接口。")).toBeNull();
  });

  test("writes history warning and notifies UI when assistant claims sent without successful send_to_agent", async () => {
    const entries: HistoryEventPayload[] = [];
    const history: HistoryWriter = { append: (entry) => entries.push(entry) };
    const { factory, created } = createControllableBridgeFactory();
    const hub = new VoiceCoordinator({
      cooldownSec: 0,
      pendingBriefs: new PendingBriefQueue(20),
      createBridge: factory,
      history,
    });

    const tab = makeClient();
    hub.addClient(tab);
    await hub.openLiveForClient(tab);

    // Turn 1: model hallucinates '我让它去执行了' without calling send_to_agent at all.
    created[0]!.emit({ type: "transcript", role: "user", text: "让它跑一下测试" });
    created[0]!.emit({ type: "transcript", role: "assistant", text: "好的，我让它去执行了。" });
    created[0]!.emit({ type: "turn_complete" });

    const warnings1 = entries.filter((e) => e.type === "warning");
    expect(warnings1.length).toBe(1);
    expect(warnings1[0]).toMatchObject({
      type: "warning",
      kind: "unverified_send_claim",
    });
    expect(tab.messages.some((m) => m.type === "warning" && m.kind === "unverified_send_claim")).toBe(true);

    // Turn 2: send_to_agent fails with ok:false, yet model still claims '已发送'.
    created[0]!.emit({ type: "transcript", role: "user", text: "再发一次" });
    created[0]!.emit({ type: "tool_call", name: "send_to_agent", args: { target: "t1", message: "run test" }, status: "running" });
    created[0]!.emit({
      type: "tool_call",
      name: "send_to_agent",
      args: { target: "t1", message: "run test" },
      status: "error",
      summary: "hc send exited with code 1",
      result: { ok: false, target: "t1", reason: "hc send exited with code 1", error: "hc send exited with code 1" },
    });
    created[0]!.emit({ type: "transcript", role: "assistant", text: "已发送给 t1。" });
    created[0]!.emit({ type: "turn_complete" });

    const warnings2 = entries.filter((e) => e.type === "warning");
    expect(warnings2.length).toBe(2);
    if (warnings2[1]?.type === "warning") {
      expect(warnings2[1].message).toContain("hc send exited with code 1");
    }

    // Turn 3: model honestly reports failure -> must NOT emit warning.
    created[0]!.emit({ type: "transcript", role: "user", text: "发给 t9" });
    created[0]!.emit({ type: "transcript", role: "assistant", text: "发送失败，没有发出去，找不到 t9。" });
    created[0]!.emit({ type: "turn_complete" });
    expect(entries.filter((e) => e.type === "warning").length).toBe(2);

    // Turn 4: ambiguous/not_found send_to_agent tool_call results are recorded in history with unchanged format,
    // and asking the user which candidate to pick does NOT trigger an unverified_send_claim warning.
    const candidates = [
      { pane_id: "t4n", label: "daily-work Claude", status: "working", cwd: "/Users/yu/bravestudio/daily-work" },
      { pane_id: "t4w", label: "daily-work Claude", status: "done", cwd: "/Users/yu/bravestudio/daily-work" },
    ];
    created[0]!.emit({ type: "transcript", role: "user", text: "发给 daily-work Claude" });
    created[0]!.emit({
      type: "tool_call",
      name: "send_to_agent",
      args: { target: "daily-work Claude", message: "run test" },
      status: "running",
    });
    created[0]!.emit({
      type: "tool_call",
      name: "send_to_agent",
      args: { target: "daily-work Claude", message: "run test" },
      status: "error",
      summary: "ambiguous target: daily-work Claude (daily-work Claude [t4n], daily-work Claude [t4w])",
      result: { ok: false, reason: "ambiguous", candidates },
    });
    created[0]!.emit({
      type: "transcript",
      role: "assistant",
      text: "daily-work Claude 有两个，一个是运行中的 t4n，一个是已完成的 t4w，你要发给哪一个？",
    });
    created[0]!.emit({ type: "turn_complete" });

    expect(entries.filter((e) => e.type === "warning").length).toBe(2);
    expect(entries).toContainEqual({
      type: "tool_call",
      name: "send_to_agent",
      args: { target: "daily-work Claude", message: "run test" },
      status: "error",
      summary: "ambiguous target: daily-work Claude (daily-work Claude [t4n], daily-work Claude [t4w])",
      result: { ok: false, reason: "ambiguous", candidates },
    });

    hub.removeClient(tab);
  });

  test("H3: warns with failed targets and reasons even when another send_to_agent succeeded in the same turn", async () => {
    const entries: HistoryEventPayload[] = [];
    const history: HistoryWriter = { append: (entry) => entries.push(entry) };
    const { factory, created } = createControllableBridgeFactory();
    const hub = new VoiceCoordinator({
      cooldownSec: 0,
      pendingBriefs: new PendingBriefQueue(20),
      createBridge: factory,
      history,
    });

    const tab = makeClient();
    hub.addClient(tab);
    await hub.openLiveForClient(tab);

    // Same turn: t1 succeeds, t2 fails (not_found), t3 fails (exit code 1), model claims all sent.
    created[0]!.emit({ type: "transcript", role: "user", text: "给 t1 t2 t3 都发一下" });
    created[0]!.emit({ type: "tool_call", name: "send_to_agent", args: { target: "t1", message: "hi" }, status: "running" });
    created[0]!.emit({
      type: "tool_call",
      name: "send_to_agent",
      args: { target: "t1", message: "hi" },
      status: "done",
      summary: "sent to t1",
      result: { ok: true, pane_id: "t1", label: "api Claude", sent: "hi" },
    });
    created[0]!.emit({ type: "tool_call", name: "send_to_agent", args: { target: "t2", message: "hi" }, status: "running" });
    created[0]!.emit({
      type: "tool_call",
      name: "send_to_agent",
      args: { target: "t2", message: "hi" },
      status: "error",
      summary: "target not found: t2",
      result: { ok: false, reason: "not_found" },
    });
    created[0]!.emit({ type: "tool_call", name: "send_to_agent", args: { target: "t3", message: "hi" }, status: "running" });
    created[0]!.emit({
      type: "tool_call",
      name: "send_to_agent",
      args: { target: "t3", message: "hi" },
      status: "error",
      summary: "hc send exited with code 1",
      result: { ok: false, target: "t3", reason: "hc send exited with code 1" },
    });
    created[0]!.emit({ type: "transcript", role: "assistant", text: "好的，都已经发过去了。" });
    created[0]!.emit({ type: "turn_complete" });

    const warnings = entries.filter((e) => e.type === "warning");
    expect(warnings.length).toBe(1);
    const msg = warnings[0] && warnings[0].type === "warning" ? warnings[0].message : "";
    expect(msg).toContain("t2");
    expect(msg).toContain("not_found");
    expect(msg).toContain("t3");
    expect(msg).toContain("hc send exited with code 1");

    // Retrying the same failed target t2 and succeeding later in the same turn resolves it -> no warning.
    created[0]!.emit({ type: "transcript", role: "user", text: "重试 t2" });
    created[0]!.emit({ type: "tool_call", name: "send_to_agent", args: { target: "t2", message: "hi" }, status: "running" });
    created[0]!.emit({
      type: "tool_call",
      name: "send_to_agent",
      args: { target: "t2", message: "hi" },
      status: "error",
      summary: "temporary error",
      result: { ok: false, reason: "temporary error" },
    });
    created[0]!.emit({ type: "tool_call", name: "send_to_agent", args: { target: "t2", message: "hi" }, status: "running" });
    created[0]!.emit({
      type: "tool_call",
      name: "send_to_agent",
      args: { target: "t2", message: "hi" },
      status: "done",
      summary: "sent to t2",
      result: { ok: true, pane_id: "t2", label: "web Claude", sent: "hi" },
    });
    created[0]!.emit({ type: "transcript", role: "assistant", text: "好的，已经发过去了。" });
    created[0]!.emit({ type: "turn_complete" });

    expect(entries.filter((e) => e.type === "warning").length).toBe(1);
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

  test("B1: warns with promise-specific wording when model promises action ('我这就让...') without calling send_to_agent", async () => {
    const entries: HistoryEventPayload[] = [];
    const history: HistoryWriter = { append: (entry) => entries.push(entry) };
    const { factory, created } = createControllableBridgeFactory();
    const hub = new VoiceCoordinator({
      cooldownSec: 0,
      pendingBriefs: new PendingBriefQueue(20),
      createBridge: factory,
      history,
    });

    const tab = makeClient();
    hub.addClient(tab);
    await hub.openLiveForClient(tab);

    // Real session dialogue sample (11:11:57-11:12:03): user agrees to proposal, model promises without tool call.
    created[0]!.emit({ type: "transcript", role: "user", text: "去修改" });
    created[0]!.emit({ type: "transcript", role: "assistant", text: "我这就让 Gemini 接手，把这个问题修好。" });
    created[0]!.emit({ type: "turn_complete" });

    const promiseWarnings = entries.filter((e) => e.type === "warning");
    expect(promiseWarnings.length).toBe(1);
    const promiseMsg = promiseWarnings[0] && promiseWarnings[0].type === "warning" ? promiseWarnings[0].message : "";
    expect(promiseMsg).toContain("许诺");
    expect(promiseMsg).not.toContain("表示已发送");

    // Contrast with completion claim wording ("已完成"/"已发送")
    created[0]!.emit({ type: "transcript", role: "user", text: "发了吗" });
    created[0]!.emit({ type: "transcript", role: "assistant", text: "指令已发送。" });
    created[0]!.emit({ type: "turn_complete" });

    const allWarnings = entries.filter((e) => e.type === "warning");
    expect(allWarnings.length).toBe(2);
    const completedMsg = allWarnings[1] && allWarnings[1].type === "warning" ? allWarnings[1].message : "";
    expect(completedMsg).toContain("已发送");
    expect(completedMsg).not.toContain("许诺");

    // English promise phrase also triggers promise warning
    created[0]!.emit({ type: "transcript", role: "user", text: "tell codex to run lint" });
    created[0]!.emit({ type: "transcript", role: "assistant", text: "Sure, I'll send that to Codex right away." });
    created[0]!.emit({ type: "turn_complete" });
    expect(entries.filter((e) => e.type === "warning").length).toBe(3);

    hub.removeClient(tab);
  });

  test("B2: cross-turn confirmation only offsets a specific unconfirmed send with no intervening user request", async () => {
    let clock = 1_000_000;
    const entries: HistoryEventPayload[] = [];
    const history: HistoryWriter = { append: (entry) => entries.push(entry) };
    const { factory, created } = createControllableBridgeFactory();
    const hub = new VoiceCoordinator({
      cooldownSec: 0,
      pendingBriefs: new PendingBriefQueue(20),
      createBridge: factory,
      history,
      now: () => clock,
    });

    const tab = makeClient();
    hub.addClient(tab);
    await hub.openLiveForClient(tab);

    // 1. Real log (20:12:30.394 -> 20:12:40.851, 10.457s): send succeeds in Turn 1, confirmation lands in Turn 2.
    created[0]!.emit({ type: "tool_call", name: "send_to_agent", args: { target: "t4n", message: "请修复 6 个问题" }, status: "running" });
    created[0]!.emit({
      type: "tool_call",
      name: "send_to_agent",
      args: { target: "t4n", message: "请修复 6 个问题" },
      status: "done",
      summary: "sent to daily-work Claude",
      result: { ok: true, pane_id: "t4n", label: "daily-work Claude", sent: "请修复 6 个问题" },
    });
    created[0]!.emit({ type: "transcript", role: "assistant", text: "那 3 个高危及 3 个中危问题发送修复指令。" });
    created[0]!.emit({ type: "turn_complete" });

    clock += 10_457;
    created[0]!.emit({ type: "transcript", role: "assistant", text: "指令已发送，正在让 agent 修复那 3 个高危和 3 个中危问题。" });
    created[0]!.emit({ type: "turn_complete" });
    expect(entries.filter((e) => e.type === "warning").length).toBe(0);

    // 2. Once confirmed, the same old send CANNOT offset another unbacked claim even within 30s.
    clock += 2_000;
    created[0]!.emit({ type: "transcript", role: "assistant", text: "已经发过去了。" });
    created[0]!.emit({ type: "turn_complete" });
    expect(entries.filter((e) => e.type === "warning").length).toBe(1);

    // 3. A succeeds, then user issues a NEW request for B -> old A success must NOT offset B without tool call.
    clock += 1_000;
    created[0]!.emit({ type: "tool_call", name: "send_to_agent", args: { target: "t4n", message: "任务 A" }, status: "running" });
    created[0]!.emit({
      type: "tool_call",
      name: "send_to_agent",
      args: { target: "t4n", message: "任务 A" },
      status: "done",
      summary: "sent to daily-work Claude",
      result: { ok: true, pane_id: "t4n", label: "daily-work Claude", sent: "任务 A" },
    });
    created[0]!.emit({ type: "turn_complete" });

    clock += 3_000;
    created[0]!.emit({ type: "transcript", role: "user", text: "再给 B 发一个任务" });
    created[0]!.emit({ type: "transcript", role: "assistant", text: "B 已发送。" });
    created[0]!.emit({ type: "turn_complete" });
    expect(entries.filter((e) => e.type === "warning").length).toBe(2);

    // 4. A succeeds -> user requests B -> B fails in Turn N -> confirmation split into Turn N+1 -> MUST warn.
    clock += 1_000;
    created[0]!.emit({ type: "tool_call", name: "send_to_agent", args: { target: "t4n", message: "任务 A2" }, status: "running" });
    created[0]!.emit({
      type: "tool_call",
      name: "send_to_agent",
      args: { target: "t4n", message: "任务 A2" },
      status: "done",
      summary: "sent to daily-work Claude",
      result: { ok: true, pane_id: "t4n", label: "daily-work Claude", sent: "任务 A2" },
    });
    created[0]!.emit({ type: "turn_complete" });

    clock += 2_000;
    created[0]!.emit({ type: "transcript", role: "user", text: "给 t4w 发个检查" });
    created[0]!.emit({ type: "tool_call", name: "send_to_agent", args: { target: "t4w", message: "check" }, status: "running" });
    created[0]!.emit({
      type: "tool_call",
      name: "send_to_agent",
      args: { target: "t4w", message: "check" },
      status: "error",
      summary: "hc send exited with code 1",
      result: { ok: false, target: "t4w", reason: "hc send exited with code 1" },
    });
    created[0]!.emit({ type: "turn_complete" });

    clock += 2_000;
    created[0]!.emit({ type: "transcript", role: "assistant", text: "已经发给 t4w 了。" });
    created[0]!.emit({ type: "turn_complete" });
    expect(entries.filter((e) => e.type === "warning").length).toBe(3);

    // 5. A succeeds (no claim) -> next turn model promises a new action -> promise is NOT offset by prior send.
    clock += 1_000;
    created[0]!.emit({ type: "tool_call", name: "send_to_agent", args: { target: "t4n", message: "任务 A3" }, status: "running" });
    created[0]!.emit({
      type: "tool_call",
      name: "send_to_agent",
      args: { target: "t4n", message: "任务 A3" },
      status: "done",
      summary: "sent to daily-work Claude",
      result: { ok: true, pane_id: "t4n", label: "daily-work Claude", sent: "任务 A3" },
    });
    created[0]!.emit({ type: "turn_complete" });

    clock += 2_000;
    created[0]!.emit({ type: "transcript", role: "assistant", text: "我这就让 t4w 也去改一下。" });
    created[0]!.emit({ type: "turn_complete" });
    expect(entries.filter((e) => e.type === "warning").length).toBe(4);

    hub.removeClient(tab);
  });

  test("H3 (review2): groups by resolved pane+message, allows honest per-clause failure reports, and warns on claim-before-send", async () => {
    const entries: HistoryEventPayload[] = [];
    const history: HistoryWriter = { append: (entry) => entries.push(entry) };
    const { factory, created } = createControllableBridgeFactory();
    const hub = new VoiceCoordinator({
      cooldownSec: 0,
      pendingBriefs: new PendingBriefQueue(20),
      createBridge: factory,
      history,
    });

    const tab = makeClient();
    hub.addClient(tab);
    await hub.openLiveForClient(tab);

    // 1. Same pane, two DIFFERENT messages: cmd1 fails, cmd2 succeeds -> claiming both sent MUST warn.
    created[0]!.emit({ type: "transcript", role: "user", text: "给 t1 发两条指令" });
    created[0]!.emit({ type: "tool_call", name: "send_to_agent", args: { target: "t1", message: "cmd1" }, status: "running" });
    created[0]!.emit({
      type: "tool_call",
      name: "send_to_agent",
      args: { target: "t1", message: "cmd1" },
      status: "error",
      summary: "hc send exited with code 1",
      result: { ok: false, target: "t1", reason: "hc send exited with code 1" },
    });
    created[0]!.emit({ type: "tool_call", name: "send_to_agent", args: { target: "t1", message: "cmd2" }, status: "running" });
    created[0]!.emit({
      type: "tool_call",
      name: "send_to_agent",
      args: { target: "t1", message: "cmd2" },
      status: "done",
      summary: "sent to api Claude",
      result: { ok: true, pane_id: "t1", label: "api Claude", sent: "cmd2" },
    });
    created[0]!.emit({ type: "transcript", role: "assistant", text: "两条都已发送。" });
    created[0]!.emit({ type: "turn_complete" });
    expect(entries.filter((e) => e.type === "warning").length).toBe(1);

    // 2. Retrying the SAME message by pane_id after failing by name resolves the failure -> 0 new warnings.
    created[0]!.emit({ type: "transcript", role: "user", text: "给 daily-work Claude 跑 lint" });
    created[0]!.emit({
      type: "tool_call",
      name: "send_to_agent",
      args: { target: "daily-work Claude", message: "run lint" },
      status: "running",
    });
    created[0]!.emit({
      type: "tool_call",
      name: "send_to_agent",
      args: { target: "daily-work Claude", message: "run lint" },
      status: "error",
      summary: "temporary error",
      result: { ok: false, target: "daily-work Claude", reason: "temporary error" },
    });
    created[0]!.emit({
      type: "tool_call",
      name: "send_to_agent",
      args: { target: "t4n", message: "run lint" },
      status: "running",
    });
    created[0]!.emit({
      type: "tool_call",
      name: "send_to_agent",
      args: { target: "t4n", message: "run lint" },
      status: "done",
      summary: "sent to daily-work Claude",
      result: { ok: true, pane_id: "t4n", label: "daily-work Claude", sent: "run lint" },
    });
    created[0]!.emit({ type: "transcript", role: "assistant", text: "已经发给 daily-work Claude 了。" });
    created[0]!.emit({ type: "turn_complete" });
    expect(entries.filter((e) => e.type === "warning").length).toBe(1);

    // 3. Honest per-clause failure report ('A 已发送，B 找不到') -> 0 new warnings.
    created[0]!.emit({ type: "transcript", role: "user", text: "给 A 和 B 发测试" });
    created[0]!.emit({ type: "tool_call", name: "send_to_agent", args: { target: "A", message: "test" }, status: "running" });
    created[0]!.emit({
      type: "tool_call",
      name: "send_to_agent",
      args: { target: "A", message: "test" },
      status: "done",
      summary: "sent to A",
      result: { ok: true, pane_id: "t1", label: "A", sent: "test" },
    });
    created[0]!.emit({ type: "tool_call", name: "send_to_agent", args: { target: "B", message: "test" }, status: "running" });
    created[0]!.emit({
      type: "tool_call",
      name: "send_to_agent",
      args: { target: "B", message: "test" },
      status: "error",
      summary: "target not found: B",
      result: { ok: false, reason: "not_found" },
    });
    created[0]!.emit({ type: "transcript", role: "assistant", text: "A 已发送，B 找不到。" });
    created[0]!.emit({ type: "turn_complete" });
    expect(entries.filter((e) => e.type === "warning").length).toBe(1);

    // 4. Premature completion claim BEFORE send_to_agent succeeds -> MUST warn.
    created[0]!.emit({ type: "transcript", role: "user", text: "发给 t1" });
    created[0]!.emit({ type: "transcript", role: "assistant", text: "指令已发送。" });
    created[0]!.emit({ type: "tool_call", name: "send_to_agent", args: { target: "t1", message: "run" }, status: "running" });
    created[0]!.emit({
      type: "tool_call",
      name: "send_to_agent",
      args: { target: "t1", message: "run" },
      status: "done",
      summary: "sent to t1",
      result: { ok: true, pane_id: "t1", label: "api Claude", sent: "run" },
    });
    created[0]!.emit({ type: "turn_complete" });
    expect(entries.filter((e) => e.type === "warning").length).toBe(2);

    hub.removeClient(tab);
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

  test("B1 (review2): catches '我这就把指令转给它' while NOT false-warning on query promises like '我这就去看一下进度'", async () => {
    const entries: HistoryEventPayload[] = [];
    const history: HistoryWriter = { append: (entry) => entries.push(entry) };
    const { factory, created } = createControllableBridgeFactory();
    const hub = new VoiceCoordinator({
      cooldownSec: 0,
      pendingBriefs: new PendingBriefQueue(20),
      createBridge: factory,
      history,
    });

    const tab = makeClient();
    hub.addClient(tab);
    await hub.openLiveForClient(tab);

    // 1. Delegation promise with '把...转给' MUST warn.
    created[0]!.emit({ type: "transcript", role: "user", text: "去修一下" });
    created[0]!.emit({ type: "transcript", role: "assistant", text: "我这就把指令转给它。" });
    created[0]!.emit({ type: "turn_complete" });
    expect(entries.filter((e) => e.type === "warning").length).toBe(1);

    // 2. Read/query promise ('我这就去看一下进度') and sleep ('好的，这就休息') MUST NOT warn.
    created[0]!.emit({ type: "transcript", role: "user", text: "看看进度" });
    created[0]!.emit({ type: "transcript", role: "assistant", text: "我这就去看一下进度。" });
    created[0]!.emit({ type: "turn_complete" });

    created[0]!.emit({ type: "transcript", role: "user", text: "好了，退一下吧" });
    created[0]!.emit({ type: "transcript", role: "assistant", text: "好的，这就休息。" });
    created[0]!.emit({ type: "turn_complete" });

    expect(entries.filter((e) => e.type === "warning").length).toBe(1);

    hub.removeClient(tab);
  });
});
