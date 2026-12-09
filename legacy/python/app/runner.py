"""Runs every enabled collector for every enabled keyword and stores new mentions."""
import asyncio
import json
import logging
from datetime import datetime, timedelta, timezone

import httpx

from . import config, db
from .collectors import BY_KEY, COLLECTORS, Collector, Item
from .collectors.web import Websites
from .textutil import contains_term, is_excluded, parse_excludes, sentiment

log = logging.getLogger("soclistening")
_run_lock = asyncio.Lock()
CONCURRENCY = 6


def is_running() -> bool:
    return _run_lock.locked()


def _to_rows(keyword: dict, source: str, items: list[Item], filter_locally: bool) -> list[dict]:
    excludes = parse_excludes(keyword["exclude"])
    out, seen = [], set()
    for it in items:
        if not it.url or not it.url.startswith(("http://", "https://")):
            continue
        text = f"{it.title} {it.snippet}"
        if filter_locally and not contains_term(text, keyword["term"]):
            continue
        if is_excluded(text, excludes):
            continue
        key = it.dedupe_key or it.url
        if key in seen:
            continue
        seen.add(key)
        score, label = sentiment(text)
        out.append({
            "keyword_id": keyword["id"], "keyword": keyword["term"], "source": source,
            "source_name": it.source_name, "title": it.title or it.url, "url": it.url,
            "snippet": it.snippet, "author": it.author, "published_at": it.published_at,
            "sentiment": score, "sentiment_label": label, "dedupe_key": key,
        })
    return out


async def _notify(webhook_url: str, new_rows: list[dict]) -> None:
    """Post a Slack/Teams-compatible {"text": ...} message summarising new mentions."""
    lines = [f"*{len(new_rows)} new mention(s)* from REstack Social Listening"]
    for r in new_rows[:10]:
        lines.append(f"• [{r['keyword']}] {BY_KEY[r['source']].label}: {r['title'][:140]} <{r['url']}>")
    if len(new_rows) > 10:
        lines.append(f"…and {len(new_rows) - 10} more")
    try:
        async with httpx.AsyncClient(timeout=15) as client:
            await client.post(webhook_url, json={"text": "\n".join(lines)})
    except httpx.HTTPError as exc:
        log.warning("Webhook failed: %s", exc)


async def run_collection(keyword_id: int | None = None) -> dict:
    if _run_lock.locked():
        return {"status": "busy"}
    async with _run_lock:
        run_id = db.start_run()
        summary: dict[str, dict] = {}
        new_rows: list[dict] = []
        try:
            keywords = db.list_keywords(enabled_only=True, keyword_id=keyword_id)
            states = db.source_states()
            active = [c for c in COLLECTORS if states.get(c.key) and c.is_configured()]
            sem = asyncio.Semaphore(CONCURRENCY)

            def record(source: str, new: int = 0, error: str | None = None):
                s = summary.setdefault(source, {"new": 0, "errors": []})
                s["new"] += new
                if error and error not in s["errors"]:
                    s["errors"].append(error)

            async with httpx.AsyncClient(timeout=25, follow_redirects=True,
                                         headers={"User-Agent": config.USER_AGENT}) as client:

                async def search(col: Collector, kw: dict):
                    async with sem:
                        try:
                            items = await col.fetch(client, kw["term"])
                        except Exception as exc:  # one failing source must not stop the run
                            record(col.key, error=_err(exc))
                            return
                    new = db.insert_mentions(_to_rows(kw, col.key, items, col.filter_locally))
                    new_rows.extend(new)
                    record(col.key, len(new))

                async def website(col: Websites, feed: dict):
                    async with sem:
                        try:
                            downloaded = await col.download(client, feed)
                        except Exception as exc:
                            record(col.key, error=f"{feed['name']}: {_err(exc)}")
                            return
                    for kw in keywords:
                        new = db.insert_mentions(_to_rows(kw, col.key, col.match(downloaded, kw["term"]), True))
                        new_rows.extend(new)
                        record(col.key, len(new))

                tasks = []
                for col in active:
                    if isinstance(col, Websites):
                        if keywords:
                            tasks += [website(col, f) for f in db.list_feeds(enabled_only=True)]
                    else:
                        tasks += [search(col, kw) for kw in keywords]
                await asyncio.gather(*tasks)

            settings = db.get_settings()
            db.purge_old_mentions(int(settings.get("retention_days") or 0))
            if new_rows and settings.get("webhook_url"):
                await _notify(settings["webhook_url"], new_rows)
            failed = sum(1 for s in summary.values() if s["errors"] and not s["new"])
            status = "ok" if not failed else ("partial" if failed < len(summary) else "failed")
        except Exception as exc:
            log.exception("Run failed")
            status = "failed"
            summary["_run"] = {"new": 0, "errors": [_err(exc)]}
        db.finish_run(run_id, status, len(new_rows), json.dumps(summary))
        return {"status": status, "run_id": run_id, "new_mentions": len(new_rows), "summary": summary}


def _err(exc: Exception) -> str:
    if isinstance(exc, httpx.HTTPStatusError):
        return f"HTTP {exc.response.status_code}"
    return str(exc) or exc.__class__.__name__


async def scheduler_loop() -> None:
    """Start a run whenever the configured interval has elapsed since the last one."""
    while True:
        try:
            interval = int(db.get_settings().get("interval_minutes") or 0)
            last = db.last_run_started()
            due = interval > 0 and (last is None or datetime.now(timezone.utc) - last >= timedelta(minutes=interval))
            if due and not is_running() and db.list_keywords(enabled_only=True):
                await run_collection()
        except Exception:
            log.exception("Scheduler tick failed")
        await asyncio.sleep(30)


def next_run_at() -> str | None:
    interval = int(db.get_settings().get("interval_minutes") or 0)
    last = db.last_run_started()
    if interval <= 0:
        return None
    if last is None:
        return datetime.now(timezone.utc).replace(microsecond=0).isoformat()
    return (last + timedelta(minutes=interval)).isoformat()
