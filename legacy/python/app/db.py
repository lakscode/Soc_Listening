"""SQLite storage: keywords, sources, custom feeds, mentions, runs and settings."""
import sqlite3
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from typing import Any, Iterable

from . import config

SCHEMA = """
CREATE TABLE IF NOT EXISTS keywords (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    term TEXT NOT NULL UNIQUE COLLATE NOCASE,
    exclude TEXT NOT NULL DEFAULT '',
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sources (
    key TEXT PRIMARY KEY,
    enabled INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS feeds (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    url TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL CHECK (kind IN ('rss', 'page')),
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS mentions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    keyword_id INTEGER NOT NULL REFERENCES keywords(id) ON DELETE CASCADE,
    source TEXT NOT NULL,
    source_name TEXT NOT NULL DEFAULT '',
    title TEXT NOT NULL DEFAULT '',
    url TEXT NOT NULL,
    snippet TEXT NOT NULL DEFAULT '',
    author TEXT NOT NULL DEFAULT '',
    published_at TEXT,
    fetched_at TEXT NOT NULL,
    sentiment REAL NOT NULL DEFAULT 0,
    sentiment_label TEXT NOT NULL DEFAULT 'neutral',
    starred INTEGER NOT NULL DEFAULT 0,
    is_read INTEGER NOT NULL DEFAULT 0,
    dedupe_key TEXT NOT NULL,
    UNIQUE (keyword_id, dedupe_key)
);
CREATE INDEX IF NOT EXISTS ix_mentions_ts ON mentions (COALESCE(published_at, fetched_at));
CREATE INDEX IF NOT EXISTS ix_mentions_kw ON mentions (keyword_id);
CREATE TABLE IF NOT EXISTS runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    status TEXT NOT NULL DEFAULT 'running',
    new_mentions INTEGER NOT NULL DEFAULT 0,
    summary TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
"""

DEFAULT_SETTINGS = {
    "interval_minutes": "30",
    "webhook_url": "",
    "retention_days": "90",
}


def utcnow() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat()


@contextmanager
def connect():
    conn = sqlite3.connect(config.DB_PATH, timeout=30)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    try:
        yield conn
        conn.commit()
    finally:
        conn.close()


def rows(cur: sqlite3.Cursor) -> list[dict[str, Any]]:
    return [dict(r) for r in cur.fetchall()]


def init_db(source_defaults: Iterable[tuple[str, bool]]) -> None:
    config.DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    with connect() as c:
        c.execute("PRAGMA journal_mode = WAL")
        c.executescript(SCHEMA)
        for key, enabled in source_defaults:
            c.execute("INSERT OR IGNORE INTO sources (key, enabled) VALUES (?, ?)", (key, int(enabled)))
        for key, value in DEFAULT_SETTINGS.items():
            c.execute("INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)", (key, value))


# ---------------------------------------------------------------- keywords
def list_keywords(enabled_only: bool = False, keyword_id: int | None = None) -> list[dict]:
    sql = """SELECT k.*, (SELECT COUNT(*) FROM mentions m WHERE m.keyword_id = k.id) AS mention_count
             FROM keywords k WHERE 1=1"""
    args: list[Any] = []
    if enabled_only:
        sql += " AND k.enabled = 1"
    if keyword_id is not None:
        sql += " AND k.id = ?"
        args.append(keyword_id)
    with connect() as c:
        return rows(c.execute(sql + " ORDER BY k.term", args))


def create_keyword(term: str, exclude: str, enabled: bool) -> dict:
    with connect() as c:
        cur = c.execute(
            "INSERT INTO keywords (term, exclude, enabled, created_at) VALUES (?, ?, ?, ?)",
            (term, exclude, int(enabled), utcnow()),
        )
        new_id = cur.lastrowid
    return list_keywords(keyword_id=new_id)[0]


def update_keyword(keyword_id: int, **fields: Any) -> dict | None:
    allowed = {k: v for k, v in fields.items() if k in {"term", "exclude", "enabled"} and v is not None}
    if allowed:
        sets = ", ".join(f"{k} = ?" for k in allowed)
        vals = [int(v) if isinstance(v, bool) else v for v in allowed.values()]
        with connect() as c:
            c.execute(f"UPDATE keywords SET {sets} WHERE id = ?", (*vals, keyword_id))
    found = list_keywords(keyword_id=keyword_id)
    return found[0] if found else None


