import importlib

import pytest
from fastapi.testclient import TestClient

from app.collectors.base import Item
from app.collectors.web import Websites
from app.textutil import contains_term, is_excluded, parse_excludes, sentiment, to_iso


def test_contains_term_whole_word_and_phrase():
    assert contains_term("We love REstack tools", "restack")
    assert not contains_term("restacked shelves", "restack")
    assert contains_term("Best property management software 2026", "property management software")


def test_excludes():
    ex = parse_excludes("jobs, hiring ,")
    assert ex == ["jobs", "hiring"]
    assert is_excluded("REstack is hiring", ex)
    assert not is_excluded("REstack launches product", ex)


def test_sentiment_and_negation():
    assert sentiment("Great product, excellent support")[1] == "positive"
    assert sentiment("Terrible outage, customers angry")[1] == "negative"
    assert sentiment("This is not good")[1] == "negative"
    assert sentiment("The meeting is on Tuesday")[1] == "neutral"


def test_to_iso_formats():
    assert to_iso("20261209T120000Z") == "2026-12-09T12:00:00+00:00"
    assert to_iso("Wed, 09 Dec 2026 12:00:00 GMT") == "2026-12-09T12:00:00+00:00"
    assert to_iso(0) == "1970-01-01T00:00:00+00:00"
    assert to_iso("garbage") is None


def test_web_page_and_rss_matching():
    w = Websites()
    page = {"feed": {"name": "Site", "url": "https://example.com", "kind": "page"},
            "text": "<html><title>News</title><body><script>restack()</script>REstack wins award</body></html>"}
    items = w.match(page, "REstack")
    assert len(items) == 1 and items[0].title == "News" and "wins award" in items[0].snippet
    assert w.match(page, "absent") == []

    rss = {"feed": {"name": "Feed", "url": "https://example.com/rss", "kind": "rss"},
           "text": """<?xml version="1.0"?><rss version="2.0"><channel><title>t</title>
             <item><title>REstack expands</title><link>https://example.com/a</link><description>x</description></item>
             <item><title>Other news</title><link>https://example.com/b</link><description>y</description></item>
           </channel></rss>"""}
    items = w.match(rss, "REstack")
    assert [i.url for i in items] == ["https://example.com/a"]


@pytest.fixture
def client(tmp_path, monkeypatch):
    from app import config
    monkeypatch.setattr(config, "DB_PATH", tmp_path / "test.db")
    from app import main
    importlib.reload(main)
    with TestClient(main.app) as c:
        yield c


def test_api_flow(client, monkeypatch):
    from app import db, runner
    from app.collectors import BY_KEY

    r = client.post("/api/keywords", json={"term": "REstack", "exclude": "jobs"})
    assert r.status_code == 201
    kw = r.json()
    assert client.post("/api/keywords", json={"term": "restack"}).status_code == 409

    # Only one fake source enabled for the run.
    for s in client.get("/api/sources").json():
        client.patch(f"/api/sources/{s['key']}", json={"enabled": s["key"] == "hackernews"})

    async def fake_fetch(_client, term):
        return [
            Item(url="https://news.ycombinator.com/item?id=1", title=f"{term} is great", published_at="2026-12-09T10:00:00+00:00"),
            Item(url="https://news.ycombinator.com/item?id=2", title=f"{term} jobs board"),
            Item(url="https://news.ycombinator.com/item?id=1", title="dupe"),
        ]
    monkeypatch.setattr(BY_KEY["hackernews"], "fetch", fake_fetch)

    import asyncio
    result = asyncio.run(runner.run_collection())
    assert result["new_mentions"] == 1, result
    assert asyncio.run(runner.run_collection())["new_mentions"] == 0  # dedupe across runs

    data = client.get("/api/mentions").json()
    assert data["total"] == 1
    m = data["items"][0]
    assert m["sentiment_label"] == "positive" and m["keyword"] == "REstack"

    assert client.patch(f"/api/mentions/{m['id']}", json={"starred": True}).status_code == 200
    assert client.get("/api/mentions?starred=true").json()["total"] == 1
    stats = client.get("/api/stats").json()
    assert stats["total"] == 1 and stats["by_source"][0]["source"] == "hackernews"
    assert "REstack is great" in client.get("/api/mentions/export.csv").text

    assert client.delete(f"/api/keywords/{kw['id']}").status_code == 204
    assert client.get("/api/mentions").json()["total"] == 0
