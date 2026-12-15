/* AI 对话同步 · 主控台（Indigo Fluent） */
(() => {
  const SERVER = "http://127.0.0.1:47821";
  const $ = (id) => document.getElementById(id);

  const serverBadge = $("serverBadge");
  const autoToggle = $("autoToggle");
  const tip = $("tip");
  const syncAllBtn = $("syncAllBtn");
  const themeToggle = $("themeToggle");
  const geminiDirEl = $("geminiDir");
  const doubaoDirEl = $("doubaoDir");
  const logEl = $("log");
  const logMeta = $("logMeta");
  const serviceMeta = $("serviceMeta");

  const SRC_NAME = { gemini: "Gemini", doubao: "豆包" };
  const TRIGGER_NAME = { auto: "自动", manual: "手动", claude: "对话触发" };
  const CAT_NAME = { main: "主目录", pinned: "置顶归档", project: "项目归档" };

  let serverReachable = false;
  let autoCheckedOnce = false;

  /* ---------------- 主题 ---------------- */
  function applyTheme(theme) {
    document.documentElement.setAttribute("data-theme", theme);
    themeToggle.textContent = theme === "dark" ? "☀ 浅色" : "☾ 深色";
  }
  (function initTheme() {
    let saved = "";
    try {
      saved = localStorage.getItem("aicsTheme") || "";
    } catch (_e) {
      // ignore
    }
    if (saved === "light" || saved === "dark") {
      applyTheme(saved);
    } else {
      const prefersDark = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
      applyTheme(prefersDark ? "dark" : "light");
    }
  })();
  themeToggle.addEventListener("click", () => {
    const cur = document.documentElement.getAttribute("data-theme") === "dark" ? "dark" : "light";
    const next = cur === "dark" ? "light" : "dark";
    applyTheme(next);
    try {
      localStorage.setItem("aicsTheme", next);
    } catch (_e) {
      // ignore
    }
  });

  /* ---------------- 格式化 ---------------- */
  function fmtTime(ts) {
    if (!ts) return "";
    const d = new Date(ts);
    const now = new Date();
    const sameDay = d.toDateString() === now.toDateString();
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    const ss = String(d.getSeconds()).padStart(2, "0");
    if (sameDay) return `${hh}:${mm}:${ss}`;
    return `${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm}`;
  }

  function fmtShortTime(ts) {
    if (!ts) return "";
    const d = new Date(ts);
    const now = new Date();
    const sameDay = d.toDateString() === now.toDateString();
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    if (sameDay) return `今天 ${hh}:${mm}`;
    return `${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm}`;
  }

  function setPill(el, status) {
    el.className = "pill" + (status ? " " + status : "");
    el.textContent = { running: "运行中", done: "已完成", error: "失败" }[status] || "—";
  }

  async function loadLocal() {
    try {
      const r = await chrome.storage.local.get(["syncCtl", "syncState", "autoSyncEnabled"]);
      return r || {};
    } catch (_e) {
      return {};
    }
  }

  async function loadSeedState() {
    try {
      const res = await fetch(chrome.runtime.getURL("seed.json"));
      if (res.ok) return await res.json();
    } catch (_e) {
      // ignore
    }
    return null;
  }

  function countExported(st, src) {
    if (!st) return 0;
    if (src === "doubao") return ((st.doubao && st.doubao.exportedIds) || []).length;
    if (st.gemini && Array.isArray(st.gemini.exportedIds)) return st.gemini.exportedIds.length;
    if (st.gemini && st.gemini.accounts) {
      let n = 0;
      for (const v of Object.values(st.gemini.accounts)) n += ((v && v.exportedIds) || []).length;
      return n;
    }
    return 0;
  }

  function runSummary(run, ctlEntry) {
    if (ctlEntry && ctlEntry.running && ctlEntry.running.startedAt) {
      return { status: "running", text: `正在同步（${TRIGGER_NAME[ctlEntry.running.trigger] || ctlEntry.running.trigger || "自动"}）…` };
    }
    if (run && run.status) {
      const when = fmtShortTime(run.finishedAt || run.startedAt);
      const trig = TRIGGER_NAME[run.trigger] || run.trigger || "";
      if (run.status === "running") {
        return { status: "running", text: `正在同步（${trig}）… ${run.message || ""}`.trim() };
      }
      if (run.status === "error") {
        return { status: "error", text: `${when} 失败：${run.message || "未知错误"}` };
      }
      const parts = [`${when} ${trig ? trig + " · " : ""}新增 ${run.added || 0}`];
      if (run.failed) parts.push(`失败 ${run.failed}`);
      if (run.message) parts.push(run.message);
      return { status: "done", text: parts.join(" · ") };
    }
    if (ctlEntry && ctlEntry.lastRun) {
      const lr = ctlEntry.lastRun;
      return {
        status: lr.ok ? "done" : "error",
        text: `${fmtShortTime(lr.at)} ${lr.message || (lr.ok ? "完成" : "失败")}`,
      };
    }
    return { status: "", text: "尚未同步" };
  }

  function renderSource(src, status, local) {
    const st = status && status.sources ? status.sources[src] : null;
    const ctl = (local.syncCtl && local.syncCtl[src]) || null;
    const countEl = $(src + "Count");
    const latestEl = $(src + "Latest");
    const runEl = $(src + "Run");
    const pillEl = $(src + "Status");

    if (st) {
      countEl.textContent = String(st.count || 0);
      latestEl.innerHTML = "";
      for (const name of st.lastFiles || []) {
        const li = document.createElement("li");
        li.textContent = name;
        latestEl.appendChild(li);
      }
      if (!(st.lastFiles || []).length) {
        const li = document.createElement("li");
        li.textContent = "（暂无会话文件）";
        latestEl.appendChild(li);
      }
      const sum = runSummary(st.run, ctl);
      setPill(pillEl, sum.status);
      runEl.textContent = sum.text;
    } else {
      countEl.textContent = String(countExported(local.syncState, src));
      latestEl.innerHTML = "";
      const li = document.createElement("li");
      li.textContent = "（本地服务未连接，仅显示扩展记录）";
      latestEl.appendChild(li);
      const sum = runSummary(null, ctl);
      setPill(pillEl, sum.status);
      runEl.textContent = sum.text;
    }
    if (src === "doubao") {
      const arch = (st && st.archives) || {};
      $("pinnedCount").textContent = String((arch.pinned && arch.pinned.count) || 0);
      $("projectCount").textContent = String((arch.project && arch.project.count) || 0);
    }
  }

  function eventRow(ev) {
    const row = document.createElement("div");
    row.className = "row";
    const t = document.createElement("span");
    t.className = "t";
    t.textContent = fmtTime(ev.ts);
    const src = document.createElement("span");
    src.className = "src " + (ev.source || "");
    src.textContent = ev.source ? SRC_NAME[ev.source] || ev.source : "系统";
    const txt = document.createElement("span");
    txt.className = "txt";
    const type = String(ev.type || "");
    if (type === "save") {
      txt.textContent = `已保存${ev.category && ev.category !== "main" ? "（" + (CAT_NAME[ev.category] || ev.category) + "）" : ""} ${ev.file || ""}${ev.images ? `（${ev.images} 张图片）` : ""}`;
      row.classList.add("ok");
    } else if (type === "reorder") {
      txt.textContent = `重排编号${ev.category && ev.category !== "main" ? "（" + (CAT_NAME[ev.category] || ev.category) + "）" : ""}（最近 ${ev.recent} 条，共 ${ev.total} 条）`;
    } else if (type === "move") {
      txt.textContent = `归类调整：${CAT_NAME[ev.from] || ev.from} → ${CAT_NAME[ev.to] || ev.to}`;
    } else if (type === "config") {
      txt.textContent = `数据库位置切换为 ${ev.dbRoot || ""}`;
    } else if (type === "event:start") {
      txt.textContent = `开始同步（${TRIGGER_NAME[ev.trigger] || ev.trigger || ""}）`;
    } else if (type === "event:done") {
      txt.textContent = `同步完成：新增 ${ev.added || 0} 个${ev.message ? " · " + ev.message : ""}`;
      row.classList.add("ok");
    } else if (type === "event:error") {
      txt.textContent = `同步失败：${ev.message || ""}`;
      row.classList.add("err");
    } else if (type === "trigger") {
      txt.textContent = "收到「更新我的对话」指令";
    } else if (type === "command-ack") {
      txt.textContent = "扩展已领取指令";
    } else {
      txt.textContent = type + (ev.message ? " · " + ev.message : "");
    }
    row.appendChild(t);
    row.appendChild(src);
    row.appendChild(txt);
    return row;
  }

  function renderLog(status) {
    logEl.innerHTML = "";
    const events = (status && status.recentEvents) || [];
    const shown = events.slice(-40).reverse();
    logMeta.textContent = shown.length ? `最近 ${shown.length} 条（新的在上）` : "暂无记录";
    if (!shown.length) {
      const row = document.createElement("div");
      row.className = "row";
      row.innerHTML = '<span class="txt">暂无维护日志</span>';
      logEl.appendChild(row);
      return;
    }
    for (const ev of shown) logEl.appendChild(eventRow(ev));
  }

  function renderConfig(cfg) {
    if (!cfg || !cfg.ok) return;
    const ov = cfg.overrides || {};
    const s = cfg.sources || {};
    const gDir = cfg.geminiDir || (s.gemini && s.gemini.dir) || "—";
    const dDir = cfg.doubaoDir || (s.doubao && s.doubao.dir) || "—";
    geminiDirEl.textContent = gDir + (ov.gemini ? "（自定义）" : "");
    geminiDirEl.title = gDir;
    doubaoDirEl.textContent = dDir + (ov.doubao ? "（自定义）" : "");
    doubaoDirEl.title = dDir;
  }

  async function loadConfig() {
    try {
      const res = await fetch(SERVER + "/config", { cache: "no-store" });
      if (res.ok) {
        const cfg = await res.json();
        renderConfig(cfg);
        return cfg;
      }
    } catch (_e) {
      // ignore
    }
    return null;
  }

  async function refresh() {
    let status = null;
    let serverOk = false;
    try {
      const res = await fetch(SERVER + "/status", { cache: "no-store" });
      if (res.ok) {
        status = await res.json();
        serverOk = !!(status && status.ok);
      }
    } catch (_e) {
      serverOk = false;
    }
    serverReachable = serverOk;
    if (serverOk) {
      serverBadge.textContent = "同步服务已连接";
      serverBadge.className = "badge ok";
      serviceMeta.textContent = `v${status.version || "?"} · ${fmtShortTime(status.serverTime)}`;
      await loadConfig();
    } else {
      serverBadge.textContent = "同步服务未连接";
      serverBadge.className = "badge off";
      serviceMeta.textContent = "";
    }
    const local = await loadLocal();
    if (!local.syncState) {
      const seed = await loadSeedState();
      if (seed) local.syncState = seed;
    }
    renderSource("gemini", status, local);
    renderSource("doubao", status, local);
    renderLog(status);

    if (serverOk && !autoCheckedOnce) {
      autoCheckedOnce = true;
      const anyRunning = ["gemini", "doubao"].some((s) => {
        const r = status.sources && status.sources[s] && status.sources[s].run;
        return r && r.status === "running";
      });
      const anyPending = ["gemini", "doubao"].some((s) => status.sources && status.sources[s] && status.sources[s].pending);
      if (!anyRunning && !anyPending) {
        tip.textContent = "打开主控台，已自动触发一次检查同步…";
        try {
          await chrome.runtime.sendMessage({ type: "RUN_NOW", source: "all" });
        } catch (error) {
          tip.textContent = `自动触发失败：${(error && error.message) || error}`;
        }
        setTimeout(refresh, 1200);
      }
    }
  }

  async function runNow(source) {
    tip.textContent = "已发送同步命令，后台开始处理…";
    syncAllBtn.disabled = true;
    try {
      const res = await chrome.runtime.sendMessage({ type: "RUN_NOW", source });
      const busy = ((res && res.started) || []).filter((x) => !x.started);
      if (busy.length) {
        tip.textContent = `正在同步中：${busy.map((x) => SRC_NAME[x.source]).join("、")}（不会重复启动）`;
      } else {
        tip.textContent = "后台同步已开始…";
      }
    } catch (error) {
      tip.textContent = `发送失败：${(error && error.message) || error}`;
    }
    setTimeout(() => {
      syncAllBtn.disabled = false;
      refresh();
    }, 900);
  }

  async function openFolder(source) {
    try {
      const res = await fetch(SERVER + "/open-folder", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ source }),
      });
      const r = await res.json();
      if (!r || !r.ok) tip.textContent = `打开文件夹失败：${(r && r.error) || "服务未响应"}`;
    } catch (_e) {
      tip.textContent = "本地同步服务未连接，无法打开文件夹";
    }
  }

  async function selectFolder(target) {
    if (!serverReachable) {
      tip.textContent = "本地同步服务未连接，无法打开文件夹选择框";
      return;
    }
    const label = target === "gemini" ? "Gemini 对话文件夹" : target === "doubao" ? "豆包对话文件夹" : "数据库根目录";
    tip.textContent = `请在弹出的窗口里选择${label}…`;
    try {
      const res = await fetch(SERVER + "/select-folder", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ target }),
      });
      const cfg = await res.json();
      if (cfg && cfg.cancelled) {
        tip.textContent = "已取消选择";
      } else if (cfg && cfg.ok) {
        renderConfig(cfg);
        tip.textContent = `${label}已更新，索引已重建`;
        refresh();
      } else {
        tip.textContent = `选择失败：${(cfg && cfg.error) || "未知错误"}`;
      }
    } catch (_e) {
      tip.textContent = "选择文件夹失败（本地同步服务未响应）";
    }
  }

  async function resetFolder(target) {
    if (!serverReachable) return;
    const label = target === "gemini" ? "Gemini" : "豆包";
    try {
      const res = await fetch(SERVER + "/config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(target === "gemini" ? { geminiDir: "" } : { doubaoDir: "" }),
      });
      const cfg = await res.json();
      if (cfg && cfg.ok) {
        renderConfig(cfg);
        tip.textContent = `${label} 已恢复默认数据库位置`;
        refresh();
      } else {
        tip.textContent = `恢复失败：${(cfg && cfg.error) || "未知错误"}`;
      }
    } catch (_e) {
      tip.textContent = "本地同步服务未连接";
    }
  }

  syncAllBtn.addEventListener("click", () => runNow("all"));
  document.querySelectorAll("[data-run]").forEach((btn) => {
    btn.addEventListener("click", () => runNow(btn.getAttribute("data-run")));
  });
  document.querySelectorAll("[data-open]").forEach((btn) => {
    btn.addEventListener("click", () => openFolder(btn.getAttribute("data-open")));
  });

  document.querySelectorAll("[data-pick]").forEach((btn) => {
    btn.addEventListener("click", () => selectFolder(btn.getAttribute("data-pick")));
  });

  autoToggle.addEventListener("change", async () => {
    const enabled = autoToggle.checked;
    try {
      await chrome.storage.local.set({ autoSyncEnabled: enabled });
    } catch (_e) {
      // ignore
    }
    tip.textContent = enabled ? "已开启自动维护（每 4 小时 / Chrome 启动时检查）" : "已关闭自动维护（仍可手动同步 / 说「更新我的对话」）";
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && (changes.syncCtl || changes.syncState)) refresh();
  });

  (async () => {
    try {
      const r = await chrome.storage.local.get("autoSyncEnabled");
      autoToggle.checked = r.autoSyncEnabled !== false;
    } catch (_e) {
      autoToggle.checked = true;
    }
    await loadConfig();
    await refresh();
    setInterval(refresh, 3000);
  })();
})();
