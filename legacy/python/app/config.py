"""Runtime configuration, read from environment variables and an optional .env file."""
import os
from pathlib import Path

from dotenv import load_dotenv

BASE_DIR = Path(__file__).resolve().parent.parent
load_dotenv(BASE_DIR / ".env")


def _env(name: str, default: str = "") -> str:
    return (os.getenv(name) or default).strip()


HOST = _env("SOCLISTEN_HOST", "127.0.0.1")
PORT = int(_env("SOCLISTEN_PORT", "8000"))
DB_PATH = Path(_env("SOCLISTEN_DB", str(BASE_DIR / "data" / "soclistening.db")))
if not DB_PATH.is_absolute():
    DB_PATH = BASE_DIR / DB_PATH
USER_AGENT = _env("SOCLISTEN_USER_AGENT", "SocListening/1.0 (keyword monitor)")

YOUTUBE_API_KEY = _env("YOUTUBE_API_KEY")
X_BEARER_TOKEN = _env("X_BEARER_TOKEN")
NEWSAPI_KEY = _env("NEWSAPI_KEY")
REDDIT_CLIENT_ID = _env("REDDIT_CLIENT_ID")
REDDIT_CLIENT_SECRET = _env("REDDIT_CLIENT_SECRET")
BLUESKY_HANDLE = _env("BLUESKY_HANDLE")
BLUESKY_APP_PASSWORD = _env("BLUESKY_APP_PASSWORD")
MASTODON_INSTANCE = _env("MASTODON_INSTANCE", "https://mastodon.social").rstrip("/")
MASTODON_TOKEN = _env("MASTODON_TOKEN")
