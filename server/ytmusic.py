from __future__ import annotations

import logging

import datetime
import re
import unicodedata
from typing import Any

import requests
import yt_dlp

from server.config import CACHE_DIR, YDL_BASE_OPTS
logger = logging.getLogger(__name__)

_YTM_SEARCH_URL = "https://music.youtube.com/youtubei/v1/search?prettyPrint=false"
_YTM_SONGS_PARAMS = "EgWKAQIIAWoKEAMQBBAJEAoQBQ=="

_YTM_HEADERS = {
    "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    "Origin": "https://music.youtube.com",
    "Referer": "https://music.youtube.com/",
    "Content-Type": "application/json",
    "Accept-Language": "vi-VN,vi;q=0.9,en-US;q=0.8,en;q=0.7",
}

_DURATION_RE = re.compile(r"^(?:(\d+):)?(\d{1,2}):(\d{2})$")
_MV_RE = re.compile(r"(?i)\b(official\s*m/?v|official\s*music\s*video|music\s*video|m/v|mv\b)\b")
_OFFICIAL_AUDIO_RE = re.compile(r"(?i)\b(official\s*audio|audio\s*official|official\s*lyric|lyric\s*video|\baudio\b)\b")
_NON_STUDIO_RE = re.compile(
    r"(?i)\b(tổng hợp|tuyển tập|tổng kết|bảng xếp hạng|bxh|top\s*\d+|playlist|nonstop|lofi|lo-fi|1\s*hour|1\s*giờ|full\s*album|mashup|megamix|remix|cover|karaoke|instrumental|beat\b|teaser|trailer|reaction|sped\s*up|slowed|reverb|8d\s*audio|live\s*session|live\s*at|fancam|dance\s*practice|nhạc\s*trẻ\s*202)\b"
)
_USER_SPECIAL_RE = re.compile(r"(?i)\b(mv|music\s*video|live|remix|cover|acoustic|karaoke|instrumental|sped\s*up|slowed|lofi)\b")
_INST_POSITIVE_RE = re.compile(r"(?i)(?:\b(?:instrumental|inst\.?|off\s*vocal|minus\s*one)\b|\(inst\)|\[inst\])")
_INST_REJECT_RE = re.compile(
    r"(?i)\b(cover|piano|guitar|violin|cello|acoustic|music\s*box|lullaby|8\s*bit|8d|lofi|lo-fi|slowed|sped\s*up|nightcore|remix|mashup|orchestra|symphony|live|demo|fanmade|tribute|karaoke\s*version|sing\s*king|karafun|backing\s*track)\b"
)
_INST_BAD_CHANNEL_RE = re.compile(
    r"(?i)\b(karaoke|sing\s*king|karafun|cover|piano|guitar|backing\s*track|tribute|lullaby|instrumental\s*hits|midifine)\b"
)
# Ký tự đặc trưng chỉ có trong tiếng Việt (không nhầm với tiếng Anh/Pháp/Hàn/Nhật)
_VIETNAMESE_CHAR_RE = re.compile(
    r"[ăâđêôơưĂÂĐÊÔƠƯắằẳẵặấầẩẫậếềểễệớờởỡợứừửữựảãạẻẽẹỉĩịỏõọủũụỷỹỵẮẰẲẴẶẤẦẨẪẬẾỀỂỄỆỚỜỞỠỢỨỪỬỮỰẢÃẠẺẼẸỈĨỊỎÕỌỦŨỤỶỸỴ]"
)


def is_vietnamese_song(title: str = "", artist: str = "") -> bool:
    """Nhận diện bài hát tiếng Việt để bỏ qua bước tìm Official Instrumental (luôn tách bằng AI cho chuẩn)."""
    combined = f"{title or ''} {artist or ''}"
    return bool(_VIETNAMESE_CHAR_RE.search(combined))


