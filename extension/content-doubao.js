(() => {
  if (document.documentElement.dataset.aiChatSyncDoubaoLoaded === "1") {
    return;
  }
  document.documentElement.dataset.aiChatSyncDoubaoLoaded = "1";

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  let collecting = false;

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message && message.type === "DOUBAO_ENUMERATE") {
      enumerateConversations(message.limit || 0)
        .then((list) => sendResponse({ ok: true, data: list }))
        .catch((error) =>
          sendResponse({ ok: false, error: error.message || String(error) })
        );
      return true;
    }
    if (message && message.type === "DOUBAO_RECENT_TOP") {
      getRecentTopConversations(message.limit || 15)
        .then((list) => sendResponse({ ok: true, data: list }))
        .catch((error) =>
          sendResponse({ ok: false, error: error.message || String(error) })
        );
      return true;
    }
    if (message && message.type === "DOUBAO_DIAG") {
      diagnoseSidebar()
        .then((data) => sendResponse({ ok: true, data }))
        .catch((error) =>
          sendResponse({ ok: false, error: error.message || String(error) })
        );
      return true;
    }
    if (!message || message.type !== "DOUBAO_COLLECT") {
      return;
    }
    if (collecting) {
      sendResponse({ ok: false, error: "已有导出任务正在进行，请稍候。" });
      return;
    }

    collecting = true;
    collectConversation(message)
      .then((data) => sendResponse({ ok: true, data }))
      .catch((error) => sendResponse({ ok: false, error: error.message || String(error) }))
      .finally(() => {
        collecting = false;
      });
    return true;
  });

  function reportProgress(phase, count) {
    try {
      chrome.runtime.sendMessage({
        type: "DOUBAO_PROGRESS",
        phase,
        count,
        url: location.href
      });
    } catch (_error) {
      // Progress reporting is optional.
    }
  }

  function getScroller() {
    const candidates = document.querySelectorAll(
      '[class*="v_list_scroller"], .scroller'
    );
    for (const candidate of candidates) {
      const styles = getComputedStyle(candidate);
      if (
        styles.overflowY === "auto" ||
        styles.overflowY === "scroll" ||
        candidate.scrollHeight > candidate.clientHeight
      ) {
        return candidate;
      }
    }
    return candidates[0] || null;
  }

  function getMessageNodes() {
    return Array.from(
      document.querySelectorAll(
        '.v_list_row [data-message-id], main [data-message-id]'
      )
    );
  }

  function getMessageOrder(el) {
    const row = el.closest(".v_list_row");
    if (!row) {
      return null;
    }
    const raw = row.style.getPropertyValue("--vlist-row-transform-y") || "";
    const match = String(raw).match(/-?\d+(?:\.\d+)?/);
    return match ? Number(match[0]) : null;
  }

  function resolveImageSrc(img) {
    const direct = [
      img.currentSrc,
      img.src,
      img.getAttribute("data-src"),
      img.getAttribute("data-original"),
      img.getAttribute("data-url")
    ].find((src) => src && !src.startsWith("data:"));
    if (direct) {
      return direct;
    }

    const ownSrcset = (img.getAttribute("srcset") || "")
      .split(",")
      .map((part) => part.trim().split(/\s+/)[0])
      .filter(Boolean)
      .find((src) => src && !src.startsWith("data:"));
    if (ownSrcset) {
      return ownSrcset;
    }

    const picture = img.closest("picture");
    const srcsetSources = picture
      ? Array.from(picture.querySelectorAll("source")).flatMap((source) =>
          (source.getAttribute("srcset") || "")
            .split(",")
            .map((part) => part.trim().split(/\s+/)[0])
            .filter(Boolean)
        )
      : [];
    return srcsetSources.find((src) => src && !src.startsWith("data:")) || "";
  }

  function getConversationTitle() {
    const active = document.querySelector(".e2e-test-active");
    if (active && active.innerText && active.innerText.trim()) {
      return active.innerText.trim();
    }
    const headerText = document.querySelector("main .truncate");
    if (headerText && headerText.innerText && headerText.innerText.trim()) {
      return headerText.innerText.trim();
    }
    const pathMatch = location.pathname.match(/\/chat\/(\d+)/);
    return pathMatch ? `会话-${pathMatch[1]}` : "豆包会话";
  }

  function getConversationId() {
    const match = location.pathname.match(/\/chat\/(\d+)/);
    return match ? match[1] : "";
  }

  function isUserMessage(el) {
    return /justify-end/.test(el.className) || /bg-g-send-msg-bubble/.test(el.className);
  }

  function inlineChildren(node) {
    return Array.from(node.childNodes)
      .map(inlineNode)
      .join("");
  }

  function inlineNode(node) {
    if (node.nodeType === Node.TEXT_NODE) {
      return node.nodeValue.replace(/\u00a0/g, " ");
    }
    if (node.nodeType !== Node.ELEMENT_NODE) {
      return "";
    }

    const tag = node.tagName;
    if (
      [
        "SCRIPT",
        "STYLE",
        "SVG",
        "BUTTON",
        "INPUT",
        "TEXTAREA",
        "NOSCRIPT"
      ].includes(tag)
    ) {
      return "";
    }
    if (tag === "BR") {
      return "\n";
    }
    if (tag === "IMG") {
      const src = resolveImageSrc(node);
      if (!src || src.startsWith("data:")) {
        return "";
      }
      return `![${node.alt || "image"}](${src})`;
    }
    if (tag === "A") {
      const text = inlineChildren(node);
      const href = node.href || "";
      return href ? `[${text}](${href})` : text;
    }
    if (tag === "STRONG" || tag === "B") {
      return `**${inlineChildren(node)}**`;
    }
    if (tag === "EM" || tag === "I") {
      return `*${inlineChildren(node)}*`;
    }
    if (tag === "CODE") {
      return `\`${inlineChildren(node)}\``;
    }
    return inlineChildren(node);
  }

  function getCodeLanguage(pre) {
    const direct =
      pre.dataset.language ||
      pre.getAttribute("data-language") ||
      "";
    if (direct) {
      return direct.trim();
    }
    const classMatch = (pre.className || "").match(/language-([\w-]+)/i);
    if (classMatch) {
      return classMatch[1];
    }
    const codeEl = pre.querySelector("code");
    const codeClassMatch = (codeEl?.className || "").match(/language-([\w-]+)/i);
    return codeClassMatch ? codeClassMatch[1] : "";
  }

  function parseTable(table) {
    const rows = Array.from(table.querySelectorAll("tr"));
    if (!rows.length) {
      return null;
    }

    const cellsOf = (row) =>
      Array.from(row.querySelectorAll("th,td")).map((cell) =>
        inlineChildren(cell).trim()
      );

    const firstRowCells = cellsOf(rows[0]);
    const headers = firstRowCells;
    const bodyRows = rows
      .slice(1)
      .map(cellsOf)
      .filter((row) => row.some((cell) => cell));

    if (!headers.some((cell) => cell) && !bodyRows.length) {
      return null;
    }
    return {
      type: "table",
      headers,
      rows: bodyRows
    };
  }

  function pushBlock(blocks, block) {
    if (!block) {
      return;
    }
    if (
      block.type === "paragraph" &&
      typeof block.text === "string" &&
      !block.text.trim()
    ) {
      return;
    }
    if (
      block.type === "code" &&
      typeof block.code === "string" &&
      !block.code.trim()
    ) {
      return;
    }
    blocks.push(block);
  }

  function toBlocks(root) {
    const blocks = [];

    function process(node) {
      if (node.nodeType === Node.TEXT_NODE) {
        const text = node.nodeValue.replace(/\u00a0/g, " ").trim();
        if (text) {
          pushBlock(blocks, { type: "paragraph", text });
        }
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) {
        return;
      }

      const tag = node.tagName;
      if (
        [
          "SCRIPT",
          "STYLE",
          "SVG",
          "BUTTON",
          "INPUT",
          "TEXTAREA",
          "NOSCRIPT"
        ].includes(tag)
      ) {
        return;
      }

      if (/^H[1-6]$/.test(tag)) {
        const text = inlineChildren(node).trim();
        if (text) {
          pushBlock(blocks, {
            type: "heading",
            level: Number(tag[1]),
            text
          });
        }
        return;
      }

      if (tag === "PRE") {
        const code = (node.innerText || node.textContent || "")
          .replace(/\u00a0/g, " ")
          .replace(/\n$/, "");
        if (code.trim()) {
          pushBlock(blocks, {
            type: "code",
            language: getCodeLanguage(node),
            code
          });
        }
        return;
      }

      if (tag === "TABLE") {
        pushBlock(blocks, parseTable(node));
        return;
      }

      if (tag === "BLOCKQUOTE") {
        const text = inlineChildren(node).trim();
        if (text) {
          pushBlock(blocks, { type: "quote", text });
        }
        return;
      }

      if (tag === "UL" || tag === "OL") {
        const items = [];
        for (const li of node.children) {
          if (li.tagName === "LI") {
            const text = inlineChildren(li).trim();
            if (text) {
              items.push(text);
            }
          }
        }
        if (items.length) {
          pushBlock(blocks, {
            type: "list",
            ordered: tag === "OL",
            items
          });
        }
        return;
      }

      if (tag === "IMG") {
        const src = resolveImageSrc(node);
        if (src && !src.startsWith("data:")) {
          pushBlock(blocks, {
            type: "image",
            src,
            alt: node.alt || "image"
          });
        }
        return;
      }

      if (
        tag === "DIV" ||
        tag === "SECTION" ||
        tag === "ARTICLE" ||
        tag === "MAIN"
      ) {
        const hasBlockChild = node.querySelector(
          "p, pre, table, ul, ol, blockquote, h1, h2, h3, h4, h5, h6, img"
        );
        if (hasBlockChild) {
          for (const child of node.children) {
            process(child);
          }
          return;
        }
        const text = inlineChildren(node).trim();
        if (text) {
          pushBlock(blocks, { type: "paragraph", text });
        }
        return;
      }

      if (tag === "P" || tag === "LI" || tag === "TD" || tag === "TH") {
        const text = inlineChildren(node).trim();
        if (text) {
          pushBlock(blocks, { type: "paragraph", text });
        }
        return;
      }

      const hasChildBlocks = Array.from(node.children).some((child) =>
        [
          "P",
          "PRE",
          "TABLE",
          "UL",
          "OL",
          "BLOCKQUOTE",
          "H1",
          "H2",
          "H3",
          "H4",
          "H5",
          "H6",
          "IMG",
          "DIV",
          "SECTION",
          "ARTICLE"
        ].includes(child.tagName)
      );
      if (hasChildBlocks) {
        for (const child of node.children) {
          process(child);
        }
      } else {
        const text = inlineChildren(node).trim();
        if (text) {
          pushBlock(blocks, { type: "paragraph", text });
        }
      }
    }

    for (const child of Array.from(root.childNodes)) {
      process(child);
    }
    return blocks;
  }

  function parseMessage(el) {
    const id = el.getAttribute("data-message-id") || "";
    const role = isUserMessage(el) ? "user" : "assistant";
    const blocks = toBlocks(el);
    const text = blocksToPlainText(blocks) || (el.innerText || "").trim();
    return { id, role, blocks, text, order: getMessageOrder(el) };
  }

  function blocksToPlainText(blocks) {
    return blocks
      .map((block) => {
        if (block.type === "code") {
          return block.code;
        }
        if (block.type === "list") {
          return block.items
            .map((item, index) =>
              block.ordered ? `${index + 1}. ${item}` : `- ${item}`
            )
            .join("\n");
        }
        if (block.type === "table") {
          return [block.headers.join(" | "), ...block.rows.map((row) => row.join(" | "))].join(
            "\n"
          );
        }
        if (block.type === "image") {
          return `![${block.alt}](${block.src})`;
        }
        if (block.type === "quote") {
          return block.text;
        }
        return block.text || "";
      })
      .filter(Boolean)
      .join("\n\n");
  }

  function extractImages(messages) {
    const images = [];
    const seen = new Set();
    const addUrl = (src, alt) => {
      if (!src || src.startsWith("data:") || seen.has(src)) {
        return;
      }
      seen.add(src);
      images.push({ src, alt: alt || "image" });
    };

    for (const message of messages) {
      for (const block of message.blocks || []) {
        if (block.type === "image") {
          addUrl(block.src, block.alt);
        }
        const text = [block.text, block.code, ...(block.items || [])]
          .filter(Boolean)
          .join("\n");
        const matches = text.matchAll(/!\[([^\]]*)\]\(([^)\s]+)\)/g);
        for (const match of matches) {
          addUrl(match[2], match[1]);
        }
      }
    }
    return images;
  }

  function collectVisibleMessages() {
    const messages = [];
    const seen = new Set();
    for (const el of getMessageNodes()) {
      const id = el.getAttribute("data-message-id") || "";
      if (!id || seen.has(id)) {
        continue;
      }
      seen.add(id);
      messages.push(parseMessage(el));
    }
    return messages;
  }

  async function collectConversation(options) {
    let messages = collectVisibleMessages();
    const scroller = getScroller();

    if (options?.scrollAll !== false && scroller && messages.length) {
      messages = [];
      const seen = new Set();
      let stableRounds = 0;
      let lastTop = -1;

      await scrollToTopAndSettle(scroller);

      for (let round = 0; round < 20000; round += 1) {
        for (const el of getMessageNodes()) {
          const id = el.getAttribute("data-message-id") || "";
          if (!id || seen.has(id)) {
            continue;
          }
          seen.add(id);
          messages.push(parseMessage(el));
        }

        reportProgress("scrolling", messages.length);
        const currentTop = scroller.scrollTop;
        if (currentTop === lastTop) {
          stableRounds += 1;
          if (stableRounds >= 4) {
            break;
          }
        } else {
          stableRounds = 0;
        }
        lastTop = currentTop;

        const step = Math.max(200, Math.floor(scroller.clientHeight * 0.75));
        const next = Math.min(currentTop + step, scroller.scrollHeight);
        scroller.scrollTop = next;
        await sleep(350);
      }

      scroller.scrollTop = scroller.scrollHeight;
      await sleep(500);
      for (const el of getMessageNodes()) {
        const id = el.getAttribute("data-message-id") || "";
        if (!id || seen.has(id)) {
          continue;
        }
        seen.add(id);
        messages.push(parseMessage(el));
      }

      if (messages.length) {
        await scrollToTopAndSettle(scroller);
        for (const el of getMessageNodes()) {
          const id = el.getAttribute("data-message-id") || "";
          if (!id || seen.has(id)) {
            continue;
          }
          seen.add(id);
          messages.push(parseMessage(el));
        }
      }
    }

    if (!messages.length) {
      throw new Error("未找到会话消息，请先打开一个豆包会话。");
    }

    messages.sort(
      (a, b) =>
        (a.order ?? Number.MAX_SAFE_INTEGER) -
        (b.order ?? Number.MAX_SAFE_INTEGER)
    );

    reportProgress("done", messages.length);
    return {
      title: getConversationTitle(),
      url: location.href,
      conversationId: getConversationId(),
      exportedAt: new Date().toISOString(),
      messages,
      images: extractImages(messages)
    };
  }

  async function diagnoseSidebar() {
    const chatAnchors = () =>
      Array.from(document.querySelectorAll('a[href*="/chat/"]')).filter((anchor) =>
        /\/chat\/\d+/.test(anchor.getAttribute("href") || "")
      );
    const titleOf = (anchor) =>
      (anchor.innerText || anchor.textContent || "").replace(/\s+/g, " ").trim().slice(0, 40);

    const initial = chatAnchors();
    const scrollableCounts = new Map();
    for (const anchor of initial) {
      let node = anchor.parentElement;
      while (node && node !== document.documentElement) {
        const styles = getComputedStyle(node);
        if (styles.overflowY === "auto" || styles.overflowY === "scroll") {
          scrollableCounts.set(node, (scrollableCounts.get(node) || 0) + 1);
        }
        node = node.parentElement;
      }
    }
    const scrollables = [];
    for (const [node, count] of scrollableCounts) {
      scrollables.push({
        tag: node.tagName,
        cls: String(node.className).slice(0, 80),
        anchors: count,
        scrollHeight: node.scrollHeight,
        clientHeight: node.clientHeight,
        scrollable: node.scrollHeight > node.clientHeight + 10
      });
    }

    const buttonTexts = Array.from(
      document.querySelectorAll("button, [role='button'], a")
    )
      .filter((el) => el.offsetParent)
      .map((el) => (el.innerText || "").replace(/\s+/g, " ").trim())
      .filter((text) => text && text.length <= 20)
      .filter((text, index, arr) => arr.indexOf(text) === index)
      .slice(0, 80);

    const idsSeen = new Map();
    for (const anchor of initial) {
      const match = (anchor.getAttribute("href") || "").match(/\/chat\/(\d+)/);
      if (match && !idsSeen.has(match[1])) {
        idsSeen.set(match[1], titleOf(anchor));
      }
    }

    const resources = Array.from(
      new Set(
        performance.getEntriesByType("resource").map((entry) => entry.name)
      )
    )
      .filter((url) => /conversation|history|list|chat|alice|samantha/i.test(url))
      .slice(0, 60);

    const scroller = findSidebarScroller(initial);
    const bottomProbe = [];
    if (scroller) {
      for (let i = 0; i < 20; i += 1) {
        scroller.scrollTop = scroller.scrollHeight;
        await sleep(800);
        bottomProbe.push({
          sh: scroller.scrollHeight,
          st: scroller.scrollTop,
          anchors: chatAnchors().length
        });
        if (
          i >= 5 &&
          bottomProbe[bottomProbe.length - 1].sh ===
            bottomProbe[bottomProbe.length - 6].sh
        ) {
          break;
        }
      }
      scroller.scrollTop = 0;
      await sleep(300);
    }

    let enumerated = null;
    let enumerateError = null;
    try {
      const list = await enumerateConversations();
      enumerated = {
        count: list.length,
        first: list.slice(0, 5).map((item) => item.title),
        last: list.slice(-5).map((item) => item.title)
      };
    } catch (error) {
      enumerateError = error.message || String(error);
    }

    return {
      url: location.href,
      anchorCount: initial.length,
      uniqueIds: idsSeen.size,
      firstTitles: Array.from(idsSeen.values()).slice(0, 6),
      lastTitles: Array.from(idsSeen.values()).slice(-6),
      scrollables,
      buttonTexts,
      resources,
      bottomProbe,
      enumerated,
      enumerateError
    };
  }

  /* 判断侧栏里某个会话属于：main（普通）/ pinned（置顶）/ project（项目内）
     注意：旧版用「往回找几个兄弟节点、文本包含项目」太宽，会把项目区块后面的普通会话全算成项目。
     现在只认：
       1) 自身/最近 4 层祖先的 aria-label / title / data-testid / class 里的 pin/置顶、project 标记；
       2) 某个祖先的【紧邻前一个兄弟】是纯分组标题（整段文字正好是「置顶」「项目」等）。
     同时把诊断信息放进 dbg（发给本地服务 debug_last.json，便于根据真实 DOM 调整）。 */
  function classifySidebarAnchor(anchor) {
    const dbg = { rule: "main", attrs: [], prev: [] };
    const attrText = (node) => {
      if (!node || !node.getAttribute) return "";
      const cls = typeof node.className === "string" ? node.className : "";
      return [
        node.getAttribute("aria-label"),
        node.getAttribute("title"),
        node.getAttribute("data-testid"),
        cls,
      ]
        .filter(Boolean)
        .join(" ");
    };
    try {
      dbg.html = String(anchor.outerHTML || "").slice(0, 240);
      const r = anchor.getBoundingClientRect ? anchor.getBoundingClientRect() : null;
      if (r) dbg.rect = [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)];
    } catch (_e) {
      // ignore
    }

    let node = anchor;
    let depth = 0;
    while (node && node !== document.body && depth < 5) {
      const attrs = attrText(node);
      if (attrs) dbg.attrs.push([depth, String(node.tagName || ""), attrs.slice(0, 150)]);
      if (/(^|[\s_-])(is-)?pin(ned)?([\s_-]|$)|置顶/i.test(attrs)) {
        dbg.rule = "pinned-attr@" + depth;
        return { category: "pinned", dbg };
      }
      /* 注意：普通最近会话的容器 class 就叫 conversation-list-v2-project（豆包命名），
         不能把它当成「项目内」——所以判断 project 前先把这段 class 去掉 */
      const attrsNoList = attrs.replace(/conversation-list-v2-project/g, " ");
      if (/(^|[\s_-])project([\s_-]|$)/i.test(attrsNoList)) {
        dbg.rule = "project-attr@" + depth;
        return { category: "project", dbg };
      }
      node = node.parentElement;
      depth += 1;
    }

    /* 只检查每个祖先的【紧邻前一个兄弟】是不是纯分组标题（不跳级、不做包含匹配） */
    node = anchor;
    depth = 0;
    while (node && node !== document.body && depth < 6) {
      const sib = node.previousElementSibling;
      if (sib) {
        const txt = (sib.innerText || sib.textContent || "").replace(/\s+/g, " ").trim();
        if (txt) dbg.prev.push([depth, txt.slice(0, 60)]);
        if (txt.length <= 8) {
          if (txt === "置顶" || txt === "置顶对话") {
            dbg.rule = "pinned-heading@" + depth;
            return { category: "pinned", dbg };
          }
          if (txt === "项目" || txt === "我的项目") {
            dbg.rule = "project-heading@" + depth;
            return { category: "project", dbg };
          }
        }
      }
      node = node.parentElement;
      depth += 1;
    }

    const html = anchor.innerHTML || "";
    if (/title="置顶"|aria-label="置顶"|data-icon="pin"|pin-icon/i.test(html)) {
      dbg.rule = "pinned-icon";
      return { category: "pinned", dbg };
    }
    return { category: "main", dbg };
  }

  /* 只取侧栏顶部当前已渲染的最近会话（不滚动加载、不全量扫描），带 main/pinned/project 分类与诊断信息 */
  async function getRecentTopConversations(limit = 40) {
    const CHAT_SELECTOR = 'a[href*="/chat/"]';
    const chatAnchors = () =>
      Array.from(document.querySelectorAll(CHAT_SELECTOR)).filter((anchor) =>
        /\/chat\/\d+/.test(anchor.getAttribute("href") || "")
      );
    const initial = chatAnchors();
    const scroller = findSidebarScroller(initial);
    if (scroller) {
      try {
        scroller.scrollTop = 0;
      } catch (_e) {
        // ignore
      }
      await sleep(250);
    }
    const list = [];
    const seen = new Set();
    for (const anchor of chatAnchors()) {
      const match = (anchor.getAttribute("href") || "").match(/\/chat\/(\d+)/);
      if (!match) continue;
      const id = match[1];
      if (seen.has(id)) continue;
      seen.add(id);
      const title = (anchor.innerText || anchor.textContent || "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 80);
      const cls = classifySidebarAnchor(anchor);
      list.push({
        id,
        title: title || `会话-${id}`,
        order: list.length,
        category: cls.category,
        dbg: cls.dbg,
      });
      if (list.length >= limit) break;
    }
    return list;
  }

  async function enumerateConversations(limit = 0) {
    const LIMIT = Number(limit) > 0 ? Number(limit) : 0;
    const CHAT_SELECTOR = 'a[href*="/chat/"]';
    const isConversationAnchor = (anchor) => {
      const href = anchor.getAttribute("href") || "";
      return /\/chat\/\d+/.test(href);
    };
    const chatAnchors = () =>
      Array.from(document.querySelectorAll(CHAT_SELECTOR)).filter(
        isConversationAnchor
      );

    const initialAnchors = chatAnchors();
    const scroller = findSidebarScroller(initialAnchors);
    const list = new Map();
    let order = 0;

    const grabVisible = () => {
      for (const anchor of chatAnchors()) {
        const match = (anchor.getAttribute("href") || "").match(/\/chat\/(\d+)/);
        if (!match) {
          continue;
        }
        const id = match[1];
        if (list.has(id)) {
          continue;
        }
        const title = (anchor.innerText || anchor.textContent || "")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 80);
        list.set(id, { id, title: title || `会话-${id}`, order: order++ });
      }
    };

    grabVisible();

    if (LIMIT && list.size >= LIMIT) {
      return Array.from(list.values())
        .sort((a, b) => a.order - b.order)
        .slice(0, LIMIT);
    }

    if (scroller) {
      scroller.scrollTop = 0;
      await sleep(300);
      let lastTop = -1;
      let lastCount = -1;
      let stable = 0;
      for (let round = 0; round < 3000; round += 1) {
        grabVisible();
        if (LIMIT && list.size >= LIMIT) {
          break;
        }

        const loadMore = Array.from(
          document.querySelectorAll("button, div[role='button'], span, a")
        ).find((el) => {
          const text = (el.innerText || "").trim();
          return (
            el.offsetParent &&
            /^(展开更多对话|展开更多|查看更多对话|查看更多|加载更多|显示更多|全部对话)$/.test(
              text
            )
          );
        });
        if (loadMore) {
          try {
            loadMore.click();
            await sleep(600);
          } catch (_error) {
            // Ignore a stale load-more button.
          }
        }

        const currentTop = scroller.scrollTop;
        const currentCount = list.size;
        if (currentTop === lastTop && currentCount === lastCount) {
          stable += 1;
          if (stable >= 8) {
            break;
          }
        } else {
          stable = 0;
        }
        lastTop = currentTop;
        lastCount = currentCount;
        const step = Math.max(60, Math.floor(scroller.clientHeight * 0.8));
        scroller.scrollTop = Math.min(
          currentTop + step,
          scroller.scrollHeight
        );
        await sleep(400);
      }

      grabVisible();
      scroller.scrollTop = 0;
      await sleep(300);
      grabVisible();
    }

    const result = Array.from(list.values()).sort((a, b) => a.order - b.order);
    return LIMIT ? result.slice(0, LIMIT) : result;
  }

  function findSidebarScroller(anchors) {
    const hits = new Map();
    for (const anchor of anchors) {
      let node = anchor.parentElement;
      while (node && node !== document.documentElement) {
        const styles = getComputedStyle(node);
        if (
          (styles.overflowY === "auto" || styles.overflowY === "scroll") &&
          node.scrollHeight > node.clientHeight + 10
        ) {
          hits.set(node, (hits.get(node) || 0) + 1);
        }
        node = node.parentElement;
      }
    }
    let best = null;
    let bestCount = 0;
    for (const [node, count] of hits) {
      if (count > bestCount) {
        best = node;
        bestCount = count;
      }
    }
    return best;
  }

  async function scrollToTopAndSettle(scroller) {
    for (let attempt = 0; attempt < 12; attempt += 1) {
      scroller.scrollTop = 0;
      await sleep(300);
      if (scroller.scrollTop === 0) {
        return;
      }
    }
  }
})();
