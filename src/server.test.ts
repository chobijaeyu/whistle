import { describe, expect, test } from "bun:test";
import { loadConfig } from "./config.ts";
import type { AgentRuntime, HerdrAgent, HerdrListeners } from "./herdr.ts";
import type { BriefLogger, WhistleLogPayload } from "./history.ts";
import { createVoiceBriefApp } from "./server.ts";
import { wrapPcmAsWav } from "./tts.ts";

const HALF_SEC_WAV = wrapPcmAsWav(new Uint8Array(24000)); // 0.5s at 24kHz 16-bit mono

class FakeRuntime implements AgentRuntime {
  readonly kind = "herdr-core" as const;
  listeners: HerdrListeners = {};
  agents: HerdrAgent[] = [];
  details = new Map<string, HerdrAgent>();
  outputs = new Map<string, string>();
  connected = true;

  isConnected(): boolean {
    return this.connected;
  }

  getCachedAgents(): HerdrAgent[] {
    return this.agents;
  }

  getAgent(paneOrTarget: string): HerdrAgent | undefined {
    return this.agents.find((a) => a.pane_id === paneOrTarget);
  }

  async listAgents(): Promise<HerdrAgent[]> {
    return this.agents;
  }

  async getTerminalDetail(paneId: string): Promise<HerdrAgent | null> {
    return this.details.get(paneId) ?? this.getAgent(paneId) ?? null;
  }

  async readAgent(target: string): Promise<string> {
    return this.outputs.get(target) ?? "";
  }

  async promptAgent(): Promise<HerdrAgent | null> {
    return null;
  }

  start(listeners: HerdrListeners): void {
    this.listeners = listeners;
    listeners.onConnectionChange?.(true);
    listeners.onAgentsChange?.(this.agents);
  }

  stop(): void {
    this.connected = false;
  }
}

function makeAgent(
  paneId: string,
  cwd: string,
  overrides: Partial<HerdrAgent> = {},
): HerdrAgent {
  return {
    pane_id: paneId,
    terminal_id: paneId,
    workspace_id: "default",
    tab_id: "default",
    agent: "claude-code",
    display_agent: "claude-code",
    name: null,
    title: null,
    cwd,
    agent_status: "done",
    completion_seq: 1,
    focused: false,
    ...overrides,
  };
}