def _norm_match_text(text: str) -> str:
    s = (text or "").replace("đ", "d").replace("Đ", "d").lower()
    s = unicodedata.normalize("NFD", s)
    s = "".join(ch for ch in s if unicodedata.category(ch) != "Mn")
    # Bỏ các cụm trong ngoặc như (Instrumental), (Official Audio), [Inst.]
    s = re.sub(r"[\(\[\{].*?[\)\]\}]", " ", s)
    s = re.sub(r"\b(instrumental|inst|official|audio|video|mv|ver|version|off\s*vocal|feat|ft|topic|vevo)\b", " ", s)
    s = re.sub(r"[^a-z0-9\u3040-\u30ff\u4e00-\u9fff\uac00-\ud7a3]+", " ", s)
    return re.sub(r"\s+", " ", s).strip()


def _search_youtube_instrumental_raw(query: str, limit: int = 8) -> list[dict]:
    """Tìm thêm trên YouTube thường bằng cấu hình sạch (không truyền tv player_client/cookies vào ytsearch)."""
    opts = {
        "quiet": True,
        "no_warnings": True,
        "extract_flat": True,
        "skip_download": True,
        "socket_timeout": 10,
    }
    try:
        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(f"ytsearch{limit}:{query}", download=False)
            entries = info.get("entries") or []
    except Exception as exc:
        logger.warning(f"[YouTube Inst Search Warning]: {exc}")
        return []

    out: list[dict] = []
    for e in entries:
        if not e:
            continue
        vid = str(e.get("id") or "")
        if len(vid) != 11:
            continue
        dur_sec = int(e.get("duration") or 0)
        if dur_sec and (dur_sec < 45 or dur_sec > 600):
            continue
        out.append({
            "video_id": vid,
            "title": str(e.get("title") or "").strip(),
            "artist": str(e.get("uploader") or e.get("channel") or "").strip(),
            "channel": str(e.get("channel") or e.get("uploader") or "").strip(),
            "duration_sec": dur_sec,
            "url": f"https://www.youtube.com/watch?v={vid}",
            "source": "youtube",
        })
    return out


