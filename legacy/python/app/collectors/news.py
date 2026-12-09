"""News sources: Google News, Bing News, GDELT, NewsAPI."""
import asyncio
import time
from urllib.parse import parse_qs, quote_plus, urlparse

import feedparser
import httpx

from .. import config
from ..textutil import strip_html, to_iso, truncate
from .base import Collector, Item, quoted


def _parse_rss(text: str) -> list:
    return feedparser.parse(text).entries


class GoogleNews(Collector):
    def __init__(self):
        super().__init__(key="google_news", label="Google News", category="news",
                         description="Google News search RSS. Free, no key.")

    async def fetch(self, client, term):
        url = f"https://news.google.com/rss/search?q={quote_plus(quoted(term))}&hl=en-US&gl=US&ceid=US:en"
        r = await client.get(url)
        r.raise_for_status()
        items = []
        for e in _parse_rss(r.text):
            source = getattr(e, "source", None)
            items.append(Item(
                url=e.get("link", ""), title=strip_html(e.get("title")),
                snippet=truncate(strip_html(e.get("summary"))),
                source_name=(source.get("title") if source else "") or "Google News",
                published_at=to_iso(e.get("published_parsed")),
            ))
        return items


def _unwrap_bing(link: str) -> str:
    """Bing wraps article links in a click-tracker whose params change per request."""
    target = parse_qs(urlparse(link).query).get("url")
    return target[0] if target and "bing.com" in link else link


class BingNews(Collector):
    def __init__(self):
        super().__init__(key="bing_news", label="Bing News", category="news",
                         description="Bing News search RSS. Free, no key.")

    async def fetch(self, client, term):
        url = f"https://www.bing.com/news/search?q={quote_plus(quoted(term))}&format=rss&qft=sortbydate%3d%221%22"
        r = await client.get(url)
        r.raise_for_status()
        items = []
        for e in _parse_rss(r.text):
            items.append(Item(
                url=_unwrap_bing(e.get("link", "")), title=strip_html(e.get("title")),
                snippet=truncate(strip_html(e.get("summary"))),
                source_name=e.get("news_source") or e.get("source", {}).get("title", "") or "Bing News",
                published_at=to_iso(e.get("published_parsed")),
            ))
        return items


class Gdelt(Collector):
    """GDELT asks for at most one request every 5 seconds; calls are serialised."""
    _lock = asyncio.Lock()
    _last_call = 0.0

    def __init__(self):
        super().__init__(key="gdelt", label="GDELT (global news)", category="news",
                         description="GDELT DOC 2.0: worldwide online news in 65 languages. Free, no key.")

    async def fetch(self, client, term):
        async with Gdelt._lock:
            wait = 5.5 - (time.monotonic() - Gdelt._last_call)
            if wait > 0:
                await asyncio.sleep(wait)
            for attempt in range(3):
                try:
                    r = await client.get("https://api.gdeltproject.org/api/v2/doc/doc", params={
                        "query": quoted(term), "mode": "artlist", "format": "json",
                        "maxrecords": "75", "sort": "datedesc", "timespan": "7d",
                    })
                finally:
                    Gdelt._last_call = time.monotonic()
                if r.status_code != 429 or attempt == 2:
                    break
                await asyncio.sleep(10 * (attempt + 1))  # back off when rate-limited
        r.raise_for_status()
        try:
            data = r.json()
        except ValueError:  # GDELT answers errors (e.g. too-short query) in plain text
            raise RuntimeError(truncate(r.text.strip(), 160))
        return [
            Item(url=a.get("url", ""), title=a.get("title", ""), source_name=a.get("domain", ""),
                 published_at=to_iso(a.get("seendate")))
            for a in data.get("articles", [])
        ]


class NewsApi(Collector):
    def __init__(self):
        super().__init__(key="newsapi", label="NewsAPI", category="news",
                         description="80,000+ news sources via newsapi.org. Needs NEWSAPI_KEY.",
                         requires=("NEWSAPI_KEY",))

    async def fetch(self, client, term):
        r = await client.get("https://newsapi.org/v2/everything", params={
            "q": quoted(term), "sortBy": "publishedAt", "pageSize": "50", "language": "en",
        }, headers={"X-Api-Key": config.NEWSAPI_KEY})
        if r.status_code >= 400:
            raise RuntimeError(r.json().get("message", f"HTTP {r.status_code}"))
        return [
            Item(url=a.get("url", ""), title=a.get("title") or "",
                 snippet=truncate(strip_html(a.get("description"))), author=a.get("author") or "",
                 source_name=(a.get("source") or {}).get("name", ""), published_at=to_iso(a.get("publishedAt")))
            for a in r.json().get("articles", [])
        ]
