#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
AI 对话同步服务（本机）

作用：
  1. 接收两个来源（Gemini / 豆包）导出的新会话，直接写入数据库目录：
       Gemini → <数据库根目录>\Gemini\（001 标题.md + images\<会话id>\001.png）
       豆包   → <数据库根目录>\豆包对话导出\（主目录，非置顶非项目）
                 <数据库根目录>\豆包对话导出\_归档\置顶\ / _归档\项目\（置顶 / 项目内的会话单独归档）
  2. 编号规则：「001 一定是最新的」——每个来源（豆包还分 主/置顶/项目 三个轨道）维护最新在前的
     会话顺序表（state.orders），每次 /reorder 收到最近的会话顺序后，把目录里所有 md 按新顺序整体重排编号。
     图片放在 images/<会话id>/ 下，不随重排改名。
  3. 作为「同步指令」通道：外部脚本 / 命令行 POST /trigger 后，扩展后台轮询
     /pending-command 取到命令，后台标签页跑增量导出，再把结果 POST /event 回来。

只监听 127.0.0.1，仅允许无 Origin（命令行）或 chrome-extension:// 的请求。

用法：
  python server.py serve              启动服务（默认）
  python server.py status             查看最近同步状态
  python server.py trigger [--source all|gemini|doubao] [--wait] [--timeout 900]