def find_official_instrumental_candidates(
    title: str,
    artist: str = "",
    duration_sec: int = 0,
    exclude_video_id: str = "",
    max_candidates: int = 2,
) -> list[dict]:
    """Tìm ứng viên Official Instrumental trên CẢ YouTube Music lẫn YouTube thường (sẽ kiểm chứng âm học tiếp theo)."""
    base_title = _norm_match_text(title)
    if not base_title:
        return []

    clean_artist = ""
    if artist and artist.strip().lower() not in ("youtube", "youtube music", "unknown", "imported", "imported / local"):
        clean_artist = re.sub(r"(?i)\s*-\s*topic$", "", artist.strip()).strip()
        clean_artist = re.sub(r"(?i)\b(official|vevo|channel)\b", "", clean_artist).strip(" -_|")
    primary_artist = re.split(r"(?i)\s*(?:,|&|feat\.?|ft\.?|x\s+)\s*", clean_artist)[0].strip() if clean_artist else ""
    base_artist = _norm_match_text(clean_artist)

    clean_t_q = re.sub(r"[\(\[].*?[\)\]]", "", title or "").strip() or title
    ytm_query = f"{clean_t_q} {primary_artist} instrumental".strip()
    yt_query = f"{clean_t_q} {primary_artist} official instrumental".strip()
    yt_query_2 = f"{clean_t_q} {primary_artist} instrumental".strip()

    raw_pool: list[dict] = []
    seen: set[str] = set()
    for src_list in (
        search_ytmusic_songs(ytm_query, limit=6, timeout=5.0),
        _search_youtube_instrumental_raw(yt_query, limit=8),
    ):
        for it in src_list:
            vid = it.get("video_id") or ""
            if vid and vid != exclude_video_id and vid not in seen:
                seen.add(vid)
                raw_pool.append(it)
    if len(raw_pool) < 6:
        for it in _search_youtube_instrumental_raw(yt_query_2, limit=6):
            vid = it.get("video_id") or ""
            if vid and vid != exclude_video_id and vid not in seen:
                seen.add(vid)
                raw_pool.append(it)

    if not raw_pool:
        return []

    title_tokens = set(base_title.split())
    artist_tokens = set(base_artist.split()) if base_artist else set()

    scored: list[tuple[int, dict]] = []
    for item in raw_pool:
        cand_title_raw = str(item.get("title") or "")
        cand_artist_raw = str(item.get("artist") or item.get("channel") or "")
        cand_dur = int(item.get("duration_sec") or 0)

        # 1. Phải có dấu hiệu Instrumental và KHÔNG phải cover / piano / remix / kênh karaoke fanmade
        if not _INST_POSITIVE_RE.search(cand_title_raw):
            continue
        if _INST_REJECT_RE.search(cand_title_raw):
            continue
        if _INST_BAD_CHANNEL_RE.search(cand_artist_raw):
            continue

        # 2. Thời lượng lệch <= 18 giây (phần im lặng/intro đầu bài sẽ được kiểm chứng & tự căn bằng STFT!)
        if duration_sec > 0 and cand_dur > 0 and abs(cand_dur - duration_sec) > 18:
            continue

        # 3. Kiểm tra khớp tên bài hát gốc
        cand_base_title = _norm_match_text(cand_title_raw)
        if not cand_base_title:
            continue
        cand_title_tokens = set(cand_base_title.split())
        title_overlap = len(title_tokens & cand_title_tokens) / max(1, len(title_tokens))
        if title_overlap < 0.70 and base_title not in cand_base_title and cand_base_title not in base_title:
            continue

        score = 100
        if item.get("source") == "ytmusic":
            score += 25
        if re.search(r"(?i)\bofficial\s+inst", cand_title_raw):
            score += 25
        if cand_base_title == base_title:
            score += 20

        cand_base_artist = _norm_match_text(cand_artist_raw)
        cand_artist_tokens = set(cand_base_artist.split()) if cand_base_artist else set()
        if artist_tokens:
            artist_match = bool(artist_tokens & cand_artist_tokens) or (
                base_artist and cand_base_artist and (base_artist in cand_base_artist or cand_base_artist in base_artist)
            )
            if artist_match:
                score += 35
            elif base_artist and base_artist in _norm_match_text(cand_title_raw + " " + cand_artist_raw):
                score += 20
            else:
                # Kênh khác tên nghệ sĩ (có thể là kênh hãng đĩa / fan reup beat official) -> giảm điểm nhẹ, vẫn cho qua bước kiểm chứng âm học quyết định!
                score -= 10

        if duration_sec > 0 and cand_dur > 0:
            score -= abs(cand_dur - duration_sec) * 4

        scored.append((score, item))

    scored.sort(key=lambda x: x[0], reverse=True)
    return [it for _, it in scored[:max_candidates]]


def find_official_instrumental(
    title: str,
    artist: str = "",
    duration_sec: int = 0,
    exclude_video_id: str = "",
) -> dict | None:
    cands = find_official_instrumental_candidates(
        title, artist, duration_sec, exclude_video_id=exclude_video_id, max_candidates=1
    )
    return cands[0] if cands else None


def _parse_dur_str(text: str) -> int:
    m = _DURATION_RE.match((text or "").strip())
    if not m:
        return 0
    h = int(m.group(1) or 0)
    mins = int(m.group(2) or 0)
    secs = int(m.group(3) or 0)
    return h * 3600 + mins * 60 + secs


def _fmt_dur(dur_sec: int) -> str:
    if dur_sec <= 0:
        return ""
    m, s = divmod(int(dur_sec), 60)
    return f"{m}:{s:02d}"


