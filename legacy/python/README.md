# REstack Social Listening

A self-hosted app that watches social channels, news outlets and websites for the keywords you set up. It stores every mention, removes duplicates, scores sentiment and shows it all on one dashboard.

## Quick start (Windows)

```powershell
.\start.ps1          # creates .venv, installs dependencies, starts the app
```

Open http://127.0.0.1:8000, add keywords on the **Keywords** tab, then press **Run now**.

Manual setup: `python -m venv .venv`, `.venv\Scripts\pip install -r requirements.txt`, `.venv\Scripts\python run.py`.

## Sources

| Source | Type | Credentials |
|---|---|---|
| Google News | News | none |
| Bing News | News | none |
| GDELT (worldwide news, 65 languages) | News | none (rate-limited to one call every 5 s) |
| NewsAPI | News | `NEWSAPI_KEY` |
| Hacker News | Social | none |
| Mastodon | Social | none (hashtag timeline); `MASTODON_TOKEN` enables full-text search |
| Reddit | Social | `REDDIT_CLIENT_ID`, `REDDIT_CLIENT_SECRET` (free "script" app) |
| Bluesky | Social | `BLUESKY_HANDLE`, `BLUESKY_APP_PASSWORD` |
| YouTube | Social | `YOUTUBE_API_KEY` |
| X (Twitter) | Social | `X_BEARER_TOKEN` (paid API tier) |
| Websites & RSS feeds | Web | none: add any feed or page on the **Sources** tab |

Copy `.env.example` to `.env`, fill in the keys you have, and restart the app. Sources without credentials are skipped and marked *needs key* in the UI. LinkedIn, Facebook and Instagram have no public search API, so they are not included.

## Features

- **Keywords**: single words or exact phrases, with comma-separated exclude terms. Each keyword can be turned on or off, or run on its own.
- **Scheduling**: runs automatically every N minutes (Settings tab; the default is 30, and 0 means manual only).
- **Dashboard**: mentions per day, a breakdown by source, top outlets and communities, and a sentiment split. You can filter by keyword, source, sentiment, time range, text, unread and starred.
- **Triage**: star mentions and mark them read or unread, and export the filtered view to CSV.
- **Alerts**: an optional Slack or Teams incoming webhook gets a summary of new mentions after each run.
- **Retention**: mentions are deleted after N days. Starred mentions are always kept.

## Layout

```
app/
  main.py          FastAPI routes + scheduler startup
  runner.py        collection run: fan-out, filtering, dedupe, webhook
  db.py            SQLite schema and queries (data/soclistening.db)
  textutil.py      matching, date parsing, lexicon sentiment
  collectors/      one class per source; register new ones in __init__.py
  static/          dashboard (vanilla HTML/CSS/JS)
tests/             pytest suite
```

To add a source, subclass `Collector` in `app/collectors/`, implement `async fetch(client, term) -> list[Item]` and add it to `COLLECTORS`.

## Notes

- Sentiment comes from a small word-list scorer with negation handling. It is good enough for sorting a feed but is not a substitute for a model.
- The app binds to `127.0.0.1` by default and has no login. Put it behind authentication before you expose it on a network (`SOCLISTEN_HOST`).
- Run the tests with `.venv\Scripts\python -m pytest`.
