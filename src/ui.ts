/**
 * Self-contained status & control web page served on `GET /` (127.0.0.1 only).
 * Pure HTML + CSS + vanilla JS with zero external dependencies or frameworks.
 * Closing this page has zero effect on the background whistle daemon.
 */
export function renderStatusPageHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>whistle — 语音播报状态</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #f6f7f9;
      --surface: #ffffff;
      --surface-2: #f0f2f5;
      --border: #dfe3ea;
      --text: #1a1f29;
      --muted: #606a7a;
      --accent: #2563eb;
      --danger: #dc2626;
      --warn: #d97706;
      --ok: #16a34a;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #111419;
        --surface: #181c23;
        --surface-2: #202631;
        --border: #2c3442;
        --text: #e7ecf3;
        --muted: #93a0b4;
        --accent: #60a5fa;
        --danger: #f87171;
        --warn: #fbbf24;
        --ok: #4ade80;
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", system-ui, sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.5;
    }
    .wrap {
      max-width: 980px;
      margin: 0 auto;
      padding: 18px 20px 48px;
    }
    header {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 14px 16px;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      margin-bottom: 16px;
    }
    .brand {
      display: flex;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
    }
    .brand h1 {
      margin: 0;
      font-size: 18px;
      font-weight: 700;
      letter-spacing: -0.01em;
    }
    .pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-size: 12px;
      padding: 2px 9px;
      border-radius: 999px;
      border: 1px solid var(--border);
      background: var(--surface-2);
      color: var(--muted);
    }
    .pill.ok { color: var(--ok); border-color: color-mix(in srgb, var(--ok) 40%, var(--border)); }
    .pill.warn { color: var(--warn); border-color: color-mix(in srgb, var(--warn) 40%, var(--border)); }
    .pill.danger { color: var(--danger); border-color: color-mix(in srgb, var(--danger) 40%, var(--border)); }
    .controls {
      display: flex;
      align-items: center;
      gap: 8px;
    }
    button {
      appearance: none;
      border: 1px solid var(--border);
      background: var(--surface-2);
      color: var(--text);
      border-radius: 8px;
      padding: 6px 12px;
      font-size: 13px;
      font-weight: 500;
      cursor: pointer;
    }
    button:hover { filter: brightness(0.96); }
    button:active { transform: translateY(1px); }
    button.btn-stop {
      border-color: color-mix(in srgb, var(--danger) 55%, var(--border));
      color: var(--danger);
    }
    button.btn-muted {
      background: color-mix(in srgb, var(--warn) 18%, var(--surface-2));
      border-color: color-mix(in srgb, var(--warn) 55%, var(--border));
      color: var(--warn);
    }
    button.btn-sm {
      padding: 3px 9px;
      font-size: 12px;
    }
    section {
      margin-bottom: 18px;
    }
    .section-title {
      font-size: 13px;
      font-weight: 600;
      color: var(--muted);
      margin: 0 0 8px 2px;
      display: flex;
      justify-content: space-between;
      align-items: center;
    }
    .agents-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(210px, 1fr));
      gap: 10px;
    }
    .agent-card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 10px 12px;
      display: flex;
      flex-direction: column;
      gap: 4px;
    }
    .agent-top {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .agent-name {
      font-weight: 600;
      font-size: 14px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .agent-meta {
      font-size: 12px;
      color: var(--muted);
    }
    .brief-list {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    details.brief-item {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 10px;
      overflow: hidden;
    }
    details.brief-item summary {
      list-style: none;
      cursor: pointer;
      padding: 11px 14px;
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    details.brief-item summary::-webkit-details-marker { display: none; }
    .brief-head {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .brief-tags {
      display: flex;
      align-items: center;
      flex-wrap: wrap;
      gap: 6px;
      font-size: 12px;
    }
    .brief-time {
      font-variant-numeric: tabular-nums;
      color: var(--muted);
    }
    .brief-who {
      font-weight: 600;
      font-size: 13px;
    }
    .brief-actions {
      display: flex;
      gap: 6px;
    }
    .brief-text {
      font-size: 14px;
      line-height: 1.55;
      color: var(--text);
    }
    .brief-body {
      border-top: 1px solid var(--border);
      padding: 12px 14px;
      background: var(--surface-2);
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .block-label {
      font-size: 11px;
      font-weight: 600;
      color: var(--muted);
      margin-bottom: 4px;
    }
    .detail-box, .raw-box {
      margin: 0;
      white-space: pre-wrap;
      word-break: break-word;
      font-size: 13px;
      padding: 8px 10px;
      border-radius: 8px;
      background: var(--surface);
      border: 1px solid var(--border);
    }
    .raw-box {
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 12px;
      max-height: 280px;
      overflow: auto;
    }
    .empty {
      padding: 18px;
      text-align: center;
      color: var(--muted);
      background: var(--surface);
      border: 1px dashed var(--border);
      border-radius: 10px;
      font-size: 13px;
    }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <div class="brand">
        <h1>whistle</h1>
        <span id="connBadge" class="pill">连接中…</span>
        <span id="playBadge" class="pill">空闲</span>
      </div>
      <div class="controls">
        <button id="muteBtn" type="button">静音</button>
        <button id="stopBtn" type="button" class="btn-stop">停止播报</button>
      </div>
    </header>

    <section>
      <div class="section-title">
        <span>Agent 状态</span>
        <span id="agentCount"></span>
      </div>
      <div id="agentsGrid" class="agents-grid"></div>
    </section>

    <section>
      <div class="section-title">
        <span>最近 50 条播报（点击展开原文与详细稿）</span>
        <span id="briefCount"></span>
      </div>
      <div id="briefList" class="brief-list"></div>
    </section>
  </div>

  <script>
    const STATUS_ZH = { decision: "需要你决定", blocked: "卡住了", done: "做完了" };
    const AGENT_STATUS_CLASS = { working: "warn", blocked: "danger", done: "ok", idle: "", unknown: "" };
    const openBriefIds = new Set();
    let isMuted = false;

    const connBadge = document.getElementById("connBadge");
    const playBadge = document.getElementById("playBadge");
    const muteBtn = document.getElementById("muteBtn");
    const stopBtn = document.getElementById("stopBtn");
    const agentsGrid = document.getElementById("agentsGrid");
    const agentCount = document.getElementById("agentCount");
    const briefList = document.getElementById("briefList");
    const briefCount = document.getElementById("briefCount");

    function el(tag, className, text) {
      const node = document.createElement(tag);
      if (className) node.className = className;
      if (text !== undefined && text !== null) node.textContent = String(text);
      return node;
    }

    function fmtTime(ts) {
      const d = new Date(ts);
      if (Number.isNaN(d.getTime())) return "";
      return d.toLocaleTimeString("zh-CN", { hour12: false });
    }

    async function postJson(path, payload) {
      await fetch(path, {
        method: "POST",
        headers: payload ? { "content-type": "application/json" } : undefined,
        body: payload ? JSON.stringify(payload) : undefined,
      });
      await refresh();
    }

    stopBtn.addEventListener("click", () => {
      void postJson("/stop");
    });

    muteBtn.addEventListener("click", () => {
      void postJson(isMuted ? "/unmute" : "/mute");
    });

    function renderAgents(agents) {
      agentsGrid.replaceChildren();
      agentCount.textContent = agents.length + " 个终端";
      if (agents.length === 0) {
        agentsGrid.appendChild(el("div", "empty", "暂无检测到运行中的 AI agent"));
        return;
      }
      for (const a of agents) {
        const card = el("div", "agent-card");
        const top = el("div", "agent-top");
        top.appendChild(el("span", "agent-name", a.spokenName || a.label));
        top.appendChild(el("span", "pill " + (AGENT_STATUS_CLASS[a.status] || ""), a.status));
        card.appendChild(top);
        const turnPart = a.turn !== null && a.turn !== undefined ? " · turn " + a.turn : "";
        card.appendChild(el("div", "agent-meta", a.paneId + turnPart));
        agentsGrid.appendChild(card);
      }
    }

    function renderBriefs(briefs) {
      briefList.replaceChildren();
      briefCount.textContent = briefs.length + " 条";
      if (briefs.length === 0) {
        briefList.appendChild(el("div", "empty", "还没有播报记录"));
        return;
      }
      for (const b of briefs) {
        const details = document.createElement("details");
        details.className = "brief-item";
        if (openBriefIds.has(b.id)) details.open = true;
        details.addEventListener("toggle", () => {
          if (details.open) openBriefIds.add(b.id);
          else openBriefIds.delete(b.id);
        });

        const summary = document.createElement("summary");
        const head = el("div", "brief-head");

        const tags = el("div", "brief-tags");
        tags.appendChild(el("span", "brief-time", fmtTime(b.timestamp)));
        tags.appendChild(el("span", "brief-who", (b.spokenName || b.label) + " (" + b.paneId + ")"));
        const statusCls = b.status === "decision" ? "warn" : b.status === "blocked" ? "danger" : "ok";
        tags.appendChild(el("span", "pill " + statusCls, STATUS_ZH[b.status] || b.status));
        if (b.tier) tags.appendChild(el("span", "pill", b.tier === "medium" ? "中稿" : "短稿"));
        if (b.muted) tags.appendChild(el("span", "pill warn", "已静音"));
        if (b.interrupted) tags.appendChild(el("span", "pill danger", "已打断"));

        const actions = el("div", "brief-actions");
        const detailBtn = el("button", "btn-sm", "播详细版");
        detailBtn.type = "button";
        detailBtn.addEventListener("click", (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          void postJson("/detail", { id: b.id });
        });
        const repeatBtn = el("button", "btn-sm", "重播");
        repeatBtn.type = "button";
        repeatBtn.addEventListener("click", (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          void postJson("/repeat", { id: b.id });
        });
        actions.appendChild(detailBtn);
        actions.appendChild(repeatBtn);

        head.appendChild(tags);
        head.appendChild(actions);
        summary.appendChild(head);
        summary.appendChild(el("div", "brief-text", b.shortText));
        details.appendChild(summary);

        const body = el("div", "brief-body");
        const detailWrap = document.createElement("div");
        detailWrap.appendChild(el("div", "block-label", "详细稿"));
        detailWrap.appendChild(el("div", "detail-box", b.detailText || "正在生成详细稿…"));
        body.appendChild(detailWrap);

        const rawWrap = document.createElement("div");
        rawWrap.appendChild(el("div", "block-label", "抽取到的原文"));
        rawWrap.appendChild(el("pre", "raw-box", b.extractedText || "（空）"));
        body.appendChild(rawWrap);

        const timingBits = [
          "模型: " + b.model,
          "短稿: " + b.shortMs + "ms",
          b.detailMs !== null && b.detailMs !== undefined ? "详细稿: " + b.detailMs + "ms" : null,
        ].filter(Boolean);
        body.appendChild(el("div", "agent-meta", timingBits.join(" · ")));

        details.appendChild(body);
        briefList.appendChild(details);
      }
    }

    async function refresh() {
      try {
        const res = await fetch("/status", { cache: "no-store" });
        if (!res.ok) throw new Error("HTTP " + res.status);
        const data = await res.json();

        connBadge.textContent = data.herdrConnected ? data.runtime + " 已连接" : "未连接";
        connBadge.className = "pill " + (data.herdrConnected ? "ok" : "danger");

        isMuted = Boolean(data.muted);
        muteBtn.textContent = isMuted ? "取消静音" : "静音";
        muteBtn.className = isMuted ? "btn-muted" : "";

        if (data.playing) {
          const q = data.queueLength > 0 ? "（排队 " + data.queueLength + "）" : "";
          playBadge.textContent = "正在播报: " + (data.playing.label || data.playing.paneId) + q;
          playBadge.className = "pill ok";
        } else if (data.micBusy) {
          playBadge.textContent = "麦克风使用中，自动静音";
          playBadge.className = "pill warn";
        } else if (isMuted) {
          playBadge.textContent = "静音模式（照常生成与记日志）";
          playBadge.className = "pill warn";
        } else {
          playBadge.textContent = "空闲";
          playBadge.className = "pill";
        }

        renderAgents(data.agents || []);
        renderBriefs(data.recentBriefs || []);
      } catch (err) {
        connBadge.textContent = "服务离线";
        connBadge.className = "pill danger";
      }
    }

    void refresh();
    setInterval(() => { void refresh(); }, 2000);
  </script>
</body>
</html>`;
}
