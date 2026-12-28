"""Tra cứu metadata chuẩn (tên bài, ca sĩ, album, năm, thể loại, ảnh bìa 600x600) từ iTunes Search API."""
from __future__ import annotations

import logging
import os
import re
import threading
import time
import unicodedata

import requests

from server.admin_tools import clean_song_title_pro, extract_featured_artists

logger = logging.getLogger(__name__)

_ITUNES_SEARCH_URL = "https://itunes.apple.com/search"
_DEEZER_SEARCH_URL = "https://api.deezer.com/search"
_DEEZER_ALBUM_SEARCH_URL = "https://api.deezer.com/search/album"
_DEEZER_ALBUM_URL = "https://api.deezer.com/album"
_SPOTIFY_TOKEN_URL = "https://accounts.spotify.com/api/token"
_SPOTIFY_SEARCH_URL = "https://api.spotify.com/v1/search"
_HEADERS = {"User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36"}
_spotify_token_cache: dict[str, object] = {"token": "", "expires_at": 0.0, "blocked_until": 0.0}
_itunes_blocked_until: float = 0.0
_deezer_blocked_until: float = 0.0
_throttle_lock = threading.Lock()
_last_req_ts: dict[str, float] = {}


def _throttle(provider: str, min_interval: float) -> None:
    """Thread-safe minimum spacing between outbound requests per provider."""
    with _throttle_lock:
        now = time.monotonic()
        prev = _last_req_ts.get(provider, 0.0)
        wait = (prev + min_interval) - now
        if wait > 0:
            time.sleep(wait)
        _last_req_ts[provider] = time.monotonic()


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
    now = time.time()
    if float(_spotify_token_cache.get("blocked_until") or 0.0) > now:
        return []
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
        if res.status_code == 429:
            raw_ra = res.headers.get("Retry-After") or "60"
            try:
                ra = float(raw_ra)
            except ValueError:
                ra = 60.0
            if ra > 10.0:
                _spotify_token_cache["blocked_until"] = time.time() + min(ra, 3600.0)
                logger.info("Spotify rate-limited (Retry-After=%.0fs); cooling down", ra)
                return []
            time.sleep(min(ra, 3.0))
            res = requests.get(
                _SPOTIFY_SEARCH_URL,
                params={"q": term, "type": "track", "limit": str(limit), "market": "VN"},
                headers={"Authorization": f"Bearer {token}"},
                timeout=5,
            )
            if res.status_code == 429:
                _spotify_token_cache["blocked_until"] = time.time() + 600.0
                logger.info("Spotify still 429; cooling down 600s")
                return []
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
                "trackNumber": int(it.get("track_number") or 0),
                "discNumber": int(it.get("disc_number") or 0),
                "_source": "spotify",
            })
        return out
    except Exception as exc:
        logger.debug("Spotify search failed: %s", exc)
        return []


def _search_deezer(term: str, limit: int = 8) -> list[dict]:
    global _deezer_blocked_until
    if time.time() < _deezer_blocked_until:
        return []
    try:
        _throttle("deezer", 0.22)
        res = requests.get(
            _DEEZER_SEARCH_URL,
            params={"q": term, "limit": str(limit)},
            headers=_HEADERS,
            timeout=6,
        )
        if res.status_code == 429:
            _deezer_blocked_until = time.time() + 15.0
            return []
        if res.status_code != 200:
            return []
        payload = res.json() or {}
        if isinstance(payload.get("error"), dict) and payload["error"].get("code") == 4:
            # Deezer quota exceeded (code 4)
            _deezer_blocked_until = time.time() + 12.0
            return []
        items = payload.get("data") or []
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
                "collectionId": album.get("id") or 0,
                "trackTimeMillis": int(it.get("duration") or 0) * 1000,
                "artworkUrl100": cover,
                "releaseDate": "",
                "primaryGenreName": "",
                "trackNumber": int(it.get("track_position") or 0),
                "discNumber": int(it.get("disk_number") or 0),
                "_source": "deezer",
            })
        return out
    except Exception as exc:
        logger.debug("Deezer search failed: %s", exc)
        return []


