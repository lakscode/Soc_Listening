"""Social sources: Reddit, Hacker News, Mastodon, Bluesky, YouTube, X."""
import re
import time

import httpx

from .. import config
from ..textutil import strip_html, to_iso, truncate
from .base import Collector, Item, quoted


class Reddit(Collector):
    """Reddit blocks anonymous search, so this uses a free app-only OAuth token."""
    _session: dict = {}

    def __init__(self):
        super().__init__(key="reddit", label="Reddit", category="social",
                         description="Reddit site-wide search, newest first. Needs REDDIT_CLIENT_ID and "
                                     "REDDIT_CLIENT_SECRET (free 'script' app at reddit.com/prefs/apps).",
                         requires=("REDDIT_CLIENT_ID", "REDDIT_CLIENT_SECRET"))

    async def _token(self, client: httpx.AsyncClient) -> str:
        s = Reddit._session
        if s.get("token") and s.get("expires", 0) > time.time():
            return s["token"]
        r = await client.post("https://www.reddit.com/api/v1/access_token",
                              data={"grant_type": "client_credentials"},
                              auth=(config.REDDIT_CLIENT_ID, config.REDDIT_CLIENT_SECRET))
        if r.status_code >= 400:
            raise RuntimeError(f"Reddit login failed (HTTP {r.status_code})")
        body = r.json()
        Reddit._session = {"token": body["access_token"], "expires": time.time() + body.get("expires_in", 3600) - 60}
        return Reddit._session["token"]

    async def fetch(self, client, term):
        token = await self._token(client)
        r = await client.get("https://oauth.reddit.com/search",
                             params={"q": quoted(term), "sort": "new", "limit": "50", "raw_json": "1"},
                             headers={"Authorization": f"Bearer {token}"})
        r.raise_for_status()
        items = []
        for child in r.json().get("data", {}).get("children", []):
            p = child.get("data", {})
            items.append(Item(
                url="https://www.reddit.com" + p.get("permalink", ""), title=p.get("title", ""),
                snippet=truncate(p.get("selftext") or p.get("url") or ""),
                author="u/" + p["author"] if p.get("author") else "",
                source_name=p.get("subreddit_name_prefixed") or "Reddit",
                published_at=to_iso(p.get("created_utc")),
            ))
        return items


class HackerNews(Collector):
    def __init__(self):
        super().__init__(key="hackernews", label="Hacker News", category="social",
                         description="Stories and comments via the Algolia HN API. Free, no key.")

    async def fetch(self, client, term):
        r = await client.get("https://hn.algolia.com/api/v1/search_by_date",
                             params={"query": quoted(term), "tags": "(story,comment)", "hitsPerPage": "50"})
        r.raise_for_status()
        items = []
        for h in r.json().get("hits", []):
            is_comment = bool(h.get("comment_text"))
            items.append(Item(
                url=f"https://news.ycombinator.com/item?id={h['objectID']}",
                title=("Comment on: " + (h.get("story_title") or "")) if is_comment else (h.get("title") or ""),
                snippet=truncate(strip_html(h.get("comment_text") or h.get("story_text") or h.get("url") or "")),
                author=h.get("author") or "", source_name="Hacker News",
                published_at=to_iso(h.get("created_at_i")),
            ))
        return items


class Mastodon(Collector):
    def __init__(self):
        super().__init__(key="mastodon", label="Mastodon", category="social",
                         description="Public posts on MASTODON_INSTANCE. Hashtag timeline without a token; "
                                     "full-text search with MASTODON_TOKEN.")

    async def fetch(self, client, term):
        base = config.MASTODON_INSTANCE
        if config.MASTODON_TOKEN:
            r = await client.get(f"{base}/api/v2/search",
                                 params={"q": term, "type": "statuses", "limit": "40"},
                                 headers={"Authorization": f"Bearer {config.MASTODON_TOKEN}"})
            r.raise_for_status()
            statuses = r.json().get("statuses", [])
        else:
            tag = re.sub(r"[^\w]", "", term)
            if not tag:
                return []
            r = await client.get(f"{base}/api/v1/timelines/tag/{tag}", params={"limit": "40"})
            r.raise_for_status()
            statuses = r.json()
        items = []
        for s in statuses:
            text = strip_html(s.get("content"))
            acct = (s.get("account") or {}).get("acct", "")
            items.append(Item(
                url=s.get("url") or s.get("uri", ""), title=truncate(text, 120), snippet=truncate(text),
                author="@" + acct if acct else "", source_name="Mastodon",
                published_at=to_iso(s.get("created_at")),
            ))
        return items


