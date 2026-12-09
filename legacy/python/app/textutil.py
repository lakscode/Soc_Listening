"""Text helpers: HTML stripping, date normalisation, keyword matching, sentiment."""
import calendar
import hashlib
import html
import re
import time
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime

_TAG_RE = re.compile(r"<[^>]+>")
_WS_RE = re.compile(r"\s+")
_SCRIPT_RE = re.compile(r"<(script|style|noscript)[^>]*>.*?</\1>", re.I | re.S)


def strip_html(value: str | None) -> str:
    if not value:
        return ""
    value = _SCRIPT_RE.sub(" ", value)
    value = _TAG_RE.sub(" ", value)
    return _WS_RE.sub(" ", html.unescape(value)).strip()


def truncate(value: str, limit: int = 400) -> str:
    return value if len(value) <= limit else value[: limit - 1].rstrip() + "…"


def to_iso(value) -> str | None:
    """Normalise struct_time / epoch / ISO / RFC-822 / GDELT dates to ISO-8601 UTC."""
    if value is None or value == "":
        return None
    try:
        if isinstance(value, time.struct_time):
            dt = datetime.fromtimestamp(calendar.timegm(value), tz=timezone.utc)
        elif isinstance(value, (int, float)):
            dt = datetime.fromtimestamp(float(value), tz=timezone.utc)
        else:
            s = str(value).strip()
            if re.fullmatch(r"\d{8}T\d{6}Z", s):  # GDELT: 20261209T120000Z
                dt = datetime.strptime(s, "%Y%m%dT%H%M%SZ").replace(tzinfo=timezone.utc)
            else:
                try:
                    dt = datetime.fromisoformat(s.replace("Z", "+00:00"))
                except ValueError:
                    dt = parsedate_to_datetime(s)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc).replace(microsecond=0).isoformat()
    except (ValueError, TypeError, OverflowError):
        return None


def digest(*parts: str) -> str:
    return hashlib.sha1("\x1f".join(p or "" for p in parts).encode("utf-8")).hexdigest()


def parse_excludes(exclude: str) -> list[str]:
    return [t.strip().lower() for t in (exclude or "").split(",") if t.strip()]


def contains_term(text: str, term: str) -> bool:
    """Case-insensitive whole-word/phrase match."""
    pattern = r"(?<!\w)" + re.escape(term.strip()) + r"(?!\w)"
    return re.search(pattern, text or "", re.I) is not None


def is_excluded(text: str, excludes: list[str]) -> bool:
    return any(contains_term(text, ex) for ex in excludes)


def snippet_around(text: str, term: str, radius: int = 160) -> str:
    m = re.search(re.escape(term), text, re.I)
    if not m:
        return truncate(text, radius * 2)
    start, end = max(0, m.start() - radius), min(len(text), m.end() + radius)
    return ("…" if start else "") + text[start:end].strip() + ("…" if end < len(text) else "")


# ---------------------------------------------------------------- sentiment
# A compact lexicon scorer. Good enough to triage a feed; swap in a model for accuracy.
_POS = set("""
good great excellent amazing awesome best better love loved loves like liked fantastic wonderful positive
success successful win wins winning won strong growth grow growing gain gains profit profitable innovative
innovation impressive happy glad pleased delighted recommend recommended reliable trusted trust easy helpful
benefit benefits improve improved improving improvement record outstanding superb brilliant leading leader
award awarded praise praised celebrate celebrated exciting excited favorite secure safe efficient boost boosted
upgrade upgraded thrive thriving robust rally soar soared surge surged breakthrough partnership launch launched
""".split())
_NEG = set("""
bad poor terrible awful worst worse hate hated hates dislike horrible negative fail failed fails failure
loss losses lose losing lost weak decline declined declining drop dropped fall fell falling crash crashed
scam fraud lawsuit sued sue suing problem problems issue issues bug bugs broken outage down risk risky
angry upset disappointed disappointing disappointment complaint complaints concern concerns warning warn
slow expensive overpriced layoff layoffs fired scandal breach hacked hack leak leaked vulnerable vulnerability
delay delayed cancel cancelled canceled recall recalled fine fined penalty investigation probe controversy
plunge plunged slump slumped bankrupt bankruptcy struggle struggling crisis threat toxic misleading
""".split())
_NEGATORS = {"not", "no", "never", "n't", "without", "hardly", "isnt", "wasnt", "dont", "doesnt", "didnt", "cannot", "cant", "wont"}
_WORD_RE = re.compile(r"[a-z']+")


def sentiment(text: str) -> tuple[float, str]:
    words = [w.replace("'", "") if w != "n't" else w for w in _WORD_RE.findall((text or "").lower())]
    score = 0
    hits = 0
    for i, w in enumerate(words):
        polarity = 1 if w in _POS else -1 if w in _NEG else 0
        if not polarity:
            continue
        if any(prev in _NEGATORS for prev in words[max(0, i - 3): i]):
            polarity = -polarity
        score += polarity
        hits += 1
    if not hits:
        return 0.0, "neutral"
    norm = max(-1.0, min(1.0, score / max(3, hits)))
    label = "positive" if norm >= 0.2 else "negative" if norm <= -0.2 else "neutral"
    return round(norm, 3), label