describe("HTTP control server, status UI, mute, dedupe, and usage logging", () => {
  test("GET / serves status HTML, mute skips audio while logging, dedupe blocks repeat turns, and /detail + /repeat log usage", async () => {
    const runtime = new FakeRuntime();
    const agentA = makeAgent("t4v", "/Users/yu/dev/alpha-app", { completion_seq: 1 });
    const agentB = makeAgent("t4w", "/Users/yu/dev/daily-work", { completion_seq: 1 });
    // Simulate hc get providing whistle.name even if hc ls omitted it.
    runtime.details.set("t4w", { ...agentB, labels: { "whistle.name": "日常协调" } });
    runtime.agents = [agentA, agentB];
    runtime.outputs.set("t4v", "⏺ Alpha 全部测试通过了。");
    runtime.outputs.set("t4w", "⏺ 回答了三个问题，修了 bug，现在有两个决定等你拍板。");

    const spokenSentences: string[] = [];
    const loggedEvents: WhistleLogPayload[] = [];
    const briefLogger: BriefLogger = {
      logBrief: (entry) => loggedEvents.push(entry),
    };

    let holdPlayback = false;
    const releaseCallbacks: Array<() => void> = [];

    const config = loadConfig(
      {
        ANTHROPIC_API_KEY: "secret-anthropic-key-do-not-leak",
        GEMINI_API_KEY: "secret-gemini-key-do-not-leak",
        WHISTLE_LOG_DIR: "off",
        WHISTLE_PORT: "7327",
      },
      new Date("2026-12-09T00:00:00Z"),
    );

    let claudeCalls = 0;
    const app = createVoiceBriefApp(config, {
      herdr: runtime,
      briefLogger,
      cooldownMs: 0,
      streamText: async function* (req) {
        claudeCalls += 1;
        const isCoord = req.messages[0]?.content.includes("播报称呼：日常协调");
        if (isCoord) {
          yield "STATUS: decision\nTIER: medium\n---BRIEF---\n";
          yield "日常协调刚刚回答了三个问题并修了 bug，现在有两件事等你拍板。\n";
          yield "---DETAIL---\n";
          yield "先说结论，三个问题都回答完了。接下来需要你决定两个选项。";
          yield {
            type: "usage" as const,
            usage: { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 0 },
          };
        } else {
          yield "STATUS: done\nTIER: short\n---BRIEF---\n";
          yield "alpha app 刚跑完测试，全部通过。\n";
          yield "---DETAIL---\n";
          yield "alpha app 的单元测试和类型检查全部通过。";
          yield {
            type: "usage" as const,
            usage: { input_tokens: 400, output_tokens: 80 },
          };
        }
      },
      synthesizeTts: async (sentence) => {
        spokenSentences.push(sentence);
        return {
          wav: HALF_SEC_WAV,
          audioSec: 0.5,
          usageMetadata: {
            promptTokenCount: 20,
            candidatesTokenCount: 300,
            promptTokensDetails: [{ modality: "TEXT", tokenCount: 20 }],
            candidatesTokensDetails: [{ modality: "AUDIO", tokenCount: 300 }],
          },
        };
      },
      playAudio: async (_wav, signal) => {
        if (holdPlayback) {
          await new Promise<void>((resolve) => {
            releaseCallbacks.push(resolve);
            signal.addEventListener("abort", () => resolve(), { once: true });
          });
        }
      },
    });

    try {
      // 1. GET / returns status HTML page with zero framework dependencies.
      const pageRes = await app.handleFetch(new Request("http://127.0.0.1:7327/"));
      expect(pageRes.status).toBe(200);
      expect(pageRes.headers.get("content-type")).toContain("text/html");
      const html = await pageRes.text();
      expect(html).toContain("停止播报");
      expect(html).toContain("静音");
      expect(html).toContain("最近 50 条播报");

      // Before any brief, /detail and /repeat return 404.
      expect((await app.handleFetch(new Request("http://127.0.0.1:7327/detail", { method: "POST" }))).status).toBe(404);
      expect((await app.handleFetch(new Request("http://127.0.0.1:7327/repeat", { method: "POST" }))).status).toBe(404);

      // 2. Trigger turn completion on agentA + duplicate same turn/same content -> skipped!
      const recA = await app.handleAgentReady({ agent: agentA, reason: "done" });
      expect(recA?.spokenName).toBe("alpha app");
      expect(recA?.tier).toBe("short");
      await recA?.detailPromise;

      const dupA = await app.handleAgentReady({ agent: agentA, reason: "done" });
      expect(dupA).toBeNull();
      expect(claudeCalls).toBe(1);

      // 3. Trigger turn completion on agentB (whistle.name enriched via getTerminalDetail).
      const recB = await app.handleAgentReady({ agent: agentB, reason: "done" });
      expect(recB?.spokenName).toBe("日常协调");
      expect(recB?.tier).toBe("medium");
      expect(recB?.status).toBe("decision");
      await recB?.detailPromise;
      await app.player.waitForIdle();
      await Bun.sleep(10);

      expect(spokenSentences).toEqual([
        "alpha app 刚跑完测试，全部通过。",
        "日常协调刚刚回答了三个问题并修了 bug，现在有两件事等你拍板。",
      ]);

      // Verify logged brief events contain Claude usage + Gemini TTS per-sentence usage + cost_usd.
      expect(loggedEvents.length).toBe(2);
      const logB = loggedEvents[1]!;
      expect(logB.type).toBe("brief");
      if (logB.type === "brief") {
        expect(logB.spokenName).toBe("日常协调");
        expect(logB.played).toBe(true);
        expect(logB.interrupted).toBe(false);
        expect(logB.muted).toBe(false);
        expect(logB.claude.model).toBe("claude-sonnet-5-5");
        expect(logB.claude.usage?.input_tokens).toBe(1000);
        expect(logB.claude.usage?.output_tokens).toBe(200);
        expect(logB.claude.cost_usd).toBeCloseTo(0.004, 6);
        expect(logB.tts.model).toBe("gemini-3.8-flash-tts");
        expect(logB.tts.voice).toBe("Leda");
        expect(logB.tts.sentences.length).toBe(1);
        expect(logB.tts.total_audio_sec).toBe(0.5);
        expect(logB.tts.cost_usd).toBeCloseTo(0.00181, 6);
        expect(logB.cost_usd).toBeCloseTo(0.00581, 6);
      }

      // 4. Mute mode: generates brief & logs JSONL with played=false, muted=true, zero TTS calls.
      const muteRes = await app.handleFetch(new Request("http://127.0.0.1:7327/mute", { method: "POST" }));
      expect((await muteRes.json()) as { muted: boolean }).toMatchObject({ ok: true, muted: true });

      spokenSentences.length = 0;
      runtime.outputs.set("t4v", "⏺ Alpha 全部测试通过了。\n⏺ 第二轮构建也完成了。");
      const recA2 = await app.handleAgentReady({
        agent: { ...agentA, completion_seq: 2 },
        reason: "done",
      });
      expect(recA2).not.toBeNull();
      await recA2?.detailPromise;
      await Bun.sleep(10);
      expect(spokenSentences.length).toBe(0);

      const mutedLog = loggedEvents[2]!;
      expect(mutedLog.type).toBe("brief");
      if (mutedLog.type === "brief") {
        expect(mutedLog.muted).toBe(true);
        expect(mutedLog.played).toBe(false);
        expect(mutedLog.tts.sentences.length).toBe(0);
        expect(mutedLog.tts.total_audio_sec).toBe(0);
      }

      const unmuteRes = await app.handleFetch(new Request("http://127.0.0.1:7327/unmute", { method: "POST" }));
      expect((await unmuteRes.json()) as { muted: boolean }).toMatchObject({ ok: true, muted: false });

      // 5. POST /detail by brief ID logs a separate type="detail" event with per-sentence TTS usage.
      const detailById = await app.handleFetch(
        new Request("http://127.0.0.1:7327/detail", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id: recB!.id }),
        }),
      );
      expect(detailById.status).toBe(200);
      await app.player.waitForIdle();
      await Bun.sleep(10);

      const detailLog = loggedEvents[3]!;
      expect(detailLog.type).toBe("detail");
      if (detailLog.type === "detail") {
        expect(detailLog.briefId).toBe(recB!.id);
        expect(detailLog.tts.sentences.length).toBe(2);
        expect(detailLog.tts.total_audio_sec).toBe(1);
        expect(detailLog.cost_usd).toBeCloseTo(0.00362, 6);
      }

      // 6. POST /repeat with terminal + /stop interruption logs type="repeat" with interrupted=true.
      holdPlayback = true;
      const repeatRes = await app.handleFetch(
        new Request("http://127.0.0.1:7327/repeat", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ terminal: "t4w" }),
        }),
      );
      expect(repeatRes.status).toBe(200);
      await Bun.sleep(10);

      const stopRes = await app.handleFetch(new Request("http://127.0.0.1:7327/stop", { method: "POST" }));
      expect((await stopRes.json()) as { stopped: boolean }).toMatchObject({ ok: true, stopped: true });
      await app.player.waitForIdle();
      await Bun.sleep(10);

      const repeatLog = loggedEvents[4]!;
      expect(repeatLog.type).toBe("repeat");
      if (repeatLog.type === "repeat") {
        expect(repeatLog.interrupted).toBe(true);
        expect(repeatLog.played).toBe(true);
      }

      // 7. GET /status never leaks API keys and exposes muted + recentBriefs + spokenName.
      const statusText = await (await app.handleFetch(new Request("http://127.0.0.1:7327/status"))).text();
      expect(statusText).not.toContain("secret-anthropic-key");
      expect(statusText).not.toContain("secret-gemini-key");
      const statusJson = JSON.parse(statusText) as {
        muted: boolean;
        recentBriefs: Array<{ spokenName: string; extractedText: string }>;
        agents: Array<{ spokenName: string }>;
      };
      expect(statusJson.muted).toBe(false);
      expect(statusJson.recentBriefs.length).toBe(3);
      expect(statusJson.recentBriefs[1]?.spokenName).toBe("日常协调");
      expect(statusJson.recentBriefs[1]?.extractedText).toContain("回答了三个问题");
      expect(statusJson.agents.some((a) => a.spokenName === "alpha app")).toBe(true);

      for (const fn of releaseCallbacks) fn();

      // 6. Microphone in use (meeting / dictation): auto-muted without touching the manual mute flag.
      app.setMicBusy(true);
      expect(app.isMicBusy()).toBe(true);
      expect(app.isMuted()).toBe(false);
      const statusBusy = (await (await app.handleFetch(new Request("http://127.0.0.1:7327/status"))).json()) as { micBusy: boolean };
      expect(statusBusy.micBusy).toBe(true);
      spokenSentences.length = 0;
      const logCountBefore = loggedEvents.length;
      runtime.outputs.set("t4v", "⏺ Alpha 第三轮也完成了。");
      const recA3 = await app.handleAgentReady({ agent: { ...agentA, completion_seq: 3 }, reason: "done" });
      expect(recA3).not.toBeNull();
      await recA3?.detailPromise;
      await Bun.sleep(10);
      expect(spokenSentences.length).toBe(0);
      const busyLog = loggedEvents[logCountBefore]!;
      if (busyLog.type === "brief") expect(busyLog.muted).toBe(true);
      app.setMicBusy(false);
      expect(app.isMicBusy()).toBe(false)
    } finally {
      app.stop();
    }
  });
});
