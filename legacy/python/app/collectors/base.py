"""Collector interface shared by every source."""
from dataclasses import dataclass, field

import httpx

from .. import config


@dataclass
class Item:
    url: str
    title: str = ""
    snippet: str = ""
    author: str = ""
    source_name: str = ""
    published_at: str | None = None
    dedupe_key: str | None = None  # defaults to the URL


@dataclass
class Collector:
    key: str = ""
    label: str = ""
    category: str = "news"  # news | social | web
    description: str = ""
    requires: tuple[str, ...] = field(default_factory=tuple)  # config attribute names
    default_enabled: bool = True
    # Search APIs may match on text we never see (article body), so we trust their match.
    # Sources that return unfiltered streams set this to True and are filtered locally.
    filter_locally: bool = False

    def missing_config(self) -> list[str]:
        return [name for name in self.requires if not getattr(config, name, "")]

    def is_configured(self) -> bool:
        return not self.missing_config()

    async def fetch(self, client: httpx.AsyncClient, term: str) -> list[Item]:
        raise NotImplementedError

    def info(self) -> dict:
        return {
            "key": self.key, "label": self.label, "category": self.category,
            "description": self.description, "configured": self.is_configured(),
            "missing": self.missing_config(),
        }


def quoted(term: str) -> str:
    """Wrap multi-word terms in quotes so search engines treat them as a phrase."""
    term = term.strip()
    return f'"{term}"' if " " in term and not term.startswith('"') else term
