"""Tra cứu metadata chuẩn (tên bài, ca sĩ, album, năm, thể loại, ảnh bìa 600x600) từ iTunes Search API."""
from __future__ import annotations

import logging
import os
import re
import time
import unicodedata

import requests

from server.admin_tools import clean_song_title_pro, extract_featured_artists

logger = logging.getLogger(__name__)

_ITUNES_SEARCH_URL = "https://itunes.apple.com/search"
_DEEZER_SEARCH_URL = "https://api.deezer.com/search"
_SPOTIFY_TOKEN_URL = "https://accounts.spotify.com/api/token"
_SPOTIFY_SEARCH_URL = "https://api.spotify.com/v1/search"
_HEADERS = {"User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36"}
_spotify_token_cache: dict[str, object] = {"token": "", "expires_at": 0.0}


def _get_spotify_token() -> str:
    cid = os.environ.get("SPOTIFY_CLIENT_ID", "").strip()
    secret = os.environ.get("SPOTIFY_CLIENT_SECRET", "").strip()
    if not cid or not secret:
        return ""
    now = time.time()
    cached = str(_spotify_token_cache.get("token") or "")
    if cached and float(_spotify_token_cache.get("expires_at") or 0.0) > now + 30:
        return cached
    try:
        res = requests.post(
            _SPOTIFY_TOKEN_URL,
            data={"grant_type": "client_credentials"},
            auth=(cid, secret),
            timeout=5,
        )
        if res.status_code != 200:
            logger.debug("Spotify token HTTP %s", res.status_code)
            return ""
        d = res.json() or {}
        tok = str(d.get("access_token") or "")
        exp = int(d.get("expires_in") or 3600)
        if tok:
            _spotify_token_cache["token"] = tok
            _spotify_token_cache["expires_at"] = now + exp
        return tok
    except Exception as exc:
        logger.debug("Spotify token failed: %s", exc)
        return ""


def _search_spotify(term: str, limit: int = 8) -> list[dict]:
    token = _get_spotify_token()
    if not token:
        return []
    try:
        res = requests.get(
            _SPOTIFY_SEARCH_URL,
            params={"q": term, "type": "track", "limit": str(limit), "market": "VN"},
            headers={"Authorization": f"Bearer {token}"},
            timeout=5,
        )
        if res.status_code != 200:
            logger.debug("Spotify search HTTP %s", res.status_code)
            return []
        items = ((res.json() or {}).get("tracks") or {}).get("items") or []
        out = []
        for it in items:
            if not isinstance(it, dict):
                continue
            album = it.get("album") or {}
            artists = ", ".join(str(a.get("name") or "").strip() for a in (it.get("artists") or []) if a.get("name"))
            images = album.get("images") or []
            cover = images[0].get("url", "") if images else ""
            out.append({
                "wrapperType": "track",
                "trackId": it.get("id"),
                "trackName": it.get("name") or "",
                "artistName": artists,
                "collectionName": album.get("name") or "",
                "trackTimeMillis": int(it.get("duration_ms") or 0),
                "artworkUrl100": cover,
                "releaseDate": str(album.get("release_date") or ""),
                "primaryGenreName": "",
                "_source": "spotify",
            })
        return out
    except Exception as exc:
        logger.debug("Spotify search failed: %s", exc)
        return []