def _upgrade_ytm_thumb(url: str, vid: str) -> str:
    if not url:
        return f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg"
    return re.sub(r"=w\d+-h\d+[^&]*", "=w544-h544-l90-rj", url)


def _iter_renderers(obj: Any, key: str):
    if isinstance(obj, dict):
        if key in obj and isinstance(obj[key], dict):
            yield obj[key]
        for v in obj.values():
            yield from _iter_renderers(v, key)
    elif isinstance(obj, list):
        for item in obj:
            yield from _iter_renderers(item, key)


def _extract_ytm_song_item(renderer: dict) -> dict | None:
    vid = (renderer.get("playlistItemData") or {}).get("videoId")
    if not vid:
        vid = (
            renderer.get("overlay", {})
            .get("musicItemThumbnailOverlayRenderer", {})
            .get("content", {})
            .get("musicPlayButtonRenderer", {})
            .get("playNavigationEndpoint", {})
            .get("watchEndpoint", {})
            .get("videoId")
        )

    flex_cols = renderer.get("flexColumns") or []
    title = ""
    if flex_cols:
        runs0 = (
            flex_cols[0]
            .get("musicResponsiveListItemFlexColumnRenderer", {})
            .get("text", {})
            .get("runs")
            or []
        )
        title = "".join(r.get("text", "") for r in runs0).strip()
        if not vid:
            for r in runs0:
                vid = r.get("navigationEndpoint", {}).get("watchEndpoint", {}).get("videoId")
                if vid:
                    break

    if not vid or len(vid) != 11 or not title:
        return None

    artists: list[str] = []
    fallback_parts: list[str] = []
    dur_str = ""
    dur_sec = 0

    if len(flex_cols) > 1:
        runs1 = (
            flex_cols[1]
            .get("musicResponsiveListItemFlexColumnRenderer", {})
            .get("text", {})
            .get("runs")
            or []
        )
        for r in runs1:
            txt = (r.get("text") or "").strip()
            if not txt or txt in ("•", ",", "&"):
                continue
            if _DURATION_RE.match(txt):
                dur_str = txt
                dur_sec = _parse_dur_str(txt)
                continue
            if txt.lower() in ("bài hát", "song", "video", "đĩa đơn", "single"):
                continue
            page_type = (
                r.get("navigationEndpoint", {})
                .get("browseEndpoint", {})
                .get("browseEndpointContextSupportedConfigs", {})
                .get("browseEndpointContextMusicConfig", {})
                .get("pageType", "")
            )
            if page_type == "MUSIC_PAGE_TYPE_ARTIST":
                artists.append(txt)
            elif page_type != "MUSIC_PAGE_TYPE_ALBUM":
                fallback_parts.append(txt)

    if not dur_sec:
        for fc in renderer.get("fixedColumns") or []:
            runs_f = (
                fc.get("musicResponsiveListItemFixedColumnRenderer", {})
                .get("text", {})
                .get("runs")
                or []
            )
            for r in runs_f:
                txt = (r.get("text") or "").strip()
                if _DURATION_RE.match(txt):
                    dur_str = txt
                    dur_sec = _parse_dur_str(txt)
                    break

    artist = ", ".join(dict.fromkeys(artists)) if artists else (fallback_parts[0] if fallback_parts else "YouTube Music")

    thumbs = (
        renderer.get("thumbnail", {})
        .get("musicThumbnailRenderer", {})
        .get("thumbnail", {})
        .get("thumbnails")
        or []
    )
    thumb_url = _upgrade_ytm_thumb(thumbs[-1].get("url", "") if thumbs else "", vid)
    is_cached = (CACHE_DIR / vid / "meta.json").exists()

    return {
        "video_id": vid,
        "title": title,
        "channel": artist,
        "artist": artist,
        "duration": dur_str or _fmt_dur(dur_sec),
        "duration_sec": dur_sec,
        "thumbnail": thumb_url,
        "url": f"https://www.youtube.com/watch?v={vid}",
        "is_cached": is_cached,
        "source": "ytmusic",
        "badge": "YT Music",
    }