"""
from __future__ import annotations

import base64
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

PORT = int(os.environ.get("AI_CHAT_SYNC_PORT", "47821"))
BASE_DIR = Path(__file__).resolve().parent
STATE_PATH = Path(os.environ.get("AI_CHAT_SYNC_STATE") or (BASE_DIR / "state.json"))
EVENT_LOG = Path(os.environ.get("AI_CHAT_SYNC_EVENTLOG") or (BASE_DIR / "sync_events.jsonl"))
CONFIG_PATH = Path(os.environ.get("AI_CHAT_SYNC_CONFIG") or (BASE_DIR / "config.json"))
INDEX_CACHE_PATH = Path(os.environ.get("AI_CHAT_SYNC_INDEX") or (BASE_DIR / "index_cache.json"))


def load_config_file() -> dict:
    cfg = {}
    try:
        raw = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
        if isinstance(raw, dict):
            cfg = raw
    except Exception:
        pass
    env_db = os.environ.get("AI_CHAT_SYNC_DB")
    if env_db:
        cfg["dbRoot"] = env_db
    return cfg


_CONFIG = load_config_file()
DB_ROOT = Path(str(_CONFIG.get("dbRoot") or (Path.home() / "AI对话数据库"))).expanduser()
GEMINI_DIR_OVERRIDE = Path(str(_CONFIG["geminiDir"])).expanduser() if _CONFIG.get("geminiDir") else None
DOUBAO_DIR_OVERRIDE = Path(str(_CONFIG["doubaoDir"])).expanduser() if _CONFIG.get("doubaoDir") else None

SOURCES = ("gemini", "doubao")
PENDING_TTL_MS = 60 * 60 * 1000
LOCK = threading.RLock()

_GEMINI_DIR_PARTS = ("Gemini",)
_DOUBAO_DIRNAME = "豆包对话导出"
_DOUBAO_CATS = ("main", "pinned", "project")
_DOUBAO_CAT_PARTS = {
    "pinned": ("_归档", "置顶"),
    "project": ("_归档", "项目"),
}
_TRACK_KEYS = ("gemini", "doubao", "doubao:pinned", "doubao:project")

DEFAULT_STATE = {
    "version": 2,
    "exported": {},
    "pending": {"gemini": None, "doubao": None},
    "runs": {"gemini": None, "doubao": None},
    "history": [],
    "orders": {k: [] for k in _TRACK_KEYS},   # 会话 id 顺序表，最新在前
    "files": {k: {} for k in _TRACK_KEYS},     # 会话 id -> 当前文件名
}


# ---------------------------------------------------------------- state

def load_state() -> dict:
    try:
        raw = json.loads(STATE_PATH.read_text(encoding="utf-8"))
        if isinstance(raw, dict):
            state = json.loads(json.dumps(DEFAULT_STATE))
            state.update(raw)
            for src in SOURCES:
                state["pending"].setdefault(src, None)
                state["runs"].setdefault(src, None)
            for key in _TRACK_KEYS:
                state.setdefault("orders", {}).setdefault(key, [])
                state.setdefault("files", {}).setdefault(key, {})
            state.setdefault("exported", {})
            state.setdefault("history", [])
            return state
    except FileNotFoundError:
        pass
    except Exception as exc:
        append_event({"type": "_state_load_error", "error": str(exc)})
    return json.loads(json.dumps(DEFAULT_STATE))


def save_state(state: dict) -> None:
    STATE_PATH.parent.mkdir(parents=True, exist_ok=True)
    tmp = STATE_PATH.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(state, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp, STATE_PATH)


def append_event(obj: dict) -> None:
    try:
        EVENT_LOG.parent.mkdir(parents=True, exist_ok=True)
        rec = dict(obj)
        rec.setdefault("ts", int(time.time() * 1000))
        with EVENT_LOG.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(rec, ensure_ascii=False) + "\n")
    except Exception:
        pass


def now_ms() -> int:
    return int(time.time() * 1000)


# ---------------------------------------------------------------- fs helpers

def normalize_category(source: str, category) -> str | None:
    if source != "doubao":
        return "main" if category in (None, "", "main") else None
    cat = str(category or "main")
    return cat if cat in _DOUBAO_CATS else None


def source_dir(source: str, category: str = "main") -> Path:
    if source == "gemini":
        if GEMINI_DIR_OVERRIDE:
            return GEMINI_DIR_OVERRIDE
        return DB_ROOT.joinpath(*_GEMINI_DIR_PARTS)
    if source == "doubao":
        base = DOUBAO_DIR_OVERRIDE if DOUBAO_DIR_OVERRIDE else (DB_ROOT / _DOUBAO_DIRNAME)
        cat = category or "main"
        if cat == "main":
            return base
        parts = _DOUBAO_CAT_PARTS.get(cat)
        if not parts:
            raise ValueError("unknown category")
        return base.joinpath(*parts)
    raise ValueError("unknown source")


def track_key(source: str, category: str = "main") -> str:
    cat = category or "main"
    return source if cat == "main" else f"{source}:{cat}"


_ID_PATTERNS = {
    "gemini": re.compile(r"gemini\.google\.com/(?:u/\d+/)?app/([0-9a-zA-Z_-]+)"),
    "doubao": re.compile(r"doubao\.com/chat/(\d+)"),
}


def parse_id_from_md(source: str, path: Path) -> str:
    try:
        with path.open("r", encoding="utf-8", errors="ignore") as fh:
            head = fh.read(4000)
    except Exception:
        return ""
    m = _ID_PATTERNS[source].search(head)
    return m.group(1) if m else ""


_INDEX_CACHE = None


def load_index_cache() -> dict:
    global _INDEX_CACHE
    if _INDEX_CACHE is None:
        try:
            raw = json.loads(INDEX_CACHE_PATH.read_text(encoding="utf-8"))
            _INDEX_CACHE = raw if isinstance(raw, dict) else {"tracks": {}}
        except Exception:
            _INDEX_CACHE = {"tracks": {}}
        _INDEX_CACHE.setdefault("tracks", {})
    return _INDEX_CACHE


def save_index_cache() -> None:
    try:
        INDEX_CACHE_PATH.parent.mkdir(parents=True, exist_ok=True)
        tmp = INDEX_CACHE_PATH.with_suffix(".tmp")
        tmp.write_text(json.dumps(_INDEX_CACHE or {"tracks": {}}, ensure_ascii=False), encoding="utf-8")
        os.replace(tmp, INDEX_CACHE_PATH)
    except Exception:
        pass


def indexed_scan(source: str, category: str = "main") -> dict:
    """快速索引扫描：用 index_cache 里缓存的 mtime/size，只解析新增或变化过的 md，返回 {会话id: 文件名}"""
    key = track_key(source, category)
    directory = source_dir(source, category)
    cache = load_index_cache()
    tracks = cache.setdefault("tracks", {})
    entry = tracks.get(key)
    cache_files = entry.get("files", {}) if isinstance(entry, dict) and entry.get("dir") == str(directory) else {}
    found = {}
    new_files = {}
    dirty = not (isinstance(entry, dict) and entry.get("dir") == str(directory))
    try:
        with os.scandir(directory) as it:
            for dent in it:
                try:
                    if not dent.is_file():
                        continue
                except OSError:
                    continue
                name = dent.name
                if not name.lower().endswith(".md") or name.startswith("."):
                    continue
                try:
                    st = dent.stat()
                except OSError:
                    continue
                old = cache_files.get(name)
                if old and len(old) == 3 and old[1] == st.st_mtime_ns and old[2] == st.st_size:
                    cid = old[0]
                else:
                    dirty = True
                    cid = parse_id_from_md(source, Path(dent.path))
                if cid:
                    new_files[name] = [cid, st.st_mtime_ns, st.st_size]
                    found[cid] = name
    except FileNotFoundError:
        dirty = dirty or bool(cache_files)
    if dirty or new_files != cache_files:
        tracks[key] = {"dir": str(directory), "files": new_files}
        save_index_cache()
    return found


def scan_files(source: str, category: str = "main") -> dict:
    """扫描对应目录里的 md，返回 {会话id: 文件名}（走快速索引，缓存 mtime/size）"""
    return indexed_scan(source, category)


def sanitize_title(name: str) -> str:
    s = re.sub(r'[\\/:*?"<>|\r\n\t]+', " ", str(name or ""))
    s = re.sub(r"\s+", " ", s).strip().strip(". ")
    if len(s) > 80:
        s = s[:80].strip()
    return s or "未命名对话"


def title_from_filename(name: str) -> str:
    base = str(name or "")
    if base.lower().endswith(".md"):
        base = base[:-3]
    base = re.sub(r"^\d+\s*", "", base).strip()
    base = re.sub(r'[\\/:*?"<>|\r\n\t]+', " ", base)
    base = re.sub(r"\s+", " ", base).strip().strip(". ")
    if len(base) > 80:
        base = base[:80].strip()
    return base or "未命名对话"


def filename_number(name: str) -> int:
    m = re.match(r"^(\d+)", str(name or ""))
    try:
        return int(m.group(1)) if m else 10 ** 9
    except Exception:
        return 10 ** 9


def scan_next_number(directory: Path) -> int:
    max_num = 0
    try:
        for name in os.listdir(directory):
            if name.lower().endswith(".md"):
                n = filename_number(name)
                if n < 10 ** 8:
                    max_num = max(max_num, n)
    except FileNotFoundError:
        return 1
    return max_num + 1


def atomic_write_bytes(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + f".tmp-{os.getpid()}-{threading.get_ident()}")
    tmp.write_bytes(data)
    os.replace(tmp, path)


# ---------------------------------------------------------------- order / renumber

def ensure_order_locked(state: dict, source: str, category: str = "main"):
    """保证 state.orders / state.files 与磁盘一致，必要时从文件名重建"""
    key = track_key(source, category)
    directory = source_dir(source, category)
    directory.mkdir(parents=True, exist_ok=True)
    _recover_stale_temps_locked(source, category, directory, state, key)
    scanned = scan_files(source, category)
    files_map = state.setdefault("files", {}).get(key)
    order = state.setdefault("orders", {}).get(key)
    same = (
        isinstance(files_map, dict)
        and set(files_map.keys()) == set(scanned.keys())
        and all(files_map.get(k) == scanned[k] for k in scanned)
    )
    if not same:
        prev_order = order if isinstance(order, list) else []
        seen = set()
        new_order = []
        for cid in prev_order:
            if cid in scanned and cid not in seen:
                new_order.append(cid)
                seen.add(cid)
        extras = sorted([cid for cid in scanned if cid not in seen], key=lambda c: filename_number(scanned.get(c, "")))
        new_order.extend(extras)
        order = new_order
        files_map = scanned
    else:
        if not isinstance(order, list):
            order = []
        known = set(order)
        extras = sorted([cid for cid in scanned if cid not in known], key=lambda c: filename_number(scanned.get(c, "")))
        if extras:
            order = order + extras
    state["orders"][key] = order
    state["files"][key] = files_map
    return order, files_map


def _replace_retry(src: Path, dst: Path, tries: int = 8) -> None:
    """os.replace 带重试（文件被短暂占用时等一等）"""
    last = None
    for i in range(tries):
        try:
            os.replace(src, dst)
            return
        except Exception as exc:
            last = exc
            time.sleep(0.15 * (i + 1))
    raise last


def _recover_stale_temps_locked(source: str, category: str, directory: Path, state: dict, key: str) -> int:
    """修复上次中断留下的 .reorder-*.tmp：按里面的会话 id 恢复成正式 .md 文件名"""
    recovered = 0
    try:
        entries = list(directory.iterdir())
    except FileNotFoundError:
        return 0
    files_map = state.get("files", {}).get(key) or {}
    for p in entries:
        if not p.is_file():
            continue
        if not (p.name.startswith(".reorder-") and p.name.endswith(".tmp")):
            continue
        cid = parse_id_from_md(source, p)
        if not cid:
            # 读不出 id：至少改成 md 保留内容，避免丢
            try:
                os.replace(p, directory / (p.name.lstrip(".") + ".md"))
            except Exception:
                pass
            continue
        target = files_map.get(cid)
        target_path = directory / target if target else None
        if target and not target_path.exists():
            try:
                os.replace(p, target_path)
                recovered += 1
                continue
            except Exception:
                pass
        # 兜底：从 md 第一行标题起个名
        title = "未命名对话"
        try:
            head = p.read_text(encoding="utf-8", errors="ignore")[:300]
            m = re.search(r"^#\s+(.+)$", head, re.M)
            if m:
                title = sanitize_title(m.group(1))
        except Exception:
            pass
        candidate = f"999999 {title}.md"
        n = 2
        while (directory / candidate).exists():
            candidate = f"999999 {title}-{n}.md"
            n += 1
        try:
            os.replace(p, directory / candidate)
            recovered += 1
        except Exception:
            pass
    return recovered


def apply_order_locked(state: dict, source: str, recent_ids, category: str = "main"):
    """把 recent_ids 按顺序置顶（其余保持原相对顺序），并把目录里的 md 按新顺序整体重排编号。
    两阶段改名；任何一步失败都会把已改的文件全部还原回原名，并在下次扫描时自动恢复残留 .tmp。"""
    key = track_key(source, category)
    directory = source_dir(source, category)
    directory.mkdir(parents=True, exist_ok=True)
    _recover_stale_temps_locked(source, category, directory, state, key)
    order, files_map = ensure_order_locked(state, source, category)
    recent = []
    seen = set()
    for raw in recent_ids or []:
        cid = str(raw).strip()
        if cid and cid not in seen:
            recent.append(cid)
            seen.add(cid)
    merged = recent + [cid for cid in order if cid not in seen] if recent else list(order)

    moves = []
    new_files = {}
    for idx, cid in enumerate(merged):
        old_name = files_map.get(cid)
        if not old_name:
            continue  # 还没写盘的新会话，等 /save
        new_name = f"{idx + 1:03d} {title_from_filename(old_name)}.md"
        new_files[cid] = new_name
        if new_name != old_name:
            moves.append((old_name, new_name))

    targets = [m[1] for m in moves]
    if len(set(targets)) != len(targets):
        raise RuntimeError("重排目标文件名冲突")
    old_names = set(m[0] for m in moves)
    for _old, new_name in moves:
        if (directory / new_name).exists() and new_name not in old_names:
            raise RuntimeError(f"目标文件已存在且不在本次改名集合中：{new_name}")

    staged = []  # (tmp_path, old_name, new_name)
    try:
        for i, (old_name, new_name) in enumerate(moves):
            tmp = directory / f".reorder-{os.getpid()}-{i}-{uuid.uuid4().hex[:8]}.tmp"
            _replace_retry(directory / old_name, tmp)
            staged.append((tmp, old_name, new_name))
        for tmp, _old_name, new_name in staged:
            _replace_retry(tmp, directory / new_name)
    except Exception:
        # 完整回滚：staged 里的文件要么还在 tmp，要么已经改名成 new_name → 都还原为 old_name
        for tmp, old_name, new_name in reversed(staged):
            try:
                if tmp.exists():
                    os.replace(tmp, directory / old_name)
                elif (directory / new_name).exists() and not (directory / old_name).exists():
                    os.replace(directory / new_name, directory / old_name)
            except Exception:
                pass
        raise

    state["orders"][key] = merged
    state["files"][key] = new_files
    save_state(state)
    return merged, new_files


# ---------------------------------------------------------------- core ops

def validate_image_rel(source: str, rel: str):
    rel = str(rel or "").replace("\\", "/")
    parts = rel.split("/")
    if len(parts) < 3 or parts[0] != "images":
        return None
    if any(p in ("", ".", "..") for p in parts) or ":" in rel:
        return None
    return parts


def op_save(body: dict) -> dict:
    source = str(body.get("source") or "")
    if source not in SOURCES:
        return {"ok": False, "error": "unknown source"}
    category = normalize_category(source, body.get("category"))
    if not category:
        return {"ok": False, "error": "bad category"}
    key = track_key(source, category)
    conv_id = str(body.get("id") or "")
    title = sanitize_title(body.get("title") or "")
    markdown = str(body.get("markdown") or "")
    images = body.get("images") or []
    recent = body.get("recent")
    directory = source_dir(source, category)

    with LOCK:
        state = load_state()
        if isinstance(recent, list) and recent:
            order, files_map = apply_order_locked(state, source, recent, category)
        else:
            order, files_map = ensure_order_locked(state, source, category)
        directory.mkdir(parents=True, exist_ok=True)

        if conv_id and conv_id in files_map and (directory / files_map[conv_id]).exists():
            return {
                "ok": True,
                "skipped": True,
                "number": filename_number(files_map[conv_id]),
                "file": files_map[conv_id],
                "category": category,
            }

        if conv_id:
            if conv_id not in order:
                order, files_map = apply_order_locked(state, source, [conv_id], category)
            number = order.index(conv_id) + 1
        else:
            number = len(order) + 1
            conv_id = f"__anon_{uuid.uuid4().hex[:12]}"
            order.append(conv_id)
            state["orders"][key] = order

        prefix = f"{number:03d}"
        saved_images = 0
        for img in images:
            if not isinstance(img, dict):
                continue
            parts = validate_image_rel(source, img.get("rel") or "")
            if not parts:
                continue
            try:
                data = base64.b64decode(img.get("base64") or "")
            except Exception:
                continue
            if not data:
                continue
            atomic_write_bytes(directory.joinpath(*parts), data)
            saved_images += 1

        filename = f"{prefix} {title}.md"
        atomic_write_bytes(directory / filename, markdown.encode("utf-8"))
        files_map[conv_id] = filename
        state["files"][key] = files_map
        state["orders"][key] = order
        save_state(state)

    append_event({
        "type": "save", "source": source, "category": category, "id": conv_id, "title": title,
        "file": filename, "number": number, "images": saved_images,
        "bytes": len(markdown.encode("utf-8")),
    })
    return {"ok": True, "skipped": False, "number": number, "file": filename, "category": category}


def op_reorder(body: dict) -> dict:
    source = str(body.get("source") or "")
    if source not in SOURCES:
        return {"ok": False, "error": "unknown source"}
    category = normalize_category(source, body.get("category"))
    if not category:
        return {"ok": False, "error": "bad category"}
    ids = body.get("ids") or []
    if not isinstance(ids, list):
        return {"ok": False, "error": "bad ids"}
    with LOCK:
        state = load_state()
        merged, _files = apply_order_locked(state, source, ids, category)
    append_event({"type": "reorder", "source": source, "category": category, "recent": len(ids), "total": len(merged)})
    return {"ok": True, "count": len(merged), "category": category}


def op_move_conversation(body: dict) -> dict:
    """把某条豆包会话在 主目录 / 置顶归档 / 项目归档 之间移动（含 md 与 images/<id>/）"""
    source = str(body.get("source") or "")
    if source != "doubao":
        return {"ok": False, "error": "only doubao supports categories"}
    conv_id = str(body.get("id") or "")
    if not conv_id:
        return {"ok": False, "error": "missing id"}
    category = normalize_category(source, body.get("category") or "main")
    if not category:
        return {"ok": False, "error": "bad category"}
    with LOCK:
        state = load_state()
        cur = None
        for c in _DOUBAO_CATS:
            ensure_order_locked(state, source, c)
            if conv_id in (state["files"].get(track_key(source, c)) or {}):
                cur = c
                break
        if cur is None:
            return {"ok": False, "error": "not found in local database"}
        if cur == category:
            return {"ok": True, "skipped": True, "from": cur, "category": category}

        old_key = track_key(source, cur)
        new_key = track_key(source, category)
        old_files = state["files"][old_key]
        old_name = old_files[conv_id]
        title = title_from_filename(old_name)
        old_dir = source_dir(source, cur)
        new_dir = source_dir(source, category)
        new_dir.mkdir(parents=True, exist_ok=True)

        # 图片目录一起搬
        src_img = old_dir / "images" / conv_id
        if src_img.exists():
            dst_img = new_dir / "images" / conv_id
            dst_img.parent.mkdir(parents=True, exist_ok=True)
            if dst_img.exists():
                shutil.rmtree(dst_img)
            shutil.move(str(src_img), str(dst_img))

        moved_name = old_name
        target = new_dir / moved_name
        if target.exists():
            moved_name = f"99999999 {title}.md"
            target = new_dir / moved_name
            while target.exists():
                moved_name = f"99999999 {title}-{uuid.uuid4().hex[:6]}.md"
                target = new_dir / moved_name
        shutil.move(str(old_dir / old_name), str(target))
        old_files.pop(conv_id, None)

        # 旧轨道重排（补齐编号空档）
        old_order = [cid for cid in (state["orders"].get(old_key) or []) if cid != conv_id]
        apply_order_locked(state, source, old_order, cur)

        # 新轨道：重新扫盘纳入刚才移入的文件，接在末尾后重排
        new_order, _new_files = ensure_order_locked(state, source, category)
        new_order = [cid for cid in new_order if cid != conv_id] + [conv_id]
        merged, new_files = apply_order_locked(state, source, new_order, category)
        number = merged.index(conv_id) + 1

    append_event({"type": "move", "source": source, "id": conv_id, "from": cur, "to": category})
    return {
        "ok": True, "skipped": False, "from": cur, "category": category,
        "number": number, "file": new_files.get(conv_id),
    }


def op_event(body: dict) -> dict:
    source = str(body.get("source") or "")
    if source not in SOURCES:
        return {"ok": False, "error": "unknown source"}
    etype = str(body.get("type") or "")
    ts = now_ms()
    with LOCK:
        state = load_state()
        run = state["runs"].get(source) or {}

        if etype == "start":
            run = {
                "runId": str(body.get("runId") or ""),
                "status": "running",
                "trigger": str(body.get("trigger") or ""),
                "commandId": body.get("commandId"),
                "startedAt": ts,
                "finishedAt": None,
                "added": 0,
                "failed": 0,
                "message": "",
                "results": [],
            }
            pend = state["pending"].get(source)
            if pend and body.get("commandId") and pend.get("id") == body.get("commandId"):
                state["pending"][source] = None
        elif etype == "progress":
            if not run:
                run = {"runId": str(body.get("runId") or ""), "status": "running",
                       "trigger": str(body.get("trigger") or ""), "startedAt": ts}
            run["message"] = str(body.get("message") or run.get("message") or "")
            if body.get("results") is not None:
                run["results"] = body.get("results")
        elif etype in ("done", "error"):
            if not run or (body.get("runId") and run.get("runId") != body.get("runId")):
                run = {
                    "runId": str(body.get("runId") or ""),
                    "trigger": str(body.get("trigger") or ""),
                    "commandId": body.get("commandId"),
                    "startedAt": ts,
                }
            run.update({
                "status": "error" if etype == "error" else "done",
                "finishedAt": ts,
                "added": int(body.get("added") or 0),
                "failed": int(body.get("failed") or 0),
                "message": str(body.get("message") or ""),
            })
            if body.get("results") is not None:
                run["results"] = body.get("results")
            pend = state["pending"].get(source)
            if pend and body.get("commandId") and pend.get("id") == body.get("commandId"):
                state["pending"][source] = None
        else:
            run["message"] = str(body.get("message") or "")

        state["runs"][source] = run
        if etype in ("start", "done", "error"):
            hist = state.get("history") or []
            hist.append({"source": source, "type": etype, "ts": ts,
                         "message": run.get("message", ""), "added": run.get("added", 0),
                         "trigger": run.get("trigger", "")})
            state["history"] = hist[-60:]
        save_state(state)
    append_event({"type": f"event:{etype}", "source": source,
                  "runId": body.get("runId"), "trigger": body.get("trigger"),
                  "added": body.get("added"), "message": body.get("message")})
    return {"ok": True}


def op_status() -> dict:
    with LOCK:
        state = load_state()
        server_ts = now_ms()
        sources = {}
        for src in SOURCES:
            pend = state["pending"].get(src)
            if pend and server_ts - int(pend.get("ts") or 0) > PENDING_TTL_MS:
                pend = None
            key = track_key(src, "main")
            files_map = state.get("files", {}).get(key) or {}
            order = state.get("orders", {}).get(key) or []
            last_files = [files_map[cid] for cid in order[:5] if cid in files_map]
            runs = [h for h in state.get("history", []) if h.get("source") == src][-5:]
            entry = {
                "run": state["runs"].get(src),
                "pending": pend,
                "history": runs,
                "count": len(files_map),
                "orderHead": order[:10],
                "lastFiles": last_files,
                "dir": str(source_dir(src, "main")),
            }
            if src == "doubao":
                archives = {}
                for cat in ("pinned", "project"):
                    ck = track_key(src, cat)
                    cf = state.get("files", {}).get(ck) or {}
                    archives[cat] = {
                        "count": len(cf),
                        "dir": str(source_dir(src, cat)),
                        "recentFiles": [cf[cid] for cid in (state.get("orders", {}).get(ck) or [])[:5] if cid in cf],
                    }
                entry["archives"] = archives
            sources[src] = entry
        recent_events = []
        try:
            with EVENT_LOG.open("r", encoding="utf-8") as fh:
                lines = fh.readlines()[-60:]
            for line in lines:
                line = line.strip()
                if not line:
                    continue
                try:
                    recent_events.append(json.loads(line))
                except Exception:
                    pass
        except Exception:
            pass
        return {"ok": True, "serverTime": server_ts, "port": PORT,
                "dbRoot": str(DB_ROOT), "dirs": {"gemini": str(source_dir("gemini")),
                                                 "doubao": str(source_dir("doubao"))},
                "sources": sources, "recentEvents": recent_events[-40:]}


def op_open_folder(body: dict) -> dict:
    source = str(body.get("source") or "")
    if source not in SOURCES:
        return {"ok": False, "error": "unknown source"}
    category = normalize_category(source, body.get("category")) or "main"
    directory = source_dir(source, category)
    directory.mkdir(parents=True, exist_ok=True)
    if os.name == "nt":
        os.startfile(str(directory))  # noqa: S606 - 由用户在主控台点击触发，打开资源管理器
    return {"ok": True, "dir": str(directory)}


def op_known(source: str, category: str | None = None) -> dict:
    """直接扫描本地数据库目录里的 md（从「会话链接」解析会话 id），返回已收录会话 id（按当前文件编号顺序）。"""
    if source not in SOURCES:
        return {"ok": False, "error": "unknown source"}
    cat = normalize_category(source, category)
    if not cat:
        return {"ok": False, "error": "bad category"}
    with LOCK:
        files = scan_files(source, cat)
        ids = sorted(files.keys(), key=lambda cid: filename_number(files.get(cid, "")))
        return {
            "ok": True,
            "source": source,
            "category": cat,
            "count": len(ids),
            "ids": ids,
            "dir": str(source_dir(source, cat)),
        }


def op_state(source: str, category: str | None = None) -> dict:
    if source not in SOURCES:
        return {"ok": False, "error": "unknown source"}
    cat = normalize_category(source, category)
    if not cat:
        return {"ok": False, "error": "bad category"}
    return {"ok": True, "source": source, "category": cat,
            "nextNumber": scan_next_number(source_dir(source, cat))}


def config_info() -> dict:
    return {
        "ok": True,
        "dbRoot": str(DB_ROOT),
        "geminiDir": str(source_dir("gemini", "main")),
        "doubaoDir": str(source_dir("doubao", "main")),
        "overrides": {"gemini": bool(GEMINI_DIR_OVERRIDE), "doubao": bool(DOUBAO_DIR_OVERRIDE)},
        "sources": {
            "gemini": {"dir": str(source_dir("gemini", "main"))},
            "doubao": {
                "dir": str(source_dir("doubao", "main")),
                "pinnedDir": str(source_dir("doubao", "pinned")),
                "projectDir": str(source_dir("doubao", "project")),
            },
        },
    }


def _rebuild_tracks(tracks) -> None:
    """某个源换了目录后：清该源轨道缓存/状态，并按新目录重新扫描建立 orders/files"""
    global _INDEX_CACHE
    with LOCK:
        cache = load_index_cache()
        for key in tracks:
            cache.setdefault("tracks", {}).pop(key, None)
        save_index_cache()
        state = load_state()
        for key in tracks:
            state["orders"][key] = []
            state["files"][key] = {}
        save_state(state)
        for key in tracks:
            if ":" in key:
                src, cat = key.split(":", 1)
            else:
                src, cat = key, "main"
            try:
                source_dir(src, cat).mkdir(parents=True, exist_ok=True)
                ensure_order_locked(state, src, cat)
            except Exception:
                pass
        save_state(state)


def _write_config() -> None:
    if os.environ.get("AI_CHAT_SYNC_DB") and not os.environ.get("AI_CHAT_SYNC_CONFIG"):
        return
    try:
        data = {"dbRoot": str(DB_ROOT)}
        if GEMINI_DIR_OVERRIDE:
            data["geminiDir"] = str(GEMINI_DIR_OVERRIDE)
        if DOUBAO_DIR_OVERRIDE:
            data["doubaoDir"] = str(DOUBAO_DIR_OVERRIDE)
        CONFIG_PATH.parent.mkdir(parents=True, exist_ok=True)
        CONFIG_PATH.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    except Exception:
        pass


def _norm_dir(val):
    raw = str(val or "").strip().strip('"').strip("'")
    if not raw:
        return None
    return Path(raw).expanduser()


def update_config(body: dict) -> dict:
    """改 dbRoot（根目录）或 geminiDir / doubaoDir（单独覆盖某个源的目录；传空字符串恢复默认推导）"""
    global DB_ROOT, GEMINI_DIR_OVERRIDE, DOUBAO_DIR_OVERRIDE
    tracks = set()
    if "dbRoot" in body:
        p = _norm_dir(body.get("dbRoot"))
        if p is None:
            return {"ok": False, "error": "空路径"}
        try:
            p.mkdir(parents=True, exist_ok=True)
        except Exception as exc:
            return {"ok": False, "error": f"无法创建/访问文件夹：{exc}"}
        with LOCK:
            if p != DB_ROOT:
                DB_ROOT = p
                if not GEMINI_DIR_OVERRIDE:
                    tracks.add("gemini")
                if not DOUBAO_DIR_OVERRIDE:
                    tracks.update(["doubao", "doubao:pinned", "doubao:project"])
    if "geminiDir" in body:
        p = _norm_dir(body.get("geminiDir"))
        if p is not None:
            try:
                p.mkdir(parents=True, exist_ok=True)
            except Exception as exc:
                return {"ok": False, "error": f"无法创建/访问文件夹：{exc}"}
        with LOCK:
            GEMINI_DIR_OVERRIDE = p
            tracks.add("gemini")
    if "doubaoDir" in body:
        p = _norm_dir(body.get("doubaoDir"))
        if p is not None:
            try:
                p.mkdir(parents=True, exist_ok=True)
            except Exception as exc:
                return {"ok": False, "error": f"无法创建/访问文件夹：{exc}"}
        with LOCK:
            DOUBAO_DIR_OVERRIDE = p
            tracks.update(["doubao", "doubao:pinned", "doubao:project"])
    with LOCK:
        _write_config()
        if tracks:
            _rebuild_tracks(tracks)
    append_event({
        "type": "config", "dbRoot": str(DB_ROOT),
        "geminiDir": str(GEMINI_DIR_OVERRIDE or ""),
        "doubaoDir": str(DOUBAO_DIR_OVERRIDE or ""),
        "tracks": sorted(tracks),
    })
    return config_info()


def select_folder_dialog(target: str = "root") -> dict:
    """弹 Windows 原生文件夹选择对话框（用户在主控台点击触发）；target: root / gemini / doubao"""
    if os.name != "nt":
        return {"ok": False, "error": "仅支持 Windows"}
    desc = {
        "gemini": "选择 Gemini 对话目录",
        "doubao": "选择豆包对话目录",
    }.get(target, "选择 AI 对话数据库根目录")
    ps = (
        "$OutputEncoding = [Console]::OutputEncoding = [Text.Encoding]::UTF8;"
        "Add-Type -AssemblyName System.Windows.Forms;"
        "$d = New-Object System.Windows.Forms.FolderBrowserDialog;"
        f"$d.Description = '{desc}';"
        "$d.ShowNewFolderButton = $true;"
        "if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $d.SelectedPath }"
    )
    try:
        out = subprocess.run(
            ["powershell", "-NoProfile", "-STA", "-Command", ps],
            capture_output=True, text=True, timeout=600,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            encoding="utf-8", errors="replace",
        )
    except Exception as exc:
        return {"ok": False, "error": str(exc)}
    lines = [ln.strip() for ln in (out.stdout or "").splitlines() if ln.strip()]
    if not lines:
        return {"ok": False, "cancelled": True}
    chosen = lines[-1]
    if target == "gemini":
        return update_config({"geminiDir": chosen})
    if target == "doubao":
        return update_config({"doubaoDir": chosen})
    return update_config({"dbRoot": chosen})


def op_trigger(source: str) -> dict:
    targets = list(SOURCES) if source in ("all", "", None) else [source]
    for src in targets:
        if src not in SOURCES:
            return {"ok": False, "error": "unknown source"}
    ts = now_ms()
    pending = {}
    with LOCK:
        state = load_state()
        for src in targets:
            cmd = {"id": uuid.uuid4().hex[:16], "ts": ts, "trigger": "claude", "source": src}
            state["pending"][src] = cmd
            pending[src] = cmd
        save_state(state)
    append_event({"type": "trigger", "targets": targets})
    return {"ok": True, "pending": pending, "ts": ts}


# ---------------------------------------------------------------- http

class Handler(BaseHTTPRequestHandler):
    server_version = "AIChatSync/2.0"
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        pass

    def _origin_ok(self) -> bool:
        origin = self.headers.get("Origin") or ""
        if not origin:
            return True
        return origin.startswith("chrome-extension://")

    def _cors(self):
        origin = self.headers.get("Origin") or ""
        if origin.startswith("chrome-extension://"):
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type")

    def _send_json(self, code: int, obj: dict):
        data = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        try:
            self.send_response(code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self._cors()
            self.end_headers()
            self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _read_json(self) -> dict:
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except Exception:
            length = 0
        if length <= 0:
            return {}
        if length > 400 * 1024 * 1024:
            raise ValueError("payload too large")
        raw = self.rfile.read(length)
        try:
            obj = json.loads(raw.decode("utf-8"))
            return obj if isinstance(obj, dict) else {}
        except Exception:
            return {}

    def do_OPTIONS(self):
        if not self._origin_ok():
            return self._send_json(403, {"ok": False, "error": "forbidden origin"})
        self.send_response(204)
        self._cors()
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self):
        if not self._origin_ok():
            return self._send_json(403, {"ok": False, "error": "forbidden origin"})
        parsed = urlparse(self.path)
        path = parsed.path
        qs = parse_qs(parsed.query)
        try:
            if path == "/health":
                return self._send_json(200, {"ok": True, "name": "ai-chat-sync", "port": PORT,
                                             "dbRoot": str(DB_ROOT), "version": 2})
            if path == "/status":
                return self._send_json(200, op_status())
            if path == "/config":
                return self._send_json(200, config_info())
            if path == "/state":
                source = (qs.get("source") or [""])[0]
                category = (qs.get("category") or [None])[0]
                return self._send_json(200, op_state(source, category))
            if path == "/known":
                source = (qs.get("source") or [""])[0]
                category = (qs.get("category") or [None])[0]
                return self._send_json(200, op_known(source, category))
            if path == "/pending-command":
                source = (qs.get("source") or [""])[0]
                if source not in SOURCES:
                    return self._send_json(400, {"ok": False, "error": "unknown source"})
                with LOCK:
                    state = load_state()
                    pend = state["pending"].get(source)
                    if pend and now_ms() - int(pend.get("ts") or 0) > PENDING_TTL_MS:
                        state["pending"][source] = None
                        save_state(state)
                        pend = None
                return self._send_json(200, {"ok": True, "command": pend})
            return self._send_json(404, {"ok": False, "error": "not found"})
        except Exception as exc:
            return self._send_json(500, {"ok": False, "error": repr(exc)})

    def do_POST(self):
        if not self._origin_ok():
            return self._send_json(403, {"ok": False, "error": "forbidden origin"})
        parsed = urlparse(self.path)
        path = parsed.path
        try:
            body = self._read_json()
            if path == "/save":
                return self._send_json(200, op_save(body))
            if path == "/reorder":
                return self._send_json(200, op_reorder(body))
            if path == "/move-conversation":
                return self._send_json(200, op_move_conversation(body))
            if path == "/event":
                return self._send_json(200, op_event(body))
            if path == "/debug":
                try:
                    dbg = dict(body)
                    dbg["_receivedAt"] = time.strftime("%Y-%m-%dT%H:%M:%S")
                    tmp = (BASE_DIR / "debug_last.json.tmp")
                    tmp.write_text(json.dumps(dbg, ensure_ascii=False), encoding="utf-8")
                    os.replace(tmp, BASE_DIR / "debug_last.json")
                except Exception:
                    pass
                return self._send_json(200, {"ok": True})
            if path == "/open-folder":
                return self._send_json(200, op_open_folder(body))
            if path == "/config":
                return self._send_json(200, update_config(body))
            if path == "/select-folder":
                return self._send_json(200, select_folder_dialog(str(body.get("target") or "root")))
            if path == "/trigger":
                src = str(body.get("source") or "all")
                return self._send_json(200, op_trigger(src))
            if path == "/command-ack":
                src = str(body.get("source") or "")
                cid = body.get("commandId")
                if src not in SOURCES:
                    return self._send_json(400, {"ok": False, "error": "unknown source"})
                with LOCK:
                    state = load_state()
                    pend = state["pending"].get(src)
                    if pend and (not cid or pend.get("id") == cid):
                        state["pending"][src] = None
                        save_state(state)
                append_event({"type": "command-ack", "source": src, "commandId": cid})
                return self._send_json(200, {"ok": True})
            return self._send_json(404, {"ok": False, "error": "not found"})
        except Exception as exc:
            return self._send_json(500, {"ok": False, "error": repr(exc)})


# ---------------------------------------------------------------- CLI

def http_json(method: str, path: str, body: dict | None = None, timeout: float = 5.0):
    import urllib.request
    url = f"http://127.0.0.1:{PORT}{path}"
    data = None
    headers = {}
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def ensure_server() -> bool:
    try:
        if http_json("GET", "/health", timeout=1.0).get("ok"):
            return True
    except Exception:
        pass
    script = str(Path(__file__).resolve())
    exe = Path(sys.executable)
    pythonw = exe.with_name("pythonw.exe")
    argv = [str(pythonw if pythonw.exists() else exe), script, "serve"]
    flags = 0
    if os.name == "nt":
        flags = getattr(subprocess, "DETACHED_PROCESS", 0) | getattr(subprocess, "CREATE_NO_WINDOW", 0)
    try:
        subprocess.Popen(
            argv, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL, close_fds=True, creationflags=flags,
        )
    except Exception:
        return False
    deadline = time.time() + 6
    while time.time() < deadline:
        time.sleep(0.3)
        try:
            if http_json("GET", "/health", timeout=1.0).get("ok"):
                return True
        except Exception:
            pass
    return False


def fmt_run_line(source: str, st: dict, resolved: dict) -> str:
    name = "Gemini" if source == "gemini" else "豆包"
    run = st["sources"][source]["run"]
    if resolved.get(source) == "unresponsive":
        return (f"{name}：未响应 —— Chrome 可能没在运行，或扩展还没重载"
                f"（请在 chrome://extensions 点导出扩展的刷新按钮）")
    if not run:
        return f"{name}：没有运行记录"
    if run.get("status") == "running":
        return f"{name}：仍在运行 —— {run.get('message') or '处理中'}"
    if run.get("status") == "error":
        return f"{name}：失败 —— {run.get('message') or '未知错误'}"
    added = int(run.get("added") or 0)
    failed = int(run.get("failed") or 0)
    msg = run.get("message") or ""
    line = f"{name}：完成，新增 {added} 个" + (f"，失败 {failed} 个" if failed else "")
    if msg:
        line += f"（{msg}）"
    return line


def cmd_status() -> int:
    try:
        st = http_json("GET", "/status", timeout=3.0)
    except Exception:
        print("同步服务未运行（仅查询，不自动启动）。")
        return 1
    for src in SOURCES:
        run = st["sources"][src].get("run")
        pend = st["sources"][src].get("pending")
        name = "Gemini" if src == "gemini" else "豆包"
        print(f"== {name} ==")
        print(f"  待执行命令：{(pend or {}).get('id') or '无'}")
        if run:
            print(f"  最近一次：{run.get('status')} | 触发={run.get('trigger')} | 新增={run.get('added')} | 失败={run.get('failed')}")
            print(f"  说明：{run.get('message') or '-'}")
        else:
            print("  暂无运行记录")
        print(f"  主目录：{st['sources'][src].get('count', 0)} 个会话")
        if src == "doubao":
            arch = st["sources"][src].get("archives") or {}
            print(f"  归档：置顶 {arch.get('pinned', {}).get('count', 0)} 个 / 项目 {arch.get('project', {}).get('count', 0)} 个")
    return 0


def cmd_trigger(argv: list[str]) -> int:
    source = "all"
    wait = False
    timeout = 900
    start_timeout = 80
    i = 0
    while i < len(argv):
        a = argv[i]
        if a == "--source" and i + 1 < len(argv):
            source = argv[i + 1]; i += 2; continue
        if a == "--wait":
            wait = True; i += 1; continue
        if a == "--timeout" and i + 1 < len(argv):
            timeout = int(argv[i + 1]); i += 2; continue
        if a == "--start-timeout" and i + 1 < len(argv):
            start_timeout = int(argv[i + 1]); i += 2; continue
        i += 1

    if not ensure_server():
        print("无法启动本地同步服务（server.py）。")
        return 1
    targets = list(SOURCES) if source == "all" else [source]
    try:
        res = http_json("POST", "/trigger", {"source": source}, timeout=5.0)
    except Exception as exc:
        print(f"发送同步命令失败：{exc}")
        return 1
    if not res.get("ok"):
        print(f"服务返回错误：{res.get('error')}")
        return 1
    if not wait:
        print("已发送同步命令：" + "，".join(targets))
        return 0

    trigger_ts = int(res.get("ts") or now_ms())
    deadline = time.time() + timeout
    resolved = {}
    while time.time() < deadline:
        try:
            st = http_json("GET", "/status", timeout=3.0)
        except Exception:
            time.sleep(2)
            continue
        for src in targets:
            if src in resolved:
                continue
            run = st["sources"][src].get("run") or {}
            started = run.get("startedAt") and int(run.get("startedAt")) >= trigger_ts - 1500
            finished = run.get("finishedAt") and int(run.get("finishedAt")) >= trigger_ts - 500
            if started and finished and run.get("status") in ("done", "error"):
                resolved[src] = run.get("status")
            elif started and run.get("status") == "running":
                pass
            elif time.time() > (trigger_ts / 1000.0) + start_timeout and not started:
                resolved[src] = "unresponsive"
        if all(s in resolved for s in targets):
            break
        time.sleep(2)

    unresponded = [s for s in targets if resolved.get(s) == "unresponsive"]
    try:
        st = http_json("GET", "/status", timeout=3.0)
    except Exception:
        st = None
    if st:
        for src in targets:
            print(fmt_run_line(src, st, resolved))
    print(f"文件目录：{DB_ROOT}")
    return 2 if unresponded else 0


def cmd_serve() -> int:
    try:
        httpd = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    except OSError as exc:
        try:
            if http_json("GET", "/health", timeout=1.0).get("ok"):
                return 0
        except Exception:
            pass
        print(f"端口 {PORT} 绑定失败：{exc}")
        return 1
    httpd.daemon_threads = True
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        httpd.server_close()
    return 0


def main() -> int:
    try:
        sys.stdout.reconfigure(errors="replace")
        sys.stderr.reconfigure(errors="replace")
    except Exception:
        pass
    args = sys.argv[1:]
    cmd = args[0] if args else "serve"
    if cmd == "serve":
        return cmd_serve()
    if cmd == "trigger":
        return cmd_trigger(args[1:])
    if cmd == "status":
        return cmd_status()
    if cmd == "health":
        print(http_json("GET", "/health"))
        return 0
    print(__doc__)
    return 1


if __name__ == "__main__":
    sys.exit(main())
