**English** | [简体中文](#简体中文)

# AI Chat Sync — Gemini & Doubao → Local Markdown

A local-first Chrome extension + tiny Python helper server that continuously
backups up your own **Gemini** and **Doubao (豆包)** web conversations into clean,
human-readable Markdown files on your disk.

No cloud account, no telemetry. It reuses the browser session you are already
signed in to, and writes only to the folders you choose.

## Features

- **Incremental sync** — only new conversations are fetched; existing ones are
  skipped by conversation id.
- **Newest first, always** — the newest conversation is always `001 title.md`;
  files are renumbered (`001 → 002 → …`) after each sync.
- **Clean format** — one `.md` per conversation with metadata and relative
  image links; images live in `images/<conversation-id>/001.png`.
- **Doubao pinned / project archive** — pinned conversations and conversations
  inside Doubao projects are kept out of the main sequence in
  `_归档/置顶` and `_归档/项目`.
- **Background automation** — runs on Chrome startup and every 4 hours (toggle
  in the dashboard); or click **Sync now**, or trigger via the local server API.
- **Dashboard** — Indigo Fluent style control panel with light/dark themes,
  per-source folder pickers, live status, counts and an event log.
- **Fast local diff** — an mtime/size index avoids re-reading thousands of
  markdown files on every run.
- **Gemini multi-account aware** — identifies accounts by Google user id /
  email; by default syncs the Gemini account at `/u/2` (configurable).

## How it works

```
Chrome (logged in)                   Local helper server (Python, stdlib)
┌─────────────────────────┐  HTTP   ┌─────────────────────────────────────┐
│ Extension (MV3)         │ ──────▶ │ 127.0.0.1:47821                     │
│  content-gemini.js      │         │  • scans / renumbers local folders  │
│  content-doubao.js      │ ◀────── │  • writes md + images               │
│  dashboard / bg alarms  │         │  • state, index cache, sync events  │
└─────────────────────────┘         └─────────────────────────────────────┘
                                              │
                                              ▼
                                  your chosen database folders
```

The extension never sends your data anywhere except `127.0.0.1`. The helper
server binds to localhost only and only accepts requests without an `Origin`
header (CLI) or from `chrome-extension://` pages.

## Requirements

- Google Chrome (or Chromium) with Gemini and Doubao signed in.
- Python 3.10+ (standard library only — no `pip install` needed).

## Install

1. Start the helper server:

   ```bash
   python server/server.py serve
   ```

   To keep it always available, put a shortcut/script in your Startup folder
   that runs `pythonw server/server.py serve`. If the server is not running,
   the extension will try to start it when you trigger a sync.

2. Load the extension:

   - Open `chrome://extensions`
   - Enable **Developer mode**
   - Click **Load unpacked** and choose the `extension/` folder in this repo

3. Click the extension icon — the dashboard opens in a Chrome app window.
   Pick the database folders for **Gemini** and **Doubao** (or keep the
   defaults under `~/AI对话数据库`), then press **Sync now**.

## Output layout

```
<Gemini folder>/
  001 Newest conversation.md
  002 Older conversation.md
  …
  images/
    <conversation-id>/
      001.png
      002.jpg

<Doubao folder>/
  001 Newest conversation.md
  002 Older conversation.md
  …
  images/
    <conversation-id>/
      001.png
  _归档/
    置顶/        ← pinned Doubao conversations (own 001… sequence)
    项目/        ← conversations inside Doubao projects
```

- File names: `NNN Title.md` (zero-padded; numbering is re-ranked on every
  sync so `001` is always the most recent conversation of that track).
- Each markdown file starts with `# Title`, export time, conversation URL and
  message count, followed by the conversation itself.
- Images are referenced relatively (`images/<id>/001.png`) and are never
  renamed when markdown files are renumbered.

## Configuration

- **Folders**: set per source directly in the dashboard (folder picker) or
  edit `server/config.json`:
  `{ "dbRoot": "...", "geminiDir": "...", "doubaoDir": "..." }`.
- **Auto sync**: toggle in the dashboard (default on; every 4 hours + Chrome
  startup).
- **Gemini account slot**: in `extension/sync.js`,
  `const GEMINI_SYNC_SLOTS = [2];` — change to `[0]` or `[0, 1, 2]` as needed.
- **Server port**: `AI_CHAT_SYNC_PORT` environment variable (default 47821).

## Limitations

- Gemini export uses Gemini web's internal `batchexecute` API; Google may
  change it at any time. Doubao export reads the web sidebar DOM and is also
  sensitive to UI changes.
- Conversations hidden behind collapsed UI ("展开更多对话") are not discovered
  until they are rendered.
- Only conversation text is archived; there is no analytics or remote service.
- This is a personal backup tool — always keep your own backups too.

## Credits & License

- Gemini export logic adapted from
  [AIExporter](https://github.com/GrantTotinov/AIExporter) (PolyForm
  Noncommercial License 1.0.0). **Required Notice: Copyright Grant Totinov
  (https://github.com/GrantTotinov/AIExporter)**
- Doubao DOM collection adapted from
  [Doubao-Conversation-Export](https://github.com/yxmc/Doubao-Conversation-Export)
  (MIT, Copyright (c) 2026 yxmc).
- [JSZip](https://stuartk.com/jszip) (MIT / GPLv3, used under MIT).

Because of the AIExporter component, this project is released under the
**PolyForm Noncommercial License 1.0.0** — free for personal and other
noncommercial use; commercial use requires separate permission from the
AIExporter author. See `LICENSE` and `THIRD_PARTY_NOTICES.md`.

---

## 简体中文

# AI 对话同步 — Gemini & 豆包 → 本地 Markdown

[English](README.md) | **简体中文**

一个本地优先的 Chrome 扩展 + 极简 Python 辅助服务：自动把你自己在
**Gemini** 和 **豆包** 网页版里的对话增量备份成干净的 Markdown 文件，存在你指定的本地文件夹里。

不经过任何云端、没有遥测；直接复用你浏览器里已登录的会话，只写入你选择的目录。

## 功能

- **增量同步**：按会话 id 去重，只抓取新对话，不重复导出旧对话。
- **最新永远排 001**：每次同步后整目录重排编号（`001 → 002 → …`），最新会话永远是 `001 标题.md`。
- **格式干净**：一篇对话一个 `.md`（含标题 / 导出时间 / 会话链接 / 消息数），图片单独放在
  `images\<会话id>\001.png`，Markdown 里用相对路径引用。
- **豆包置顶 / 项目归档**：置顶会话与项目内会话分别归档到
  `_归档\置顶`、`_归档\项目`，不占主目录编号。
- **后台自动维护**：Chrome 启动后及每 4 小时自动检查一次（主控台可开关）；也可以点「立即同步」或通过本地服务 API 触发。
- **主控台**：Indigo Fluent 风格页面（浅 / 深色主题），可分别为 Gemini、豆包选择数据库文件夹，显示收录数量、最新文件、维护日志。
- **快速本地比对**：本地服务维护 mtime/size 索引，只重读新增或改过的 md。
- **Gemini 多账号**：用 Google 用户 id / 邮箱识别账号；默认只同步 `/u/2` 账号（可在 `sync.js` 里改）。

## 工作原理

```
Chrome（已登录）                     本地辅助服务（Python 标准库）
┌─────────────────────────┐  HTTP   ┌─────────────────────────────────────┐
│ 扩展（MV3）              │ ──────▶ │ 127.0.0.1:47821                     │
│  content-gemini.js      │         │  • 扫描目录 / 重排编号               │
│  content-doubao.js      │ ◀────── │  • 写 md + images，维护状态与索引    │
│  dashboard / 后台定时器   │         │  • sync_events.jsonl 日志           │
└─────────────────────────┘         └─────────────────────────────────────┘
                                              │
                                              ▼
                                   你选择的本地数据库文件夹
```

扩展除了 `127.0.0.1` 不会连接任何服务器；本地服务只监听本机回环地址，且只接受无 Origin 的命令行请求或 `chrome-extension://` 页面请求。

## 环境要求

- Google Chrome / Chromium，已登录 Gemini 与豆包。
- Python 3.10 及以上（只用标准库，无需安装依赖）。

## 安装

1. 启动本地服务：

   ```bash
   python server/server.py serve
   ```

   想开机常驻：在启动文件夹放一个运行 `pythonw server/server.py serve` 的快捷方式 / 脚本即可；服务没跑时扩展在触发同步时会尝试自动拉起它。

2. 加载扩展：打开 `chrome://extensions` → 打开「开发者模式」→「加载已解压的扩展程序」→ 选择仓库里的 `extension/` 文件夹。

3. 点扩展图标打开主控台 → 分别给 Gemini 和豆包选择数据库文件夹（或保留默认 `~/AI对话数据库`）→ 点「立即同步全部」。

## 输出格式

```
<Gemini 目录>/
  001 最新对话.md
  002 更早的对话.md
  …
  images/
    <会话id>/
      001.png

<豆包目录>/
  001 最新对话.md
  …
  images/<会话id>/001.png
  _归档/
    置顶/
    项目/
```

- 文件名 `NNN 标题.md`；每次同步按最新顺序重排编号，001 永远最新。
- 图片按会话 id 存放，不随 md 重命名。
- 豆包主目录只放不置顶、非项目内的会话；置顶与项目内会话各自独立编号归档。

## 配置

- **文件夹**：主控台每个源卡片上「修改文件夹」，或编辑 `server/config.json`：
  `{ "dbRoot": "...", "geminiDir": "...", "doubaoDir": "..." }`。
- **自动维护**：主控台开关（默认开启，每 4 小时 + Chrome 启动）。
- **Gemini 账号槽位**：`extension/sync.js` 中 `const GEMINI_SYNC_SLOTS = [2];`（改成 `[0]` 或 `[0, 1, 2]` 等）。
- **端口**：环境变量 `AI_CHAT_SYNC_PORT`（默认 47821）。

## 限制

- Gemini 走网页内部 `batchexecute` 接口、豆包读网页侧栏 DOM，官方页面改动时可能需要跟着更新。
- 折叠在「展开更多对话」里、尚未渲染的会话，在展开前不会被发现。
- 仅通过浏览器现有登录态读取自己的对话，不保存账号密码；建议仍然保留你自己的其他备份。

## 致谢与许可

- Gemini 导出逻辑改写自 [AIExporter](https://github.com/GrantTotinov/AIExporter)（PolyForm Noncommercial License 1.0.0）。**Required Notice: Copyright Grant Totinov (https://github.com/GrantTotinov/AIExporter)**
- 豆包 DOM 采集逻辑改写自 [Doubao-Conversation-Export](https://github.com/yxmc/Doubao-Conversation-Export)（MIT，Copyright (c) 2026 yxmc）。
- [JSZip](https://stuartk.com/jszip)（MIT / GPLv3，此处按 MIT 使用）。

由于包含 AIExporter 组件，本项目整体按 **PolyForm Noncommercial License 1.0.0** 发布：个人及非商业用途免费；商业用途需另行获得 AIExporter 作者许可。详见 `LICENSE` 与 `THIRD_PARTY_NOTICES.md`。