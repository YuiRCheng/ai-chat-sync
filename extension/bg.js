/*
 * AI 对话同步 · background service worker
 *
 * - 每 30 秒（chrome.alarms）醒一次：对 Gemini / 豆包各自
 *     a) 查询本地同步服务 127.0.0.1:47821 的 /pending-command（“更新我的对话”命令）
 *     b) 否则距上次自动同步超过 4 小时就自动跑
 * - 启动方式：新建后台标签页打开 sync.html?source=gemini|doubao&auto...，由 sync.js
 *   完成增量导出；完成后 sync.js 发 SYNC_DONE，这里清锁并关掉标签页。
 * - 另外提供 port "gemini-batch-image" 给 sync 页兜底下载需要登录态的 Gemini 图片。
 */
(() => {
  if (self.__aiChatSyncBgInstalled) return;
  self.__aiChatSyncBgInstalled = true;

  const SERVER = "http://127.0.0.1:47821";
  const ALARM = "aiChatSyncPoll";
  const SOURCES = ["gemini", "doubao"];
  const AUTO_INTERVAL_MS = 4 * 60 * 60 * 1000;
  const RUN_TIMEOUT_MS = { gemini: 30 * 60 * 1000, doubao: 45 * 60 * 1000 };
  const CTL_KEY = "syncCtl";
  const STATE_KEY = "syncState";

  /* ---------------- storage ---------------- */

  function defaultCtl() {
    const out = {};
    for (const s of SOURCES) out[s] = { running: null, lastAutoAt: 0, lastRun: null };
    return out;
  }

  async function loadCtl() {
    try {
      const r = await chrome.storage.local.get(CTL_KEY);
      const v = r[CTL_KEY] && typeof r[CTL_KEY] === "object" ? r[CTL_KEY] : {};
      const out = defaultCtl();
      for (const s of SOURCES) {
        if (v[s] && typeof v[s] === "object") {
          out[s] = Object.assign(out[s], v[s]);
          out[s].lastAutoAt = Number(out[s].lastAutoAt) || 0;
        }
      }
      return out;
    } catch (_e) {
      return defaultCtl();
    }
  }

  async function saveCtl(ctl) {
    try {
      await chrome.storage.local.set({ [CTL_KEY]: ctl });
    } catch (_e) {
      // ignore
    }
  }

  async function patchCtl(source, patch) {
    const ctl = await loadCtl();
    Object.assign(ctl[source], patch);
    await saveCtl(ctl);
    return ctl;
  }

  async function ensureSeedState() {
    try {
      const r = await chrome.storage.local.get(STATE_KEY);
      if (r[STATE_KEY] && typeof r[STATE_KEY] === "object" && r[STATE_KEY].gemini && r[STATE_KEY].doubao) return;
      const res = await fetch(chrome.runtime.getURL("seed.json"));
      const seed = await res.json();
      await chrome.storage.local.set({ [STATE_KEY]: seed });
    } catch (_e) {
      // seed 缺失时 sync.js 会用空状态兜底
    }
  }

  /* ---------------- server ---------------- */

  async function serverGet(path) {
    try {
      const res = await fetch(SERVER + path, { cache: "no-store" });
      if (!res.ok) return null;
      return await res.json();
    } catch (_e) {
      return null;
    }
  }

  async function serverPost(path, body) {
    try {
      const res = await fetch(SERVER + path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) return null;
      return await res.json();
    } catch (_e) {
      return null;
    }
  }

  /* ---------------- alarms ---------------- */

  function ensureAlarm() {
    try {
      chrome.alarms.get(ALARM, (a) => {
        if (!a) {
          chrome.alarms.create(ALARM, { delayInMinutes: 0.12, periodInMinutes: 0.5 });
        }
      });
    } catch (_e) {
      // ignore
    }
  }

  chrome.runtime.onInstalled.addListener(() => {
    ensureAlarm();
    ensureSeedState();
  });
  chrome.runtime.onStartup.addListener(ensureAlarm);
  ensureAlarm();
  ensureSeedState();

  let ticking = false;
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (!alarm || alarm.name !== ALARM) return;
    if (ticking) return;
    ticking = true;
    tick()
      .catch(() => {})
      .finally(() => {
        ticking = false;
      });
  });

  async function tick() {
    const ctl = await loadCtl();
    const now = Date.now();
    let autoEnabled = true;
    try {
      const s = await chrome.storage.local.get("autoSyncEnabled");
      autoEnabled = s.autoSyncEnabled !== false;
    } catch (_e) {
      // default on
    }
    for (const source of SOURCES) {
      const st = ctl[source];

      if (st.running && st.running.startedAt) {
        if (now - st.running.startedAt < RUN_TIMEOUT_MS[source]) continue; // 正在跑
        if (st.running.batchTabId) {
          try {
            await chrome.tabs.remove(st.running.batchTabId);
          } catch (_e) {
            // ignore
          }
        }
        await serverPost("/event", {
          source,
          type: "error",
          runId: st.running.runId || "",
          trigger: st.running.trigger || "",
          message: "同步超时，已清理",
        });
        await patchCtl(source, { running: null });
      }

      let trigger = null;
      let commandId = null;
      const cmdRes = await serverGet(`/pending-command?source=${source}`);
      if (cmdRes && cmdRes.command) {
        commandId = cmdRes.command.id;
        trigger = cmdRes.command.trigger || "claude";
        await serverPost("/command-ack", { source, commandId });
      }
      if (!trigger && autoEnabled && now - (Number(st.lastAutoAt) || 0) >= AUTO_INTERVAL_MS) {
        trigger = "auto";
      }
      if (trigger) await startRun(source, trigger, commandId);
    }
  }

  async function startRun(source, trigger, commandId) {
    const ctl = await loadCtl();
    const cur = ctl[source].running;
    if (cur && cur.startedAt && Date.now() - cur.startedAt < RUN_TIMEOUT_MS[source]) {
      return false;
    }
    const runId = (source === "gemini" ? "g-" : "d-") + Date.now() + "-" + Math.random().toString(36).slice(2, 8);
    ctl[source].running = {
      runId,
      trigger,
      commandId: commandId || null,
      startedAt: Date.now(),
      batchTabId: 0,
    };
    if (trigger === "auto") ctl[source].lastAutoAt = Date.now();
    await saveCtl(ctl);
    await serverPost("/event", {
      source,
      type: "start",
      runId,
      trigger,
      commandId: commandId || null,
    });
    try {
      const url =
        chrome.runtime.getURL("sync.html") +
        "?source=" +
        encodeURIComponent(source) +
        "&server=1&trigger=" +
        encodeURIComponent(trigger) +
        "&runId=" +
        encodeURIComponent(runId);
      const tab = await chrome.tabs.create({ url, active: false });
      const ctl2 = await loadCtl();
      if (ctl2[source].running && ctl2[source].running.runId === runId) {
        ctl2[source].running.batchTabId = tab.id || 0;
        await saveCtl(ctl2);
      } else if (tab && tab.id) {
        try {
          await chrome.tabs.remove(tab.id);
        } catch (_e) {
          // ignore
        }
      }
      return true;
    } catch (error) {
      const msg = String((error && error.message) || error);
      await serverPost("/event", { source, type: "error", runId, trigger, message: msg });
      await patchCtl(source, { running: null });
      return false;
    }
  }

  /* ---------------- messages ---------------- */

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || typeof msg !== "object") return undefined;

    if (msg.type === "SYNC_DONE") {
      (async () => {
        const source = msg.source;
        if (SOURCES.includes(source)) {
          const ctl = await loadCtl();
          if (ctl[source].running && ctl[source].running.runId === msg.runId) {
            const runTrigger = ctl[source].running.trigger || "";
            ctl[source].running = null;
            ctl[source].lastRun = {
              runId: msg.runId,
              ok: !!msg.ok,
              added: Number(msg.added) || 0,
              failed: Number(msg.failed) || 0,
              message: String(msg.message || ""),
              trigger: runTrigger,
              at: Date.now(),
            };
            await saveCtl(ctl);
          }
        }
        if (sender && sender.tab && sender.tab.id) {
          try {
            await chrome.tabs.remove(sender.tab.id);
          } catch (_e) {
            // ignore
          }
        }
        try {
          sendResponse({ ok: true });
        } catch (_e) {
          // ignore
        }
      })();
      return true;
    }

    if (msg.type === "RUN_NOW") {
      (async () => {
        const targets = SOURCES.includes(msg.source) ? [msg.source] : SOURCES.slice();
        const started = [];
        for (const t of targets) {
          const ok = await startRun(t, "manual", null);
          started.push({ source: t, started: ok });
        }
        sendResponse({ ok: true, started });
      })();
      return true;
    }

    if (msg.type === "PING_BG") {
      sendResponse({ ok: true });
      return undefined;
    }

    return undefined;
  });

  if (chrome.tabs && chrome.tabs.onRemoved) {
    chrome.tabs.onRemoved.addListener(async (tabId) => {
      for (const source of SOURCES) {
        const ctl = await loadCtl();
        if (ctl[source].running && ctl[source].running.batchTabId === tabId) {
          await patchCtl(source, { running: null });
          await serverPost("/event", {
            source,
            type: "error",
            runId: ctl[source].running.runId || "",
            trigger: ctl[source].running.trigger || "",
            message: "同步页被关闭，任务中断",
          });
        }
      }
    });
  }

  /* ---------------- Gemini 图片下载 port（兜底带登录态） ---------------- */

  const ALLOWED_HOST = /^lh\d+\.googleusercontent\.com$/;

  function bytesToBase64(bytes) {
    let binary = "";
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
  }

  chrome.runtime.onConnect.addListener((port) => {
    if (!port || port.name !== "gemini-batch-image") return;
    port.onMessage.addListener(async (msg) => {
      if (!msg || msg.type !== "fetch") return;
      const id = msg.id;
      try {
        const u = new URL(String(msg.url || ""));
        if (u.protocol !== "https:" || !ALLOWED_HOST.test(u.hostname)) {
          throw new Error("image host not allowed");
        }
        const res = await fetch(u.href, { method: "GET", credentials: "include" });
        if (!res.ok) {
          port.postMessage({ id, ok: false, status: res.status, error: "HTTP " + res.status });
          return;
        }
        const buf = await res.arrayBuffer();
        if (!buf.byteLength) {
          port.postMessage({ id, ok: false, status: res.status, error: "empty response" });
          return;
        }
        port.postMessage({
          id,
          ok: true,
          status: res.status,
          contentType: res.headers.get("content-type") || "",
          size: buf.byteLength,
          base64: bytesToBase64(new Uint8Array(buf)),
        });
      } catch (error) {
        try {
          port.postMessage({ id, ok: false, error: String((error && error.message) || error) });
        } catch (_e) {
          // port closed
        }
      }
    });
  });

  /* 点扩展图标（没有 popup）→ 默认直接打开主控台 */
  if (chrome.action && chrome.action.onClicked) {
    chrome.action.onClicked.addListener(async () => {
      const url = chrome.runtime.getURL("dashboard.html");
      try {
        const tabs = await chrome.tabs.query({ url: url + "*" });
        if (tabs && tabs.length) {
          await chrome.tabs.update(tabs[0].id, { active: true });
          try { await chrome.windows.update(tabs[0].windowId, { focused: true }); } catch (_e) {}
        } else {
          await chrome.tabs.create({ url });
        }
      } catch (_e) {
        try { await chrome.tabs.create({ url }); } catch (_e2) {}
      }
    });
  }
})();
