# AI Chat Sync — Gemini & Doubao → Local Markdown

**English** | [简体中文](README.zh-CN.md)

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
