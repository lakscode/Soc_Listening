"""REstack Social Listening: FastAPI app serving the API and the dashboard."""
import asyncio
import csv
import io
import json
import logging
import sqlite3
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Annotated, Literal

from fastapi import Depends, FastAPI, HTTPException, Query
from fastapi.responses import FileResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field, field_validator

from . import db, runner
from .collectors import BY_KEY, COLLECTORS

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
STATIC = Path(__file__).parent / "static"
_background: set[asyncio.Task] = set()


@asynccontextmanager
async def lifespan(_: FastAPI):
    db.init_db((c.key, c.default_enabled) for c in COLLECTORS)
    db.mark_stale_runs()
    task = asyncio.create_task(runner.scheduler_loop())
    yield
    task.cancel()


app = FastAPI(title="REstack Social Listening", lifespan=lifespan)
app.mount("/static", StaticFiles(directory=STATIC), name="static")


@app.get("/", include_in_schema=False)
def index():
    return FileResponse(STATIC / "index.html")


# ---------------------------------------------------------------- models
class KeywordIn(BaseModel):
    term: str = Field(min_length=2, max_length=200)
    exclude: str = Field(default="", max_length=1000)
    enabled: bool = True

    @field_validator("term")
    @classmethod
    def _strip(cls, v: str) -> str:
        v = v.strip()
        if len(v) < 2:
            raise ValueError("Keyword must be at least 2 characters")
        return v


class KeywordPatch(BaseModel):
    term: str | None = Field(default=None, min_length=2, max_length=200)
    exclude: str | None = Field(default=None, max_length=1000)
    enabled: bool | None = None


class FeedIn(BaseModel):
    name: str = Field(min_length=1, max_length=200)
    url: str = Field(max_length=2000)
    kind: Literal["rss", "page"] = "rss"
    enabled: bool = True

    @field_validator("url")
    @classmethod
    def _url(cls, v: str) -> str:
        v = v.strip()
        if not v.startswith(("http://", "https://")):
            raise ValueError("URL must start with http:// or https://")
        return v


class FeedPatch(BaseModel):
    name: str | None = None
    enabled: bool | None = None


class SourcePatch(BaseModel):
    enabled: bool


class MentionPatch(BaseModel):
    starred: bool | None = None
    is_read: bool | None = None


class SettingsIn(BaseModel):
    interval_minutes: int = Field(ge=0, le=24 * 60)
    retention_days: int = Field(ge=0, le=3650)
    webhook_url: str = Field(default="", max_length=2000)

    @field_validator("webhook_url")
    @classmethod
    def _hook(cls, v: str) -> str:
        v = v.strip()
        if v and not v.startswith("https://"):
            raise ValueError("Webhook URL must start with https://")
        return v


# ---------------------------------------------------------------- keywords
@app.get("/api/keywords")
def get_keywords():
    return db.list_keywords()


@app.post("/api/keywords", status_code=201)
def add_keyword(body: KeywordIn):
    try:
        return db.create_keyword(body.term, body.exclude.strip(), body.enabled)
    except sqlite3.IntegrityError:
        raise HTTPException(409, "That keyword already exists")


@app.patch("/api/keywords/{keyword_id}")
def patch_keyword(keyword_id: int, body: KeywordPatch):
    try:
        kw = db.update_keyword(keyword_id, **body.model_dump())
    except sqlite3.IntegrityError:
        raise HTTPException(409, "That keyword already exists")
    if not kw:
        raise HTTPException(404, "Keyword not found")
    return kw


@app.delete("/api/keywords/{keyword_id}", status_code=204)
def remove_keyword(keyword_id: int):
    if not db.delete_keyword(keyword_id):
        raise HTTPException(404, "Keyword not found")


# ---------------------------------------------------------------- sources & feeds
@app.get("/api/sources")
def get_sources():
    states = db.source_states()
    return [{**c.info(), "enabled": states.get(c.key, False)} for c in COLLECTORS]


@app.patch("/api/sources/{key}")
def patch_source(key: str, body: SourcePatch):
    if key not in BY_KEY:
        raise HTTPException(404, "Unknown source")
    db.set_source_enabled(key, body.enabled)
    return {"key": key, "enabled": body.enabled}