def _search_deezer(term: str, limit: int = 8) -> list[dict]:
    try:
        res = requests.get(
            _DEEZER_SEARCH_URL,
            params={"q": term, "limit": str(limit)},
            headers=_HEADERS,
            timeout=5,
        )
        if res.status_code != 200:
            return []
        payload = res.json() or {}
        items = payload.get("data") or []
        # Normalize into iTunes-compatible shape so _score_candidate works identically
        out = []
        for it in items:
            if not isinstance(it, dict):
                continue
            album = it.get("album") or {}
            artist = it.get("artist") or {}
            cover = album.get("cover_xl") or album.get("cover_big") or album.get("cover_medium") or ""
            out.append({
                "wrapperType": "track",
                "trackId": it.get("id"),
                "trackName": it.get("title") or "",
                "artistName": artist.get("name") or "",
                "collectionName": album.get("title") or "",
                "trackTimeMillis": int(it.get("duration") or 0) * 1000,
                "artworkUrl100": cover,
                "releaseDate": "",
                "primaryGenreName": "",
                "_source": "deezer",
            })
        return out
    except Exception as exc:
        logger.debug("Deezer search failed: %s", exc)
        return []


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
    raw_album = str(item.get("collectionName") or "")
    cand_t_clean, cand_a_clean = extract_featured_artists(raw_t, raw_a)
    nt = _norm(cand_t_clean)
    na = _norm(cand_a_clean)
    nc = _norm(raw_album)
    if not nt:
        return -1.0

    # Lọc lệch độ dài nếu có duration > 0 (tránh nhầm bản remix/live/cover; nới ±10s cho bản TV show)
    cand_ms = int(item.get("trackTimeMillis") or 0)
    cand_dur = cand_ms / 1000.0 if cand_ms > 0 else 0.0
    delta_dur = abs(cand_dur - duration_sec) if (duration_sec > 0 and cand_dur > 0) else 0.0
    if duration_sec > 0 and cand_dur > 0 and delta_dur > 10.0:
        return -1.0

    score = 0.0
    if nt == norm_title:
        score += 6.5
    elif norm_title and (norm_title in nt or nt in norm_title):
        score += 3.5
    else:
        return -1.0

    if norm_artist:
        if na == norm_artist:
            score += 4.0
        elif norm_artist in na or na in norm_artist:
            score += 2.6
        elif nc and (norm_artist in nc or nc in norm_artist):
            # YouTube show/compilation channels (e.g. 'ANH TRAI "SAY HI" - Topic') match Album/Collection name!
            score += 3.2
        else:
            # Nếu tên ca sĩ lệch hẳn mà tên bài khớp tuyệt đối (ví dụ kênh YT tổng hợp/re-up) & độ dài gần sát -> vẫn chấp nhận
            if nt == norm_title and (duration_sec <= 0 or delta_dur <= 6.0):
                score += 0.4
            elif duration_sec <= 0 or delta_dur > 2.5:
                return -1.0

    if duration_sec > 0 and cand_dur > 0:
        score += max(0.0, 2.5 - (delta_dur / 4.0))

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
            headers=_HEADERS,
            timeout=4.5,
        )
        if res.status_code != 200:
            logger.debug("iTunes search (%s) HTTP %s", country, res.status_code)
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

    term_full = re.sub(r'["\'“”]+', "", f"{clean_t} {clean_a}").strip()
    term_title_only = re.sub(r'["\'“”]+', "", clean_t).strip()
    terms = [term_full]
    if term_title_only and term_title_only.lower() != term_full.lower():
        terms.append(term_title_only)

    norm_t = _norm(clean_t)
    norm_a = _norm(clean_a.split(",")[0].split("&")[0])

    best_item = None
    best_score = -1.0

    # 1) Ưu tiên Spotify Web API nếu người dùng đã cấu hình SPOTIFY_CLIENT_ID / SPOTIFY_CLIENT_SECRET
    if os.environ.get("SPOTIFY_CLIENT_ID", "").strip() and os.environ.get("SPOTIFY_CLIENT_SECRET", "").strip():
        for term in terms:
            for item in _search_spotify(term, limit=10):
                sc = _score_candidate(item, norm_t, norm_a, int(duration_sec or 0))
                if sc > best_score:
                    best_score = sc
                    best_item = item
            if best_item is not None and best_score >= 6.5:
                break

    # 2) iTunes Search API
    if best_item is None or best_score < 6.5:
        for term in terms:
            for country in countries:
                hits = _search_country(term, country=country, limit=12)
                for item in hits:
                    if not isinstance(item, dict) or item.get("wrapperType") != "track":
                        continue
                    sc = _score_candidate(item, norm_t, norm_a, int(duration_sec or 0))
                    if sc > best_score:
                        best_score = sc
                        best_item = item
                if best_item is not None and best_score >= 7.0:
                    break
            if best_item is not None and best_score >= 6.0:
                break

    if best_item is None or best_score < 4.5:
        # Fallback sang Deezer API (miễn phí, không bị chặn 403 bởi rate-limit của Apple iTunes)
        for term in terms:
            for item in _search_deezer(term, limit=10):
                sc = _score_candidate(item, norm_t, norm_a, int(duration_sec or 0))
                if sc > best_score:
                    best_score = sc
                    best_item = item
            if best_item is not None and best_score >= 6.0:
                break

    if best_item is None or best_score < 4.5:
        return None

    raw_title = str(best_item.get("trackName") or clean_t)
    raw_artist = str(best_item.get("artistName") or clean_a)
    final_title, final_artist = extract_featured_artists(raw_title, raw_artist)

    artwork = str(best_item.get("artworkUrl100") or "")
    cover_url = artwork if best_item.get("_source") in ("deezer", "spotify") else (re.sub(r"\d+x\d+bb\.", "600x600bb.", artwork) if artwork else "")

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
        "source": best_item.get("_source") or "itunes",
    }
