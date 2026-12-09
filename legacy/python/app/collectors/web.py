"""Custom websites and RSS/Atom feeds configured by the user.

Each feed is downloaded once per run and matched locally against every keyword.
"""
import re

import feedparser
import httpx

from ..textutil import contains_term, digest, snippet_around, strip_html, to_iso, truncate
from .base import Collector, Item

_TITLE_RE = re.compile(r"<title[^>]*>(.*?)</title>", re.I | re.S)


class Websites(Collector):
    def __init__(self):
        super().__init__(key="web", label="Websites & RSS feeds", category="web",
                         description="Your own list of sites and feeds (Sources tab), matched locally.",
                         filter_locally=True)

    async def download(self, client: httpx.AsyncClient, feed: dict) -> dict:
        r = await client.get(feed["url"])
        r.raise_for_status()
        return {"feed": feed, "text": r.text}

    def match(self, downloaded: dict, term: str) -> list[Item]:
        feed, text = downloaded["feed"], downloaded["text"]
        if feed["kind"] == "rss":
            items = []
            for e in feedparser.parse(text).entries:
                title = strip_html(e.get("title"))
                body = strip_html(e.get("summary") or (e.get("content") or [{}])[0].get("value", ""))
                if contains_term(f"{title} {body}", term):
                    items.append(Item(
                        url=e.get("link", feed["url"]), title=title, snippet=truncate(snippet_around(body, term)),
                        author=e.get("author", ""), source_name=feed["name"],
                        published_at=to_iso(e.get("published_parsed") or e.get("updated_parsed")),
                    ))
            return items

        # Plain web page: one mention per distinct passage that contains the term.
        page_text = strip_html(text)
        if not contains_term(page_text, term):
            return []
        m = _TITLE_RE.search(text)
        title = strip_html(m.group(1)) if m else feed["name"]
        snip = snippet_around(page_text, term)
        return [Item(url=feed["url"], title=title, snippet=truncate(snip), source_name=feed["name"],
                     dedupe_key=f"{feed['url']}#{digest(snip)}")]