class Bluesky(Collector):
    _session: dict = {}

    def __init__(self):
        super().__init__(key="bluesky", label="Bluesky", category="social",
                         description="Bluesky post search. Needs BLUESKY_HANDLE and BLUESKY_APP_PASSWORD.",
                         requires=("BLUESKY_HANDLE", "BLUESKY_APP_PASSWORD"))

    async def _token(self, client: httpx.AsyncClient) -> str:
        s = Bluesky._session
        if s.get("token") and s.get("expires", 0) > time.time():
            return s["token"]
        r = await client.post("https://bsky.social/xrpc/com.atproto.server.createSession",
                              json={"identifier": config.BLUESKY_HANDLE, "password": config.BLUESKY_APP_PASSWORD})
        if r.status_code >= 400:
            raise RuntimeError(f"Bluesky login failed (HTTP {r.status_code})")
        Bluesky._session = {"token": r.json()["accessJwt"], "expires": time.time() + 60 * 60}
        return Bluesky._session["token"]

    async def fetch(self, client, term):
        token = await self._token(client)
        r = await client.get("https://bsky.social/xrpc/app.bsky.feed.searchPosts",
                             params={"q": quoted(term), "sort": "latest", "limit": "50"},
                             headers={"Authorization": f"Bearer {token}"})
        r.raise_for_status()
        items = []
        for p in r.json().get("posts", []):
            handle = (p.get("author") or {}).get("handle", "")
            rkey = p.get("uri", "").rsplit("/", 1)[-1]
            text = (p.get("record") or {}).get("text", "")
            items.append(Item(
                url=f"https://bsky.app/profile/{handle}/post/{rkey}", title=truncate(text, 120),
                snippet=truncate(text), author="@" + handle, source_name="Bluesky",
                published_at=to_iso((p.get("record") or {}).get("createdAt") or p.get("indexedAt")),
            ))
        return items


class YouTube(Collector):
    def __init__(self):
        super().__init__(key="youtube", label="YouTube", category="social",
                         description="Newest matching videos via YouTube Data API v3. Needs YOUTUBE_API_KEY.",
                         requires=("YOUTUBE_API_KEY",))

    async def fetch(self, client, term):
        r = await client.get("https://www.googleapis.com/youtube/v3/search", params={
            "part": "snippet", "q": quoted(term), "type": "video", "order": "date",
            "maxResults": "25", "key": config.YOUTUBE_API_KEY,
        })
        if r.status_code >= 400:
            raise RuntimeError(r.json().get("error", {}).get("message", f"HTTP {r.status_code}"))
        items = []
        for v in r.json().get("items", []):
            sn = v.get("snippet", {})
            items.append(Item(
                url=f"https://www.youtube.com/watch?v={v['id']['videoId']}", title=strip_html(sn.get("title")),
                snippet=truncate(strip_html(sn.get("description"))), author=sn.get("channelTitle", ""),
                source_name="YouTube", published_at=to_iso(sn.get("publishedAt")),
            ))
        return items


class X(Collector):
    def __init__(self):
        super().__init__(key="x", label="X (Twitter)", category="social",
                         description="Recent posts via X API v2 recent search. Needs X_BEARER_TOKEN (paid tier).",
                         requires=("X_BEARER_TOKEN",))

    async def fetch(self, client, term):
        r = await client.get("https://api.twitter.com/2/tweets/search/recent", params={
            "query": f"{quoted(term)} -is:retweet", "max_results": "50",
            "tweet.fields": "created_at,author_id", "expansions": "author_id", "user.fields": "username",
        }, headers={"Authorization": f"Bearer {config.X_BEARER_TOKEN}"})
        if r.status_code >= 400:
            body = r.json() if r.headers.get("content-type", "").startswith("application/json") else {}
            raise RuntimeError(body.get("detail") or body.get("title") or f"HTTP {r.status_code}")
        data = r.json()
        users = {u["id"]: u["username"] for u in data.get("includes", {}).get("users", [])}
        items = []
        for t in data.get("data", []):
            user = users.get(t.get("author_id"), "i")
            items.append(Item(
                url=f"https://x.com/{user}/status/{t['id']}", title=truncate(t.get("text", ""), 120),
                snippet=truncate(t.get("text", "")), author="@" + user, source_name="X",
                published_at=to_iso(t.get("created_at")),
            ))
        return items
