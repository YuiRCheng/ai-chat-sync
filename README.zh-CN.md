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
