/* AI 对话同步 · 弹窗 */
(() => {
  const SERVER = "http://127.0.0.1:47821";
  const $ = (id) => document.getElementById(id);

  const serverBadge = $("serverBadge");
  const geminiMeta = $("geminiMeta");
  const geminiMsg = $("geminiMsg");
  const doubaoMeta = $("doubaoMeta");
  const doubaoMsg = $("doubaoMsg");
  const tip = $("tip");
  const syncAllBtn = $("syncAllBtn");
  const syncGeminiBtn = $("syncGeminiBtn");
  const syncDoubaoBtn = $("syncDoubaoBtn");

  function fmtTime(ts) {
    if (!ts) return "";
    const d = new Date(ts);
    const now = new Date();
    const sameDay = d.toDateString() === now.toDateString();
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    if (sameDay) return `今天 ${hh}:${mm}`;
    return `${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm}`;
  }

  function fmtRun(source, ctlEntry) {
    if (!ctlEntry) return { meta: "", msg: "尚未同步", err: false };
    if (ctlEntry.running && ctlEntry.running.startedAt) {
      return {
        meta: `运行中（${ctlEntry.running.trigger || "auto"}）`,
        msg: "正在后台增量导出，稍候…",
        err: false,
      };
    }
    const last = ctlEntry.lastRun;
    if (!last) return { meta: "", msg: "尚未同步", err: false };
    const meta = fmtTime(last.at);
    return { meta, msg: last.message || (last.ok ? "完成" : "失败"), err: !last.ok };
  }

  async function loadStateCounts() {
    let st = null;
    try {
      const r = await chrome.storage.local.get("syncState");
      st = r.syncState;
    } catch (_e) {
      // ignore
    }
    if (!st) {
      try {
        const res = await fetch(chrome.runtime.getURL("seed.json"));
        st = await res.json();
      } catch (_e) {
        st = null;
      }
    }
    return st;
  }

  async function checkServer() {
    try {
      const res = await fetch(SERVER + "/health", { cache: "no-store" });
      if (!res.ok) throw new Error("HTTP " + res.status);
      const j = await res.json();
      if (j && j.ok) {
        serverBadge.textContent = "同步服务已连接";
        serverBadge.className = "badge ok";
        return true;
      }
    } catch (_e) {
      // fall through
    }
    serverBadge.textContent = "同步服务未连接（下载模式）";
    serverBadge.className = "badge off";
    return false;
  }

  async function render() {
    const [ctlWrap, st] = await Promise.all([
      chrome.storage.local.get("syncCtl"),
      loadStateCounts(),
      checkServer(),
    ]);
    const ctl = ctlWrap.syncCtl || {};
    let gTotal = 0;
    if (st && st.gemini) {
      if (Array.isArray(st.gemini.exportedIds)) {
        gTotal = st.gemini.exportedIds.length;
      } else if (st.gemini.accounts) {
        for (const val of Object.values(st.gemini.accounts)) {
          gTotal += ((val && val.exportedIds) || []).length;
        }
      }
    }
    const dd = (st && st.doubao) || { exportedIds: [] };

    geminiMeta.textContent = `已记录 ${gTotal} 条`;
    doubaoMeta.textContent = `已记录 ${dd.exportedIds.length} 条`;

    const gr = fmtRun("gemini", ctl.gemini);
    const dr = fmtRun("doubao", ctl.doubao);
    geminiMsg.textContent = gr.meta ? `${gr.meta} · ${gr.msg}` : gr.msg;
    geminiMsg.className = "msg" + (gr.err ? " err" : "");
    doubaoMsg.textContent = dr.meta ? `${dr.meta} · ${dr.msg}` : dr.msg;
    doubaoMsg.className = "msg" + (dr.err ? " err" : "");
  }

  async function runNow(source) {
    tip.textContent = "已发送同步命令，后台开始处理…";
    [syncAllBtn, syncGeminiBtn, syncDoubaoBtn].forEach((b) => {
      b.disabled = true;
    });
    try {
      const res = await chrome.runtime.sendMessage({ type: "RUN_NOW", source });
      const list = (res && res.started) || [];
      const busy = list.filter((x) => !x.started).map((x) => (x.source === "gemini" ? "Gemini" : "豆包"));
      if (busy.length) tip.textContent = `已在同步中：${busy.join("、")}（不会重复启动）`;
      else tip.textContent = "后台同步已开始，可关闭本窗口。";
    } catch (error) {
      tip.textContent = `发送失败：${(error && error.message) || error}`;
    }
    setTimeout(() => {
      [syncAllBtn, syncGeminiBtn, syncDoubaoBtn].forEach((b) => {
        b.disabled = false;
      });
      render();
    }, 1200);
  }

  syncAllBtn.addEventListener("click", () => runNow("all"));
  syncGeminiBtn.addEventListener("click", () => runNow("gemini"));
  syncDoubaoBtn.addEventListener("click", () => runNow("doubao"));
  $("openDashBtn").addEventListener("click", () => {
    chrome.tabs.create({ url: chrome.runtime.getURL("dashboard.html") });
    window.close();
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && (changes.syncCtl || changes.syncState)) render();
  });

  render();
})();