def lookup_deezer_album_tracks(artist: str, album: str) -> dict | None:
    """Batch-fetch album metadata (year, genre, and every track's track_number/disc_number) in 2 Deezer requests."""
    global _deezer_blocked_until
    if not album.strip() or time.time() < _deezer_blocked_until:
        return None
    primary_artist = re.split(r"[,&/;]|(?:\b(?:feat\.?|ft\.?|x)\b)", artist or "", flags=re.I)[0].strip()
    q = f"{primary_artist} {album}".strip() if primary_artist else album.strip()
    try:
        _throttle("deezer", 0.22)
        res = requests.get(_DEEZER_ALBUM_SEARCH_URL, params={"q": q, "limit": "5"}, headers=_HEADERS, timeout=6)
        if res.status_code != 200:
            if res.status_code == 429:
                _deezer_blocked_until = time.time() + 15.0
            return None
        payload = res.json() or {}
        if isinstance(payload.get("error"), dict) and payload["error"].get("code") == 4:
            _deezer_blocked_until = time.time() + 12.0
            return None
        cands = payload.get("data") or []
        norm_alb = _norm(album)
        norm_art = _norm(primary_artist)
        best_id = 0
        best_score = -1
        for c in cands:
            if not isinstance(c, dict):
                continue
            cn = _norm(str(c.get("title") or ""))
            ca = _norm(str((c.get("artist") or {}).get("name") or ""))
            if not cn:
                continue
            sc = 0
            if cn == norm_alb:
                sc += 6
            elif norm_alb and (norm_alb in cn or cn in norm_alb):
                sc += 3
            else:
                continue
            if norm_art and (norm_art == ca or norm_art in ca or ca in norm_art):
                sc += 4
            if sc > best_score:
                best_score = sc
                best_id = int(c.get("id") or 0)
        if best_id <= 0 or best_score < 6:
            return None

        _throttle("deezer", 0.22)
        ares = requests.get(f"{_DEEZER_ALBUM_URL}/{best_id}", headers=_HEADERS, timeout=6)
        if ares.status_code != 200:
            return None
        adata = ares.json() or {}
        if isinstance(adata.get("error"), dict):
            return None
        rel = str(adata.get("release_date") or "")
        year = int(rel[:4]) if len(rel) >= 4 and rel[:4].isdigit() else 0
        genres = ((adata.get("genres") or {}).get("data") or [])
        genre = str(genres[0].get("name") or "").strip() if genres and isinstance(genres[0], dict) else ""
        raw_tracks = ((adata.get("tracks") or {}).get("data") or [])
        tracks_by_norm: dict[str, dict] = {}
        for idx, t in enumerate(raw_tracks, start=1):
            if not isinstance(t, dict):
                continue
            tn = _norm(str(t.get("title") or ""))
            if not tn:
                continue
            tracks_by_norm[tn] = {
                "track_number": int(t.get("track_position") or idx),
                "disc_number": int(t.get("disk_number") or 1),
                "duration": int(t.get("duration") or 0),
                "title": str(t.get("title") or ""),
            }
        return {
            "album": str(adata.get("title") or album).strip(),
            "year": year,
            "genre": genre,
            "tracks": tracks_by_norm,
        }
    except Exception as exc:
        logger.debug("Deezer album lookup failed: %s", exc)
        return None


def _clean_album_query(album: str) -> str:
    s = re.sub(r"(?i)\s*[-–]\s*(single|ep)$", "", album or "").strip()
    s = re.sub(r"(?i)\s*[\(\[]\s*(deluxe|expanded|remastered|special|bonus|single|ep)[^\)\]]*[\)\]]", "", s).strip()
    return s or (album or "").strip()