def search_ytmusic_songs(query: str, limit: int = 10, gl: str = "VN", timeout: float = 6.0) -> list[dict]:
    """Tìm trực tiếp các bản nhạc (Songs) trên YouTube Music Innertube API."""
    payload = {
        "context": {
            "client": {
                "clientName": "WEB_REMIX",
                "clientVersion": "1.20250101.01.00",
                "hl": "vi",
                "gl": gl,
            }
        },
        "query": query,
        "params": _YTM_SONGS_PARAMS,
    }
    try:
        resp = requests.post(_YTM_SEARCH_URL, json=payload, headers=_YTM_HEADERS, timeout=timeout)
        if resp.status_code != 200:
            return []
        data = resp.json()
    except Exception as exc:
        logger.warning(f"[YTMusic Search Warning]: {exc}")
        return []

    results: list[dict] = []
    seen: set[str] = set()
    for renderer in _iter_renderers(data, "musicResponsiveListItemRenderer"):
        item = _extract_ytm_song_item(renderer)
        if not item or item["video_id"] in seen:
            continue
        if item["duration_sec"] and item["duration_sec"] > 600:
            continue
        seen.add(item["video_id"])
        results.append(item)
        if len(results) >= limit:
            break
    return results


def _classify_and_score_yt_entry(entry: dict, user_query: str) -> tuple[int, str, str]:
    """Chấm điểm ưu tiên Topic / Official Audio cao hơn Official MV."""
    title = str(entry.get("title") or "")
    channel = str(entry.get("uploader") or entry.get("channel") or "")
    dur_sec = int(entry.get("duration") or 0)
    wants_special = bool(_USER_SPECIAL_RE.search(user_query or ""))

    score = 0
    source = "youtube"
    badge = ""

    is_topic = channel.endswith(" - Topic") or channel.lower().endswith(" topic")
    is_official_audio = bool(_OFFICIAL_AUDIO_RE.search(title))
    is_mv = bool(_MV_RE.search(title))
    is_non_studio = bool(_NON_STUDIO_RE.search(title))

    if is_topic:
        score += 100
        source = "ytmusic"
        badge = "YT Music"
    elif is_official_audio and not is_mv:
        score += 75
        source = "official_audio"
        badge = "Official Audio"
    elif is_mv:
        score += 15 if wants_special else -35
        badge = "MV"

    if is_non_studio and not wants_special:
        score -= 70

    if dur_sec > 600 or (0 < dur_sec < 45):
        score -= 80

    return score, source, badge


def _ytdlp_audio_search(query: str, limit: int = 8) -> list[dict]:
    """Dự phòng tìm qua yt-dlp, ưu tiên Official Audio & kênh Topic hơn MV."""
    wants_special = bool(_USER_SPECIAL_RE.search(query))
    search_q = query if wants_special else f"{query} official audio"
    fetch_count = min(20, max(limit * 2, 12))

    ydl_opts = {
        **YDL_BASE_OPTS,
        "extract_flat": "in_playlist",
        "skip_download": True,
    }
    try:
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            info = ydl.extract_info(f"ytsearch{fetch_count}:{search_q}", download=False)
            entries = (info or {}).get("entries") or []
    except Exception as exc:
        logger.warning(f"[yt-dlp Audio Search Warning]: {exc}")
        return []

    scored: list[tuple[int, dict]] = []
    seen: set[str] = set()
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        vid = str(entry.get("id") or "").strip()
        if len(vid) != 11 or vid in seen:
            continue
        seen.add(vid)

        score, source, badge = _classify_and_score_yt_entry(entry, query)
        thumbs = entry.get("thumbnails") or []
        thumb_url = thumbs[-1].get("url") if thumbs else f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg"
        dur_sec = int(entry.get("duration") or 0)
        raw_channel = entry.get("uploader") or entry.get("channel") or "YouTube"
        clean_artist = re.sub(r"\s*-\s*Topic$", "", raw_channel, flags=re.IGNORECASE).strip() or raw_channel
        is_cached = (CACHE_DIR / vid / "meta.json").exists()

        scored.append((
            score,
            {
                "video_id": vid,
                "title": entry.get("title", "Không rõ tiêu đề"),
                "channel": clean_artist,
                "artist": clean_artist,
                "duration": _fmt_dur(dur_sec),
                "duration_sec": dur_sec,
                "thumbnail": thumb_url,
                "url": f"https://www.youtube.com/watch?v={vid}",
                "is_cached": is_cached,
                "source": source,
                "badge": badge,
            },
        ))

    scored.sort(key=lambda pair: pair[0], reverse=True)
    return [item for _, item in scored[:limit]]