def delete_keyword(keyword_id: int) -> bool:
    with connect() as c:
        return c.execute("DELETE FROM keywords WHERE id = ?", (keyword_id,)).rowcount > 0


# ---------------------------------------------------------------- sources
def source_states() -> dict[str, bool]:
    with connect() as c:
        return {r["key"]: bool(r["enabled"]) for r in c.execute("SELECT key, enabled FROM sources")}


def set_source_enabled(key: str, enabled: bool) -> None:
    with connect() as c:
        c.execute("UPDATE sources SET enabled = ? WHERE key = ?", (int(enabled), key))


# ---------------------------------------------------------------- feeds
def list_feeds(enabled_only: bool = False) -> list[dict]:
    sql = "SELECT * FROM feeds" + (" WHERE enabled = 1" if enabled_only else "") + " ORDER BY name"
    with connect() as c:
        return rows(c.execute(sql))


def create_feed(name: str, url: str, kind: str, enabled: bool) -> dict:
    with connect() as c:
        cur = c.execute(
            "INSERT INTO feeds (name, url, kind, enabled, created_at) VALUES (?, ?, ?, ?, ?)",
            (name, url, kind, int(enabled), utcnow()),
        )
        return dict(c.execute("SELECT * FROM feeds WHERE id = ?", (cur.lastrowid,)).fetchone())


def update_feed(feed_id: int, **fields: Any) -> dict | None:
    allowed = {k: v for k, v in fields.items() if k in {"name", "url", "kind", "enabled"} and v is not None}
    with connect() as c:
        if allowed:
            sets = ", ".join(f"{k} = ?" for k in allowed)
            vals = [int(v) if isinstance(v, bool) else v for v in allowed.values()]
            c.execute(f"UPDATE feeds SET {sets} WHERE id = ?", (*vals, feed_id))
        row = c.execute("SELECT * FROM feeds WHERE id = ?", (feed_id,)).fetchone()
        return dict(row) if row else None


def delete_feed(feed_id: int) -> bool:
    with connect() as c:
        return c.execute("DELETE FROM feeds WHERE id = ?", (feed_id,)).rowcount > 0


