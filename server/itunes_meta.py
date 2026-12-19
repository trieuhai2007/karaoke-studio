"""Tra cứu metadata chuẩn (tên bài, ca sĩ, album, năm, thể loại, ảnh bìa 600x600) từ iTunes Search API."""
from __future__ import annotations

import logging
import re
import unicodedata

import requests

from server.admin_tools import clean_song_title_pro, extract_featured_artists

logger = logging.getLogger(__name__)

_ITUNES_SEARCH_URL = "https://itunes.apple.com/search"


def _norm(s: str) -> str:
    text = unicodedata.normalize("NFKD", s or "").lower()
    text = "".join(ch for ch in text if not unicodedata.combining(ch))
    text = text.replace("đ", "d")
    return re.sub(r"[^a-z0-9\u3040-\u30ff\u3400-\u9fff\uac00-\ud7a3]+", "", text)


def _score_candidate(
    item: dict,
    norm_title: str,
    norm_artist: str,
    duration_sec: int,
) -> float:
    raw_t = str(item.get("trackName") or "")
    raw_a = str(item.get("artistName") or "")
    cand_t_clean, cand_a_clean = extract_featured_artists(raw_t, raw_a)
    nt = _norm(cand_t_clean)
    na = _norm(cand_a_clean)
    if not nt:
        return -1.0

    # Lọc lệch độ dài nếu có duration > 0 (tránh nhầm bản remix/live/cover)
    cand_ms = int(item.get("trackTimeMillis") or 0)
    cand_dur = cand_ms / 1000.0 if cand_ms > 0 else 0.0
    delta_dur = abs(cand_dur - duration_sec) if (duration_sec > 0 and cand_dur > 0) else 0.0
    if duration_sec > 0 and cand_dur > 0 and delta_dur > 7.0:
        return -1.0

    score = 0.0
    if nt == norm_title:
        score += 6.0
    elif norm_title and (norm_title in nt or nt in norm_title):
        score += 3.2
    else:
        return -1.0

    if norm_artist:
        if na == norm_artist:
            score += 4.0
        elif norm_artist in na or na in norm_artist:
            score += 2.6
        else:
            # Nếu tên ca sĩ lệch hẳn mà độ dài không sát ±2s thì bỏ
            if duration_sec <= 0 or delta_dur > 2.0:
                return -1.0

    if duration_sec > 0 and cand_dur > 0:
        score += max(0.0, 2.5 - (delta_dur / 3.0))

    # Trừ điểm nhẹ nếu là bản karaoke/instrumental khi bài gốc không có chữ đó
    low_raw = raw_t.lower()
    if any(k in low_raw for k in ("karaoke", "tribute", "cover", "originally performed")):
        score -= 4.0

    return score


def _search_country(term: str, country: str, limit: int = 8) -> list[dict]:
    try:
        res = requests.get(
            _ITUNES_SEARCH_URL,
            params={
                "term": term,
                "media": "music",
                "entity": "song",
                "limit": str(limit),
                "country": country,
            },
            timeout=4.5,
        )
        if res.status_code != 200:
            return []
        payload = res.json() or {}
        return payload.get("results") or []
    except Exception as exc:
        logger.debug("iTunes search (%s) failed: %s", country, exc)
        return []


def lookup_itunes_metadata(
    title: str,
    artist: str = "",
    duration_sec: int = 0,
    countries: tuple[str, ...] = ("VN", "US"),
) -> dict | None:
    """Tìm metadata chuẩn từ iTunes Search API. Trả về None nếu không tìm thấy bản khớp tin cậy."""
    clean_t, clean_a = clean_song_title_pro(title, artist)
    if clean_a.lower() == "youtube":
        clean_a = ""
    if not clean_t:
        return None

    term = f"{clean_t} {clean_a}".strip()
    norm_t = _norm(clean_t)
    norm_a = _norm(clean_a.split(",")[0].split("&")[0])

    best_item = None
    best_score = -1.0

    for country in countries:
        hits = _search_country(term, country=country, limit=8)
        for item in hits:
            if not isinstance(item, dict) or item.get("wrapperType") != "track":
                continue
            sc = _score_candidate(item, norm_t, norm_a, int(duration_sec or 0))
            if sc > best_score:
                best_score = sc
                best_item = item
        if best_item is not None and best_score >= 6.5:
            break

    if best_item is None or best_score < 4.5:
        return None

    raw_title = str(best_item.get("trackName") or clean_t)
    raw_artist = str(best_item.get("artistName") or clean_a)
    final_title, final_artist = extract_featured_artists(raw_title, raw_artist)

    artwork = str(best_item.get("artworkUrl100") or "")
    cover_url = re.sub(r"\d+x\d+bb\.", "600x600bb.", artwork) if artwork else ""

    rel = str(best_item.get("releaseDate") or "")
    year = int(rel[:4]) if len(rel) >= 4 and rel[:4].isdigit() else 0

    return {
        "title": final_title,
        "artist": final_artist,
        "album": str(best_item.get("collectionName") or "").strip(),
        "year": year,
        "genre": str(best_item.get("primaryGenreName") or "").strip(),
        "cover_url": cover_url,
        "duration_sec": int(round((best_item.get("trackTimeMillis") or 0) / 1000.0)),
        "itunes_id": best_item.get("trackId"),
    }