def lookup_itunes_album_tracks(artist: str, album: str, countries: tuple[str, ...] = ("VN", "US")) -> dict | None:
    """Batch-fetch album metadata (year, genre, track_number, disc_number) from iTunes in 2 calls."""
    global _itunes_blocked_until
    if not album.strip() or time.time() < _itunes_blocked_until:
        return None
    primary_artist = re.split(r"[,&/;]|(?:\b(?:feat\.?|ft\.?|x)\b)", artist or "", flags=re.I)[0].strip()
    clean_alb = _clean_album_query(album)
    q = f"{primary_artist} {clean_alb}".strip() if primary_artist else clean_alb
    norm_alb = _norm(clean_alb)
    norm_art = _norm(primary_artist)
    best_cid = 0
    best_score = -1

    for country in countries:
        if time.time() < _itunes_blocked_until:
            return None
        try:
            _throttle("itunes", 3.1)
            res = requests.get(
                _ITUNES_SEARCH_URL,
                params={"term": q, "media": "music", "entity": "album", "limit": "6", "country": country},
                headers=_HEADERS,
                timeout=6,
            )
            if res.status_code in (403, 429):
                _itunes_blocked_until = time.time() + 45.0
                return None
            if res.status_code != 200:
                continue
            for c in (res.json() or {}).get("results") or []:
                if not isinstance(c, dict):
                    continue
                cn = _norm(_clean_album_query(str(c.get("collectionName") or "")))
                ca = _norm(str(c.get("artistName") or ""))
                if not cn:
                    continue
                sc = 0
                if cn == norm_alb:
                    sc += 6
                elif norm_alb and (norm_alb in cn or cn in norm_alb):
                    sc += 3
                else:
                    continue
                if norm_art and (norm_art == ca or norm_art in ca or ca in norm_art):
                    sc += 4
                if sc > best_score:
                    best_score = sc
                    best_cid = int(c.get("collectionId") or 0)
            if best_cid > 0 and best_score >= 6:
                break
        except Exception as exc:
            logger.debug("iTunes album search (%s) failed: %s", country, exc)

    if best_cid <= 0 or best_score < 6 or time.time() < _itunes_blocked_until:
        return None
    try:
        _throttle("itunes", 3.1)
        lres = requests.get(
            "https://itunes.apple.com/lookup",
            params={"id": str(best_cid), "entity": "song", "limit": "100"},
            headers=_HEADERS,
            timeout=6,
        )
        if lres.status_code in (403, 429):
            _itunes_blocked_until = time.time() + 45.0
            return None
        if lres.status_code != 200:
            return None
        rows = (lres.json() or {}).get("results") or []
        if not rows:
            return None
        col = rows[0] if rows[0].get("wrapperType") == "collection" else {}
        rel = str(col.get("releaseDate") or "")
        year = int(rel[:4]) if len(rel) >= 4 and rel[:4].isdigit() else 0
        genre = str(col.get("primaryGenreName") or "").strip()
        tracks_by_norm: dict[str, dict] = {}
        for r in rows:
            if not isinstance(r, dict) or r.get("wrapperType") != "track":
                continue
            tn = _norm(str(r.get("trackName") or ""))
            if not tn:
                continue
            tracks_by_norm[tn] = {
                "track_number": int(r.get("trackNumber") or 0),
                "disc_number": int(r.get("discNumber") or 1),
                "duration": int(round((r.get("trackTimeMillis") or 0) / 1000.0)),
                "title": str(r.get("trackName") or ""),
            }
        return {
            "album": str(col.get("collectionName") or album).strip(),
            "year": year,
            "genre": genre,
            "tracks": tracks_by_norm,
        }
    except Exception as exc:
        logger.debug("iTunes album lookup failed: %s", exc)
        return None


def _norm(s: str) -> str:
    text = unicodedata.normalize("NFKD", s or "").lower()
    text = "".join(ch for ch in text if not unicodedata.combining(ch))
    text = text.replace("đ", "d")
    return re.sub(r"[^a-z0-9\u3040-\u30ff\u3400-\u9fff\uac00-\ud7a3]+", "", text)


def _artist_matches(norm_artists: list[str], raw_cand_artist: str, raw_cand_album: str) -> tuple[bool, float]:
    if not norm_artists:
        return True, 0.0
    cand_parts = [_norm(p) for p in re.split(r"[,&/;]|(?:\b(?:feat\.?|ft\.?|x)\b)", raw_cand_artist or "", flags=re.I)]
    cand_parts = [p for p in cand_parts if p]
    na = _norm(raw_cand_artist)
    nc = _norm(raw_cand_album)

    best = 0.0
    for q_a in norm_artists:
        if not q_a:
            continue
        if q_a == na or q_a in cand_parts:
            best = max(best, 4.0)
        elif (na and (q_a in na or na in q_a)):
            best = max(best, 2.6)
        elif nc and (q_a in nc or nc in q_a):
            # YouTube show/compilation channels (e.g. 'ANH TRAI "SAY HI" - Topic') match Album/Collection name!
            best = max(best, 3.2)
    return (best > 0.0), best