@app.get("/api/feeds")
def get_feeds():
    return db.list_feeds()


@app.post("/api/feeds", status_code=201)
def add_feed(body: FeedIn):
    try:
        return db.create_feed(body.name.strip(), body.url, body.kind, body.enabled)
    except sqlite3.IntegrityError:
        raise HTTPException(409, "That URL is already configured")


@app.patch("/api/feeds/{feed_id}")
def patch_feed(feed_id: int, body: FeedPatch):
    feed = db.update_feed(feed_id, **body.model_dump())
    if not feed:
        raise HTTPException(404, "Feed not found")
    return feed


@app.delete("/api/feeds/{feed_id}", status_code=204)
def remove_feed(feed_id: int):
    if not db.delete_feed(feed_id):
        raise HTTPException(404, "Feed not found")


# ---------------------------------------------------------------- mentions
def mention_filters(
    keyword_id: int | None = None,
    source: str | None = None,
    sentiment: str | None = Query(None, pattern="^(positive|neutral|negative)$"),
    q: str | None = Query(None, max_length=200),
    days: int | None = Query(None, ge=1, le=3650),
    starred: bool = False,
    unread: bool = False,
) -> dict:
    return {"keyword_id": keyword_id, "source": source, "sentiment": sentiment, "q": (q or "").strip(),
            "days": days, "starred": starred, "unread": unread}


Filters = Annotated[dict, Depends(mention_filters)]


@app.get("/api/mentions")
def get_mentions(f: Filters, limit: int = Query(50, ge=1, le=500), offset: int = Query(0, ge=0)):
    items, total = db.list_mentions(f, limit, offset)
    return {"items": items, "total": total}


@app.patch("/api/mentions/{mention_id}")
def patch_mention(mention_id: int, body: MentionPatch):
    if not db.update_mention(mention_id, body.starred, body.is_read):
        raise HTTPException(404, "Mention not found")
    return {"ok": True}


@app.post("/api/mentions/mark-read")
def mark_read(f: Filters):
    return {"updated": db.mark_all_read({**f, "unread": False})}


@app.get("/api/mentions/export.csv")
def export_csv(f: Filters):
    items, _ = db.list_mentions(f, 100_000, 0)
    buf = io.StringIO()
    cols = ["ts", "keyword", "source", "source_name", "author", "title", "url", "snippet",
            "sentiment_label", "sentiment", "starred"]
    w = csv.DictWriter(buf, fieldnames=cols, extrasaction="ignore")
    w.writeheader()
    for it in items:
        w.writerow({**it, "source": BY_KEY[it["source"]].label if it["source"] in BY_KEY else it["source"]})
    return StreamingResponse(iter([buf.getvalue()]), media_type="text/csv",
                             headers={"Content-Disposition": 'attachment; filename="mentions.csv"'})


@app.get("/api/stats")
def get_stats(f: Filters):
    return db.stats(f)


# ---------------------------------------------------------------- runs & settings
@app.post("/api/run", status_code=202)
async def trigger_run(keyword_id: int | None = None):
    if runner.is_running():
        raise HTTPException(409, "A collection run is already in progress")
    task = asyncio.create_task(runner.run_collection(keyword_id))
    _background.add(task)
    task.add_done_callback(_background.discard)
    return {"started": True}


@app.get("/api/status")
def get_status():
    runs = db.list_runs(20)
    for r in runs:
        r["summary"] = json.loads(r["summary"]) if r["summary"] else {}
    return {"running": runner.is_running(), "next_run_at": runner.next_run_at(), "runs": runs}


@app.get("/api/settings")
def get_settings():
    s = db.get_settings()
    return {"interval_minutes": int(s.get("interval_minutes") or 0),
            "retention_days": int(s.get("retention_days") or 0),
            "webhook_url": s.get("webhook_url", "")}


@app.put("/api/settings")
def put_settings(body: SettingsIn):
    db.set_settings({k: str(v) for k, v in body.model_dump().items()})
    return get_settings()
