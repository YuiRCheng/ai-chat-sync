/*
 * AI 对话同步 · 同步驱动页（在后台标签页运行；由 bg.js 打开）
 *
 *   sync.html?source=gemini|doubao&server=1&trigger=...&runId=...
 *
 * - Gemini：在后台打开 gemini.google.com 标签页（账号 0 与 /u/2），由 content-gemini.js
 *   走 Gemini 内部 batchexecute 接口列会话/读会话，只导出未导出的 id，Markdown + 图片。
 * - 豆包：在后台打开 doubao.com 标签页，由 content-doubao.js 滚动侧栏枚举 / 抓取 DOM 消息，
 *   打包成 Markdown ZIP（含图片），只导出未导出的 id。
 * - 若能连上本地同步服务 127.0.0.1:47821：通过 POST /save 直接写入 the local database folder（编号续号、
 *   会话 id 去重由服务端再兜一层）；连不上则回退 chrome.downloads 到「AI对话导出」。
 * - 结束后向 bg.js 发 SYNC_DONE（source + runId），bg 负责关闭本页。
 */
(() => {
  const SERVER_BASE = "http://127.0.0.1:47821";
  const STATE_KEY = "syncState";
  /* Gemini account slots to sync. /u/2 = the account at authuser index 2.
     Default: [2]. Set e.g. [0] or [0, 1] to sync other accounts. */
  const GEMINI_SYNC_SLOTS = [2];
  const GEMINI_PRIMARY_SLOT = GEMINI_SYNC_SLOTS[0];
  const GEMINI_CONTENT_VERSION = 3;
  const GEMINI_DOWNLOAD_FOLDER = "AI对话导出/Gemini";
  const DOUBAO_DOWNLOAD_FOLDER = "AI对话导出/豆包";

  const params = new URL(location.href).searchParams;
  const source = params.get("source") || "gemini";
  const triggerName = params.get("trigger") || "manual";
  const runId = params.get("runId") || (source === "gemini" ? "g-" : "d-") + Date.now();
  const useServer = params.get("server") === "1";

  const statusEl = document.getElementById("status");
  const logEl = document.getElementById("log");

  let serverReady = false;

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function setStatus(text) {
    if (statusEl) statusEl.textContent = text || "";
  }

  function log(line) {
    const time = new Date().toLocaleTimeString("zh-CN", { hour12: false });
    if (logEl) {
      logEl.textContent += `[${time}] ${line}\n`;
      logEl.scrollTop = logEl.scrollHeight;
    }
  }

  /* ================= 本地同步服务 ================= */

  async function serverGet(path) {
    try {
      const res = await fetch(SERVER_BASE + path, { cache: "no-store" });
      if (!res.ok) return null;
      return await res.json();
    } catch (_e) {
      return null;
    }
  }

  async function serverPost(path, body) {
    try {
      const res = await fetch(SERVER_BASE + path, {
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

  async function checkServer() {
    if (!useServer) {
      serverReady = false;
      return false;
    }
    const h = await serverGet("/health");
    serverReady = !!(h && h.ok);
    return serverReady;
  }

  /* ================= 同步状态（chrome.storage.local: syncState） ================= */

  function normalizeState(st) {
    const out = {
      gemini: { exportedIds: [], nextNumber: 1 },
      doubao: { exportedIds: [], nextNumber: 1 },
    };
    if (st && st.gemini) {
      if (Array.isArray(st.gemini.exportedIds)) {
        out.gemini.exportedIds = st.gemini.exportedIds.map(String);
      } else if (st.gemini.accounts && typeof st.gemini.accounts === "object") {
        /* 旧结构：按账号分桶 → 合并成一份（现在 Gemini 是同一个文件夹、全局排序） */
        const set = new Set();
        for (const rec of Object.values(st.gemini.accounts)) {
          if (rec && Array.isArray(rec.exportedIds)) rec.exportedIds.forEach((x) => set.add(String(x)));
        }
        out.gemini.exportedIds = Array.from(set);
      }
      out.gemini.nextNumber = Number(st.gemini.nextNumber) || 1;
    }
    const d = (st && st.doubao) || {};
    out.doubao.exportedIds = Array.isArray(d.exportedIds) ? d.exportedIds.map(String) : [];
    out.doubao.nextNumber = Number(d.nextNumber) || 1;
    return out;
  }

  async function loadSeed() {
    try {
      const res = await fetch(chrome.runtime.getURL("seed.json"));
      if (!res.ok) throw new Error("seed HTTP " + res.status);
      return normalizeState(await res.json());
    } catch (_e) {
      return normalizeState(null);
    }
  }

  async function loadSyncState() {
    try {
      const r = await chrome.storage.local.get(STATE_KEY);
      const st = r[STATE_KEY];
      if (st && typeof st === "object" && st.gemini && st.doubao) {
        return normalizeState(st);
      }
    } catch (_e) {
      // ignore
    }
    const seed = await loadSeed();
    await saveSyncState(seed);
    return seed;
  }

  async function saveSyncState(st) {
    try {
      await chrome.storage.local.set({ [STATE_KEY]: st });
    } catch (_e) {
      // ignore
    }
  }

  /* ================= 通用工具 ================= */

  function sanitizeFileName(name) {
    let cleaned = String(name || "").replace(/[\\/:*?"<>|\r\n\t]/g, " ").replace(/\s+/g, " ").trim();
    cleaned = cleaned.replace(/^\.+|\.+$/g, "").trim();
    if (cleaned.length > 80) cleaned = cleaned.slice(0, 80).trim();
    return cleaned || "未命名对话";
  }

  function blobToBase64(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const s = String(reader.result || "");
        const i = s.indexOf(",");
        resolve(i >= 0 ? s.slice(i + 1) : "");
      };
      reader.onerror = () => reject(new Error("读取文件失败"));
      reader.readAsDataURL(blob);
    });
  }

  function chromiumDownload(url, filename) {
    return new Promise((resolve) => {
      chrome.downloads.download(
        { url, filename, saveAs: false, conflictAction: "overwrite" },
        (downloadId) => {
          if (chrome.runtime.lastError || downloadId === undefined) {
            resolve(null);
          } else {
            resolve(downloadId);
          }
        },
      );
    });
  }

  async function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    try {
      const id = await chromiumDownload(url, filename);
      if (!id) throw new Error("浏览器拒绝了下载请求");
      await sleep(150);
      return id;
    } finally {
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    }
  }

  function extFromMime(mime) {
    const m = String(mime || "").toLowerCase();
    if (m.includes("png")) return "png";
    if (m.includes("jpeg") || m.includes("jpg")) return "jpg";
    if (m.includes("webp")) return "webp";
    if (m.includes("gif")) return "gif";
    if (m.includes("svg")) return "svg";
    return "";
  }

  function extFromName(name) {
    const m = /\.([A-Za-z0-9]{2,5})$/.exec(String(name || ""));
    return m ? m[1].toLowerCase() : "";
  }

  function waitForTabComplete(tabId, timeoutMs) {
    return new Promise((resolve) => {
      let settled = false;
      let poll = null;
      const timer = setTimeout(() => finish(false), timeoutMs);
      function listener(updatedTabId, changeInfo) {
        if (updatedTabId === tabId && changeInfo.status === "complete") finish(true);
      }
      function finish(ok) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (poll) clearInterval(poll);
        try {
          chrome.tabs.onUpdated.removeListener(listener);
        } catch (_e) {
          // ignore
        }
        resolve(ok);
      }
      chrome.tabs.onUpdated.addListener(listener);
      poll = setInterval(() => {
        chrome.tabs.get(tabId, (tab) => {
          if (chrome.runtime.lastError || !tab) return;
          if (tab.status === "complete") finish(true);
        });
      }, 500);
    });
  }

  /* ================= Gemini ================= */

  const CONTENT_VERSION = GEMINI_CONTENT_VERSION;

  async function geminiPing(tabId) {
    try {
      const r = await chrome.tabs.sendMessage(tabId, { type: "GEMINI_BATCH_PING" });
      return !!(r && r.ok && r.version === CONTENT_VERSION);
    } catch (_e) {
      return false;
    }
  }

  async function ensureGeminiContent(tabId) {
    for (let i = 0; i < 3; i += 1) {
      if (await geminiPing(tabId)) return true;
      await sleep(800);
    }
    log("批量脚本尚未就绪，刷新 Gemini 标签页后重试…");
    try {
      await chrome.tabs.reload(tabId);
    } catch (_e) {
      return false;
    }
    await waitForTabComplete(tabId, 45000);
    await sleep(2500);
    for (let i = 0; i < 8; i += 1) {
      if (await geminiPing(tabId)) return true;
      await sleep(1000);
    }
    return false;
  }

  async function geminiSend(tabId, payload) {
    const r = await chrome.tabs.sendMessage(tabId, payload);
    if (!r || !r.ok) throw new Error((r && r.error) || "Gemini 页面返回异常");
    return r.data;
  }

  async function geminiFetchConversation(tabId, item) {
    let lastError = null;
    const delays = [0, 3000, 15000, 30000, 60000];
    for (let attempt = 0; attempt < delays.length; attempt += 1) {
      if (delays[attempt]) {
        log(`   等待 ${Math.round(delays[attempt] / 1000)}s 后重试（${lastError && lastError.message}）…`);
        await sleep(delays[attempt]);
      }
      try {
        return await geminiSend(tabId, { type: "GEMINI_BATCH_FETCH", id: item.id, title: item.title });
      } catch (error) {
        lastError = error;
        const msg = String((error && error.message) || error);
        const transient = /429|限流|Failed to fetch|Receiving end|message port|Could not establish|back\/forward cache/i.test(msg);
        if (!transient) break;
        await ensureGeminiContent(tabId);
      }
    }
    throw lastError || new Error("读取失败");
  }

  async function openGeminiTab(acct) {
    const url = acct === 0 ? "https://gemini.google.com/app" : `https://gemini.google.com/u/${acct}/app`;
    log(`后台打开 Gemini 标签页：${url}`);
    const created = await chrome.tabs.create({ url, active: false });
    await waitForTabComplete(created.id, 60000);
    await sleep(2500);
    return await chrome.tabs.get(created.id);
  }

  /* ---- Gemini 图片：带账号 authuser 参数 ---- */
  function withAuthUser(raw, acct) {
    try {
      const u = new URL(raw);
      if (acct > 0 && !u.searchParams.has("authuser")) {
        u.searchParams.set("authuser", String(acct));
      }
      return u.href;
    } catch (_e) {
      return raw;
    }
  }

  let imagePort = null;
  let imageSeq = 0;
  const imagePending = new Map();

  function getImagePort() {
    if (imagePort) return imagePort;
    imagePort = chrome.runtime.connect({ name: "gemini-batch-image" });
    imagePort.onMessage.addListener((msg) => {
      const pending = imagePending.get(msg && msg.id);
      if (!pending) return;
      imagePending.delete(msg.id);
      clearTimeout(pending.timer);
      pending.resolve(msg);
    });
    imagePort.onDisconnect.addListener(() => {
      imagePort = null;
      for (const [, pending] of imagePending) {
        clearTimeout(pending.timer);
        pending.resolve({ ok: false, error: "background disconnected" });
      }
      imagePending.clear();
    });
    return imagePort;
  }

  function bgFetchImage(url, timeoutMs = 90000) {
    return new Promise((resolve) => {
      let port;
      try {
        port = getImagePort();
      } catch (error) {
        resolve({ ok: false, error: String((error && error.message) || error) });
        return;
      }
      const id = ++imageSeq;
      const timer = setTimeout(() => {
        imagePending.delete(id);
        resolve({ ok: false, error: "timeout" });
      }, timeoutMs);
      imagePending.set(id, { resolve, timer });
      try {
        port.postMessage({ type: "fetch", id, url });
      } catch (error) {
        imagePending.delete(id);
        clearTimeout(timer);
        imagePort = null;
        resolve({ ok: false, error: String((error && error.message) || error) });
      }
    });
  }

  function base64ToBlob(b64, mime) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: mime || "image/png" });
  }

  /* 对一张 Gemini 图片尝试所有候选链接，返回 {rel|null, base64?, mime?, reason} */
  async function geminiFetchImage(images, i, prefix, acct) {
    const img = images[i];
    const candidates = [img.url, ...(img.alternates || [])].filter(Boolean).map((u) => withAuthUser(u, acct));
    let lastReason = "无可用链接";
    for (const candidate of candidates) {
      try {
        const res = await fetch(candidate, { credentials: "include" });
        if (!res.ok) {
          lastReason = "HTTP " + res.status;
        } else {
          const blob = await res.blob();
          const type = blob.type || res.headers.get("content-type") || "";
          if (!/^image\//i.test(type) && !/image/i.test(type)) {
            lastReason = "非图片类型 " + type;
          } else {
            const ext = extFromMime(type) || extFromName(img.fileName) || "png";
            const rel = `images/${prefix}/img-${String(i + 1).padStart(3, "0")}.${ext}`;
            return { rel, base64: await blobToBase64(blob), mime: type, reason: "" };
          }
        }
      } catch (error) {
        lastReason = String((error && error.message) || error);
      }
      const viaBg = await bgFetchImage(candidate);
      if (viaBg && viaBg.ok && viaBg.base64) {
        const type = viaBg.contentType || "";
        if (!/text\/html/i.test(type)) {
          const ext = extFromMime(type) || extFromName(img.fileName) || "png";
          const rel = `images/${prefix}/img-${String(i + 1).padStart(3, "0")}.${ext}`;
          return { rel, base64: viaBg.base64, mime: type || "image/png", reason: "" };
        }
        lastReason = "返回 HTML 而不是图片";
      } else if (viaBg && !viaBg.ok) {
        lastReason = viaBg.error || "HTTP " + viaBg.status;
      }
    }
    return { rel: null, base64: "", mime: "", reason: lastReason };
  }

  /* 服务端模式：把会话（markdown + 图片 base64）POST 给本地同步服务，直接落盘到数据库 */
  async function saveGeminiConversationViaServer(data, item, slot) {
    const convId = String(item.id);
    const title = sanitizeFileName(data.title || item.title || `会话-${convId}`);
    let markdown = data.markdown || "";
    const files = [];
    if (Array.isArray(data.images) && data.images.length) {
      const map = new Map();
      for (let i = 0; i < data.images.length; i += 1) {
        const img = data.images[i];
        const candidates = [img.url, ...(img.alternates || [])].filter(Boolean).map((u) => withAuthUser(u, slot));
        let savedPath = "";
        let lastReason = "无可用链接";
        for (const candidate of candidates) {
          let got = null;
          try {
            const res = await fetch(candidate, { credentials: "include" });
            if (!res.ok) {
              lastReason = "HTTP " + res.status;
            } else {
              const blob = await res.blob();
              const type = blob.type || res.headers.get("content-type") || "";
              if (!/^image\//i.test(type) && !/image/i.test(type)) {
                lastReason = "非图片类型 " + type;
              } else {
                const ext = extFromMime(type) || extFromName(img.fileName) || "png";
                got = { base64: await blobToBase64(blob), mime: type, ext };
              }
            }
          } catch (error) {
            lastReason = String((error && error.message) || error);
          }
          if (!got) {
            const viaBg = await bgFetchImage(candidate);
            if (viaBg && viaBg.ok && viaBg.base64) {
              const type = viaBg.contentType || "";
              if (!/text\/html/i.test(type)) {
                const ext = extFromMime(type) || extFromName(img.fileName) || "png";
                got = { base64: viaBg.base64, mime: type || "image/png", ext };
              } else {
                lastReason = "返回 HTML 而不是图片";
              }
            } else if (viaBg && !viaBg.ok) {
              lastReason = viaBg.error || "HTTP " + viaBg.status;
            }
          }
          if (got) {
            const rel = `images/${convId}/${String(i + 1).padStart(3, "0")}.${got.ext}`;
            files.push({ rel, base64: got.base64, mime: got.mime });
            map.set(img.placeholder, rel);
            savedPath = rel;
            log(`   图片：${rel}`);
            break;
          }
        }
        if (!savedPath) {
          savedPath = img.url || "";
          map.set(img.placeholder, savedPath);
          log(`   [警告] 图片下载失败（${lastReason}），保留原链接`);
        }
      }
      for (const [placeholder, path] of map) {
        markdown = markdown.split(placeholder).join(path);
      }
    }
    const res = await serverPost("/save", {
      source: "gemini",
      id: convId,
      title,
      markdown,
      images: files,
    });
    if (!res || !res.ok) {
      throw new Error((res && res.error) || "本地同步服务写入失败");
    }
    return {
      fileName: res.file || title + ".md",
      number: Number(res.number) || 0,
      skipped: !!res.skipped,
    };
  }

  /* 回退模式：连不上同步服务时，走 chrome.downloads 保存到「AI对话导出/Gemini」 */
  async function saveGeminiConversationViaDownload(data, number, item, slot) {
    const prefix = String(number).padStart(3, "0");
    const convId = String(item.id);
    const title = sanitizeFileName(data.title || item.title || `会话-${convId}`);
    let markdown = data.markdown || "";
    if (Array.isArray(data.images) && data.images.length) {
      const map = new Map();
      for (let i = 0; i < data.images.length; i += 1) {
        const img = data.images[i];
        const candidates = [img.url, ...(img.alternates || [])].filter(Boolean).map((u) => withAuthUser(u, slot));
        let savedPath = "";
        for (const candidate of candidates) {
          let got = null;
          try {
            const res = await fetch(candidate, { credentials: "include" });
            if (res.ok) {
              const blob = await res.blob();
              const type = blob.type || res.headers.get("content-type") || "";
              if (/image/i.test(type)) {
                const ext = extFromMime(type) || extFromName(img.fileName) || "png";
                got = { base64: await blobToBase64(blob), mime: type, ext };
              }
            }
          } catch (_e) {
            // ignore
          }
          if (!got) {
            const viaBg = await bgFetchImage(candidate);
            if (viaBg && viaBg.ok && viaBg.base64 && !/text\/html/i.test(viaBg.contentType || "")) {
              const type = viaBg.contentType || "";
              const ext = extFromMime(type) || extFromName(img.fileName) || "png";
              got = { base64: viaBg.base64, mime: type || "image/png", ext };
            }
          }
          if (got) {
            const rel = `images/${convId}/${String(i + 1).padStart(3, "0")}.${got.ext}`;
            const blob = base64ToBlob(got.base64, got.mime || "image/png");
            await downloadBlob(blob, `${GEMINI_DOWNLOAD_FOLDER}/${rel}`);
            map.set(img.placeholder, rel);
            savedPath = rel;
            break;
          }
        }
        if (!savedPath) map.set(img.placeholder, img.url || "");
      }
      for (const [placeholder, path] of map) {
        markdown = markdown.split(placeholder).join(path);
      }
    }
    const fileName = `${prefix} ${title}.md`;
    const blob = new Blob([markdown], { type: "text/markdown;charset=utf-8" });
    await downloadBlob(blob, `${GEMINI_DOWNLOAD_FOLDER}/${fileName}`);
    return { fileName, number, skipped: false };
  }

  /*
   * 探测并同步第 slot 个 Gemini 槽位（/u/N）：
   *   - 返回 null：该槽位不存在（后面的槽位也不会存在）
   *   - 返回 { skip: true }：和前面槽位是同一个 Google 账号
   *   - 返回结果对象：同步完成
   * 账号身份用页面 WIZ_global_data 里的 Google 用户 id（gaiaId，S06Grb）和邮箱（oPEP7c）识别。
   * 导出目录是统一的 Gemini/ 文件夹：所有账号混在一个序列里，按 updatedAt 从新到旧排，001 最新。
   */
  async function syncGeminiSlot(slot, syncState, seenKeys) {
    const isPrimary = slot === GEMINI_PRIMARY_SLOT;
    const tab = await openGeminiTab(slot);
    try {
      let tabUrl = null;
      try {
        tabUrl = new URL(tab.url || "");
      } catch (_e) {
        // ignore
      }
      if (!tabUrl || tabUrl.hostname !== "gemini.google.com") {
        if (isPrimary) throw new Error(`账号 /u/${slot} 未登录或跳转到了 ${tab.url || "未知页面"}`);
        return null; // 跳去了 Google 登录/账号选择页：该槽位不存在
      }
      let pathAcct = 0;
      const pm = /^\/u\/(\d+)(?:\/|$)/.exec(tabUrl.pathname);
      if (pm) pathAcct = Number(pm[1]);
      if (slot > 0 && pathAcct !== slot) {
        if (isPrimary) throw new Error(`账号 /u/${slot} 不可用（跳转到 ${tabUrl.href}）`);
        return null; // /u/slot 被重定向到别的账号：槽位不存在
      }

      if (!(await ensureGeminiContent(tab.id))) {
        if (isPrimary) throw new Error(`无法连接 Gemini 账号 /u/${slot} 页面的内容脚本（可能未登录）`);
        return null;
      }

      let ident = null;
      try {
        ident = await geminiSend(tab.id, { type: "GEMINI_ACCOUNT_ID" });
      } catch (error) {
        if (isPrimary) throw error;
        return null;
      }
      if (!ident || (!ident.email && !ident.gaiaId)) {
        if (isPrimary) throw new Error("未能识别当前 Gemini 登录账号（可能未登录）");
        return null;
      }

      const accountKey = String(ident.gaiaId || ident.email);
      if (seenKeys.has(accountKey)) {
        log(`Gemini 槽位 /u/${slot} 与前面槽位是同一账号（${ident.email || accountKey}），跳过`);
        return { skip: true };
      }
      seenKeys.add(accountKey);

      const label = ident.email || ident.gaiaId || `账号${slot}`;
      log(`Gemini 槽位 /u/${slot} → ${label}${ident.gaiaId ? `（用户 id ${ident.gaiaId}）` : ""}`);

      setStatus(`Gemini ${label}：读取会话列表…`);
      let list = null;
      for (let attempt = 0; attempt < 4 && !list; attempt += 1) {
        try {
          list = await geminiSend(tab.id, { type: "GEMINI_BATCH_LIST" });
        } catch (error) {
          log(`列表读取失败（第 ${attempt + 1} 次）：${error.message || error}`);
          if (attempt === 3) throw error;
          await sleep(3000 * (attempt + 1));
          await ensureGeminiContent(tab.id);
        }
      }
      if (!Array.isArray(list)) list = [];
      log(`Gemini ${label}：会话列表 ${list.length} 个`);
      if (!list.length) {
        return { key: accountKey, slot, label, email: ident.email, gaiaId: ident.gaiaId, added: 0, failed: 0, skipped: [], total: 0, message: "账号下没有会话" };
      }

      /* 按 updatedAt 从新到旧排序，服务端据此重排全目录编号（001 = 最新） */
      const orderedIds = list
        .slice()
        .sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0))
        .map((item) => String(item.id));
      if (serverReady) {
        const rres = await serverPost("/reorder", { source: "gemini", ids: orderedIds });
        if (!rres || !rres.ok) throw new Error((rres && rres.error) || "同步服务重排失败");
      }

      const completed = new Set((syncState.gemini.exportedIds || []).map(String));
      let nextNumber = Number(syncState.gemini.nextNumber) || 1;
      if (serverReady) {
        const sres = await serverGet("/state?source=gemini");
        if (sres && sres.ok) nextNumber = Math.max(nextNumber, Number(sres.nextNumber) || 1);
      }

      const pending = list.filter((item) => !completed.has(String(item.id)));
      log(`Gemini ${label}：已导出 ${list.length - pending.length} 个，待导出 ${pending.length} 个`);
      if (!pending.length) {
        return { key: accountKey, slot, label, email: ident.email, gaiaId: ident.gaiaId, added: 0, failed: 0, skipped: [], total: list.length, message: "没有新会话" };
      }

      let added = 0;
      let consecutiveFailures = 0;
      const skipped = [];
      for (let i = 0; i < pending.length; i += 1) {
        const item = pending[i];
        setStatus(`Gemini ${label} (${i + 1}/${pending.length})：${item.title || item.id}`);
        try {
          const data = await geminiFetchConversation(tab.id, item);
          if (!data.title && item.title) data.title = item.title;
          const saved = serverReady
            ? await saveGeminiConversationViaServer(data, item, slot)
            : await saveGeminiConversationViaDownload(data, nextNumber, item, slot);
          if (!serverReady) nextNumber = saved.number + 1;
          added += 1;
          consecutiveFailures = 0;
          completed.add(String(item.id));
          syncState.gemini.exportedIds = Array.from(completed);
          if (!serverReady) syncState.gemini.nextNumber = nextNumber;
          await saveSyncState(syncState);
          log(`✓ (${i + 1}/${pending.length}) ${saved.fileName}${saved.skipped ? "（服务端已有记录，跳过）" : ""}`);
        } catch (error) {
          const msg = String((error && error.message) || error);
          log(`✗ (${i + 1}/${pending.length}) 失败：${item.title || item.id} —— ${msg}`);
          skipped.push(item.title || item.id);
          consecutiveFailures += 1;
          if (consecutiveFailures >= 10) {
            throw new Error(`连续 ${consecutiveFailures} 个会话读取失败，已中止（已导出进度已保存）`);
          }
        }
        await sleep(700);
      }
      return {
        key: accountKey, slot, label, email: ident.email, gaiaId: ident.gaiaId,
        added, failed: skipped.length, skipped, total: list.length,
        message: skipped.length ? `成功 ${added} 个，失败 ${skipped.length} 个` : `新增 ${added} 个`,
      };
    } finally {
      try {
        await chrome.tabs.remove(tab.id);
      } catch (_e) {
        // ignore
      }
    }
  }

  async function runGemini() {
    const syncState = await loadSyncState();
    const results = [];
    const seenKeys = new Set();
    for (const slot of GEMINI_SYNC_SLOTS) {
      log(`=== Gemini 同步账号 /u/${slot}（${triggerName}）===`);
      let outcome;
      try {
        outcome = await syncGeminiSlot(slot, syncState, seenKeys);
      } catch (error) {
        const msg = String((error && error.message) || error);
        log(`✗ [账号 /u/${slot}] ${msg}`);
        results.push({ slot, label: `账号/u/${slot}`, added: 0, failed: 0, skipped: [], error: msg });
        break;
      }
      if (!outcome) {
        results.push({ slot, label: `账号/u/${slot}`, added: 0, failed: 0, skipped: [], error: `未能发现 /u/${slot} 账号（可能未登录）` });
        break;
      }
      if (outcome.skip) {
        await sleep(400);
        continue;
      }
      results.push(outcome);
      await sleep(800);
    }

    const added = results.reduce((sum, r) => sum + (Number(r.added) || 0), 0);
    const failed = results.reduce((sum, r) => sum + (Number(r.failed) || 0), 0);
    const errors = results.filter((r) => r.error);
    const detail =
      results
        .map((r) => (r.error ? `${r.label} 失败：${r.error}` : `${r.label} 新增${r.added || 0}个`))
        .join("；") || "未发现已登录的 Gemini 账号";
    const allFailed = results.length > 0 && errors.length === results.length;
    setStatus(`Gemini 同步结束：${detail}`);
    await serverPost("/event", {
      source: "gemini",
      type: allFailed || !results.length ? "error" : "done",
      runId,
      trigger: triggerName,
      added,
      failed,
      message: detail,
      results: results.map((r) => ({
        slot: r.slot,
        label: r.label || "",
        email: r.email || "",
        gaiaId: r.gaiaId || "",
        folder: r.folder || "",
        added: r.added || 0,
        failed: r.failed || 0,
        error: r.error || "",
      })),
    });
    try {
      chrome.runtime.sendMessage({
        type: "SYNC_DONE",
        source: "gemini",
        runId,
        ok: !allFailed && results.length > 0,
        added,
        failed,
        message: detail,
      });
    } catch (_e) {
      // ignore
    }
  }

  /* ================= 豆包 ================= */

  async function createDoubaoTab() {
    log("后台打开豆包标签页：https://www.doubao.com/chat/");
    const created = await chrome.tabs.create({ url: "https://www.doubao.com/chat/", active: false });
    await waitForTabComplete(created.id, 45000);
    await sleep(2500);
    return await chrome.tabs.get(created.id);
  }

  async function ensureDoubaoWorkTab(preferred) {
    if (preferred && preferred.id) {
      try {
        const live = await chrome.tabs.get(preferred.id);
        if (live && /doubao\.com/.test(live.url || "")) return live;
      } catch (_e) {
        // gone
      }
    }
    return await createDoubaoTab();
  }

  async function doubaoEnumerate(tabId, limit = 0) {
    let response = null;
    let lastErr = null;
    for (let attempt = 0; attempt < 12 && !response; attempt += 1) {
      try {
        response = await chrome.tabs.sendMessage(tabId, { type: "DOUBAO_ENUMERATE", limit: Number(limit) || 0 });
      } catch (error) {
        lastErr = error;
        await sleep(1200);
      }
    }
    if (!response) {
      throw new Error("无法连接豆包页面的内容脚本" + (lastErr ? `（${lastErr.message || lastErr}）` : ""));
    }
    if (!response.ok) throw new Error(response.error || "扫描豆包会话列表失败");
    return response.data || [];
  }

  async function doubaoRecentTop(tabId, limit = 15) {
    let response = null;
    let lastErr = null;
    for (let attempt = 0; attempt < 12 && !response; attempt += 1) {
      try {
        response = await chrome.tabs.sendMessage(tabId, { type: "DOUBAO_RECENT_TOP", limit: Number(limit) || 15 });
      } catch (error) {
        lastErr = error;
        await sleep(1200);
      }
    }
    if (!response) {
      throw new Error("无法连接豆包页面的内容脚本" + (lastErr ? `（${lastErr.message || lastErr}）` : ""));
    }
    if (!response.ok) throw new Error(response.error || "读取豆包最近会话失败");
    return response.data || [];
  }

  async function doubaoCollect(workTab) {
    let collected = null;
    for (let attempt = 0; attempt < 10 && !collected; attempt += 1) {
      try {
        const result = await chrome.tabs.sendMessage(workTab.id, { type: "DOUBAO_COLLECT", scrollAll: true });
        if (result && result.ok) collected = result.data;
      } catch (_e) {
        // content script not ready yet
      }
      if (!collected) await sleep(1200);
    }
    if (collected) return collected;
    log("读取失败，刷新豆包标签页后重试…");
    try {
      await chrome.tabs.reload(workTab.id, { bypassCache: true });
      await waitForTabComplete(workTab.id, 45000);
      await sleep(2500);
    } catch (_e) {
      return null;
    }
    for (let attempt = 0; attempt < 8 && !collected; attempt += 1) {
      try {
        const result = await chrome.tabs.sendMessage(workTab.id, { type: "DOUBAO_COLLECT", scrollAll: true });
        if (result && result.ok) collected = result.data;
      } catch (_e) {
        // retry
      }
      if (!collected) await sleep(1500);
    }
    return collected;
  }

  function doubaoExtFromBlob(blob, url) {
    const mime = (blob.type || "").toLowerCase();
    if (mime.includes("jpeg") || mime.includes("jpg")) return "jpg";
    if (mime.includes("gif")) return "gif";
    if (mime.includes("webp")) return "webp";
    if (mime.includes("png")) return "png";
    return extFromName(url) || "png";
  }

  async function prepareDoubaoImages(images) {
    const prepared = [];
    const byUrl = new Map();
    for (let index = 0; index < images.length; index += 1) {
      const image = images[index];
      if (byUrl.has(image.src)) {
        prepared.push(byUrl.get(image.src));
        continue;
      }
      setStatus(`豆包：下载图片 ${index + 1}/${images.length}…`);
      let blob = null;
      try {
        const response = await fetch(image.src, { credentials: "omit", cache: "force-cache" });
        if (response.ok) blob = await response.blob();
      } catch (_e) {
        blob = null;
      }
      const ext = blob ? doubaoExtFromBlob(blob, image.src) : extFromName(image.src) || "png";
      const entry = { ...image, blob, ext, fileName: `${String(index + 1).padStart(3, "0")}.${ext}` };
      byUrl.set(image.src, entry);
      prepared.push(entry);
    }
    return prepared;
  }

  function buildDoubaoImageMap(images) {
    const map = {};
    for (const image of images) {
      if (image.blob) map[image.src] = `image/${image.fileName}`;
    }
    return map;
  }

  function replaceInlineImages(text, imageMap) {
    return text.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (match, alt, src) => `![${alt}](${imageMap[src] || src})`);
  }

  function blockToMarkdown(block, imageMap) {
    switch (block.type) {
      case "heading":
        return `${"#".repeat(block.level)} ${block.text}`;
      case "paragraph":
        return replaceInlineImages(block.text, imageMap);
      case "quote":
        return block.text
          .split("\n")
          .map((line) => `> ${line}`)
          .join("\n");
      case "list":
        return block.items
          .map((item, index) =>
            block.ordered ? `${index + 1}. ${replaceInlineImages(item, imageMap)}` : `- ${replaceInlineImages(item, imageMap)}`,
          )
          .join("\n");
      case "code":
        return `\`\`\`${block.language || ""}\n${block.code}\n\`\`\``;
      case "table": {
        const separator = block.headers.map(() => "---").join(" | ");
        return [block.headers.join(" | "), separator, ...block.rows.map((row) => row.join(" | "))].join("\n");
      }
      case "image":
        return `![${block.alt || "image"}](${imageMap[block.src] || block.src})`;
      case "raw":
        return block.text;
      default:
        return "";
    }
  }

  function buildDoubaoMarkdown(data, imageMap) {
    const lines = [
      `# ${data.title}`,
      "",
      `- 导出时间：${data.exportedAt}`,
      `- 会话链接：${data.url}`,
      `- 消息数量：${data.messages.length}`,
      "",
    ];
    for (const message of data.messages) {
      lines.push("", `## ${message.role === "user" ? "用户" : "豆包"}`, "");
      for (const block of message.blocks) {
        const rendered = blockToMarkdown(block, imageMap);
        if (rendered) lines.push(rendered, "");
      }
    }
    return lines.join("\n").replace(/\n{3,}/g, "\n\n").trim() + "\n";
  }

  async function exportDoubaoConversation(data, number, item, category = "main") {
    const convId = String((item && item.id) || data.conversationId || "");
    const images = await prepareDoubaoImages(data.images || []);
    const imageMap = {};
    for (const image of images) {
      if (image.blob) imageMap[image.src] = `images/${convId}/${image.fileName}`;
    }
    const markdown = buildDoubaoMarkdown(data, imageMap);
    const base = sanitizeFileName(data.title || `会话-${convId}`) || "豆包会话";

    if (serverReady) {
      try {
        const files = [];
        const seenRel = new Set();
        for (const image of images) {
          if (!image.blob) continue;
          const rel = `images/${convId}/${image.fileName}`;
          if (seenRel.has(rel)) continue;
          seenRel.add(rel);
          files.push({ rel, base64: await blobToBase64(image.blob), mime: image.blob.type || "image/png" });
        }
        const payload = { source: "doubao", id: convId, title: base, markdown, images: files };
        if (category && category !== "main") payload.category = category;
        const res = await serverPost("/save", payload);
        if (res && res.ok) {
          return { file: res.file || `${base}.md`, number: Number(res.number) || 0, skipped: !!res.skipped };
        }
        log(`   同步服务写入失败（${(res && res.error) || "无响应"}），回退为浏览器下载`);
      } catch (error) {
        log(`   同步服务写入异常（${error.message || error}），回退为浏览器下载`);
      }
    }

    /* 回退：直接下载 md + 图片（不再打包 zip） */
    const catFolder =
      category === "pinned"
        ? `${DOUBAO_DOWNLOAD_FOLDER}/_归档/置顶`
        : category === "project"
          ? `${DOUBAO_DOWNLOAD_FOLDER}/_归档/项目`
          : DOUBAO_DOWNLOAD_FOLDER;
    for (const image of images) {
      if (!image.blob) continue;
      try {
        await downloadBlob(image.blob, `${catFolder}/images/${convId}/${image.fileName}`);
      } catch (_e) {
        // ignore
      }
    }
    const prefix = String(number).padStart(3, "0");
    const fileName = `${prefix} ${base}.md`;
    const blob = new Blob([markdown], { type: "text/markdown;charset=utf-8" });
    await downloadBlob(blob, `${catFolder}/${fileName}`);
    return { file: fileName, number, skipped: false };
  }

  async function doubaoBatch() {
    const syncState = await loadSyncState();
    const completed = new Set((syncState.doubao.exportedIds || []).map(String));
    let nextNumber = Number(syncState.doubao.nextNumber) || 1;
    if (serverReady) {
      const sres = await serverGet("/state?source=doubao");
      if (sres && sres.ok) nextNumber = Math.max(nextNumber, Number(sres.nextNumber) || 1);
    }

    let workTab = await createDoubaoTab();
    try {
      const TOP_VISIBLE_LIMIT = 40;
      const CATEGORY_NAMES = { main: "主目录", pinned: "置顶归档", project: "项目归档" };
      let pending = [];
      let usedDbCompare = false;
      let dbCompared = false;

      if (serverReady) {
        /* 优先：扫描本地数据库各分类目录 + 侧栏顶部可见会话（带置顶/项目分类）做比对 */
        const knownRes = await serverGet("/known?source=doubao");
        if (knownRes && knownRes.ok && Array.isArray(knownRes.ids)) {
          const known = { main: new Set(knownRes.ids.map(String)), pinned: new Set(), project: new Set() };
          for (const cat of ["pinned", "project"]) {
            try {
              const kr = await serverGet(`/known?source=doubao&category=${cat}`);
              if (kr && kr.ok && Array.isArray(kr.ids)) known[cat] = new Set(kr.ids.map(String));
            } catch (_e) {
              // ignore
            }
          }
          log(`豆包：本地数据库已收录 主目录 ${known.main.size} / 置顶 ${known.pinned.size} / 项目 ${known.project.size} 个会话，按数据库比对…`);
          let addedKnown = 0;
          for (const cat of ["main", "pinned", "project"]) {
            for (const id of known[cat]) {
              if (!completed.has(id)) {
                completed.add(id);
                addedKnown += 1;
              }
            }
          }
          if (addedKnown) {
            syncState.doubao.exportedIds = Array.from(completed);
            await saveSyncState(syncState);
          }
          let recent = null;
          try {
            recent = await doubaoRecentTop(workTab.id, TOP_VISIBLE_LIMIT);
          } catch (error) {
            throw new Error(`读取豆包侧栏顶部会话失败：${error.message || error}`);
          }
          if (Array.isArray(recent) && recent.length) {
            try {
              await serverPost("/debug", {
                source: "doubao",
                url: (workTab && workTab.url) || "",
                recent: recent.map((it) => ({ id: String(it.id), title: it.title || "", category: it.category || "main", dbg: it.dbg || null })),
              });
            } catch (_e) {
              // 诊断上传失败不影响同步
            }
            for (const it of recent) {
              if (!["main", "pinned", "project"].includes(it.category)) it.category = "main";
            }
            /* 已有会话分类变了（新置顶/取消置顶/移入项目），先搬到对应归档目录 */
            for (const it of recent) {
              const id = String(it.id);
              const curCat = ["main", "pinned", "project"].find((c) => known[c].has(id));
              const want = it.category;
              if (curCat && curCat !== want) {
                if (curCat !== "main" && want === "main") {
                  log(`豆包：会话「${it.title}」已归档在${CATEGORY_NAMES[curCat]}，暂不自动移回主目录`);
                  it.category = curCat;
                  continue;
                }
                const mv = await serverPost("/move-conversation", { source: "doubao", id, category: want });
                if (mv && mv.ok) {
                  known[curCat].delete(id);
                  known[want].add(id);
                  log(`豆包：会话「${it.title}」从${CATEGORY_NAMES[curCat]}移到${CATEGORY_NAMES[want]}`);
                } else {
                  log(`豆包：会话「${it.title}」移动归类失败（${(mv && mv.error) || "无响应"}），本次按原分类处理`);
                  it.category = curCat;
                }
              }
            }
            const byCat = { main: [], pinned: [], project: [] };
            for (const it of recent) byCat[it.category].push(it);
            for (const cat of ["main", "pinned", "project"]) {
              if (!byCat[cat].length) continue;
              const payload = { source: "doubao", ids: byCat[cat].map((x) => String(x.id)) };
              if (cat !== "main") payload.category = cat;
              const rres = await serverPost("/reorder", payload);
              if (!rres || !rres.ok) throw new Error((rres && rres.error) || "同步服务重排失败");
            }
            pending = [];
            for (const it of recent) {
              const id = String(it.id);
              if (known.main.has(id) || known.pinned.has(id) || known.project.has(id)) continue;
              pending.push(it);
            }
            log(`豆包：侧栏顶部可见 ${recent.length} 个（主 ${byCat.main.length} / 置顶 ${byCat.pinned.length} / 项目 ${byCat.project.length}），未收录 ${pending.length} 个`);
            usedDbCompare = true;
            dbCompared = true;
          } else if (recent && !recent.length) {
            throw new Error("豆包：侧栏顶部未读到会话");
          }
        } else {
          throw new Error("豆包：读取本地数据库失败（同步服务不可用？）");
        }
      }

      if (!usedDbCompare) {
        throw new Error("豆包：本地数据库比对失败（需要同步服务与已配置的数据库文件夹）");
      }

      let added = 0;
      let consecutiveFailures = 0;
      const skipped = [];
      for (let index = 0; index < pending.length; index += 1) {
        const item = pending[index];
        const category = item.category || "main";
        setStatus(`豆包 ${CATEGORY_NAMES[category]} (${index + 1}/${pending.length})：${item.title}`);
        try {
          workTab = await ensureDoubaoWorkTab(workTab);
          await chrome.tabs.update(workTab.id, { url: `https://www.doubao.com/chat/${item.id}` });
          await waitForTabComplete(workTab.id, 45000);
          await sleep(1500);
        } catch (_e) {
          skipped.push(item.title);
          consecutiveFailures += 1;
          if (consecutiveFailures >= 10) {
            throw new Error(`连续 ${consecutiveFailures} 个会话无法打开，已中止（可稍后继续）`);
          }
          continue;
        }

        const collected = await doubaoCollect(workTab);
        if (!collected) {
          skipped.push(item.title);
          consecutiveFailures += 1;
          if (consecutiveFailures >= 10) {
            throw new Error(`连续 ${consecutiveFailures} 个会话读取失败，已中止（可稍后继续）`);
          }
          continue;
        }
        consecutiveFailures = 0;

        setStatus(`豆包 ${CATEGORY_NAMES[category]} (${index + 1}/${pending.length}) 导出：${collected.title}（${collected.messages.length} 条消息）`);
        try {
          const saved = await exportDoubaoConversation(collected, nextNumber, item, category);
          if (!serverReady) nextNumber = saved.number + 1;
          added += 1;
          completed.add(String(item.id));
          completed.add(String(collected.conversationId || item.id));
          syncState.doubao.exportedIds = Array.from(completed);
          if (!serverReady) syncState.doubao.nextNumber = nextNumber;
          await saveSyncState(syncState);
          log(`✓ (${index + 1}/${pending.length}) ${saved.file}${saved.skipped ? "（服务端已有记录，跳过）" : ""}`);
        } catch (error) {
          const msg = String((error && error.message) || error);
          log(`✗ 导出失败：${item.title} —— ${msg}`);
          skipped.push(item.title);
        }
        await sleep(600);
      }
      return { added, failed: skipped.length, skipped, pending: pending.length, dbCompared };
    } finally {
      try {
        await chrome.tabs.remove(workTab.id);
      } catch (_e) {
        // ignore
      }
    }
  }

  async function runDoubao() {
    try {
      const res = await doubaoBatch();
      const detail = (res.added ? `新增 ${res.added} 个` : "没有新会话") + (res.failed ? `，失败 ${res.failed} 个` : "");
      setStatus(`豆包同步结束：${detail}`);
      await serverPost("/event", {
        source: "doubao",
        type: "done",
        runId,
        trigger: triggerName,
        added: res.added,
        failed: res.failed,
        message: detail,
      });
      try {
        chrome.runtime.sendMessage({
          type: "SYNC_DONE",
          source: "doubao",
          runId,
          ok: true,
          added: res.added,
          failed: res.failed,
          message: detail,
        });
      } catch (_e) {
        // ignore
      }
    } catch (error) {
      const msg = String((error && error.message) || error);
      log(`[豆包错误] ${msg}`);
      setStatus(`豆包同步出错：${msg}`);
      await serverPost("/event", { source: "doubao", type: "error", runId, trigger: triggerName, message: msg });
      try {
        chrome.runtime.sendMessage({
          type: "SYNC_DONE",
          source: "doubao",
          runId,
          ok: false,
          added: 0,
          failed: 0,
          message: msg,
        });
      } catch (_e) {
        // ignore
      }
    }
  }

  /* ================= 入口 ================= */

  (async () => {
    setStatus("准备同步…");
    if (useServer) {
      await checkServer();
      log(serverReady ? "本地同步服务已连接（直接写入数据库）" : "本地同步服务未连接（回退为浏览器下载）");
    }
    try {
      if (source === "gemini") {
        await runGemini();
      } else if (source === "doubao") {
        await runDoubao();
      } else {
        throw new Error("未知来源：" + source);
      }
    } catch (error) {
      const msg = String((error && error.message) || error);
      log(`[错误] ${msg}`);
      setStatus(`出错：${msg}`);
      if (source === "gemini" || source === "doubao") {
        await serverPost("/event", { source, type: "error", runId, trigger: triggerName, message: msg });
        try {
          chrome.runtime.sendMessage({
            type: "SYNC_DONE",
            source,
            runId,
            ok: false,
            added: 0,
            failed: 0,
            message: msg,
          });
        } catch (_e) {
          // ignore
        }
      }
    }
  })();
})();
