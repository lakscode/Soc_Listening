"""Registry of every available collector, in display order."""
from .base import Collector, Item
from .news import BingNews, Gdelt, GoogleNews, NewsApi
from .social import Bluesky, HackerNews, Mastodon, Reddit, X, YouTube
from .web import Websites

COLLECTORS: list[Collector] = [
    GoogleNews(), BingNews(), Gdelt(), NewsApi(),
    Reddit(), HackerNews(), Mastodon(), Bluesky(), YouTube(), X(),
    Websites(),
]
BY_KEY: dict[str, Collector] = {c.key: c for c in COLLECTORS}

__all__ = ["COLLECTORS", "BY_KEY", "Collector", "Item"]
