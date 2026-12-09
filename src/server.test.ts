import { describe, expect, test } from "bun:test";
import { loadConfig } from "./config.ts";
import type { AgentRuntime, HerdrAgent, HerdrListeners } from "./herdr.ts";
import { createVoiceBriefApp } from "./server.ts";
import { wrapPcmAsWav } from "./tts.ts";

const DUMMY_WAV = wrapPcmAsWav(new Uint8Array([1, 2, 3, 4]));

class FakeRuntime implements AgentRuntime {
  readonly kind = "herdr-core" as const;
  listeners: HerdrListeners = {};
  agents: HerdrAgent[] = [];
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

function makeAgent(paneId: string, cwd: string, status: HerdrAgent["agent_status"] = "done"): HerdrAgent {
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
    agent_status: status,
    completion_seq: 1,
    focused: false,
  };
}

describe("HTTP control server and end-to-end voice-brief pipeline", () => {
  test("GET /status, POST /detail, POST /repeat, and POST /stop work cleanly without leaking API keys", async () => {
    const runtime = new FakeRuntime();
    const agentA = makeAgent("t4v", "/Users/yu/dev/alpha");
    const agentB = makeAgent("t4w", "/Users/yu/dev/beta");
    runtime.agents = [agentA, agentB];
    runtime.outputs.set("t4v", "⏺ Alpha 全部测试通过了。");
    runtime.outputs.set("t4w", "⏺ Beta 需要你决定是否切换数据库。");

    const spokenSentences: string[] = [];
    let holdPlayback = false;
    const releaseCallbacks: Array<() => void> = [];

    const config = loadConfig({
      ANTHROPIC_API_KEY: "secret-anthropic-key-do-not-leak",
      GEMINI_API_KEY: "secret-gemini-key-do-not-leak",
      WHISTLE_HISTORY_DIR: "off",
      WHISTLE_PORT: "7327",
    });

    const app = createVoiceBriefApp(config, {
      herdr: runtime,
      streamText: async function* (req) {
        const isBeta = req.messages[0]?.content.includes("beta Claude");
        if (isBeta) {
          yield "STATUS: decision\n";
          yield "SHORT: beta Claude：需要你决定，是否切换数据库\n";
          yield "---DETAIL---\n";
          yield "Beta 这边迁移脚本已经准备好了。现在需要你确认要不要直接切换到新数据库。";
        } else {
          yield "STATUS: done\n";
          yield "SHORT: alpha Claude：做完了，全部测试通过\n";
          yield "---DETAIL---\n";
          yield "Alpha 的单元测试和类型检查都已经全部通过，没有任何报错。";
        }
      },
      synthesizeTts: async (sentence) => {
        spokenSentences.push(sentence);
        return DUMMY_WAV;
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
      // Before any brief, /detail and /repeat return 404.
      expect((await app.handleFetch(new Request("http://127.0.0.1:7327/detail", { method: "POST" }))).status).toBe(404);
      expect((await app.handleFetch(new Request("http://127.0.0.1:7327/repeat", { method: "POST" }))).status).toBe(404);

      // Method enforcement.
      expect((await app.handleFetch(new Request("http://127.0.0.1:7327/stop", { method: "GET" }))).status).toBe(405);
      expect((await app.handleFetch(new Request("http://127.0.0.1:7327/status", { method: "POST" }))).status).toBe(405);

      // Trigger two agent turn completions.
      const recA = await app.handleAgentReady({ agent: agentA, reason: "done" });
      await recA?.detailPromise;
      const recB = await app.handleAgentReady({ agent: agentB, reason: "done" });
      await recB?.detailPromise;
      await app.player.waitForIdle();

      expect(spokenSentences).toEqual([
        "alpha Claude：做完了，全部测试通过",
        "beta Claude：需要你决定，是否切换数据库",
      ]);

      // GET /status reflects latest brief & never leaks API keys.
      const statusRes = await app.handleFetch(new Request("http://127.0.0.1:7327/status"));
      expect(statusRes.status).toBe(200);
      const statusText = await statusRes.text();
      expect(statusText).not.toContain("secret-anthropic-key");
      expect(statusText).not.toContain("secret-gemini-key");
      const statusJson = JSON.parse(statusText) as {
        ok: boolean;
        herdrConnected: boolean;
        latestBrief: { paneId: string; status: string; detailReady: boolean };
        agents: Array<{ paneId: string }>;
      };
      expect(statusJson.ok).toBe(true);
      expect(statusJson.herdrConnected).toBe(true);
      expect(statusJson.latestBrief.paneId).toBe("t4w");
      expect(statusJson.latestBrief.status).toBe("decision");
      expect(statusJson.latestBrief.detailReady).toBe(true);
      expect(statusJson.agents.map((a) => a.paneId)).toEqual(["t4v", "t4w"]);

      // POST /detail (default = latest = t4w).
      spokenSentences.length = 0;
      const detailLatest = await app.handleFetch(new Request("http://127.0.0.1:7327/detail", { method: "POST" }));
      expect(detailLatest.status).toBe(200);
      await app.player.waitForIdle();
      expect(spokenSentences).toEqual([
        "Beta 这边迁移脚本已经准备好了。",
        "现在需要你确认要不要直接切换到新数据库。",
      ]);

      // POST /detail?terminal=t4v targets Alpha specifically.
      spokenSentences.length = 0;
      const detailAlpha = await app.handleFetch(
        new Request("http://127.0.0.1:7327/detail?terminal=t4v", { method: "POST" }),
      );
      expect(detailAlpha.status).toBe(200);
      await app.player.waitForIdle();
      expect(spokenSentences).toEqual(["Alpha 的单元测试和类型检查都已经全部通过，没有任何报错。"]);

      // POST /repeat with JSON body targets Alpha short alert.
      spokenSentences.length = 0;
      const repeatAlpha = await app.handleFetch(
        new Request("http://127.0.0.1:7327/repeat", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ terminal: "alpha" }),
        }),
      );
      expect(repeatAlpha.status).toBe(200);
      await app.player.waitForIdle();
      expect(spokenSentences).toEqual(["alpha Claude：做完了，全部测试通过"]);

      // POST /stop immediately aborts active playback and clears queued items.
      holdPlayback = true;
      await app.handleFetch(new Request("http://127.0.0.1:7327/detail", { method: "POST" }));
      await app.handleFetch(new Request("http://127.0.0.1:7327/repeat", { method: "POST" }));
      await Bun.sleep(10);

      const stopRes = await app.handleFetch(new Request("http://127.0.0.1:7327/stop", { method: "POST" }));
      const stopJson = (await stopRes.json()) as { ok: boolean; stopped: boolean; cleared: number };
      expect(stopJson).toEqual({ ok: true, stopped: true, cleared: 1 });
      await app.player.waitForIdle();
      expect(app.player.getPlaying()).toBeNull();
      expect(app.player.size()).toBe(0);
      for (const fn of releaseCallbacks) fn();
    } finally {
      app.stop();
    }
  });
});