def search_songs_audio_first(query: str, limit: int = 8) -> list[dict]:
    """Ưu tiên tìm bản YouTube Music (Songs) trước, bổ sung/dự phòng bằng Official Audio."""
    wants_special = bool(_USER_SPECIAL_RE.search(query))

    if wants_special:
        # Nếu người dùng cố tình gõ "mv", "live", "remix", "cover"... thì tìm yt-dlp trước
        results = _ytdlp_audio_search(query, limit=limit)
        if results:
            return results

    ytm_items = search_ytmusic_songs(query, limit=limit)
    if len(ytm_items) >= limit:
        return ytm_items[:limit]

    # Bổ sung thêm từ yt-dlp Official Audio nếu YT Music trả ít hơn limit (hoặc lỗi mạng)
    seen = {item["video_id"] for item in ytm_items}
    fallback_items = _ytdlp_audio_search(query, limit=limit)
    merged = list(ytm_items)
    for item in fallback_items:
        if item["video_id"] not in seen:
            seen.add(item["video_id"])
            merged.append(item)
        if len(merged) >= limit:
            break
    return merged


def fetch_explore_audio_tracks(category: str = "trending", limit: int = 16) -> list[dict]:
    """Lấy danh sách Khám phá từ các nghệ sĩ & bài hát thật nổi bật trên YouTube Music (tránh sạch nhạc AI spam SEO theo năm)."""
    import random

    # Truy vấn theo tên nghệ sĩ thật (tránh từ khóa chung kiểu "nhạc việt 2026" vốn bị kênh nhạc AI Suno spam)
    artist_pools = {
        "trending": ("VN", [
            "Sơn Tùng M-TP", "Hòa Minzy", "Đức Phúc", "Erik", "Văn Mai Hương",
            "Hà Nhi", "Hương Tràm", "Hoài Lâm", "Phan Mạnh Quỳnh", "Vũ.",
            "Wren Evans", "MONO", "Quang Hùng MasterD", "Phương Ly", "Tăng Duy Tân", "Da LAB",
        ]),
        "vpop": ("VN", [
            "Sơn Tùng M-TP", "Hoài Lâm", "Hương Tràm", "Khắc Việt", "Tuấn Hưng",
            "Đan Trường", "Ưng Hoàng Phúc", "Thùy Chi", "Mỹ Tâm", "Noo Phước Thịnh",
            "Trung Quân", "Bùi Anh Tuấn", "Quang Lê", "Như Quỳnh", "Lệ Quyên",
        ]),
        "kpop": ("KR", [
            "DAY6", "IU", "BLACKPINK", "BTS", "NewJeans",
            "WOODZ", "Lee Changsub", "BIGBANG", "TAEYANG", "aespa", "ROSÉ", "BIBI",
        ]),
        "pop": ("US", [
            "Bruno Mars", "Lady Gaga", "Adele", "The Weeknd", "Coldplay",
            "Ed Sheeran", "Queen", "ABBA", "Sabrina Carpenter", "Chappell Roan", "Taylor Swift", "Westlife",
        ]),
    }
    gl, pool = artist_pools.get(category, artist_pools["trending"])
    chosen_artists = list(pool)
    random.shuffle(chosen_artists)

    items: list[dict] = []
    seen: set[str] = set()
    _ai_slop_re = re.compile(r"(?i)\b(ai\s*cover|ai\s*music|suno|udio|nhạc\s*ai|lofi\s*chill|nonstop|remix|mashup|sped\s*up|slowed|8d)\b")

    # Lấy 2 bài studio hàng đầu từ mỗi nghệ sĩ thật trên YouTube Music Songs
    for artist_q in chosen_artists[:9]:
        picked_for_artist = 0
        for row in search_ytmusic_songs(artist_q, limit=5, gl=gl, timeout=4.5):
            vid = row["video_id"]
            if vid in seen or _NON_STUDIO_RE.search(row["title"]) or _ai_slop_re.search(row["title"] + " " + row.get("artist", "")):
                continue
            if row["duration_sec"] and (row["duration_sec"] < 90 or row["duration_sec"] > 420):
                continue
            seen.add(vid)
            items.append({
                **row,
                "duration": row["duration_sec"],
                "thumbnail": row["thumbnail"] or f"/api/thumb/{vid}",
            })
            picked_for_artist += 1
            if picked_for_artist >= 2 or len(items) >= limit:
                break
        if len(items) >= limit:
            break

    random.shuffle(items)
    if len(items) >= 6:
        return items[:limit]

    # Dự phòng nếu mạng hạn chế
    yr = datetime.datetime.now().year
    fallback_queries = {
        "trending": f"ytsearch20:Sơn Tùng M-TP official audio",
        "vpop": f"ytsearch20:Hoài Lâm official audio",
        "kpop": f"ytsearch20:BLACKPINK official audio",
        "pop": f"ytsearch20:Bruno Mars official audio",
    }
    ydl_opts = {
        "quiet": True,
        "no_warnings": True,
        "extract_flat": True,
        "skip_download": True,
    }
    try:
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            info = ydl.extract_info(fallback_queries.get(category, fallback_queries["trending"]), download=False)
            candidates: list[tuple[int, dict]] = []
            for entry in (info or {}).get("entries") or []:
                if not isinstance(entry, dict):
                    continue
                vid = str(entry.get("id") or "").strip()
                if len(vid) != 11 or vid in seen:
                    continue
                title = entry.get("title") or ""
                channel = entry.get("uploader") or entry.get("channel") or "YouTube Music"
                dur_sec = int(entry.get("duration") or 0)

                if not title or _NON_STUDIO_RE.search(title) or _MV_RE.search(title):
                    continue
                if dur_sec and (dur_sec > 600 or dur_sec < 60):
                    continue

                is_topic = channel.endswith(" - Topic") or channel.lower().endswith(" topic")
                is_audio = bool(_OFFICIAL_AUDIO_RE.search(title))
                if not (is_topic or is_audio):
                    continue

                seen.add(vid)
                clean_artist = re.sub(r"\s*-\s*Topic$", "", channel, flags=re.IGNORECASE).strip() or channel
                score = 100 if is_topic else 75
                candidates.append((
                    score,
                    {
                        "video_id": vid,
                        "title": title,
                        "artist": clean_artist,
                        "duration": dur_sec,
                        "url": f"https://www.youtube.com/watch?v={vid}",
                        "thumbnail": f"/api/thumb/{vid}",
                        "source": "ytmusic" if is_topic else "official_audio",
                        "badge": "YT Music" if is_topic else "Official Audio",
                    },
                ))
            candidates.sort(key=lambda pair: pair[0], reverse=True)
            for _, row in candidates:
                items.append(row)
                if len(items) >= limit:
                    break
    except Exception as exc:
        logger.warning(f"[Explore Audio Fallback Warning]: {exc}")

    return items