def _score_candidate(
    item: dict,
    norm_title: str,
    norm_artist: str | list[str],
    duration_sec: int,
    strict_artist: bool = False,
) -> float:
    raw_t = str(item.get("trackName") or "")
    raw_a = str(item.get("artistName") or "")
    raw_album = str(item.get("collectionName") or "")
    cand_t_clean, cand_a_clean = extract_featured_artists(raw_t, raw_a)
    nt = _norm(cand_t_clean)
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

    if isinstance(norm_artist, str):
        norm_artists = [norm_artist] if norm_artist else []
    else:
        norm_artists = [a for a in norm_artist if a]

    if norm_artists:
        matched, bonus = _artist_matches(norm_artists, cand_a_clean, raw_album)
        if matched:
            score += bonus
        else:
            if strict_artist:
                return -1.0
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
    global _itunes_blocked_until
    if time.time() < _itunes_blocked_until:
        return []
    try:
        _throttle("itunes", 3.1)  # Apple iTunes caps ~20 req/min per IP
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
            timeout=6,
        )
        if res.status_code in (403, 429):
            _itunes_blocked_until = time.time() + 45.0
            logger.info("iTunes rate-limited (HTTP %s); cooling down 45s", res.status_code)
            return []
        if res.status_code != 200:
            logger.debug("iTunes search (%s) HTTP %s", country, res.status_code)
            return []
        payload = res.json() or {}
        return payload.get("results") or []
    except Exception as exc:
        logger.debug("iTunes search (%s) failed: %s", country, exc)
        return []


def is_any_provider_rate_limited() -> bool:
    now = time.time()
    return (
        float(_spotify_token_cache.get("blocked_until") or 0.0) > now
        or _itunes_blocked_until > now
        or _deezer_blocked_until > now
    )


def lookup_itunes_metadata(
    title: str,
    artist: str = "",
    duration_sec: int = 0,
    countries: tuple[str, ...] = ("VN", "US"),
    strict_artist: bool = False,
    out_status: dict | None = None,
) -> dict | None:
    """Tìm metadata chuẩn từ Spotify -> iTunes -> Deezer. Trả về None nếu không tìm thấy bản khớp tin cậy."""
    clean_t, clean_a = clean_song_title_pro(title, artist)
    if clean_a.lower() in ("youtube", "various artists", "karaoke", "unknown"):
        clean_a = ""
    if not clean_t:
        return None

    term_full = re.sub(r'["\'“”]+', "", f"{clean_t} {clean_a}").strip()
    term_title_only = re.sub(r'["\'“”]+', "", clean_t).strip()
    terms = [term_full]
    if term_title_only and term_title_only.lower() != term_full.lower():
        terms.append(term_title_only)

    norm_t = _norm(clean_t)
    norm_artists = [_norm(p) for p in re.split(r"[,&/;]|(?:\b(?:feat\.?|ft\.?|x)\b)", clean_a, flags=re.I)]
    norm_artists = [a for a in norm_artists if a]

    best_item = None
    best_score = -1.0

    # 1) Ưu tiên Spotify Web API nếu người dùng đã cấu hình SPOTIFY_CLIENT_ID / SPOTIFY_CLIENT_SECRET
    if os.environ.get("SPOTIFY_CLIENT_ID", "").strip() and os.environ.get("SPOTIFY_CLIENT_SECRET", "").strip():
        for term in terms:
            for item in _search_spotify(term, limit=10):
                sc = _score_candidate(item, norm_t, norm_artists, int(duration_sec or 0), strict_artist=strict_artist)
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
                    sc = _score_candidate(item, norm_t, norm_artists, int(duration_sec or 0), strict_artist=strict_artist)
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
                sc = _score_candidate(item, norm_t, norm_artists, int(duration_sec or 0), strict_artist=strict_artist)
                if sc > best_score:
                    best_score = sc
                    best_item = item
            if best_item is not None and best_score >= 6.0:
                break

    if best_item is None or best_score < 4.5:
        if out_status is not None:
            out_status["transient_error"] = is_any_provider_rate_limited()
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
        "track_number": int(best_item.get("trackNumber") or 0),
        "disc_number": int(best_item.get("discNumber") or 0),
        "cover_url": cover_url,
        "duration_sec": int(round((best_item.get("trackTimeMillis") or 0) / 1000.0)),
        "itunes_id": best_item.get("trackId"),
        "source": best_item.get("_source") or "itunes",
    }