# ---------------------------------------------------------------- mentions
def insert_mentions(items: list[dict]) -> list[dict]:
    """Insert mentions, skipping duplicates. Returns the rows that were new."""
    new: list[dict] = []
    now = utcnow()
    with connect() as c:
        for it in items:
            cur = c.execute(
                """INSERT OR IGNORE INTO mentions
                   (keyword_id, source, source_name, title, url, snippet, author, published_at,
                    fetched_at, sentiment, sentiment_label, dedupe_key)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (
                    it["keyword_id"], it["source"], it.get("source_name", ""), it.get("title", ""),
                    it["url"], it.get("snippet", ""), it.get("author", ""), it.get("published_at"),
                    now, it.get("sentiment", 0.0), it.get("sentiment_label", "neutral"), it["dedupe_key"],
                ),
            )
            if cur.rowcount:
                new.append({**it, "id": cur.lastrowid, "fetched_at": now})
    return new


def _mention_filters(f: dict) -> tuple[str, list[Any]]:
    where = ["1=1"]
    args: list[Any] = []
    if f.get("keyword_id"):
        where.append("m.keyword_id = ?")
        args.append(f["keyword_id"])
    if f.get("source"):
        where.append("m.source = ?")
        args.append(f["source"])
    if f.get("sentiment"):
        where.append("m.sentiment_label = ?")
        args.append(f["sentiment"])
    if f.get("starred"):
        where.append("m.starred = 1")
    if f.get("unread"):
        where.append("m.is_read = 0")
    if f.get("days"):
        since = (datetime.now(timezone.utc) - timedelta(days=int(f["days"]))).isoformat()
        where.append("COALESCE(m.published_at, m.fetched_at) >= ?")
        args.append(since)
    if f.get("q"):
        where.append("(m.title LIKE ? OR m.snippet LIKE ? OR m.author LIKE ? OR m.source_name LIKE ?)")
        like = f"%{f['q']}%"
        args += [like, like, like, like]
    return " AND ".join(where), args


def list_mentions(filters: dict, limit: int = 50, offset: int = 0) -> tuple[list[dict], int]:
    where, args = _mention_filters(filters)
    with connect() as c:
        total = c.execute(f"SELECT COUNT(*) FROM mentions m WHERE {where}", args).fetchone()[0]
        items = rows(c.execute(
            f"""SELECT m.*, k.term AS keyword, COALESCE(m.published_at, m.fetched_at) AS ts
                FROM mentions m JOIN keywords k ON k.id = m.keyword_id
                WHERE {where} ORDER BY ts DESC, m.id DESC LIMIT ? OFFSET ?""",
            (*args, limit, offset),
        ))
    return items, total


def update_mention(mention_id: int, starred: bool | None, is_read: bool | None) -> bool:
    sets, vals = [], []
    if starred is not None:
        sets.append("starred = ?")
        vals.append(int(starred))
    if is_read is not None:
        sets.append("is_read = ?")
        vals.append(int(is_read))
    if not sets:
        return True
    with connect() as c:
        return c.execute(f"UPDATE mentions SET {', '.join(sets)} WHERE id = ?", (*vals, mention_id)).rowcount > 0


def mark_all_read(filters: dict) -> int:
    where, args = _mention_filters(filters)
    with connect() as c:
        return c.execute(f"UPDATE mentions SET is_read = 1 WHERE id IN (SELECT m.id FROM mentions m WHERE {where})", args).rowcount


def stats(filters: dict) -> dict:
    where, args = _mention_filters(filters)
    with connect() as c:
        daily = rows(c.execute(
            f"""SELECT substr(COALESCE(m.published_at, m.fetched_at), 1, 10) AS day, COUNT(*) AS n
                FROM mentions m WHERE {where} GROUP BY day ORDER BY day""", args))
        by_source = rows(c.execute(
            f"SELECT m.source, COUNT(*) AS n FROM mentions m WHERE {where} GROUP BY m.source ORDER BY n DESC", args))
        by_keyword = rows(c.execute(
            f"""SELECT k.term AS keyword, COUNT(*) AS n FROM mentions m JOIN keywords k ON k.id = m.keyword_id
                WHERE {where} GROUP BY k.id ORDER BY n DESC""", args))
        by_sentiment = rows(c.execute(
            f"SELECT m.sentiment_label AS label, COUNT(*) AS n FROM mentions m WHERE {where} GROUP BY label", args))
        top_outlets = rows(c.execute(
            f"""SELECT m.source_name AS name, COUNT(*) AS n FROM mentions m
                WHERE {where} AND m.source_name <> '' GROUP BY m.source_name ORDER BY n DESC LIMIT 8""", args))
        unread = c.execute(f"SELECT COUNT(*) FROM mentions m WHERE {where} AND m.is_read = 0", args).fetchone()[0]
    return {
        "daily": daily, "by_source": by_source, "by_keyword": by_keyword,
        "by_sentiment": by_sentiment, "top_outlets": top_outlets,
        "total": sum(d["n"] for d in daily), "unread": unread,
    }


def purge_old_mentions(days: int) -> int:
    if days <= 0:
        return 0
    cutoff = (datetime.now(timezone.utc) - timedelta(days=days)).isoformat()
    with connect() as c:
        return c.execute("DELETE FROM mentions WHERE starred = 0 AND fetched_at < ?", (cutoff,)).rowcount


# ---------------------------------------------------------------- runs
def start_run() -> int:
    with connect() as c:
        return c.execute("INSERT INTO runs (started_at) VALUES (?)", (utcnow(),)).lastrowid


def finish_run(run_id: int, status: str, new_mentions: int, summary: str) -> None:
    with connect() as c:
        c.execute(
            "UPDATE runs SET finished_at = ?, status = ?, new_mentions = ?, summary = ? WHERE id = ?",
            (utcnow(), status, new_mentions, summary, run_id),
        )


def list_runs(limit: int = 20) -> list[dict]:
    with connect() as c:
        return rows(c.execute("SELECT * FROM runs ORDER BY id DESC LIMIT ?", (limit,)))


def last_run_started() -> datetime | None:
    with connect() as c:
        row = c.execute("SELECT started_at FROM runs ORDER BY id DESC LIMIT 1").fetchone()
    return datetime.fromisoformat(row[0]) if row else None


def mark_stale_runs() -> None:
    """Runs left 'running' by a previous process that stopped mid-run."""
    with connect() as c:
        c.execute("UPDATE runs SET status = 'interrupted', finished_at = ? WHERE status = 'running'", (utcnow(),))


# ---------------------------------------------------------------- settings
def get_settings() -> dict[str, str]:
    with connect() as c:
        return {r["key"]: r["value"] for r in c.execute("SELECT key, value FROM settings")}


def set_settings(values: dict[str, str]) -> None:
    with connect() as c:
        for k, v in values.items():
            c.execute("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", (k, v))
