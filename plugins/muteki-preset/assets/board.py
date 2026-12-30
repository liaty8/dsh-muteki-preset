#!/usr/bin/env python3
"""Muteki 黑板：工作区级、append-only 的作战事实图（按题隔离）。

参考 Project Muteki 的 Shared Graph：events 是唯一真相，facts / deadends /
flags 是折叠出来的视图；只有真实工具输出支持的结论才应该被写进来。

阶段 3 增强（按题隔离，防旧题污染）：
  - 每条记录带 challenge 维度，默认只读写 meta.current_challenge 指向的题。
  - `board.py use <题名>` 切题；`board.py current` 查看当前题。
  - `--all` 让 context / task list / review list / stats / search 跨题查看。
  - 新开一题前先 use 一个干净的名字（如 web-8080），旧题的 fact / deadend /
    task / flag / lane 就不会再被 muteki_run 当成当前题的证据或首解。
  - 旧库自动迁移：老记录统一归入 challenge='legacy'，不影响新题。

阶段 1 能力：
  - 证据门：fact / deadend 可挂 --artifact（muteki-core 插件捕获的工具执行
    证据 id）。校验不过直接拒写；没挂证据的结论记为 observation（观察），
    与带证据的 fact 分开显示，避免"猜的"被下一步当结论用。
  - 认领锁：claim / release / lanes，防止多个会话或子代理同时打同一目标。

用法：
    python board.py use web-8080
    python board.py current
    python board.py adopt f1,d3,g1 [--challenge web-8080]
    python board.py context [--all]
    python board.py fact "<标题>" "<增量结论>" --artifact a1x2y3-8f2a [--quote "原文片段"]
    python board.py fact "<标题>" "<尚未证实的观察>"
    python board.py deadend "<原因>" --tested "<范围>" --observed "<结果>" [--artifact ID] [--quote "原文片段"]
    python board.py flag "<flag>" [--source "..."] [--artifact ID] [--status candidate]
    python board.py flagstatus 1 --set accepted --verified-by "平台回显 correct"
    python board.py task add "<标题>" --detail "..." --priority 3
    python board.py task list [--status open|claimed|done|dropped|all] [--all]
    python board.py task claim 3 / task done 3 / task drop 3
    python board.py claim web-login --ttl 900 --note "SQL 注入验证"
    python board.py release web-login
    python board.py lanes
    python board.py review add --kind gap --note "缺少对 X 的验证" --target f3
    python board.py review list [--status open|resolved|all] [--all]
    python board.py review resolve 1
    python board.py artifact list [--limit N] / artifact show <id>
    python board.py search "<关键词>" [--all]
    python board.py read f3 / d2 / g1 / r1 / t2 / a2x2y3-8f2a / w1
    python board.py stats [--all]
    python board.py report [--json] [--challenge web-8080] [--all]
    python board.py writeup add "<小标题>" "<人话说明>" --image <截图路径> [--url <URL>]
    python board.py writeup list / show w1 / del w1
    python board.py writeup build [--title T] [--intro "..."] [--out path] [--format docx|md]
        # 默认生成 Word 文档 writeup-<题>.docx（图片内嵌、图注居中）；--format md 才出 Markdown

数据库默认在工作目录的 .muteki-board/board.db，可用 MUTEKI_BOARD_DB 覆盖；
当前题可用 MUTEKI_CHALLENGE 覆盖（优先于 meta 里的值）。
证据目录优先级：MUTEKI_ARTIFACT_DIR > 安装配置 ~/.dsh-muteki/config.json 的 storage_dir
> 内置默认 ~/.dsh-muteki/artifacts。配置文件由 install.ps1 生成（可用 MUTEKI_CONFIG 指向别处），
必须与 muteki-core 插件的 artifactDir 一致，否则证据门找不到索引。
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import sqlite3
import stat
import struct
import sys
import time
import zipfile
from datetime import datetime, timedelta, timezone
from pathlib import Path
from xml.sax.saxutils import escape as _sax_escape

__version__ = "1.17.0"

SCHEMA = """
CREATE TABLE IF NOT EXISTS events (
    id      INTEGER PRIMARY KEY AUTOINCREMENT,
    ts      TEXT NOT NULL,
    kind    TEXT NOT NULL,
    payload TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS facts (
    id            INTEGER PRIMARY KEY,
    challenge     TEXT NOT NULL DEFAULT 'default',
    title         TEXT NOT NULL,
    content       TEXT NOT NULL,
    evidence      TEXT,
    artifacts     TEXT NOT NULL DEFAULT '[]',
    level         TEXT NOT NULL DEFAULT 'fact',
    superseded_by INTEGER,
    created_at    TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS deadends (
    id         INTEGER PRIMARY KEY,
    challenge  TEXT NOT NULL DEFAULT 'default',
    reason     TEXT NOT NULL,
    tested     TEXT,
    observed   TEXT,
    artifacts  TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS flags (
    id         INTEGER PRIMARY KEY,
    challenge  TEXT NOT NULL DEFAULT 'default',
    value      TEXT NOT NULL,
    source     TEXT,
    created_at TEXT NOT NULL,
    artifacts  TEXT NOT NULL DEFAULT '[]',
    status     TEXT NOT NULL DEFAULT 'candidate',
    verified_by TEXT,
    note       TEXT,
    UNIQUE(challenge, value)
);
CREATE TABLE IF NOT EXISTS claims (
    challenge   TEXT NOT NULL DEFAULT 'default',
    lane        TEXT NOT NULL,
    owner       TEXT NOT NULL,
    note        TEXT,
    ttl_seconds INTEGER NOT NULL,
    created_at  TEXT NOT NULL,
    expires_at  INTEGER NOT NULL,
    PRIMARY KEY (challenge, lane)
);
CREATE TABLE IF NOT EXISTS tasks (
    id         INTEGER PRIMARY KEY,
    challenge  TEXT NOT NULL DEFAULT 'default',
    title      TEXT NOT NULL,
    detail     TEXT,
    status     TEXT NOT NULL DEFAULT 'open',
    owner      TEXT,
    priority   INTEGER NOT NULL DEFAULT 2,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    lane       TEXT
);
CREATE TABLE IF NOT EXISTS reviews (
    id         INTEGER PRIMARY KEY,
    challenge  TEXT NOT NULL DEFAULT 'default',
    kind       TEXT NOT NULL,
    target     TEXT,
    note       TEXT NOT NULL,
    status     TEXT NOT NULL DEFAULT 'open',
    created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS edges (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    challenge  TEXT NOT NULL DEFAULT 'default',
    src        TEXT NOT NULL,
    dst        TEXT NOT NULL,
    kind       TEXT NOT NULL,
    note       TEXT,
    created_at TEXT NOT NULL,
    UNIQUE(challenge, src, dst, kind)
);
CREATE TABLE IF NOT EXISTS writeup_steps (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    challenge  TEXT NOT NULL DEFAULT 'default',
    title      TEXT NOT NULL,
    body       TEXT,
    url        TEXT,
    images     TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL
);
"""


def now() -> str:
    return datetime.now().astimezone().strftime("%Y-%m-%d %H:%M:%S")


def db_path() -> Path:
    override = os.environ.get("MUTEKI_BOARD_DB")
    if override:
        return Path(override).expanduser().resolve()
    return (Path.cwd() / ".muteki-board" / "board.db").resolve()


def config_file() -> Path:
    """安装时生成的配置文件（install.ps1 写入）。可用 MUTEKI_CONFIG 覆盖。"""
    override = os.environ.get("MUTEKI_CONFIG")
    if override:
        return Path(override).expanduser().resolve()
    return (Path.home() / ".dsh-muteki" / "config.json").resolve()


def load_config() -> dict:
    """读配置；缺失/损坏都静默回退到内置默认（utf-8-sig 容忍 BOM）。"""
    try:
        data = json.loads(config_file().read_text(encoding="utf-8-sig"))
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def artifact_dir() -> Path:
    """证据目录优先级：MUTEKI_ARTIFACT_DIR > config.json 的 storage_dir > 内置默认。

    A3：此前只有「环境变量 > 内置默认」，install.ps1 自定义 -StorageDir 时
    插件写到自定义目录、board.py 却去内置默认找索引，证据门必然失败。
    """
    override = os.environ.get("MUTEKI_ARTIFACT_DIR")
    if override:
        return Path(override).expanduser().resolve()
    cfg = load_config()
    value = cfg.get("storage_dir") or cfg.get("artifact_dir")
    if value:
        return Path(str(value)).expanduser().resolve()
    return (Path.home() / ".dsh-muteki" / "artifacts").resolve()


def artifact_index_path() -> Path:
    return artifact_dir() / "index.jsonl"


def load_artifact_index() -> dict[str, dict]:
    """读取 muteki-core 插件写的索引（一行一个 JSON，坏行跳过）。"""
    path = artifact_index_path()
    out: dict[str, dict] = {}
    try:
        with path.open("r", encoding="utf-8", errors="replace") as handle:
            for line in handle:
                line = line.strip()
                if not line:
                    continue
                try:
                    item = json.loads(line)
                except Exception:
                    continue
                aid = str(item.get("id") or "")
                if aid:
                    out[aid] = item
    except FileNotFoundError:
        pass
    return out


def connect() -> sqlite3.Connection:
    path = db_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(path), timeout=30)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA busy_timeout=30000")
    conn.executescript(SCHEMA)
    _migrate(conn)
    conn.commit()
    return conn


def _columns(conn: sqlite3.Connection, table: str) -> set[str]:
    try:
        rows = conn.execute(f"PRAGMA table_info({table})").fetchall()
    except sqlite3.Error:
        return set()
    return {str(row["name"]) for row in rows}


def _migrate(conn: sqlite3.Connection) -> None:
    """旧库迁移：补 challenge 维度和历史列；旧记录归入 legacy。"""
    # 1) facts 的历史列（artifacts / level）
    fact_cols = _columns(conn, "facts")
    if fact_cols and "artifacts" not in fact_cols:
        conn.execute("ALTER TABLE facts ADD COLUMN artifacts TEXT NOT NULL DEFAULT '[]'")
    if fact_cols and "level" not in fact_cols:
        conn.execute("ALTER TABLE facts ADD COLUMN level TEXT NOT NULL DEFAULT 'fact'")
        conn.execute(
            "UPDATE facts SET level='observation' "
            "WHERE (artifacts IS NULL OR artifacts='[]') AND (evidence IS NULL OR evidence='')"
        )
    if "artifacts" not in _columns(conn, "deadends"):
        conn.execute("ALTER TABLE deadends ADD COLUMN artifacts TEXT NOT NULL DEFAULT '[]'")

    # 2) 普通表补 challenge 列；旧数据统一归 legacy
    for table in ("facts", "deadends", "tasks", "reviews"):
        cols = _columns(conn, table)
        if cols and "challenge" not in cols:
            conn.execute(
                f"ALTER TABLE {table} ADD COLUMN challenge TEXT NOT NULL DEFAULT 'legacy'"
            )
    task_cols = _columns(conn, "tasks")
    if task_cols and "lane" not in task_cols:
        conn.execute("ALTER TABLE tasks ADD COLUMN lane TEXT")

    # 3) flags / claims 需要 (challenge, ...) 复合唯一，旧表重建
    flag_cols = _columns(conn, "flags")
    if flag_cols and "challenge" not in flag_cols:
        conn.execute("ALTER TABLE flags RENAME TO flags_old")
        conn.execute(
            """CREATE TABLE flags (
                id         INTEGER PRIMARY KEY,
                challenge  TEXT NOT NULL DEFAULT 'default',
                value      TEXT NOT NULL,
                source     TEXT,
                created_at TEXT NOT NULL,
                artifacts  TEXT NOT NULL DEFAULT '[]',
                status     TEXT NOT NULL DEFAULT 'candidate',
                verified_by TEXT,
                note       TEXT,
                UNIQUE(challenge, value)
            )"""
        )
        conn.execute(
            "INSERT INTO flags (id, challenge, value, source, created_at) "
            "SELECT id, 'legacy', value, source, created_at FROM flags_old"
        )
        conn.execute("DROP TABLE flags_old")
        flag_cols = _columns(conn, "flags")

    # 3b) flags 的证据与验证状态列（A4）：旧库补列，已有 flag 默认 candidate
    if flag_cols:
        if "artifacts" not in flag_cols:
            conn.execute("ALTER TABLE flags ADD COLUMN artifacts TEXT NOT NULL DEFAULT '[]'")
        if "status" not in flag_cols:
            conn.execute("ALTER TABLE flags ADD COLUMN status TEXT NOT NULL DEFAULT 'candidate'")
        if "verified_by" not in flag_cols:
            conn.execute("ALTER TABLE flags ADD COLUMN verified_by TEXT")
        if "note" not in flag_cols:
            conn.execute("ALTER TABLE flags ADD COLUMN note TEXT")
    claim_cols = _columns(conn, "claims")
    if claim_cols and "challenge" not in claim_cols:
        conn.execute("ALTER TABLE claims RENAME TO claims_old")
        conn.execute(
            """CREATE TABLE claims (
                challenge   TEXT NOT NULL DEFAULT 'default',
                lane        TEXT NOT NULL,
                owner       TEXT NOT NULL,
                note        TEXT,
                ttl_seconds INTEGER NOT NULL,
                created_at  TEXT NOT NULL,
                expires_at  INTEGER NOT NULL,
                PRIMARY KEY (challenge, lane)
            )"""
        )
        conn.execute(
            "INSERT INTO claims (challenge, lane, owner, note, ttl_seconds, created_at, expires_at) "
            "SELECT 'legacy', lane, owner, note, ttl_seconds, created_at, expires_at FROM claims_old"
        )
        conn.execute("DROP TABLE claims_old")

    # 4) meta 初始化
    conn.execute("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
    conn.execute(
        "INSERT OR IGNORE INTO meta (key, value) VALUES ('current_challenge', 'default')"
    )


def current_session_id() -> str:
    """本进程所属 DSH 会话 id：编排器显式传 MUTEKI_SESSION_ID，shell 工具由宿主注入 DSH_SESSION_ID。"""
    for key in ("MUTEKI_SESSION_ID", "DSH_SESSION_ID"):
        value = os.environ.get(key)
        if value and value.strip():
            return value.strip()
    return ""


def current_challenge(conn: sqlite3.Connection) -> str:
    env = os.environ.get("MUTEKI_CHALLENGE")
    if env and env.strip():
        return env.strip()
    sid = current_session_id()
    if sid:
        row = conn.execute(
            "SELECT value FROM meta WHERE key=?", (f"current_challenge:session:{sid}",)
        ).fetchone()
        if row:
            return str(row["value"])
    row = conn.execute(
        "SELECT value FROM meta WHERE key='current_challenge'"
    ).fetchone()
    return str(row["value"]) if row else "default"


def set_challenge(conn: sqlite3.Connection, name: str) -> None:
    sid = current_session_id()
    if sid:
        conn.execute(
            "INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)",
            (f"current_challenge:session:{sid}", name),
        )
    # 仍写全局键：给没有会话环境变量的手动 CLI / 旧调用方兜底；会话内读取优先自己的键。
    conn.execute(
        "INSERT OR REPLACE INTO meta (key, value) VALUES ('current_challenge', ?)",
        (name,),
    )
    record(
        conn,
        "challenge_switched",
        {"challenge": name, **({"session": sid} if sid else {})},
    )


def _scope(conn: sqlite3.Connection, all_flag: bool = False) -> tuple[str, list]:
    """返回 SQL 片段与参数：默认只查当前题；all=True 时跨题。"""
    if all_flag:
        return "", []
    return " AND challenge = ?", [current_challenge(conn)]


def record(conn: sqlite3.Connection, kind: str, payload: dict) -> None:
    """写一条事件。

    兜底：payload 缺 `challenge` 时自动补当前题。report 与按题审计都用
    `payload["challenge"]` 过滤，缺字段的事件会「写进了库却永远不上时间线」
    （v1.5.0 的 adopted 就是这样）。调用方显式给出的 challenge 优先，不被覆盖
    ——例如 `adopt --challenge 别的题` 必须记目标题，而不是当前题。
    """
    if "challenge" not in payload:
        payload = {**payload, "challenge": current_challenge(conn)}
    conn.execute(
        "INSERT INTO events (ts, kind, payload) VALUES (?, ?, ?)",
        (now(), kind, json.dumps(payload, ensure_ascii=False)),
    )


def commit_with_event(conn: sqlite3.Connection, kind: str, payload: dict) -> None:
    """把「写事件」与「提交」绑在一起。

    历史缺陷（v1.0.13 之前）：task / review 的各动作先 conn.commit() 再 record()，
    事件 INSERT 落在一个从未提交的事务里，进程退出即回滚，导致 events 表缺失
    全部 task_* / review_* 事件。所有写操作统一走本函数，杜绝再次写反。
    """
    record(conn, kind, payload)
    conn.commit()


def short(text: str, limit: int = 400) -> str:
    text = " ".join(str(text or "").split())
    return text if len(text) <= limit else text[: limit - 1] + "…"


def parse_artifacts(args: argparse.Namespace) -> list[str]:
    raw = getattr(args, "artifact", None) or []
    out: list[str] = []
    for item in raw:
        for piece in str(item).replace(",", " ").split():
            piece = piece.strip()
            if piece and piece not in out:
                out.append(piece)
    return out


def verify_artifacts(ids: list[str]) -> int:
    """校验证据 id；缺失时打印原因并返回非 0。"""
    if not ids:
        return 0
    index = load_artifact_index()
    missing: list[str] = []
    for aid in ids:
        entry = index.get(aid)
        if entry is None:
            missing.append(aid)
            continue
        file = str(entry.get("file") or "")
        if file and not Path(file).exists():
            missing.append(aid)
    if missing:
        print(
            "证据校验失败：" + ", ".join(missing) + " 不在 muteki-core 证据库里。"
            "先跑一次真实工具，再用 `board.py artifact list` 核对 id。",
            file=sys.stderr,
        )
        return 2
    return 0


def parse_quotes(args: argparse.Namespace) -> list[str]:
    raw = getattr(args, "quote", None) or []
    out: list[str] = []
    for item in raw:
        text = str(item).strip()
        if text and text not in out:
            out.append(text)
    return out


def artifact_texts(ids: list[str]) -> dict[str, str]:
    """读取证据文件里可搜索的文本（content + value 序列化）。读不到则为空串。"""
    index = load_artifact_index()
    texts: dict[str, str] = {}
    for aid in ids:
        entry = index.get(aid) or {}
        file = str(entry.get("file") or "")
        text = ""
        if file:
            try:
                payload = json.loads(Path(file).read_text(encoding="utf-8", errors="replace"))
                parts = []
                content = payload.get("content")
                if isinstance(content, str):
                    parts.append(content)
                value = payload.get("value")
                if value is not None:
                    parts.append(json.dumps(value, ensure_ascii=False))
                text = "\n".join(parts)
            except Exception:
                text = ""
        texts[aid] = text
    return texts


def missing_quotes(ids: list[str], quotes: list[str]) -> list[str]:
    """A6：返回未在任何所引证据里命中的 quote（可选的相关性校验）。"""
    if not quotes:
        return []
    blob = "\n".join(artifact_texts(ids).values())
    return [q for q in quotes if q not in blob]


def cmd_use(args: argparse.Namespace) -> int:
    conn = connect()
    name = str(args.name).strip()
    if not name:
        print("题名不能为空", file=sys.stderr)
        return 2
    set_challenge(conn, name)
    conn.commit()
    print(f"当前题已切换为 {name}（旧题数据仍保留；context --all 可跨题查看）")
    return 0


def cmd_current(args: argparse.Namespace) -> int:
    conn = connect()
    print(current_challenge(conn))
    return 0


def cmd_fact_list(args: argparse.Namespace) -> int:
    """列出事实与观察。

    worker 习惯敲 `fact list`（以前报「required: content」）；这里给出正式实现，
    并显式标出级别——fact 与 observation 共用 f 前缀，不标级别很容易看混。
    """
    conn = connect()
    ch = current_challenge(conn)
    all_flag = bool(getattr(args, "all", False))
    cond, params = _scope(conn, all_flag)
    level = str(getattr(args, "level", "all") or "all")
    level_cond = "" if level == "all" else " AND level = ?"
    level_params = [] if level == "all" else [level]
    rows = conn.execute(
        f"SELECT * FROM facts WHERE superseded_by IS NULL{level_cond}{cond} ORDER BY id DESC",
        level_params + params,
    ).fetchall()
    if getattr(args, "json", False):
        print(json.dumps([dict(row) for row in rows], ensure_ascii=False))
        return 0
    print(f"# 事实与观察（{'全部题' if all_flag else ch}，level={level}，新→旧）")
    if not rows:
        print("（空）")
        return 0
    for row in rows:
        arts = json.loads(row["artifacts"] or "[]")
        mark = "事实" if row["level"] == "fact" else "观察"
        print(
            f"- f{row['id']} [{mark}] {row['title']}"
            f"（题 {row['challenge']}，证据 {len(arts)} 条）"
        )
    print("（观察不能当结论传给下一步；细读用 read f<id>，跨题用 --all）")
    return 0


def cmd_fact(args: argparse.Namespace) -> int:
    if str(args.title or "").strip().lower() == "list" and args.content is None:
        return cmd_fact_list(args)
    if not args.title or args.content is None:
        print(
            '用法：fact "<标题>" "<结论>" [--artifact ID]；列出已有事实与观察用 fact list',
            file=sys.stderr,
        )
        return 2
    conn = connect()
    ch = current_challenge(conn)
    artifacts = parse_artifacts(args)
    code = verify_artifacts(artifacts)
    if code != 0:
        return code
    level = "fact" if artifacts else "observation"
    quotes = parse_quotes(args)
    quote_miss: list[str] = []
    quote_note = ""
    if quotes:
        if not artifacts:
            quote_note = "（--quote 需配合 --artifact；本条按观察记录）"
        else:
            quote_miss = missing_quotes(artifacts, quotes)
            if quote_miss:
                level = "observation"
                quote_note = (
                    "（--quote 未在证据中命中："
                    + " / ".join(short(q, 60) for q in quote_miss)
                    + "；已降级为观察）"
                )
    if args.supersedes:
        old = conn.execute(
            "SELECT id FROM facts WHERE id = ? AND challenge = ?", (args.supersedes, ch)
        ).fetchone()
        if old is None:
            print(
                f"当前题（{ch}）没有 id=f{args.supersedes} 的事实，忽略 --supersedes",
                file=sys.stderr,
            )
    cur = conn.execute(
        "INSERT INTO facts (challenge, title, content, evidence, artifacts, level, created_at) "
        "VALUES (?, ?, ?, ?, ?, ?, ?)",
        (
            ch,
            args.title,
            args.content,
            args.evidence,
            json.dumps(artifacts),
            level,
            now(),
        ),
    )
    new_id = int(cur.lastrowid)
    if args.supersedes:
        conn.execute(
            "UPDATE facts SET superseded_by = ? WHERE id = ? AND id != ? AND challenge = ?",
            (new_id, args.supersedes, new_id, ch),
        )
    record(
        conn,
        level,
        {
            "challenge": ch,
            "id": new_id,
            "title": args.title,
            "content": args.content,
            "evidence": args.evidence,
            "artifacts": artifacts,
            "supersedes": args.supersedes,
            "quotes": quotes,
            "quote_missing": quote_miss,
        },
    )
    conn.commit()
    if level == "fact":
        print(
            f"f{new_id} 已记录（{ch}，证据 {', '.join(artifacts)}）："
            f"{short(args.title, 120)}{quote_note}"
        )
    else:
        reason = "无工具证据" if not artifacts else "证据相关性校验未通过"
        print(
            f"f{new_id} 已记录为观察（{ch}，{reason}，不应当作结论传给下一步）："
            f"{short(args.title, 120)}{quote_note}"
        )
    return 0


def cmd_deadend(args: argparse.Namespace) -> int:
    conn = connect()
    ch = current_challenge(conn)
    artifacts = parse_artifacts(args)
    code = verify_artifacts(artifacts)
    if code != 0:
        return code
    quotes = parse_quotes(args)
    if quotes:
        if not artifacts:
            print(
                "deadend --quote 需要配合 --artifact（死路必须是实测排除，不能只凭推测）",
                file=sys.stderr,
            )
            return 2
        missed = missing_quotes(artifacts, quotes)
        if missed:
            print(
                "deadend --quote 未在证据中命中："
                + " / ".join(short(q, 60) for q in missed)
                + "；拒写（死路必须有实测证据支持）",
                file=sys.stderr,
            )
            return 2
    cur = conn.execute(
        "INSERT INTO deadends (challenge, reason, tested, observed, artifacts, created_at) "
        "VALUES (?, ?, ?, ?, ?, ?)",
        (ch, args.reason, args.tested, args.observed, json.dumps(artifacts), now()),
    )
    new_id = int(cur.lastrowid)
    record(
        conn,
        "deadend",
        {
            "challenge": ch,
            "id": new_id,
            "reason": args.reason,
            "tested": args.tested,
            "observed": args.observed,
            "artifacts": artifacts,
            "quotes": quotes,
        },
    )
    conn.commit()
    suffix = f"（证据 {', '.join(artifacts)}）" if artifacts else ""
    print(f"d{new_id} 已记录死路（{ch}）{suffix}：{short(args.reason, 120)}")
    return 0


FLAG_STATUSES = ("candidate", "submitted", "accepted", "rejected")


def cmd_flag(args: argparse.Namespace) -> int:
    conn = connect()
    ch = current_challenge(conn)
    artifacts = parse_artifacts(args)
    code = verify_artifacts(artifacts)
    if code != 0:
        return code
    status = getattr(args, "status", None) or "candidate"
    if status not in FLAG_STATUSES:
        print(
            f"未知 flag 状态：{status}（可选 {' / '.join(FLAG_STATUSES)}）",
            file=sys.stderr,
        )
        return 2
    existing = conn.execute(
        "SELECT id, challenge FROM flags WHERE value = ?", (args.value,)
    ).fetchone()
    if existing:
        if str(existing["challenge"]) == ch:
            # 同题同值再带 --artifact：补绑证据（先无证据登记、后补证据的路径）。
            # 不补的话 firstSolveGate=evidence 默认档会把这条真旗永久当假旗。
            if artifacts:
                row = conn.execute(
                    "SELECT artifacts, source FROM flags WHERE id = ?", (existing["id"],)
                ).fetchone()
                try:
                    cur_arts = [a for a in json.loads(row["artifacts"] or "[]") if isinstance(a, str)]
                except (ValueError, TypeError):
                    cur_arts = []
                merged = list(dict.fromkeys([*cur_arts, *artifacts]))
                if merged != cur_arts or (args.source and not row["source"]):
                    conn.execute(
                        "UPDATE flags SET artifacts = ?, source = COALESCE(source, ?) WHERE id = ?",
                        (json.dumps(merged), args.source, existing["id"]),
                    )
                    record(
                        conn,
                        "flag_evidence",
                        {"challenge": ch, "id": int(existing["id"]), "value": args.value, "artifacts": merged},
                    )
                    conn.commit()
                    print(f"g{existing['id']} 已存在，已补证据（{', '.join(merged)}）")
                    return 0
            print(f"g{existing['id']} 已存在，未重复记录")
        else:
            print(
                f"g{existing['id']} 已记录在题 {existing['challenge']}，本题（{ch}）未重复写入"
            )
        return 0
    note = getattr(args, "note", None)
    try:
        cur = conn.execute(
            "INSERT INTO flags (challenge, value, source, created_at, artifacts, status, note) "
            "VALUES (?, ?, ?, ?, ?, ?, ?)",
            (ch, args.value, args.source, now(), json.dumps(artifacts), status, note),
        )
    except sqlite3.IntegrityError:
        print(f"该 flag 已存在（全局唯一），本题（{ch}）未重复写入")
        return 0
    new_id = int(cur.lastrowid)
    record(
        conn,
        "flag",
        {
            "challenge": ch,
            "id": new_id,
            "value": args.value,
            "source": args.source,
            "artifacts": artifacts,
            "status": status,
            "note": note,
        },
    )
    conn.commit()
    suffix = (
        f"（证据 {', '.join(artifacts)}）"
        if artifacts
        else "（未绑定证据；建议补 --artifact，否则无法与证据库核对）"
    )
    print(f"g{new_id} 已记录 flag（{ch}，{status}）{suffix}：{args.value}")
    return 0


def cmd_flagstatus(args: argparse.Namespace) -> int:
    """flag 验证状态机：candidate → submitted → accepted / rejected。"""
    conn = connect()
    ch = current_challenge(conn)
    status = args.set
    if status not in FLAG_STATUSES:
        print(
            f"未知 flag 状态：{status}（可选 {' / '.join(FLAG_STATUSES)}）",
            file=sys.stderr,
        )
        return 2
    row = conn.execute(
        "SELECT id, challenge, status FROM flags WHERE id = ?", (args.id,)
    ).fetchone()
    if row is None:
        print(f"没有 g{args.id}", file=sys.stderr)
        return 1
    if str(row["challenge"]) != ch:
        print(f"g{args.id} 属于题 {row['challenge']}，不是当前题（{ch}）", file=sys.stderr)
        return 1
    conn.execute(
        "UPDATE flags SET status = ?, verified_by = COALESCE(?, verified_by), "
        "note = COALESCE(?, note) WHERE id = ?",
        (status, args.verified_by, args.note, args.id),
    )
    commit_with_event(
        conn,
        "flag_status",
        {
            "challenge": ch,
            "id": args.id,
            "from": str(row["status"]),
            "to": status,
            "verified_by": args.verified_by,
            "note": args.note,
        },
    )
    print(f"g{args.id} 状态 {row['status']} → {status}（{ch}）")
    return 0


def cmd_claim(args: argparse.Namespace) -> int:
    conn = connect()
    ch = current_challenge(conn)
    lane = str(args.lane).strip()
    if not lane:
        print("lane 不能为空", file=sys.stderr)
        return 2
    owner = str(args.owner or os.environ.get("MUTEKI_BOARD_OWNER") or "anon").strip()
    ttl = max(1, int(args.ttl))
    now_ts = int(time.time())
    try:
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute(
            "SELECT * FROM claims WHERE lane = ? AND challenge = ?", (lane, ch)
        ).fetchone()
        if row is not None and int(row["expires_at"]) > now_ts and str(row["owner"]) != owner:
            remaining = int(row["expires_at"]) - now_ts
            conn.rollback()
            print(
                f"lane {lane} 已被 {row['owner']} 占用，剩余 {remaining}s"
                f"（note: {row['note'] or '无'}）。等它过期或换一个 lane。",
                file=sys.stderr,
            )
            return 1
        conn.execute(
            "INSERT OR REPLACE INTO claims "
            "(challenge, lane, owner, note, ttl_seconds, created_at, expires_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?)",
            (ch, lane, owner, args.note, ttl, now(), now_ts + ttl),
        )
        conn.commit()
    except sqlite3.Error as exc:
        try:
            conn.rollback()
        except sqlite3.Error:
            pass
        print(f"认领失败：{exc}", file=sys.stderr)
        return 2
    print(f"lane {lane} 已归 {owner}（{ch}），{ttl}s 后过期（note: {args.note or '无'}）")
    return 0


def cmd_release(args: argparse.Namespace) -> int:
    conn = connect()
    ch = current_challenge(conn)
    lane = str(args.lane).strip()
    owner = str(args.owner or os.environ.get("MUTEKI_BOARD_OWNER") or "anon").strip()
    row = conn.execute(
        "SELECT * FROM claims WHERE lane = ? AND challenge = ?", (lane, ch)
    ).fetchone()
    if row is None:
        print(f"当前题（{ch}）没有 lane {lane} 的占用记录")
        return 0
    if str(row["owner"]) != owner and int(row["expires_at"]) > int(time.time()):
        print(
            f"lane {lane} 属于 {row['owner']}，不是 {owner}；未释放",
            file=sys.stderr,
        )
        return 1
    conn.execute("DELETE FROM claims WHERE lane = ? AND challenge = ?", (lane, ch))
    conn.commit()
    print(f"lane {lane} 已释放（{ch}）")
    return 0


def cmd_lanes(args: argparse.Namespace) -> int:
    conn = connect()
    ch = current_challenge(conn)
    now_ts = int(time.time())
    rows = conn.execute(
        "SELECT * FROM claims WHERE challenge = ? ORDER BY lane", (ch,)
    ).fetchall()
    print(f"# 资源 lane（{ch}）")
    if not rows:
        print("（空：当前题没有认领）")
        return 0
    for row in rows:
        remaining = int(row["expires_at"]) - now_ts
        state = "已过期" if remaining <= 0 else f"剩余 {remaining}s"
        print(
            f"- {row['lane']}  owner={row['owner']}  {state}  "
            f"note={row['note'] or '无'}"
        )
    return 0


def cmd_artifact(args: argparse.Namespace) -> int:
    action = getattr(args, "artifact_action", "list")
    index = load_artifact_index()
    if action == "show":
        aid = str(args.id).strip()
        entry = index.get(aid)
        if entry is None:
            print(f"没有证据 {aid}（索引：{artifact_index_path()}）", file=sys.stderr)
            return 1
        file = Path(str(entry.get("file") or ""))
        if file.exists():
            print(file.read_text(encoding="utf-8", errors="replace"))
        else:
            print(json.dumps(entry, ensure_ascii=False, indent=2))
        return 0
    items = list(index.values())
    items.sort(key=lambda item: str(item.get("ts") or ""), reverse=True)
    limit = max(1, int(getattr(args, "limit", 20)))
    print(f"# 证据（最近 {min(limit, len(items))} / {len(items)}，索引 {artifact_index_path()}）")
    for item in items[:limit]:
        flag = "OK " if item.get("ok") else "ERR"
        extra = " [truncated]" if item.get("truncated") else ""
        print(
            f"- {item.get('id')}  {flag} {item.get('tool')}  "
            f"{short(item.get('preview'), 160)}{extra}"
        )
    if not items:
        print("（空：muteki-core 插件还没捕获到工具执行）")
    return 0


def cmd_context(args: argparse.Namespace) -> int:
    conn = connect()
    ch = current_challenge(conn)
    all_flag = bool(getattr(args, "all", False))
    cond, params = _scope(conn, all_flag)
    flags = conn.execute(f"SELECT * FROM flags WHERE 1=1{cond} ORDER BY id", params).fetchall()
    facts = conn.execute(
        f"SELECT * FROM facts WHERE level='fact' AND superseded_by IS NULL{cond} "
        "ORDER BY id DESC LIMIT ?",
        params + [args.facts],
    ).fetchall()
    observations = conn.execute(
        f"SELECT * FROM facts WHERE level='observation' AND superseded_by IS NULL{cond} "
        "ORDER BY id DESC LIMIT ?",
        params + [args.facts],
    ).fetchall()
    superseded = conn.execute(
        f"SELECT id, superseded_by FROM facts WHERE superseded_by IS NOT NULL{cond} "
        "ORDER BY id DESC LIMIT 5",
        params,
    ).fetchall()
    deadends = conn.execute(
        f"SELECT * FROM deadends WHERE 1=1{cond} ORDER BY id DESC LIMIT ?",
        params + [args.deadends],
    ).fetchall()
    now_ts = int(time.time())
    claims = conn.execute(
        f"SELECT * FROM claims WHERE expires_at > ?{cond} ORDER BY lane",
        [now_ts] + params,
    ).fetchall()
    tasks = conn.execute(
        f"SELECT * FROM tasks WHERE status IN ('open','claimed'){cond} "
        "ORDER BY priority DESC, id ASC",
        params,
    ).fetchall()
    reviews = conn.execute(
        f"SELECT * FROM reviews WHERE status='open'{cond} ORDER BY id", params
    ).fetchall()

    if getattr(args, "json", False):
        print(
            json.dumps(
                {
                    "db": str(db_path()),
                    "challenge": ch,
                    "all_challenges": all_flag,
                    "artifacts": str(artifact_index_path()),
                    "flags": [dict(row) for row in flags],
                    "claims": [dict(row) for row in claims],
                    "facts": [dict(row) for row in facts],
                    "observations": [dict(row) for row in observations],
                    "superseded": [dict(row) for row in superseded],
                    "deadends": [dict(row) for row in deadends],
                    "tasks": [dict(row) for row in tasks],
                    "reviews": [dict(row) for row in reviews],
                },
                ensure_ascii=False,
            )
        )
        return 0

    scope_note = "全部题" if all_flag else f"当前题 {ch}"
    header = [
        f"# Muteki 黑板 · {scope_note} · {db_path()}",
        "",
        f"证据库：{artifact_index_path()}",
        "",
    ]

    # B4：当前题空、但其他题（含 legacy）有数据时给出迁移提示，避免成果「看起来消失了」
    if not all_flag and not (facts or deadends or flags or observations):
        other_facts = conn.execute(
            "SELECT COUNT(*) c FROM facts WHERE challenge != ?", (ch,)
        ).fetchone()["c"]
        other_dead = conn.execute(
            "SELECT COUNT(*) c FROM deadends WHERE challenge != ?", (ch,)
        ).fetchone()["c"]
        other_flags = conn.execute(
            "SELECT COUNT(*) c FROM flags WHERE challenge != ?", (ch,)
        ).fetchone()["c"]
        if other_facts or other_dead or other_flags:
            names = [
                str(r["challenge"])
                for r in conn.execute(
                    "SELECT DISTINCT challenge FROM facts WHERE challenge != ? "
                    "UNION SELECT DISTINCT challenge FROM flags WHERE challenge != ? "
                    "UNION SELECT DISTINCT challenge FROM deadends WHERE challenge != ?",
                    (ch, ch, ch),
                ).fetchall()
            ]
            header += [
                f"提示：当前题还没有记录，但其他题有 {other_facts} facts / "
                f"{other_dead} deadends / {other_flags} flags（{', '.join(names)}）。",
                "      用 `adopt <id...>` 把属于本题的记录迁过来，或 `context --all` 跨题查看。",
                "",
            ]

    # B2：按 section 组织，默认优先级 flags → deadends → facts(新→旧) → tasks →
    # reviews → observations → claims → superseded。此前 deadends 排在最后，
    # 上游按字符数截断时最先被切掉的恰好是「避免重复踩坑」的死路。
    sections: dict[str, list[str]] = {}

    body: list[str] = []
    for row in flags:
        data = dict(row)
        arts = json.loads(data.get("artifacts") or "[]")
        status = data.get("status") or "candidate"
        body.append(
            f"- g{row['id']} [{status}] `{row['value']}`  "
            f"({row['source'] or '未注明来源'}, {row['created_at']}, 题 {row['challenge']})"
        )
        body.append(f"  证据：{', '.join(arts) if arts else '（未绑定，建议补 --artifact）'}")
        if data.get("verified_by"):
            body.append(f"  判定依据：{short(data['verified_by'], 200)}")
        if data.get("note"):
            body.append(f"  备注：{short(data['note'], 200)}")
    if body:
        sections["flags"] = ["## 已获得的 flag / 候选"] + body

    body = []
    for row in deadends:
        arts = json.loads(row["artifacts"] or "[]")
        suffix = f"  证据：{', '.join(arts)}" if arts else ""
        body.append(f"- d{row['id']} {row['reason']}{suffix}")
        if row["tested"]:
            body.append(f"  测了什么：{short(row['tested'], 200)}")
        if row["observed"]:
            body.append(f"  实际看到：{short(row['observed'], 200)}")
    if body:
        sections["deadends"] = ["## 已排除的方向（新→旧）"] + body

    body = []
    for row in facts:
        arts = json.loads(row["artifacts"] or "[]")
        body.append(f"- f{row['id']} {row['title']}  证据：{', '.join(arts) or '（无）'}")
        body.append(f"  {short(row['content'])}")
        if row["evidence"]:
            body.append(f"  依据：{short(row['evidence'], 200)}")
    sections["facts"] = ["## 已证实的事实（带工具证据，新→旧）"] + (
        body or ["（空：当前题还没有带工具证据的结论）"]
    )

    body = []
    for row in tasks:
        owner = f"  归 {row['owner']}" if row["owner"] else ""
        body.append(f"- t{row['id']} [{row['status']}] p{row['priority']} {row['title']}{owner}")
        if row["detail"]:
            body.append(f"  {short(row['detail'], 240)}")
    if body:
        sections["tasks"] = ["## 任务队列（open/claimed，下一步可派单）"] + body

    body = []
    for row in reviews:
        target = f" → {row['target']}" if row["target"] else ""
        body.append(f"- r{row['id']} [{row['kind']}]{target} {short(row['note'], 240)}")
    if body:
        sections["reviews"] = ["## 待处理复核意见（Reviewer）"] + body

    body = []
    for row in observations:
        body.append(f"- f{row['id']} {row['title']}")
        body.append(f"  {short(row['content'])}")
    if body:
        sections["observations"] = ["## 未证实观察（不要当成结论传给下一步）"] + body

    body = []
    for row in claims:
        body.append(
            f"- {row['lane']}  归 {row['owner']}，剩余 {int(row['expires_at']) - now_ts}s，"
            f"note: {row['note'] or '无'}"
        )
    if body:
        sections["claims"] = ["## 进行中的认领（别碰别人的 lane）"] + body

    body = []
    for row in superseded:
        body.append(f"- f{row['id']} → 被 f{row['superseded_by']} 取代")
    if body:
        sections["superseded"] = ["## 已被推翻的旧结论"] + body

    default_order = [
        "flags", "deadends", "facts", "tasks", "reviews", "observations", "claims", "superseded",
    ]
    requested = getattr(args, "section", None)
    if requested:
        order = [s.strip() for s in str(requested).split(",") if s.strip()]
        unknown = [s for s in order if s not in default_order]
        if unknown:
            print(
                f"未知 section：{', '.join(unknown)}（可选 {' / '.join(default_order)}）",
                file=sys.stderr,
            )
            return 2
    else:
        order = default_order

    budget = int(getattr(args, "budget", 0) or 0)

    def note_for(pos: int, short: bool = False) -> str:
        rest = [n for n in order[pos + 1 :] if sections.get(n)]
        if short:
            return (
                f"（预算 {budget} 用尽：{order[pos]} 截断"
                + (f"，未显示 {', '.join(rest)}" if rest else "")
                + "；--json 取全量）"
            )
        return (
            f"（预算 {budget} 字符已用尽：「{order[pos]}」段被截断"
            + (f"，未显示：{', '.join(rest)}" if rest else "")
            + "；用 --section 调整优先级，或 --json 取全量）"
        )

    def fill(limit: int, head: list[str]) -> tuple[list[str], int | None]:
        """按 limit 装填头部与各段，返回 (输出行, 第一个被截断的段下标)。"""
        lines_out = list(head)
        used = sum(len(line) + 1 for line in head)
        cut: int | None = None
        for pos, name in enumerate(order):
            chunk = sections.get(name)
            if not chunk:
                continue
            chunk_lines = chunk + [""]
            if not limit:
                lines_out.extend(chunk_lines)
                used += sum(len(line) + 1 for line in chunk_lines)
                continue
            added = 0
            for line in chunk_lines:
                cost = len(line) + 1
                if used + cost > limit:
                    break
                lines_out.append(line)
                used += cost
                added += 1
            if added < len(chunk_lines):
                cut = pos
                break
        return lines_out, cut

    if not budget:
        out, _ = fill(0, header)
        print("\n".join(out).rstrip())
        return 0

    # 截断提示行本身也要算进预算（v1.5.1 之前它在核算之外追加，--budget 250
    # 会实际输出 337 字符）。先按全额装填找到截断点，再为提示行预留空间重装，
    # 直到「截断点 + 提示长度」收敛：预留只会让截断点前移、提示变长，单调收敛。
    head = header
    short_note = False
    out, cut = fill(budget, head)
    note: str | None = None
    if cut is not None:
        note = note_for(cut, short_note)
        for _ in range(len(order) + 2):
            head_cost = sum(len(line) + 1 for line in head)
            limit = budget - (len(note) + 1)
            if limit <= head_cost:
                # 预算连「头部 + 提示」都放不下：先压缩提示，再压缩头部
                if not short_note:
                    short_note = True
                    note = note_for(cut, short_note)
                    continue
                if head is header:
                    head = [
                        f"# Muteki 黑板 · {scope_note} · 预算 {budget} 字符"
                        "（头部已压缩，路径见 --json）",
                        "",
                    ]
                    note = note_for(cut, short_note)
                    continue
                break
            new_out, new_cut = fill(limit, head)
            out = new_out
            if new_cut is None or new_cut == cut:
                out.append(note)
                note = None
                break
            cut = new_cut
            note = note_for(cut, short_note)
        if note is not None:
            out.append(note)

    text = "\n".join(out).rstrip()
    if len(text) + 1 > budget:
        # 兜底：极小预算（压缩头部 + 短提示仍放不下）只能硬截。+1 是 print 的换行。
        text = (text[: max(0, budget - 2)] + "…") if budget >= 2 else ""
    print(text)
    return 0


def cmd_search(args: argparse.Namespace) -> int:
    conn = connect()
    ch = current_challenge(conn)
    all_flag = bool(getattr(args, "all", False))
    cond, params = _scope(conn, all_flag)
    like = f"%{args.query}%"
    print(f"# 检索结果（{'全部题' if all_flag else ch}）")
    for table, prefix, fields in (
        ("facts", "f", ("title", "content", "evidence")),
        ("deadends", "d", ("reason", "tested", "observed")),
        ("flags", "g", ("value", "source")),
        ("tasks", "t", ("title", "detail")),
        ("reviews", "r", ("kind", "target", "note")),
    ):
        clause = " OR ".join(f"{field} LIKE ?" for field in fields)
        extra = ", level" if table == "facts" else ""
        rows = conn.execute(
            f"SELECT id, {', '.join(fields)}{extra} FROM {table} "
            f"WHERE ({clause}){cond} ORDER BY id DESC LIMIT 20",
            [like] * len(fields) + params,
        ).fetchall()
        for row in rows:
            values = [row[field] or "" for field in fields]
            mark = ""
            if table == "facts":
                mark = " [观察]" if row["level"] == "observation" else " [事实]"
            print(f"- {prefix}{row['id']}{mark} {short(' | '.join(values), 220)}")
    return 0


def cmd_read(args: argparse.Namespace) -> int:
    conn = connect()
    raw = str(args.id).strip()
    if raw.lower().startswith("a"):
        return cmd_artifact(
            argparse.Namespace(artifact_action="show", id=raw, limit=20)
        )
    prefix = raw[0].lower() if raw[:1].isalpha() else "f"
    number = raw[1:] if raw[:1].isalpha() else raw
    if not number.isdigit():
        print(f"无法解析 id：{args.id}", file=sys.stderr)
        return 2
    # 按题隔离：read 只读当前题的记录（与 link/chain/flagstatus 一致），
    # 否则在 B 题下 read f1 会完整打印 A 题的记录且退出码 0。
    ch = current_challenge(conn)
    if prefix == "f":
        row = conn.execute("SELECT * FROM facts WHERE id = ? AND challenge = ?", (int(number), ch)).fetchone()
    elif prefix == "d":
        row = conn.execute("SELECT * FROM deadends WHERE id = ? AND challenge = ?", (int(number), ch)).fetchone()
    elif prefix == "g":
        row = conn.execute("SELECT * FROM flags WHERE id = ? AND challenge = ?", (int(number), ch)).fetchone()
    elif prefix == "r":
        row = conn.execute("SELECT * FROM reviews WHERE id = ? AND challenge = ?", (int(number), ch)).fetchone()
    elif prefix == "t":
        row = conn.execute("SELECT * FROM tasks WHERE id = ? AND challenge = ?", (int(number), ch)).fetchone()
    elif prefix == "w":
        row = conn.execute("SELECT * FROM writeup_steps WHERE id = ? AND challenge = ?", (int(number), ch)).fetchone()
    else:
        print(f"未知前缀：{prefix}", file=sys.stderr)
        return 2
    if row is None:
        print(f"没有 {args.id}")
        return 1
    for key in row.keys():
        print(f"{key}: {row[key]}")
    canonical = f"{prefix}{number}"
    edges = conn.execute(
        "SELECT src, dst, kind FROM edges WHERE challenge=? AND (src=? OR dst=?) ORDER BY id",
        (ch, canonical, canonical),
    ).fetchall()
    if edges:
        print("lineage:")
        for e in edges:
            print(f"  {e['src']} -{e['kind']}-> {e['dst']}")
    return 0


def cmd_task(args: argparse.Namespace) -> int:
    """意图队列：open → claimed → done/dropped。claim 用单条 UPDATE 原子抢占。"""
    conn = connect()
    ch = current_challenge(conn)
    all_flag = bool(getattr(args, "all", False))
    cond, params = _scope(conn, all_flag)
    action = args.task_action
    if action == "add":
        owner = args.owner or os.environ.get("MUTEKI_BOARD_OWNER") or None
        priority = max(1, min(3, args.priority))
        lane = (getattr(args, "lane", None) or "").strip() or None
        cur = conn.execute(
            "INSERT INTO tasks (challenge, title, detail, status, owner, priority, created_at, updated_at, lane) "
            "VALUES (?, ?, ?, 'open', ?, ?, ?, ?, ?)",
            (ch, args.title, args.detail, owner, priority, now(), now(), lane),
        )
        tid = cur.lastrowid
        commit_with_event(
            conn,
            "task_added",
            {"challenge": ch, "id": tid, "title": args.title, "priority": priority, **({"lane": lane} if lane else {})},
        )
        print(f"已加入任务队列（{ch}）：t{tid} {args.title}" + (f"（lane={lane}）" if lane else ""))
        return 0
    if action == "list":
        if args.status == "all":
            rows = conn.execute(
                f"SELECT * FROM tasks WHERE 1=1{cond} ORDER BY priority DESC, id ASC",
                params,
            ).fetchall()
        else:
            rows = conn.execute(
                f"SELECT * FROM tasks WHERE status=?{cond} ORDER BY priority DESC, id ASC",
                [args.status] + params,
            ).fetchall()
        if args.json:
            print(json.dumps([dict(row) for row in rows], ensure_ascii=False))
            return 0
        if not rows:
            hint = "" if args.status == "all" else "；查已完成用 --status all，跨题用 --all"
            print(f"（没有 {args.status} 任务，题 {ch}{hint}）")
            return 0
        for row in rows:
            owner = f"  归 {row['owner']}" if row["owner"] else ""
            lane = f"  lane={row['lane']}" if row["lane"] else ""
            print(f"- t{row['id']} [{row['status']}] p{row['priority']} {row['title']}{owner}{lane}")
            if row["detail"]:
                print(f"  {short(row['detail'], 240)}")
        return 0
    if action == "claim":
        owner = args.owner or os.environ.get("MUTEKI_BOARD_OWNER") or "anon"
        cur = conn.execute(
            "UPDATE tasks SET status='claimed', owner=?, updated_at=? "
            "WHERE id=? AND status='open' AND challenge=?",
            (owner, now(), args.id, ch),
        )
        if cur.rowcount == 0:
            row = conn.execute(
                "SELECT status, owner, challenge FROM tasks WHERE id=?", (args.id,)
            ).fetchone()
            if row is None:
                print(f"没有任务 t{args.id}", file=sys.stderr)
            elif str(row["challenge"]) != ch:
                print(
                    f"t{args.id} 属于题 {row['challenge']}，不是当前题（{ch}）",
                    file=sys.stderr,
                )
            else:
                print(
                    f"t{args.id} 已被 {row['owner'] or '别人'} 认领（{row['status']}）",
                    file=sys.stderr,
                )
            return 1
        commit_with_event(conn, "task_claimed", {"challenge": ch, "id": args.id, "owner": owner})
        print(f"已认领 t{args.id}（{ch}，{owner}）")
        return 0
    if action == "reopen":
        cur = conn.execute(
            "UPDATE tasks SET status='open', owner=NULL, updated_at=? "
            "WHERE id=? AND status='claimed' AND challenge=?",
            (now(), args.id, ch),
        )
        if cur.rowcount == 0:
            print(f"t{args.id} 不存在、不属于当前题或不是 claimed", file=sys.stderr)
            return 1
        commit_with_event(conn, "task_reopened", {"challenge": ch, "id": args.id})
        print(f"t{args.id} → open（{ch}，已释放认领）")
        return 0
    if action == "reclaim":
        minutes = max(1, int(args.minutes))
        cutoff = (datetime.now().astimezone() - timedelta(minutes=minutes)).strftime(
            "%Y-%m-%d %H:%M:%S"
        )
        rows = conn.execute(
            "SELECT id, owner FROM tasks WHERE status='claimed' AND challenge=? AND updated_at < ?",
            (ch, cutoff),
        ).fetchall()
        released = []
        for row in rows:
            conn.execute(
                "UPDATE tasks SET status='open', owner=NULL, updated_at=? WHERE id=?",
                (now(), row["id"]),
            )
            released.append(f"t{row['id']}（原 owner={row['owner'] or '?'}）")
        if not released:
            print(f"（没有超过 {minutes} 分钟仍未完成的 claimed 任务，题 {ch}）")
            return 0
        commit_with_event(conn, "task_reclaimed", {"challenge": ch, "ids": [r["id"] for r in rows]})
        print(f"已释放回 open（题 {ch}，{len(released)} 条）：" + "、".join(released))
        return 0
    if action in ("done", "drop"):
        status = "done" if action == "done" else "dropped"
        cur = conn.execute(
            "UPDATE tasks SET status=?, updated_at=? "
            "WHERE id=? AND challenge=? AND status IN ('open','claimed')",
            (status, now(), args.id, ch),
        )
        if cur.rowcount == 0:
            print(f"t{args.id} 不存在、不属于当前题或已收尾", file=sys.stderr)
            return 1
        commit_with_event(conn, f"task_{status}", {"challenge": ch, "id": args.id})
        print(f"t{args.id} → {status}（{ch}）")
        return 0
    print(f"未知 task 操作：{action}", file=sys.stderr)
    return 2


def cmd_review(args: argparse.Namespace) -> int:
    """Reviewer 意见：challenge（质疑无证据）/ merge（重复）/ gap（缺口）。"""
    conn = connect()
    ch = current_challenge(conn)
    all_flag = bool(getattr(args, "all", False))
    cond, params = _scope(conn, all_flag)
    action = args.review_action
    if action == "add":
        cur = conn.execute(
            "INSERT INTO reviews (challenge, kind, target, note, status, created_at) "
            "VALUES (?, ?, ?, ?, 'open', ?)",
            (ch, args.kind, args.target, args.note, now()),
        )
        rid = cur.lastrowid
        commit_with_event(
            conn,
            "review_added",
            {"challenge": ch, "id": rid, "kind": args.kind, "target": args.target},
        )
        target = f" → {args.target}" if args.target else ""
        print(f"r{rid} 已记录复核意见（{ch}，{args.kind}{target}）")
        return 0
    if action == "list":
        if args.status == "all":
            rows = conn.execute(
                f"SELECT * FROM reviews WHERE 1=1{cond} ORDER BY id", params
            ).fetchall()
        else:
            rows = conn.execute(
                f"SELECT * FROM reviews WHERE status=?{cond} ORDER BY id",
                [args.status] + params,
            ).fetchall()
        if args.json:
            print(json.dumps([dict(row) for row in rows], ensure_ascii=False))
            return 0
        if not rows:
            hint = "" if args.status == "all" else "；查已关闭用 --status all，跨题用 --all"
            print(f"（没有 {args.status} 复核意见，题 {ch}{hint}）")
            return 0
        for row in rows:
            target = f" → {row['target']}" if row["target"] else ""
            print(
                f"- r{row['id']} [{row['kind']}] {row['status']}{target} "
                f"{short(row['note'], 220)}"
            )
        return 0
    if action == "resolve":
        cur = conn.execute(
            "UPDATE reviews SET status='resolved' WHERE id=? AND status='open' AND challenge=?",
            (args.id, ch),
        )
        if cur.rowcount == 0:
            print(f"r{args.id} 不存在、不属于当前题或已关闭", file=sys.stderr)
            return 1
        commit_with_event(conn, "review_resolved", {"challenge": ch, "id": args.id})
        print(f"r{args.id} 已关闭")
        return 0
    print(f"未知 review 操作：{action}", file=sys.stderr)
    return 2


ADOPT_TABLES = {"f": "facts", "d": "deadends", "g": "flags", "t": "tasks", "r": "reviews"}

EDGE_KINDS = ("derived_from", "proves", "disproves")


def _ref_parts(raw: str):
    """把 f3 / d2 / g1 / t2 / r1 解析成 (前缀, 表, 数字id)；非法返回 None。"""
    raw = str(raw).strip()
    prefix = raw[0].lower() if raw[:1].isalpha() else "f"
    number = raw[1:] if raw[:1].isalpha() else raw
    if prefix not in ADOPT_TABLES or not number.isdigit():
        return None
    return prefix, ADOPT_TABLES[prefix], int(number)


def _ref_canon(raw: str):
    parts = _ref_parts(raw)
    return f"{parts[0]}{parts[2]}" if parts else None


def _ref_exists(conn, ch: str, raw: str) -> bool:
    parts = _ref_parts(raw)
    if not parts:
        return False
    _, table, nid = parts
    return conn.execute(
        f"SELECT 1 FROM {table} WHERE id=? AND challenge=?", (nid, ch)
    ).fetchone() is not None


def cmd_link(args: argparse.Namespace) -> int:
    """血缘边：src -kind-> dst（derived_from/proves/disproves），供 chain/read 吐攻击链。"""
    conn = connect()
    ch = current_challenge(conn)
    src, dst = _ref_canon(args.src), _ref_canon(args.dst)
    if src is None or dst is None:
        print(f"无法解析 id：{args.src} / {args.dst}", file=sys.stderr)
        return 2
    if args.kind not in EDGE_KINDS:
        print(f"未知 kind：{args.kind}（可选 {'/'.join(EDGE_KINDS)}）", file=sys.stderr)
        return 2
    if src == dst:
        print("不能自己连自己", file=sys.stderr)
        return 2
    for ref in (src, dst):
        if not _ref_exists(conn, ch, ref):
            print(f"{ref} 不存在或不属于当前题 {ch}", file=sys.stderr)
            return 1
    cur = conn.execute(
        "INSERT OR IGNORE INTO edges (challenge, src, dst, kind, note, created_at) "
        "VALUES (?, ?, ?, ?, ?, ?)",
        (ch, src, dst, args.kind, args.note, now()),
    )
    if cur.rowcount == 0:
        print(f"{src} -{args.kind}-> {dst} 已存在，不重复记")
        return 0
    commit_with_event(conn, "edge_added", {"challenge": ch, "src": src, "dst": dst, "kind": args.kind})
    print(f"e{cur.lastrowid} 已记血缘：{src} -{args.kind}-> {dst}（{ch}）")
    return 0


def cmd_chain(args: argparse.Namespace) -> int:
    """打印某条记录的血缘攻击链（双向 BFS，限深限宽防环）。"""
    conn = connect()
    ch = current_challenge(conn)
    root = _ref_canon(args.id)
    if root is None or not _ref_exists(conn, ch, root):
        print(f"{args.id} 不存在或不属于当前题 {ch}", file=sys.stderr)
        return 1
    seen = {root}
    printed = set()
    frontier = [(root, 0)]
    lines = []
    while frontier and len(lines) < 40:
        node, depth = frontier.pop(0)
        if depth >= 4:
            continue
        rows = conn.execute(
            "SELECT src, dst, kind FROM edges WHERE challenge=? AND (src=? OR dst=?) ORDER BY id",
            (ch, node, node),
        ).fetchall()
        for e in rows:
            if e["src"] == node:
                line = f"{'  ' * depth}{node} -{e['kind']}-> {e['dst']}"
                other = e["dst"]
            else:
                line = f"{'  ' * depth}{e['src']} -{e['kind']}-> {node}"
                other = e["src"]
            key = (e["src"], e["dst"], e["kind"])
            if key not in printed:
                printed.add(key)
                lines.append(line)
            if other not in seen:
                seen.add(other)
                frontier.append((other, depth + 1))
    print(f"chain {root}（{ch}）：")
    if not lines:
        print("  （无血缘边；用 link 记录 derived_from/proves/disproves）")
    for ln in lines:
        print(ln)
    return 0


_UNSAFE_CHARS = '\\/:*?"<>|' + "".join(chr(c) for c in range(32))
_UNSAFE_TABLE = {ord(c): "_" for c in _UNSAFE_CHARS}


def _safe_name(ch: str) -> str:
    """题名 → 安全文件名：去路径分隔符与 Windows 保留字符、折叠 `..`、去尾点空格、限 64 字。

    未净化时 `use web/sub` 会让 lessons 崩溃（FileNotFoundError），`use ../../../x` 会把
    文件写到黑板目录之外。编排器侧用同一规则拼文件名（lessonsFile），两边必须保持一致。
    """
    s = str(ch or "").translate(_UNSAFE_TABLE).strip().rstrip(". ")
    s = s.replace("..", "_")
    return s[:64] or "default"


def _lessons_path(conn, ch: str) -> str:
    db = conn.execute("PRAGMA database_list").fetchone()[2]
    return os.path.join(os.path.dirname(db), f"lessons-{_safe_name(ch)}.md")


def _lessons_markdown(conn, ch: str) -> str:
    """尸检教训：死路/复核/flag/可复用结论，供下次开题自动注入（借鉴 sapper 尸检喂立法）。"""
    dead = conn.execute("SELECT * FROM deadends WHERE challenge=? ORDER BY id", (ch,)).fetchall()
    rev = conn.execute("SELECT * FROM reviews WHERE challenge=? ORDER BY id", (ch,)).fetchall()
    fl = conn.execute("SELECT * FROM flags WHERE challenge=? ORDER BY id", (ch,)).fetchall()
    fac = conn.execute(
        "SELECT * FROM facts WHERE challenge=? AND level='fact' AND superseded_by IS NULL "
        "ORDER BY id DESC LIMIT 10", (ch,),
    ).fetchall()
    L = [f"# lessons-{ch}", "", "## 已排除方向（别再试）", ""]
    L += [
        f"- d{r['id']} {r['reason']}（测：{short(r['tested'] or '', 80)}；观：{short(r['observed'] or '', 80)}）"
        for r in dead
    ] or ["（无）"]
    L += ["", "## 复核意见", ""]
    L += [f"- r{r['id']} [{r['kind']}] {r['status']} {short(r['note'], 120)}" for r in rev] or ["（无）"]
    L += ["", "## 已拿 flag", ""]
    L += [f"- g{r['id']} [{r['status']}] {r['value']}" for r in fl] or ["（无）"]
    L += ["", "## 可复用结论（最新 10 条事实）", ""]
    L += [f"- f{r['id']} {r['title']}：{short(r['content'], 120)}" for r in fac] or ["（无）"]
    return "\n".join(L) + "\n"


def cmd_lessons(args: argparse.Namespace) -> int:
    """生成/查看本题尸检教训 lessons-<题>.md（report 也会自动写一份）。"""
    conn = connect()
    ch = str(getattr(args, "challenge", None) or current_challenge(conn)).strip()
    md = _lessons_markdown(conn, ch)
    print(md.rstrip())
    if not getattr(args, "print_only", False):
        path = _lessons_path(conn, ch)
        try:
            with open(path, "w", encoding="utf-8") as f:
                f.write(md)
        except OSError as exc:
            print(f"写 lessons 失败（{path}）：{exc}", file=sys.stderr)
            return 2
        print(f"\n（已写 {path}；下次派单自动注入）")
    return 0


# ── Writeup 时间线（做题时边做边录：关键步骤 + 截图 → 带图 Word writeup-<题>.docx / md）───

def _board_dir(conn) -> str:
    db = conn.execute("PRAGMA database_list").fetchone()[2]
    return os.path.dirname(db)


def _writeup_dirname(ch: str) -> str:
    return f"writeup-{_safe_name(ch)}"


def _writeup_dir(conn, ch: str) -> str:
    return os.path.join(_board_dir(conn), _writeup_dirname(ch))


def _writeup_md_path(conn, ch: str) -> str:
    return os.path.join(_board_dir(conn), f"{_writeup_dirname(ch)}.md")


def _writeup_docx_path(conn, ch: str) -> str:
    return os.path.join(_board_dir(conn), f"{_writeup_dirname(ch)}.docx")


_IMG_MAGIC = (
    (b"\x89PNG\r\n\x1a\n", "png"),
    (b"\xff\xd8\xff", "jpg"),
    (b"GIF87a", "gif"),
    (b"GIF89a", "gif"),
)


def _sniff_image(path: Path) -> str | None:
    """按文件头识别图片类型（CUA 附件文件没有扩展名），不是图片返回 None。"""
    try:
        with open(path, "rb") as handle:
            head = handle.read(12)
    except OSError:
        return None
    for magic, ext in _IMG_MAGIC:
        if head[: len(magic)] == magic:
            return ext
    if head[:4] == b"RIFF" and head[8:12] == b"WEBP":
        return "webp"
    return None


def _slug(title: str) -> str:
    """标题 → 文件名片段：只留字母数字（含中文）/下划线/点/连字符，其它折叠成 -，限 24 字。"""
    s = re.sub(r"[^\w.-]+", "-", str(title or ""), flags=re.UNICODE)
    s = re.sub(r"-{2,}", "-", s).replace("..", "_").strip(".-_")
    return s[:24].rstrip(".-_") or "shot"


def _parse_wid(raw: str) -> int | None:
    text = str(raw or "").strip()
    if text[:1].lower() == "w":
        text = text[1:]
    return int(text) if text.isdigit() else None


def _unlink_force(path: Path) -> None:
    """删文件；Windows 上只读文件先清只读位再删。

    PowerShell 的 Copy-Item 从只读源（CUA 截图附件对象就是只读的）复制时会保留只读属性，
    unlink 会 PermissionError——先 chmod 再删。
    """
    try:
        os.chmod(path, stat.S_IWRITE | stat.S_IREAD)
    except OSError:
        pass
    path.unlink()


# ── 极简 DOCX 生成（纯标准库写 OOXML zip：写题成品 Word，不依赖 python-docx）────────

_DOCX_XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
_DOCX_NS = (
    'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" '
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" '
    'xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" '
    'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" '
    'xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"'
)
_DOCX_CONTENT_TYPES = _DOCX_XML_HEAD + (
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    '<Default Extension="xml" ContentType="application/xml"/>'
    '<Default Extension="png" ContentType="image/png"/>'
    '<Default Extension="jpg" ContentType="image/jpeg"/>'
    '<Default Extension="jpeg" ContentType="image/jpeg"/>'
    '<Default Extension="gif" ContentType="image/gif"/>'
    '<Default Extension="webp" ContentType="image/webp"/>'
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
    '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>'
    '<Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/>'
    '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>'
    '<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>'
    '</Types>'
)
_DOCX_ROOT_RELS = _DOCX_XML_HEAD + (
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>'
    '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>'
    '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>'
    '</Relationships>'
)
_DOCX_APP = _DOCX_XML_HEAD + (
    '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties">'
    '<Application>Muteki Writeup</Application></Properties>'
)
_DOCX_SETTINGS = _DOCX_XML_HEAD + (
    '<w:settings xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
    '<w:zoom w:percent="100"/><w:defaultTabStop w:val="420"/>'
    '<w:compat><w:compatSetting w:name="compatibilityMode" w:uri="http://schemas.microsoft.com/office/word" w:val="15"/></w:compat>'
    '</w:settings>'
)
_DOCX_STYLES = _DOCX_XML_HEAD + (
    '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
    '<w:docDefaults><w:rPrDefault><w:rPr>'
    '<w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="Microsoft YaHei" w:cs="Times New Roman"/>'
    '<w:sz w:val="28"/><w:szCs w:val="28"/></w:rPr></w:rPrDefault>'
    '<w:pPrDefault><w:pPr><w:spacing w:after="120" w:line="300" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>'
    '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>'
    '<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn w:val="Normal"/>'
    '<w:next w:val="Normal"/><w:qFormat/>'
    '<w:pPr><w:spacing w:before="240" w:after="240"/><w:jc w:val="center"/></w:pPr>'
    '<w:rPr><w:b/><w:sz w:val="44"/><w:szCs w:val="44"/></w:rPr></w:style>'
    '<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/>'
    '<w:next w:val="Normal"/><w:qFormat/>'
    '<w:pPr><w:keepNext/><w:keepLines/><w:spacing w:before="360" w:after="160"/><w:outlineLvl w:val="0"/></w:pPr>'
    '<w:rPr><w:b/><w:color w:val="2F5496"/><w:sz w:val="32"/><w:szCs w:val="32"/></w:rPr></w:style>'
    '<w:style w:type="paragraph" w:customStyle="1" w:styleId="Caption"><w:name w:val="Writeup Caption"/>'
    '<w:basedOn w:val="Normal"/>'
    '<w:pPr><w:spacing w:before="40" w:after="200"/><w:jc w:val="center"/></w:pPr>'
    '<w:rPr><w:color w:val="7F7F7F"/><w:sz w:val="21"/><w:szCs w:val="21"/></w:rPr></w:style>'
    '<w:style w:type="paragraph" w:customStyle="1" w:styleId="Code"><w:name w:val="Writeup Code"/>'
    '<w:basedOn w:val="Normal"/>'
    '<w:pPr><w:shd w:val="clear" w:color="auto" w:fill="F2F4F7"/>'
    '<w:spacing w:before="0" w:after="0" w:line="240" w:lineRule="auto"/><w:ind w:left="240"/></w:pPr>'
    '<w:rPr><w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:eastAsia="Microsoft YaHei"/>'
    '<w:sz w:val="21"/><w:szCs w:val="21"/></w:rPr></w:style>'
    '</w:styles>'
)


def _esc(value) -> str:
    """XML 文本转义 + 去掉 XML 1.0 非法控制字符。"""
    cleaned = "".join(
        ch
        for ch in str(value)
        if ch in "\t\n\r"
        or 0x20 <= ord(ch) <= 0xD7FF
        or 0xE000 <= ord(ch) <= 0xFFFD
        or 0x10000 <= ord(ch) <= 0x10FFFF
    )
    return _sax_escape(cleaned, {'"': "&quot;"})


def _image_dims(data: bytes, ext: str) -> tuple[int, int] | None:
    """从图片文件头读像素宽高（PNG/GIF/JPEG/WebP），读不出返回 None。"""
    try:
        if ext == "png" and len(data) >= 24 and data[12:16] == b"IHDR":
            w, h = struct.unpack(">II", data[16:24])
            return (w, h) if w and h else None
        if ext == "gif" and len(data) >= 10:
            w, h = struct.unpack("<HH", data[6:10])
            return (w, h) if w and h else None
        if ext == "jpg" and len(data) >= 4:
            i, n = 2, len(data)
            while i + 4 <= n:
                if data[i] != 0xFF:
                    i += 1
                    continue
                marker = data[i + 1]
                if marker == 0xFF:
                    i += 1
                    continue
                if marker in (0xD8, 0xD9) or 0xD0 <= marker <= 0xD7:
                    i += 2
                    continue
                seglen = struct.unpack(">H", data[i + 2 : i + 4])[0]
                if 0xC0 <= marker <= 0xCF and marker not in (0xC4, 0xC8, 0xCC) and i + 9 <= n:
                    h, w = struct.unpack(">HH", data[i + 5 : i + 9])
                    return (w, h) if w and h else None
                i += 2 + max(seglen, 2)
            return None
        if ext == "webp" and len(data) >= 30:
            fourcc = data[12:16]
            if fourcc == b"VP8X":
                return (1 + int.from_bytes(data[24:27], "little"), 1 + int.from_bytes(data[27:30], "little"))
            if fourcc == b"VP8 " and data[23:26] == b"\x9d\x01\x2a":
                w = struct.unpack("<H", data[26:28])[0] & 0x3FFF
                h = struct.unpack("<H", data[28:30])[0] & 0x3FFF
                return (w, h) if w and h else None
            if fourcc == b"VP8L" and data[20] == 0x2F:
                bits = int.from_bytes(data[21:25], "little")
                return ((bits & 0x3FFF) + 1, ((bits >> 14) & 0x3FFF) + 1)
    except Exception:
        return None
    return None


def _docx_rpr(*, bold: bool = False, code: bool = False, size: int | None = None, color: str | None = None) -> str:
    bits = []
    if code:
        bits.append('<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:eastAsia="Microsoft YaHei"/>')
    if bold:
        bits.append("<w:b/>")
    if color:
        bits.append(f'<w:color w:val="{color}"/>')
    if size:
        bits.append(f'<w:sz w:val="{size}"/><w:szCs w:val="{size}"/>')
    return f"<w:rPr>{''.join(bits)}</w:rPr>" if bits else ""


def _docx_run(text: str, **fmt) -> str:
    return f'<w:r>{_docx_rpr(**fmt)}<w:t xml:space="preserve">{_esc(text)}</w:t></w:r>'


def _docx_p(inner: str, style: str | None = None, ppr_extra: str = "") -> str:
    ppr_inner = (f'<w:pStyle w:val="{style}"/>' if style else "") + ppr_extra
    ppr = f"<w:pPr>{ppr_inner}</w:pPr>" if ppr_inner else ""
    return f"<w:p>{ppr}{inner}</w:p>"


_INLINE_TOKEN = re.compile(r"(\*\*[^*\n]+\*\*|`[^`\n]+`)")


def _docx_inline(text: str) -> str:
    """正文行内格式：`行内代码` → Consolas；**加粗** → 加粗；其余原样。"""
    out = []
    for token in _INLINE_TOKEN.split(str(text)):
        if not token:
            continue
        if token.startswith("**") and token.endswith("**") and len(token) > 4:
            out.append(_docx_run(token[2:-2], bold=True))
        elif token.startswith("`") and token.endswith("`") and len(token) > 2:
            out.append(_docx_run(token[1:-1], code=True, size=24))
        else:
            out.append(_docx_run(token))
    return "".join(out)


def _writeup_body_blocks(body: str) -> list[tuple[str, object]]:
    """正文 → [('p', 行文本) | ('code', [代码行...])]；支持 ``` 围栏代码块，空行忽略。"""
    blocks: list[tuple[str, object]] = []
    in_code = False
    code: list[str] = []
    for raw in str(body or "").splitlines():
        line = raw.rstrip()
        if line.strip().startswith("```"):
            if in_code:
                blocks.append(("code", code))
                code = []
                in_code = False
            else:
                in_code = True
            continue
        if in_code:
            code.append(line)
        elif line.strip():
            blocks.append(("p", line.strip()))
    if in_code and code:
        blocks.append(("code", code))
    return blocks


def _writeup_row_images(row) -> list[str]:
    try:
        imgs = json.loads(row["images"] or "[]")
    except Exception:
        imgs = []
    return [str(x) for x in imgs] if isinstance(imgs, list) else []


def _writeup_build_docx(out_path: Path, rows, flags, title: str, intro: str, board_root: Path) -> dict:
    """把 writeup 步骤拼成 Word 文档（.docx，纯标准库写 OOXML zip，图片内嵌）。

    版式（像人交的 Word writeup）：A4；Title 大标题居中；导语段落；每步 Heading1
    `N. 标题`（Word 导航窗格可见）+ 可选 URL 行（正文已写则不重复）+ 正文段落（`行内代码`、
    **加粗**、``` 围栏代码块）+ 截图按页宽内嵌居中 + 图下小字图注「图 N 标题」；
    文末 `Flag` 小节等宽字体。返回 {"steps", "images", "missing"}。
    """
    max_cx = int(15.0 * 360000)  # 15cm（A4 可用宽 15.9cm 留边）
    max_cy = int(19.0 * 360000)  # 19cm，防超长截图撑破一页

    def fit(w: int, h: int) -> tuple[int, int]:
        if not w or not h:
            w, h = 16, 9
        cx = min(w * 9525, max_cx)  # 96dpi 自然尺寸（1px = 9525 EMU），超宽按页宽缩
        cy = int(round(cx * h / w))
        if cy > max_cy:
            cy = max_cy
            cx = int(round(cy * w / h))
        return max(cx, 1), max(cy, 1)

    # 样式表 + 直接格式双写：Word 认样式（导航窗格/大纲），只读样式名的轻量渲染器也看得出层级。
    def heading(text: str) -> str:
        return _docx_p(
            _docx_run(text, bold=True, size=32, color="2F5496"),
            style="Heading1",
            ppr_extra='<w:keepNext/><w:spacing w:before="360" w:after="160"/>',
        )

    def code_line(text: str) -> str:
        return _docx_p(
            _docx_run(text, code=True, size=21),
            style="Code",
            ppr_extra='<w:shd w:val="clear" w:color="auto" w:fill="F2F4F7"/>'
            '<w:spacing w:before="0" w:after="0" w:line="240" w:lineRule="auto"/><w:ind w:left="240"/>',
        )

    def caption(text: str) -> str:
        return _docx_p(
            _docx_run(text, size=21, color="7F7F7F"),
            style="Caption",
            ppr_extra='<w:spacing w:before="40" w:after="200"/><w:jc w:val="center"/>',
        )

    parts: list[str] = [
        _docx_p(
            _docx_run(title, bold=True, size=44),
            style="Title",
            ppr_extra='<w:spacing w:before="240" w:after="240"/><w:jc w:val="center"/>',
        )
    ]
    for line in str(intro or "").splitlines():
        if line.strip():
            parts.append(_docx_p(_docx_inline(line.strip())))

    media: list[tuple[str, bytes]] = []
    img_rels: list[tuple[str, str]] = []
    missing: list[str] = []
    img_no = 0
    for idx, r in enumerate(rows, 1):
        step_title = str(r["title"] or "").strip()
        parts.append(heading(f"{idx}. {step_title}"))
        body = str(r["body"] or "").strip()
        url = str(r["url"] or "").strip()
        # 正文里已经写了这个 URL 就不再单独出一行，免得像机器拼的重复
        if url and url not in body:
            parts.append(_docx_p(f'<w:r>{_docx_rpr(code=True, size=21, color="595959")}'
                                 f'<w:t xml:space="preserve">{_esc(url)}</w:t></w:r>'))
        for kind, payload in _writeup_body_blocks(body):
            if kind == "code":
                for line in payload:
                    parts.append(code_line(line if line.strip() else " "))
            else:
                parts.append(_docx_p(_docx_inline(str(payload))))
        rels = _writeup_row_images(r)
        for j, rel in enumerate(rels):
            img_abs = (board_root / rel).resolve()
            if not img_abs.is_file():
                missing.append(rel)
                continue
            ext = _sniff_image(img_abs)
            if not ext:
                missing.append(rel)
                continue
            try:
                data = img_abs.read_bytes()
            except OSError:
                missing.append(rel)
                continue
            if ext == "webp":
                # 旧版 Word 不认 WebP：有 Pillow 就转成 PNG 再嵌，没有就原样嵌
                try:
                    import io
                    from PIL import Image as _PILImage

                    buf = io.BytesIO()
                    _PILImage.open(io.BytesIO(data)).save(buf, format="PNG")
                    data = buf.getvalue()
                    ext = "png"
                except Exception:
                    pass
            dims = _image_dims(data, ext)
            cx, cy = fit(*(dims or (16, 9)))
            img_no += 1
            media_name = f"image{img_no}.{ext}"
            rid = f"rId{len(img_rels) + 3}"
            media.append((media_name, data))
            img_rels.append((rid, media_name))
            alt = step_title if len(rels) == 1 else f"{step_title}（{j + 1}/{len(rels)}）"
            parts.append(
                '<w:p><w:pPr><w:spacing w:before="120" w:after="40"/><w:jc w:val="center"/></w:pPr>'
                '<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0">'
                f'<wp:extent cx="{cx}" cy="{cy}"/><wp:effectExtent l="0" t="0" r="0" b="0"/>'
                f'<wp:docPr id="{img_no}" name="图片 {img_no}" descr="{_esc(alt)}"/>'
                '<wp:cNvGraphicFramePr><a:graphicFrameLocks noChangeAspect="1"/></wp:cNvGraphicFramePr>'
                '<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">'
                '<pic:pic><pic:nvPicPr>'
                f'<pic:cNvPr id="{img_no}" name="{media_name}"/><pic:cNvPicPr/>'
                '</pic:nvPicPr><pic:blipFill>'
                f'<a:blip r:embed="{rid}"/><a:stretch><a:fillRect/></a:stretch>'
                '</pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/>'
                f'<a:ext cx="{cx}" cy="{cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom>'
                '</pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>'
            )
            parts.append(caption(f"图 {img_no}  {alt}"))

    if flags:
        parts.append(heading("Flag"))
        for f in flags:
            parts.append(code_line(str(f["value"])))

    parts.append(
        '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>'
        '<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" '
        'w:header="851" w:footer="992" w:gutter="0"/></w:sectPr>'
    )
    document = _DOCX_XML_HEAD + f"<w:document {_DOCX_NS}><w:body>" + "".join(parts) + "</w:body></w:document>"

    rel_items = [
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>',
        '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings" Target="settings.xml"/>',
    ]
    for rid, name in img_rels:
        rel_items.append(
            f'<Relationship Id="{rid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/{name}"/>'
        )
    rels_xml = (
        _DOCX_XML_HEAD
        + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        + "".join(rel_items)
        + "</Relationships>"
    )

    stamp = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    core_xml = (
        _DOCX_XML_HEAD
        + '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" '
        'xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" '
        'xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">'
        + f"<dc:title>{_esc(title)}</dc:title><dc:creator>muteki</dc:creator>"
        + f'<dcterms:created xsi:type="dcterms:W3CDTF">{stamp}</dcterms:created>'
        + f'<dcterms:modified xsi:type="dcterms:W3CDTF">{stamp}</dcterms:modified>'
        + "</cp:coreProperties>"
    )

    out_path.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(out_path, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("[Content_Types].xml", _DOCX_CONTENT_TYPES)
        zf.writestr("_rels/.rels", _DOCX_ROOT_RELS)
        zf.writestr("docProps/core.xml", core_xml)
        zf.writestr("docProps/app.xml", _DOCX_APP)
        zf.writestr("word/document.xml", document)
        zf.writestr("word/styles.xml", _DOCX_STYLES)
        zf.writestr("word/settings.xml", _DOCX_SETTINGS)
        zf.writestr("word/_rels/document.xml.rels", rels_xml)
        for name, data in media:
            zf.writestr(f"word/media/{name}", data)
    return {"steps": len(rows), "images": img_no, "missing": missing}


def cmd_writeup(args: argparse.Namespace) -> int:
    """写题时间线：worker 边做边记关键步骤+截图；build 默认拼成带内嵌图的 Word 题解
    writeup-<题>.docx（人写 writeup 的成品形态），--format md 才出 Markdown。

    截图必须是真实存在的图片文件（按文件头识别 PNG/JPEG/WebP/GIF），复制进
    .muteki-board/writeup-<题>/img/ 并改名 w<id>-<slug>.<ext>；build 时 Word 版把图
    内嵌进 docx（居中、图下小字图注），Markdown 版用相对链接；Flag 段自动带出本题
    非 rejected 的 flag。
    """
    action = getattr(args, "writeup_action", None) or "list"
    conn = connect()
    ch = str(getattr(args, "challenge", None) or current_challenge(conn)).strip() or current_challenge(conn)

    if action == "add":
        title = str(args.title or "").strip()
        if not title:
            print("writeup 标题不能为空", file=sys.stderr)
            return 2
        body = str(args.body or "").strip()
        url = str(getattr(args, "url", "") or "").strip()
        raw_images = [str(x).strip() for x in (getattr(args, "image", None) or []) if str(x).strip()]
        prepared: list[tuple[Path, str]] = []
        seen: set[str] = set()
        for src in raw_images:
            p = Path(src).expanduser()
            if not p.is_file():
                print(f"截图文件不存在：{src}（不登记，避免假图）", file=sys.stderr)
                return 2
            ext = _sniff_image(p)
            if not ext:
                print(f"不是可识别的图片（PNG/JPEG/WebP/GIF）：{src}", file=sys.stderr)
                return 2
            rp = p.resolve()
            key = str(rp).lower()
            if key in seen:
                continue
            seen.add(key)
            prepared.append((rp, ext))

        cur = conn.execute(
            "INSERT INTO writeup_steps (challenge, title, body, url, images, created_at) "
            "VALUES (?, ?, ?, ?, '[]', ?)",
            (ch, title, body, url, now()),
        )
        sid = cur.lastrowid
        img_dir = Path(_writeup_dir(conn, ch)) / "img"
        img_root = img_dir.resolve()
        slug = _slug(title)
        rels: list[str] = []
        copied: list[Path] = []
        try:
            for i, (srcp, ext) in enumerate(prepared):
                suffix = f"-{i + 1}" if len(prepared) > 1 else ""
                name = f"w{sid}-{slug}{suffix}.{ext}"
                dest = (img_root / name).resolve()
                rels.append(f"{_writeup_dirname(ch)}/img/{name}")
                if dest == srcp:
                    continue
                img_dir.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(srcp, dest)
                copied.append(dest)
            conn.execute(
                "UPDATE writeup_steps SET images=? WHERE id=?",
                (json.dumps(rels, ensure_ascii=False), sid),
            )
            record(conn, "writeup_step", {"challenge": ch, "id": sid, "title": title, "images": len(rels)})
            conn.commit()
        except OSError as exc:
            conn.rollback()
            for item in copied:
                try:
                    item.unlink()
                except OSError:
                    pass
            print(f"writeup 截图保存失败：{exc}", file=sys.stderr)
            return 2

        # 截图源若是 worker 存在黑板目录里的临时文件（如 ego_screenshot 落图），复制完就清掉，别堆垃圾。
        board_root = Path(_board_dir(conn)).resolve()
        for srcp, _ext in prepared:
            try:
                if board_root in srcp.parents and img_root not in srcp.parents:
                    _unlink_force(srcp)
            except OSError:
                pass

        print(f"w{sid} 已记录：{title}（图 {len(rels)} 张）")
        for rel in rels:
            print(f"  图: {rel}")
        print(f"  收尾拼题解：board.py writeup build → {_writeup_docx_path(conn, ch)}")
        return 0

    if action == "list":
        if getattr(args, "all", False):
            rows = conn.execute("SELECT * FROM writeup_steps ORDER BY id").fetchall()
        else:
            rows = conn.execute(
                "SELECT * FROM writeup_steps WHERE challenge=? ORDER BY id", (ch,)
            ).fetchall()
        print(f"# writeup 步骤（题 {ch}，{len(rows)} 条）")
        for r in rows:
            try:
                n_img = len(json.loads(r["images"] or "[]"))
            except Exception:
                n_img = 0
            extra = f"图{n_img}" if n_img else "无图"
            url = f"  {r['url']}" if r["url"] else ""
            print(f"- w{r['id']}  {r['created_at']}  [{extra}] {short(r['title'], 60)}{url}")
        if not rows:
            print('（空：做题时用 board.py writeup add "<小标题>" "<说明>" --image <截图> 记录）')
        return 0

    if action == "show":
        sid = _parse_wid(args.id)
        if sid is None:
            print(f"无法解析 writeup id：{args.id}", file=sys.stderr)
            return 2
        row = conn.execute(
            "SELECT * FROM writeup_steps WHERE id=? AND challenge=?", (sid, ch)
        ).fetchone()
        if row is None:
            print(f"没有 {args.id}")
            return 1
        print(f"w{row['id']} · {row['title']} · {row['created_at']} · 题 {row['challenge']}")
        if row["url"]:
            print(f"url: {row['url']}")
        if row["body"]:
            print(row["body"])
        for rel in json.loads(row["images"] or "[]"):
            print(f"![{row['title']}]({rel})")
        return 0

    if action == "del":
        sid = _parse_wid(args.id)
        if sid is None:
            print(f"无法解析 writeup id：{args.id}", file=sys.stderr)
            return 2
        row = conn.execute(
            "SELECT * FROM writeup_steps WHERE id=? AND challenge=?", (sid, ch)
        ).fetchone()
        if row is None:
            print(f"没有 {args.id}")
            return 1
        wu_root = Path(_writeup_dir(conn, ch)).resolve()
        removed = 0
        for rel in json.loads(row["images"] or "[]"):
            try:
                target = (Path(_board_dir(conn)) / str(rel)).resolve()
                # 只删 writeup 目录里的图，防脏数据把删除打到别处
                if wu_root in target.parents and target.is_file():
                    _unlink_force(target)
                    removed += 1
            except OSError:
                pass
        conn.execute("DELETE FROM writeup_steps WHERE id=? AND challenge=?", (sid, ch))
        record(conn, "writeup_deleted", {"challenge": ch, "id": sid, "title": row["title"]})
        conn.commit()
        print(f"已删除 w{sid}（{row['title']}），连同 {removed} 张图")
        return 0

    if action == "build":
        rows = conn.execute(
            "SELECT * FROM writeup_steps WHERE challenge=? ORDER BY id", (ch,)
        ).fetchall()
        if not rows:
            print(
                f"题 {ch} 还没有 writeup 步骤：做题时用 board.py writeup add 记录"
                "（或用 --challenge 指定别的题）",
                file=sys.stderr,
            )
            return 1
        out_arg = str(getattr(args, "out", "") or "").strip()
        fmt = str(getattr(args, "format", "") or "").strip().lower()
        if fmt not in ("docx", "md"):
            fmt = "md" if out_arg.lower().endswith(".md") else "docx"
        title = str(getattr(args, "title", "") or "").strip() or f"{ch} Writeup"
        intro = str(getattr(args, "intro", "") or "").strip()
        flags = conn.execute(
            "SELECT value FROM flags WHERE challenge=? AND status != 'rejected' ORDER BY id", (ch,)
        ).fetchall()
        board_root = Path(_board_dir(conn)).resolve()
        if fmt == "docx":
            out = (
                Path(out_arg).expanduser().resolve()
                if out_arg
                else Path(_writeup_docx_path(conn, ch)).resolve()
            )
            try:
                stats = _writeup_build_docx(out, rows, flags, title, intro, board_root)
            except OSError as exc:
                print(f"写 writeup 失败（{out}）：{exc}", file=sys.stderr)
                return 2
            print(f"已写 {out}（{stats['steps']} 步，{stats['images']} 张图，Word 内嵌图片）")
            if stats["missing"]:
                print(
                    f"（提示：{len(stats['missing'])} 张截图文件不存在或不是图片：{', '.join(stats['missing'][:3])}）",
                    file=sys.stderr,
                )
            return 0

        out = (
            Path(out_arg).expanduser().resolve()
            if out_arg
            else Path(_writeup_md_path(conn, ch)).resolve()
        )
        lines = [f"# {title}", ""]
        if intro:
            lines += [intro, ""]
        total_img = 0
        missing: list[str] = []
        for idx, r in enumerate(rows, 1):
            lines += [f"## {idx}. {r['title']}", ""]
            body = str(r["body"] or "").strip()
            # 正文里已经写了这个 URL 就不再单独出一行，免得像机器拼的重复
            if r["url"] and str(r["url"]).strip() not in body:
                lines += [f"`{str(r['url']).strip()}`", ""]
            if body:
                lines += [body, ""]
            imgs = _writeup_row_images(r)
            alt_title = str(r["title"]).replace("[", "(").replace("]", ")")
            for j, rel in enumerate(imgs):
                img_abs = (board_root / str(rel)).resolve()
                if not img_abs.is_file():
                    missing.append(str(rel))
                try:
                    link = Path(os.path.relpath(str(img_abs), str(out.parent))).as_posix()
                except ValueError:
                    link = img_abs.as_posix()
                alt = alt_title if len(imgs) == 1 else f"{alt_title}（{j + 1}/{len(imgs)}）"
                lines.append(f"![{alt}]({link})")
                total_img += 1
            if imgs:
                lines.append("")
        if flags:
            lines += ["## Flag", "", "```", *[str(f["value"]) for f in flags], "```", ""]
        md = "\n".join(lines).rstrip() + "\n"
        try:
            out.parent.mkdir(parents=True, exist_ok=True)
            out.write_text(md, encoding="utf-8")
        except OSError as exc:
            print(f"写 writeup 失败（{out}）：{exc}", file=sys.stderr)
            return 2
        print(f"已写 {out}（{len(rows)} 步，{total_img} 张图）")
        if missing:
            print(
                f"（提示：{len(missing)} 张截图文件不存在：{', '.join(missing[:3])}）",
                file=sys.stderr,
            )
        return 0

    print(f"未知 writeup 子命令：{action}", file=sys.stderr)
    return 2


def cmd_adopt(args: argparse.Namespace) -> int:
    """B4：把记录归属迁移到目标题（默认当前题），解决 legacy / 旧题数据孤儿问题。"""
    conn = connect()
    ch = current_challenge(conn)
    target = str(args.challenge or ch).strip()
    if not target:
        print("目标题名不能为空", file=sys.stderr)
        return 2
    ids: list[str] = []
    for item in args.ids:
        for piece in str(item).replace(",", " ").split():
            piece = piece.strip()
            if piece and piece not in ids:
                ids.append(piece)
    if not ids:
        print("没有给出要迁移的记录 id", file=sys.stderr)
        return 2

    moved: list[dict] = []
    skipped: list[str] = []
    for raw in ids:
        prefix = raw[0].lower() if raw[:1].isalpha() else ""
        number = raw[1:] if raw[:1].isalpha() else raw
        table = ADOPT_TABLES.get(prefix)
        if table is None or not number.isdigit():
            skipped.append(f"{raw}（无法解析）")
            continue
        rid = int(number)
        row = conn.execute(f"SELECT id, challenge FROM {table} WHERE id = ?", (rid,)).fetchone()
        if row is None:
            skipped.append(f"{raw}（不存在）")
            continue
        source = str(row["challenge"])
        if source == target:
            skipped.append(f"{raw}（已在题 {target}）")
            continue
        if table == "flags":
            value = conn.execute("SELECT value FROM flags WHERE id = ?", (rid,)).fetchone()["value"]
            clash = conn.execute(
                "SELECT id FROM flags WHERE challenge = ? AND value = ?", (target, value)
            ).fetchone()
            if clash is not None:
                skipped.append(f"{raw}（目标题已有同值 flag g{clash['id']}）")
                continue
        conn.execute(f"UPDATE {table} SET challenge = ? WHERE id = ?", (target, rid))
        moved.append({"id": raw, "table": table, "from": source, "to": target})

    if moved:
        # challenge 必须是「迁移目标题」而不是当前题：adopt --challenge 可以迁到别的题。
        # 缺这个字段会让 report 的按题过滤把整条事件丢掉（v1.5.0 缺陷）。
        commit_with_event(
            conn,
            "adopted",
            {"challenge": target, "target": target, "moved": moved, "skipped": skipped},
        )
    print(
        f"归属迁移 → 题 {target}：成功 {len(moved)} 条"
        + (f"，跳过 {len(skipped)} 条" if skipped else "")
    )
    for item in moved:
        print(f"  {item['id']}  {item['from']} → {item['to']}")
    for note in skipped:
        print(f"  跳过 {note}")
    return 0 if moved else 1


def cmd_stats(args: argparse.Namespace) -> int:
    conn = connect()
    ch = current_challenge(conn)
    all_flag = bool(getattr(args, "all", False))
    cond, params = _scope(conn, all_flag)

    def count(sql: str) -> int:
        return int(conn.execute(sql, params).fetchone()["c"])

    facts = count(f"SELECT COUNT(*) c FROM facts WHERE 1=1{cond}")
    obs = count(f"SELECT COUNT(*) c FROM facts WHERE level='observation'{cond}")
    deadends = count(f"SELECT COUNT(*) c FROM deadends WHERE 1=1{cond}")
    flags = count(f"SELECT COUNT(*) c FROM flags WHERE 1=1{cond}")
    events = int(conn.execute("SELECT COUNT(*) c FROM events").fetchone()["c"])
    claims = count(
        f"SELECT COUNT(*) c FROM claims WHERE expires_at > {int(time.time())}{cond}"
    )
    artifacts = len(load_artifact_index())
    tasks = count(f"SELECT COUNT(*) c FROM tasks WHERE 1=1{cond}")
    open_tasks = count(f"SELECT COUNT(*) c FROM tasks WHERE status IN ('open','claimed'){cond}")
    open_reviews = count(f"SELECT COUNT(*) c FROM reviews WHERE status='open'{cond}")
    scope_note = "全部题" if all_flag else f"题 {ch}"
    print(
        f"黑板 {db_path()}（{scope_note}）\n"
        f"事实 {facts}（其中观察 {obs}）· 死路 {deadends} · flag {flags} · "
        f"事件 {events} · 活跃认领 {claims} · 证据 {artifacts} · "
        f"任务 {tasks}（进行中 {open_tasks}）· 复核 {open_reviews}"
    )
    return 0


def _read_jsonl(path: Path) -> list[dict]:
    out: list[dict] = []
    try:
        with path.open("r", encoding="utf-8", errors="replace") as handle:
            for line in handle:
                line = line.strip()
                if not line:
                    continue
                try:
                    item = json.loads(line)
                except Exception:
                    continue
                if isinstance(item, dict):
                    out.append(item)
    except FileNotFoundError:
        pass
    return out


def _read_json_list(path: Path) -> list[dict]:
    try:
        data = json.loads(path.read_text(encoding="utf-8-sig"))
    except Exception:
        return []
    if not isinstance(data, list):
        return []
    return [x for x in data if isinstance(x, dict)]


def cmd_report(args: argparse.Namespace) -> int:
    """B5：一屏复盘报告（默认 Markdown，可直接贴 writeup / release notes）。"""
    conn = connect()
    current = current_challenge(conn)
    target = getattr(args, "challenge", None)
    all_flag = bool(getattr(args, "all", False)) and not target
    ch = str(target).strip() if target else current
    cond, params = ("", []) if all_flag else (" AND challenge = ?", [ch])

    # 尸检喂立法：report 顺手写 lessons-<题>.md，下次派单自动注入（失败不阻断报告，但要说一声）。
    try:
        with open(_lessons_path(conn, ch), "w", encoding="utf-8") as f:
            f.write(_lessons_markdown(conn, ch))
    except OSError as exc:
        print(f"（提示：自动写 lessons 失败：{exc}；不影响报告）", file=sys.stderr)

    facts = conn.execute(
        f"SELECT * FROM facts WHERE level='fact' AND superseded_by IS NULL{cond} ORDER BY id", params
    ).fetchall()
    observations = conn.execute(
        f"SELECT * FROM facts WHERE level='observation' AND superseded_by IS NULL{cond} ORDER BY id", params
    ).fetchall()
    deadends = conn.execute(f"SELECT * FROM deadends WHERE 1=1{cond} ORDER BY id", params).fetchall()
    flags = conn.execute(f"SELECT * FROM flags WHERE 1=1{cond} ORDER BY id", params).fetchall()
    tasks = conn.execute(f"SELECT * FROM tasks WHERE 1=1{cond} ORDER BY id", params).fetchall()
    reviews = conn.execute(f"SELECT * FROM reviews WHERE 1=1{cond} ORDER BY id", params).fetchall()

    events = []
    for row in conn.execute("SELECT ts, kind, payload FROM events ORDER BY id").fetchall():
        try:
            payload = json.loads(row["payload"])
        except Exception:
            payload = {}
        if not all_flag and str(payload.get("challenge", "")) != ch:
            continue
        events.append({"ts": row["ts"], "kind": row["kind"], "payload": payload})

    storage = artifact_dir()
    runs = [r for r in _read_json_list(storage / "runs.json") if all_flag or str(r.get("challenge", "")) == ch]
    costs = [c for c in _read_json_list(storage / "costs.json") if all_flag or str(c.get("challenge", "")) == ch]
    cost_total = sum(float(c.get("usd") or 0) for c in costs)
    subagents = _read_jsonl(storage / "subagents.jsonl")

    task_status: dict[str, int] = {}
    for row in tasks:
        task_status[row["status"]] = task_status.get(row["status"], 0) + 1
    flag_status: dict[str, int] = {}
    for row in flags:
        key = str(dict(row).get("status") or "candidate")
        flag_status[key] = flag_status.get(key, 0) + 1
    open_reviews = [dict(r) for r in reviews if r["status"] == "open"]

    span = ""
    if events:
        span = f"{events[0]['ts']} → {events[-1]['ts']}"

    data = {
        "challenge": ch if not all_flag else "(全部题)",
        "current_challenge": current,
        "db": str(db_path()),
        "artifacts": str(storage),
        "generated_at": now(),
        "counts": {
            "facts": len(facts),
            "observations": len(observations),
            "deadends": len(deadends),
            "flags": len(flags),
            "tasks": len(tasks),
            "reviews": len(reviews),
            "open_reviews": len(open_reviews),
            "events": len(events),
        },
        "task_status": task_status,
        "flag_status": flag_status,
        "span": span,
        "dispatches": len(runs),
        "cli_cost_usd": round(cost_total, 4),
        "subagent_events": len(subagents),
        "flags": [dict(r) for r in flags],
        "facts": [dict(r) for r in facts],
        "observations": [dict(r) for r in observations],
        "deadends": [dict(r) for r in deadends],
        "tasks": [dict(r) for r in tasks],
        "reviews": [dict(r) for r in reviews],
        "timeline": events,
    }

    if getattr(args, "json", False):
        print(json.dumps(data, ensure_ascii=False, indent=2))
        return 0

    scope = "全部题" if all_flag else f"题 {ch}"
    lines = [
        f"# Muteki 复盘报告 · {scope}",
        "",
        f"- 生成时间：{data['generated_at']}",
        f"- 黑板：{data['db']}",
        f"- 证据库：{data['artifacts']}",
        f"- 作战跨度：{span or '（无事件）'}",
        f"- 派单记录：{len(runs)} 条 · CLI 成本：${cost_total:.4f} · 子代理日志：{len(subagents)} 条（全机累计）",
        "",
        "## 概览",
        "",
        f"事实 {len(facts)}（另有观察 {len(observations)}）· 死路 {len(deadends)} · "
        f"flag {len(flags)}（{', '.join(f'{k} {v}' for k, v in sorted(flag_status.items())) or '无'}）· "
        f"任务 {len(tasks)}（{', '.join(f'{k} {v}' for k, v in sorted(task_status.items())) or '无'}）· "
        f"复核 {len(reviews)}（待处理 {len(open_reviews)}）",
        "",
    ]

    lines += ["## flag", ""]
    if flags:
        for row in flags:
            d = dict(row)
            arts = json.loads(d.get("artifacts") or "[]")
            lines.append(
                f"- g{d['id']} [{d.get('status') or 'candidate'}] `{d['value']}`"
                f"（题 {d['challenge']}，{d['created_at']}）"
            )
            lines.append(f"  来源：{d.get('source') or '未注明'}；证据：{', '.join(arts) or '未绑定'}")
            if d.get("verified_by"):
                lines.append(f"  判定依据：{d['verified_by']}")
            if d.get("note"):
                lines.append(f"  备注：{d['note']}")
    else:
        lines.append("（无）")
    lines.append("")

    lines += ["## 已证实事实", ""]
    if facts:
        for row in facts:
            arts = json.loads(row["artifacts"] or "[]")
            lines.append(f"- f{row['id']} {row['title']}（证据：{', '.join(arts) or '无'}）")
            lines.append(f"  {row['content']}")
    else:
        lines.append("（无）")
    lines.append("")

    lines += ["## 已排除方向", ""]
    if deadends:
        for row in deadends:
            arts = json.loads(row["artifacts"] or "[]")
            lines.append(f"- d{row['id']} {row['reason']}（证据：{', '.join(arts) or '无'}）")
            if row["tested"]:
                lines.append(f"  测了什么：{row['tested']}")
            if row["observed"]:
                lines.append(f"  实际看到：{row['observed']}")
    else:
        lines.append("（无）")
    lines.append("")

    lines += ["## 任务", ""]
    if tasks:
        for row in tasks:
            owner = f"，归 {row['owner']}" if row["owner"] else ""
            lines.append(f"- t{row['id']} [{row['status']}] p{row['priority']} {row['title']}{owner}")
            if row["detail"]:
                lines.append(f"  {row['detail']}")
    else:
        lines.append("（无）")
    lines.append("")

    lines += ["## 复核意见", ""]
    if reviews:
        for row in reviews:
            tgt = f" → {row['target']}" if row["target"] else ""
            lines.append(f"- r{row['id']} [{row['kind']}] {row['status']}{tgt} {row['note']}")
    else:
        lines.append("（无）")
    lines.append("")

    if observations:
        lines += ["## 未证实观察（不要当结论用）", ""]
        for row in observations:
            lines.append(f"- f{row['id']} {row['title']}：{row['content']}")
        lines.append("")

    lines += ["## 时间线", ""]
    if events:
        for item in events:
            p = item["payload"]
            ident = p.get("id")
            prefix = {"fact": "f", "observation": "f", "deadend": "d", "flag": "g"}.get(item["kind"], "")
            label = f"{prefix}{ident}" if prefix and ident is not None else item["kind"]
            extra = p.get("title") or p.get("reason") or p.get("value") or p.get("note") or ""
            if item["kind"] == "flag_status":
                extra = f"{p.get('from')} → {p.get('to')}"
            if item["kind"] == "adopted":
                extra = f"迁移 {len(p.get('moved') or [])} 条 → {p.get('target')}"
            lines.append(f"- {item['ts']}  {item['kind']}  {label}  {short(str(extra), 120)}")
    else:
        lines.append("（无事件）")
    lines.append("")

    print("\n".join(lines).rstrip())
    return 0


def record_id_type(prefix: str):
    """argparse 类型：既接受纯数字 1，也接受带前缀的 t1 / g1 / r1。

    read / search / task list 都用带前缀的 id 展示，子代理照着抄就会写
    `task done t1`；以前只收纯数字，报 invalid int value 让它绕一次弯。
    前缀必须与命令匹配（task 收 t、flagstatus 收 g、review 收 r），
    写错前缀仍然报错，不会静默当成另一条记录。
    """

    def parse(raw: str) -> int:
        text = str(raw).strip()
        if text[:1].lower() == prefix:
            text = text[1:]
        if not text.isdigit():
            raise argparse.ArgumentTypeError(
                f"id 应为 {prefix}<数字> 或纯数字，收到：{raw}"
            )
        return int(text)

    return parse


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="board.py", description="Muteki 作战黑板（按题隔离）")
    parser.add_argument(
        "--version",
        action="version",
        version=f"muteki-board {__version__}",
        help="打印黑板脚本版本（用于核对本机装的是哪个 release）",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    p = sub.add_parser("use", help="切换当前题（旧题数据保留但默认不可见）")
    p.add_argument("name")
    p.set_defaults(func=cmd_use)

    p = sub.add_parser("current", help="打印当前题名")
    p.set_defaults(func=cmd_current)

    p = sub.add_parser("context", help="打印当前黑板摘要")
    p.add_argument("--facts", type=int, default=12)
    p.add_argument("--deadends", type=int, default=12)
    p.add_argument("--budget", type=int, default=0, help="字符预算，0=不限；输出总长（含截断提示行与末尾换行）不超过该值，按 section 优先级截断并标注")
    p.add_argument("--section", default=None, help="逗号分隔的段落顺序，如 deadends,facts,tasks；默认 flags,deadends,facts,tasks,reviews,observations,claims,superseded")
    p.add_argument("--json", action="store_true", help="输出结构化 JSON（供插件消费）")
    p.add_argument("--all", action="store_true", help="跨全部题查看")
    p.set_defaults(func=cmd_context)

    p = sub.add_parser("task", help="任务队列（意图）：add/list/claim/done/drop")
    task_sub = p.add_subparsers(dest="task_action", required=True)
    q = task_sub.add_parser("add", help="加入一个待办任务")
    q.add_argument("title")
    q.add_argument("--detail", default=None)
    q.add_argument("--priority", type=int, default=2, help="1 低 / 2 中 / 3 高")
    q.add_argument("--owner", default=None)
    q.add_argument("--lane", default=None, help="可选资源 lane：派单时自动认领与释放，同一 lane 同时只允许一个执行者")
    q.set_defaults(func=cmd_task)
    q = task_sub.add_parser("list", help="列出任务")
    q.add_argument(
        "--status",
        default="open",
        choices=("open", "claimed", "done", "dropped", "all"),
    )
    q.add_argument("--json", action="store_true")
    q.add_argument("--all", "--all-challenges", dest="all", action="store_true",
                   help="跨全部题查看（不是「含 done」；查已完成用 --status all）")
    q.set_defaults(func=cmd_task)
    q = task_sub.add_parser("claim", help="原子认领一个 open 任务")
    q.add_argument("id", type=record_id_type("t"), help="任务 id：1 或 t1")
    q.add_argument("--owner", "--as", dest="owner", default=None, help="认领者名字（--as 是别名）")
    q.set_defaults(func=cmd_task)
    q = task_sub.add_parser("done", help="把任务标记完成")
    q.add_argument("id", type=record_id_type("t"), help="任务 id：1 或 t1")
    q.set_defaults(func=cmd_task)
    q = task_sub.add_parser("drop", help="放弃任务")
    q.add_argument("id", type=record_id_type("t"), help="任务 id：1 或 t1")
    q.set_defaults(func=cmd_task)
    q = task_sub.add_parser("reopen", help="把中断后卡在 claimed 的任务释放回 open（仅 claimed；done/dropped 不可 reopen）")
    q.add_argument("id", type=record_id_type("t"), help="任务 id：1 或 t1")
    q.set_defaults(func=cmd_task)
    q = task_sub.add_parser("reclaim", help="批量释放超时未完成的 claimed 任务")
    q.add_argument("--minutes", type=int, default=30, help="超过多少分钟视为卡住（默认 30，最小 1；0 按 1 计，不是立即回收）")
    q.set_defaults(func=cmd_task)

    p = sub.add_parser("review", help="复核意见：add/list/resolve")
    review_sub = p.add_subparsers(dest="review_action", required=True)
    q = review_sub.add_parser("add", help="记录一条复核意见")
    q.add_argument(
        "--kind",
        default="challenge",
        choices=("challenge", "merge", "gap"),
        help="challenge=质疑无证据 / merge=重复 / gap=验证缺口",
    )
    q.add_argument("--target", default=None, help="相关记录 id，如 f3 / d2")
    q.add_argument("--note", required=True)
    q.set_defaults(func=cmd_review)
    q = review_sub.add_parser("list", help="列出复核意见")
    q.add_argument("--status", default="open", choices=("open", "resolved", "all"))
    q.add_argument("--json", action="store_true")
    q.add_argument("--all", "--all-challenges", dest="all", action="store_true",
                   help="跨全部题查看（不是「含 done」；查已完成用 --status all）")
    q.set_defaults(func=cmd_review)
    q = review_sub.add_parser("resolve", help="关闭一条复核意见")
    q.add_argument("id", type=record_id_type("r"), help="复核 id：1 或 r1")
    q.set_defaults(func=cmd_review)

    p = sub.add_parser("fact", help="记录一条事实（无 --artifact 时记为观察）；fact list 列出事实与观察")
    p.add_argument("title", nargs="?", default=None)
    p.add_argument("content", nargs="?", default=None)
    p.add_argument("--level", default="all", choices=("fact", "observation", "all"), help="fact list 时按级别过滤")
    p.add_argument("--all", action="store_true", help="fact list 时跨全部题")
    p.add_argument("--json", action="store_true", help="fact list 时输出 JSON")
    p.add_argument("--evidence", default=None, help="文字依据（可选）")
    p.add_argument("--artifact", action="append", default=[], help="证据 id，可重复")
    p.add_argument(
        "--quote",
        action="append",
        default=[],
        help="可选相关性校验：必须出现在所引证据里的原文片段，可重复；未命中则降级为观察",
    )
    p.add_argument("--supersedes", type=int, default=None)
    p.set_defaults(func=cmd_fact)

    p = sub.add_parser("deadend", help="记录一条被实测排除的方向")
    p.add_argument("reason")
    p.add_argument("--tested", default=None)
    p.add_argument("--observed", default=None)
    p.add_argument("--artifact", action="append", default=[])
    p.add_argument(
        "--quote",
        action="append",
        default=[],
        help="可选相关性校验：必须出现在所引证据里的原文片段；未命中则拒写（exit 2）",
    )
    p.set_defaults(func=cmd_deadend)

    p = sub.add_parser("flag", help="记录 flag（可绑证据、可设状态）")
    p.add_argument("value")
    p.add_argument("--source", default=None)
    p.add_argument("--artifact", action="append", default=[], help="证据 id，可重复")
    p.add_argument("--status", default="candidate", choices=FLAG_STATUSES)
    p.add_argument("--note", default=None, help="判定链 / 备注（如「与公开 writeup 同值但已实时取证」）")
    p.set_defaults(func=cmd_flag)

    p = sub.add_parser("flagstatus", help="改 flag 验证状态：candidate/submitted/accepted/rejected")
    p.add_argument("id", type=record_id_type("g"), help="flag id：1 或 g1")
    p.add_argument("--set", required=True, choices=FLAG_STATUSES, dest="set")
    p.add_argument("--verified-by", default=None, dest="verified_by", help="判定依据（平台回显 / 复核人）")
    p.add_argument("--note", default=None)
    p.set_defaults(func=cmd_flagstatus)

    p = sub.add_parser("claim", help="认领一个资源 lane")
    p.add_argument("lane")
    p.add_argument("--ttl", type=int, default=600, help="占用秒数，默认 600")
    p.add_argument("--owner", default=None, help="认领者（默认 MUTEKI_BOARD_OWNER 或 anon）")
    p.add_argument("--note", default=None)
    p.set_defaults(func=cmd_claim)

    p = sub.add_parser("release", help="释放一个资源 lane")
    p.add_argument("lane")
    p.add_argument("--owner", default=None)
    p.set_defaults(func=cmd_release)

    p = sub.add_parser("lanes", help="列出资源认领")
    p.set_defaults(func=cmd_lanes)

    p = sub.add_parser("artifact", help="查看 muteki-core 捕获的工具证据")
    p.add_argument("artifact_action", choices=("list", "show"), nargs="?", default="list")
    p.add_argument("id", nargs="?", default="")
    p.add_argument("--limit", type=int, default=20)
    p.set_defaults(func=cmd_artifact)

    p = sub.add_parser("search", help="关键词检索黑板（fact/deadend/flag/task/review）")
    p.add_argument("query")
    p.add_argument("--all", action="store_true", help="跨全部题查看")
    p.set_defaults(func=cmd_search)

    p = sub.add_parser("read", help="读取一条记录，如 f3 / d2 / g1 / r1 / t2 / a1x2")
    p.add_argument("id")
    p.set_defaults(func=cmd_read)

    p = sub.add_parser("link", help="记血缘边：src -kind-> dst（derived_from/proves/disproves），供 chain/read 吐攻击链")
    p.add_argument("src", help="起点记录 id，如 f3 / g1")
    p.add_argument("dst", help="终点记录 id，如 f5 / g1")
    p.add_argument("--kind", default="derived_from", help="derived_from / proves / disproves")
    p.add_argument("--note", default=None, help="可选备注")
    p.set_defaults(func=cmd_link)

    p = sub.add_parser("chain", help="打印某条记录的血缘攻击链（双向、限深防环）")
    p.add_argument("id")
    p.set_defaults(func=cmd_chain)

    p = sub.add_parser("lessons", help="生成/查看本题尸检教训 lessons-<题>.md（report 也会自动写）")
    p.add_argument("--challenge", default=None, help="目标题名，省略则用当前题")
    p.add_argument("--print-only", action="store_true", help="只打印不写盘")
    p.set_defaults(func=cmd_lessons)

    p = sub.add_parser("adopt", help="把记录归属迁移到目标题（默认当前题），解决 legacy/旧题孤儿数据")
    p.add_argument("ids", nargs="+", help="记录 id，如 f1 d3 g1 t2 r1；可逗号分隔或重复传参")
    p.add_argument("--challenge", default=None, help="目标题名，省略则用当前题")
    p.set_defaults(func=cmd_adopt)

    p = sub.add_parser("stats", help="统计计数")
    p.add_argument("--all", action="store_true", help="跨全部题统计")
    p.set_defaults(func=cmd_stats)

    p = sub.add_parser("report", help="复盘报告（默认 Markdown，--json 结构化）")
    p.add_argument("--json", action="store_true", help="结构化输出（供插件 / CI 消费）")
    p.add_argument("--md", action="store_true", help="显式 Markdown（默认即 Markdown）")
    p.add_argument("--challenge", default=None, help="指定题名，省略则用当前题")
    p.add_argument("--all", action="store_true", help="跨全部题")
    p.set_defaults(func=cmd_report)

    p = sub.add_parser("writeup", help="写题时间线：关键步骤+截图 → 带图 Word 题解 writeup-<题>.docx（add/list/show/del/build）")
    wsub = p.add_subparsers(dest="writeup_action")
    q = wsub.add_parser("add", help="记录一个步骤（截图复制进 writeup-<题>/img/；图片必须真实存在）")
    q.add_argument("title", help="小标题（渲染成 ## N. 标题 或 Word 标题）")
    q.add_argument("body", nargs="?", default="", help="人话说明：用了什么方法、URL/输入填了什么、看到什么")
    q.add_argument("--image", action="append", default=[], help="截图文件路径（可重复；PNG/JPEG/WebP/GIF，CUA 附件无扩展名也能识别）")
    q.add_argument("--url", default="", help="这一步涉及的页面 URL")
    q.add_argument("--challenge", default=None, help="指定题名，省略则用当前题")
    q.set_defaults(func=cmd_writeup)
    q = wsub.add_parser("list", help="列出 writeup 步骤")
    q.add_argument("--all", action="store_true", help="跨全部题")
    q.set_defaults(func=cmd_writeup)
    q = wsub.add_parser("show", help="查看一条步骤")
    q.add_argument("id", help="步骤 id，如 w3 或 3")
    q.set_defaults(func=cmd_writeup)
    q = wsub.add_parser("del", help="删除一条写错的步骤（连同它的截图）")
    q.add_argument("id")
    q.set_defaults(func=cmd_writeup)
    q = wsub.add_parser("build", help="按顺序拼成带图的 Word 题解 writeup-<题>.docx（--format md 可出 Markdown）")
    q.add_argument("--title", default="", help="一级标题，默认「<题> Writeup」")
    q.add_argument("--intro", default="", help="开头导语（一段话）")
    q.add_argument("--format", choices=["docx", "md"], default=None, help="输出格式：docx（默认，Word 内嵌图片）/ md（Markdown）")
    q.add_argument("--out", default="", help="输出路径，默认 .muteki-board/writeup-<题>.docx（md 则 .md；--out 以 .md 结尾时自动按 md）")
    q.add_argument("--challenge", default=None, help="指定题名，省略则用当前题")
    q.set_defaults(func=cmd_writeup)
    return parser


def main() -> int:
    try:
        sys.stdout.reconfigure(encoding="utf-8")
        sys.stderr.reconfigure(encoding="utf-8")
    except Exception:
        pass
    args = build_parser().parse_args()
    return int(args.func(args) or 0)


if __name__ == "__main__":
    raise SystemExit(main())
