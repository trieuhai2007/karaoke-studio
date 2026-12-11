"""Hỗ trợ nhập hàng loạt từ link Spotify (Playlist/Album/Track), link Playlist YouTube (tự đổi MV -> Official Audio)
và danh sách tên bài hát, lưu vào hàng chờ Kaggle GPU trên Hugging Face (requests/kaggle_batch_queue.json)."""
from __future__ import annotations

import json
import re
import threading
import time
import unicodedata
from pathlib import Path

import requests
import yt_dlp

from server.cloud_sync import download_remote_bytes, is_cloud_sync_enabled, upload_remote_bytes
from server.config import CACHE_DIR, YDL_BASE_OPTS
from server.ytmusic import search_ytmusic_songs

_REMOTE_BATCH_PATH = "requests/kaggle_batch_queue.json"
_LOCAL_BATCH_FILE = CACHE_DIR / ".kaggle_batch_queue.json"
_batch_lock = threading.Lock()
_last_batch_pull = 0.0

_SPOTIFY_URL_RE = re.compile(r"https?://open\.spotify\.com/(?:intl-[a-z-]+/)?(playlist|album|track)/([A-Za-z0-9]+)")
_NON_STUDIO_BAD_RE = re.compile(
    r"(?i)\b(remix|cover|karaoke|instrumental|sped\s*up|slowed|reverb|lofi|lo-fi|mashup|live|fancam|8d|nightcore|1\s*hour|1\s*giờ|teaser|trailer|reaction|piano\s*ver)\b"
)
_BROWSER_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"


def _norm_match(text: str) -> str:
    s = (text or "").replace("đ", "d").replace("Đ", "d").lower()
    s = unicodedata.normalize("NFD", s)
    s = "".join(ch for ch in s if unicodedata.category(ch) != "Mn")
    s = re.sub(r"[\(\[\{].*?[\)\]\}]", " ", s)
    s = re.sub(r"\b(official|audio|video|music\s*video|m/v|mv|lyric|lyrics|visualizer|hd|4k|feat|ft|topic|vevo)\b", " ", s)
    s = re.sub(r"[^a-z0-9\u3040-\u30ff\u4e00-\u9fff\uac00-\ud7a3]+", " ", s)
    return re.sub(r"\s+", " ", s).strip()


def clean_mv_title(raw_title: str) -> tuple[str, str]:
    cleaned = re.sub(r"[\(\[].*?[\)\]]", "", raw_title or "")
    cleaned = re.sub(
        r"(?i)\b(official\s*music\s*video|official\s*m/v|official\s*mv|official\s*video|official\s*audio|music\s*video|lyric\s*video|m/v|official|mv|lyric|lyrics|audio|hd|4k|visualizer)\b",
        "",
        cleaned,
    )
    cleaned = re.sub(r"\s+", " ", cleaned).strip(" -_|")
    if " - " in cleaned:
        parts = cleaned.split(" - ", 1)
        return parts[1].strip(" '\"“”‘’-|_"), parts[0].strip(" '\"“”‘’-|_")
    if "|" in cleaned:
        segs = [s.strip(" '\"“”‘’-|_") for s in cleaned.split("|") if s.strip(" '\"“”‘’-|_")]
        if len(segs) >= 2:
            return segs[1], segs[0]
        if segs:
            return segs[0], ""
    return cleaned.strip(" '\"“”‘’-|_"), ""


def extract_yt_video_id(url: str) -> str | None:
    for pat in (
        r"(?:v=|/)([0-9A-Za-z_-]{11})(?:[&?/#]|$)",
        r"youtu\.be/([0-9A-Za-z_-]{11})",
        r"shorts/([0-9A-Za-z_-]{11})",
    ):
        m = re.search(pat, url or "")
        if m:
            return m.group(1)
    return None


def find_best_official_audio(
    title: str,
    artist: str = "",
    target_dur: int = 0,
    strict: bool = False,
    allow_shorter_audio: bool = False,
) -> dict | None:
    nt0, na0 = _norm_match(title), _norm_match(artist)
    q = title.strip() if (na0 and na0 in nt0) else f"{title} {artist}".strip()
    if not q:
        return None

    cands = []
    for it in search_ytmusic_songs(q, limit=6, timeout=5.0):
        cands.append({
            "video_id": it.get("video_id", ""),
            "title": it.get("title", ""),
            "artist": it.get("artist", ""),
            "duration": int(it.get("duration_sec") or 0),
            "source": "ytmusic",
        })

    if not cands and not strict:
        try:
            opts = {**YDL_BASE_OPTS, "extract_flat": True, "skip_download": True, "socket_timeout": 8}
            with yt_dlp.YoutubeDL(opts) as ydl:
                res = ydl.extract_info(f"ytsearch4:{q} official audio", download=False)
                for e in (res.get("entries") or []):
                    if e and e.get("id") and len(str(e["id"])) == 11:
                        cands.append({
                            "video_id": str(e["id"]),
                            "title": str(e.get("title") or ""),
                            "artist": str(e.get("uploader") or ""),
                            "duration": int(e.get("duration") or 0),
                            "source": "youtube",
                        })
        except Exception:
            pass

    if not cands:
        return None

    t_tokens = set(nt0.split()) if nt0 else set()
    a_tokens = set(na0.split()) if na0 else set()
    user_wants_special = bool(_NON_STUDIO_BAD_RE.search(title or ""))

    best_score = -10**9
    best_item = None
    for idx, c in enumerate(cands):
        ct = _norm_match(c["title"])
        ca = _norm_match(c["artist"])
        ct_toks = set(ct.split()) if ct else set()
        ca_toks = set(ca.split()) if ca else set()

        t_overlap = len(t_tokens & ct_toks) / max(1, len(t_tokens)) if t_tokens else 0.0
        if ct_toks and ct_toks.issubset(t_tokens) and (ca_toks & (t_tokens | a_tokens)):
            t_overlap = max(t_overlap, 0.9)
        exact_t = bool(nt0 and ct and (nt0 == ct or nt0 in ct or ct in nt0))
        if strict and t_overlap < 0.72 and not exact_t:
            continue

        score = 100 - idx * 6
        if c["source"] == "ytmusic":
            score += 35
        if exact_t:
            score += 30
        score += int(t_overlap * 40)

        if a_tokens:
            a_overlap = len(a_tokens & (ca_toks | ct_toks)) / max(1, len(a_tokens))
            score += int(a_overlap * 35)
            if strict and a_overlap == 0 and na0 and na0 not in ca and ca not in na0:
                score -= 45

        if not user_wants_special and _NON_STUDIO_BAD_RE.search(c["title"]):
            score -= 80

        cdur = int(c.get("duration") or 0)
        if target_dur > 0 and cdur > 0:
            diff = abs(cdur - target_dur)
            if diff <= 6:
                score += 30
            elif diff <= 15:
                score += 10
            elif allow_shorter_audio and 60 <= cdur < target_dur:
                score += 5
            elif strict and cdur > target_dur + 20:
                score -= 60
            else:
                score -= min(60, diff)

        if score > best_score:
            best_score = score
            best_item = c

    if strict and best_score < 130:
        return None
    return best_item


def maybe_upgrade_mv_to_audio(
    vid: str,
    raw_title: str,
    uploader: str = "",
    dur_sec: int = 0,
    prefer_audio: bool = True,
) -> tuple[str, str, str, bool]:
    if not prefer_audio:
        return vid, raw_title, uploader, False
    if (uploader or "").strip().lower().endswith("- topic"):
        return vid, raw_title, uploader, False

    parsed_t, parsed_a = clean_mv_title(raw_title)
    clean_up = re.sub(r"(?i)\b(official|vevo|music|entertainment|records|channel)\b", "", uploader or "").strip(" -_|")
    if parsed_a and clean_up:
        n_pt, n_pa, n_up = _norm_match(parsed_t), _norm_match(parsed_a), _norm_match(clean_up)
        if n_up and n_pt and (n_pt == n_up or n_up in n_pt) and n_up not in n_pa:
            parsed_t, parsed_a = parsed_a, parsed_t
    artist_hint = parsed_a or clean_up
    if not parsed_t:
        return vid, raw_title, uploader, False

    hit = find_best_official_audio(parsed_t, artist_hint, target_dur=dur_sec, strict=True, allow_shorter_audio=True)
    if hit and hit["video_id"] != vid and hit["source"] == "ytmusic":
        hdur = int(hit.get("duration") or 0)
        if hdur == 0 or hdur >= 60:
            return hit["video_id"], hit["title"] or parsed_t, hit["artist"] or artist_hint, True
    return vid, parsed_t or raw_title, artist_hint or uploader, False


def resolve_spotify_url(url: str) -> tuple[str, list[dict]]:
    headers = {"User-Agent": _BROWSER_UA}
    if "spotify.link/" in (url or ""):
        try:
            rr = requests.get(url, headers=headers, timeout=8, allow_redirects=True)
            url = rr.url or url
        except Exception:
            pass
    m = _SPOTIFY_URL_RE.search(url or "")
    if not m:
        return "", []
    kind, sp_id = m.group(1), m.group(2)
    embed_url = f"https://open.spotify.com/embed/{kind}/{sp_id}"
    tracks: list[dict] = []
    name = f"Spotify {kind}"
    try:
        r = requests.get(embed_url, headers=headers, timeout=12)
        if r.ok:
            nm = re.search(r'<script id="__NEXT_DATA__"[^>]*>(.*?)</script>', r.text, re.DOTALL)
            if nm:
                data = json.loads(nm.group(1))
                entity = data.get("props", {}).get("pageProps", {}).get("state", {}).get("data", {}).get("entity", {})
                name = str(entity.get("name") or entity.get("title") or name)
                tlist = entity.get("trackList") or []
                if isinstance(tlist, list) and tlist:
                    for item in tlist:
                        if not isinstance(item, dict):
                            continue
                        t = str(item.get("title") or "").strip()
                        a = str(item.get("subtitle") or "").replace("\xa0", " ").strip()
                        dur_ms = int(item.get("duration") or 0)
                        if t:
                            tracks.append({"title": t, "artist": a, "duration": dur_ms // 1000})
                if not tracks and kind == "track":
                    t = str(entity.get("name") or entity.get("title") or "").strip()
                    arts = [x.get("name", "") for x in (entity.get("artists") or []) if isinstance(x, dict)]
                    a = ", ".join(x for x in arts if x) or str(entity.get("subtitle") or "").strip()
                    dur_ms = int(entity.get("duration") or 0)
                    if t:
                        tracks.append({"title": t, "artist": a, "duration": dur_ms // 1000})
    except Exception:
        pass

    if not tracks and kind == "track":
        try:
            oe = requests.get("https://open.spotify.com/oembed", params={"url": url}, headers=headers, timeout=8)
            if oe.ok:
                t = str(oe.json().get("title") or "").strip()
                if t:
                    tracks.append({"title": t, "artist": "", "duration": 0})
        except Exception:
            pass
    return name, tracks


def build_existing_title_map(songs_meta: list[dict]) -> dict[str, set[str]]:
    """Tạo bảng tra nhanh {norm_title: set(norm_artist)} để lọc bài trùng ngay cả khi khác YouTube video_id."""
    tmap: dict[str, set[str]] = {}
    for s in songs_meta:
        nt = _norm_match(str(s.get("title") or ""))
        if not nt or len(nt) < 2:
            continue
        na = _norm_match(str(s.get("artist") or ""))
        tmap.setdefault(nt, set()).add(na)
    return tmap


def is_song_duplicate_in_index(
    vid: str,
    title: str,
    artist: str,
    existing_ids: set[str],
    existing_title_map: dict[str, set[str]],
) -> bool:
    """Kiểm tra trùng theo video_id HOẶC trùng (tên bài chuẩn hóa + ca sĩ) để không tách lặp bài khác ID."""
    if vid and vid in existing_ids:
        return True
    nt = _norm_match(title)
    if not nt or len(nt) < 2:
        return False
    artists_have = existing_title_map.get(nt)
    if not artists_have:
        return False
    na = _norm_match(artist)
    # Nếu truy vấn không chỉ rõ ca sĩ (hoặc bài đã có không rõ ca sĩ) -> coi là trùng
    if not na or "" in artists_have:
        return True
    a_toks = {tok for tok in na.split() if len(tok) >= 2}
    for ea in artists_have:
        if not ea:
            return True
        if na == ea or na in ea or ea in na:
            return True
        ea_toks = {tok for tok in ea.split() if len(tok) >= 2}
        if a_toks and ea_toks and (a_toks & ea_toks):
            return True
    return False


def resolve_batch_input_text(
    raw_text: str,
    prefer_audio_over_mv: bool = True,
    existing_ids: set[str] | None = None,
    existing_songs: list[dict] | None = None,
    max_items: int = 120,
) -> dict:
    """Phân giải nhiều dòng (Spotify playlist/album/track, YouTube playlist/link, hoặc tên bài hát) -> danh sách bài Official Audio."""
    existing = set(existing_ids or ())
    existing_tmap = build_existing_title_map(existing_songs or [])
    resolved: list[dict] = []
    seen: set[str] = set()
    seen_tmap: dict[str, set[str]] = {}
    skipped_existing = 0
    upgraded_mv = 0
    errors: list[str] = []

    def _is_dup(vid: str, title: str, artist: str) -> bool:
        return is_song_duplicate_in_index(vid, title, artist, existing, existing_tmap)

    def _is_seen_in_batch(vid: str, title: str, artist: str) -> bool:
        return is_song_duplicate_in_index(vid, title, artist, seen, seen_tmap)

    def _mark_seen(vid: str, title: str, artist: str) -> None:
        if vid:
            seen.add(vid)
        nt = _norm_match(title)
        if nt and len(nt) >= 2:
            seen_tmap.setdefault(nt, set()).add(_norm_match(artist))

    for raw_line in (raw_text or "").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        if len(resolved) >= max_items:
            break

        # 1) Spotify
        if "open.spotify.com/" in line or "spotify.link/" in line:
            sp_name, sp_tracks = resolve_spotify_url(line)
            if not sp_tracks:
                errors.append(f"Không đọc được Spotify (hãy kiểm tra link ở chế độ Public): {line}")
                continue
            for sp_t in sp_tracks:
                if len(resolved) >= max_items:
                    break
                # Lọc trùng tên+ca sĩ NGAY trước khi gọi YouTube Music API để nhanh gấp 10x!
                if _is_dup("", sp_t["title"], sp_t["artist"]):
                    skipped_existing += 1
                    continue
                hit = find_best_official_audio(sp_t["title"], sp_t["artist"], target_dur=sp_t.get("duration", 0), strict=False)
                if not hit:
                    errors.append(f"Không tìm thấy trên YT Music: {sp_t['title']} - {sp_t['artist']}")
                    continue
                vid = hit["video_id"]
                final_a = sp_t["artist"] or hit.get("artist") or ""
                if _is_dup(vid, sp_t["title"], final_a) or _is_dup(vid, hit.get("title", ""), final_a):
                    skipped_existing += 1
                    continue
                if not _is_seen_in_batch(vid, sp_t["title"], final_a):
                    _mark_seen(vid, sp_t["title"], final_a)
                    resolved.append({
                        "video_id": vid,
                        "url": f"https://www.youtube.com/watch?v={vid}",
                        "title": sp_t["title"],
                        "artist": final_a,
                        "source": f"Spotify ({sp_name})",
                        "prefer_custom_meta": True,
                    })
            continue

        # 2) YouTube Playlist
        if ("/playlist?" in line or ("list=" in line and "list=RD" not in line and "/watch?" not in line)) and ("youtube.com" in line or "youtu.be" in line):
            try:
                opts = {**YDL_BASE_OPTS, "extract_flat": True, "skip_download": True, "socket_timeout": 10}
                with yt_dlp.YoutubeDL(opts) as ydl:
                    pl = ydl.extract_info(line, download=False)
                    for e in (pl.get("entries") or []):
                        if len(resolved) >= max_items:
                            break
                        if not e:
                            continue
                        orig_vid = str(e.get("id") or "")
                        e_title = str(e.get("title") or "")
                        if len(orig_vid) != 11 or e_title in ("[Private video]", "[Deleted video]"):
                            continue
                        e_up = str(e.get("uploader") or e.get("channel") or "")
                        e_dur = int(e.get("duration") or 0)
                        parsed_t, parsed_a = clean_mv_title(e_title)
                        # Kiểm tra trùng NGAY cả orig_vid lẫn tên gốc trước khi đổi MV -> Audio
                        if _is_dup(orig_vid, parsed_t or e_title, parsed_a or e_up):
                            skipped_existing += 1
                            continue
                        vid, clean_t, clean_a, was_up = maybe_upgrade_mv_to_audio(
                            orig_vid, e_title, e_up, e_dur, prefer_audio=prefer_audio_over_mv
                        )
                        if was_up:
                            upgraded_mv += 1
                        final_t = clean_t or e_title
                        final_a = clean_a or e_up
                        if _is_dup(vid, final_t, final_a):
                            skipped_existing += 1
                            continue
                        if not _is_seen_in_batch(vid, final_t, final_a):
                            _mark_seen(vid, final_t, final_a)
                            resolved.append({
                                "video_id": vid,
                                "url": f"https://www.youtube.com/watch?v={vid}",
                                "title": final_t,
                                "artist": final_a,
                                "source": "YouTube Playlist",
                                "prefer_custom_meta": was_up,
                            })
            except Exception as pe:
                errors.append(f"Lỗi đọc Playlist YouTube: {pe}")
            continue

        # 3) Single YouTube URL
        if line.startswith("http"):
            orig_vid = extract_yt_video_id(line)
            if not orig_vid:
                errors.append(f"Link không hợp lệ: {line}")
                continue
            if orig_vid in existing:
                skipped_existing += 1
                continue
            vid, clean_t, clean_a, was_up = orig_vid, "", "", False
            try:
                oe = requests.get(
                    "https://www.youtube.com/oembed",
                    params={"url": f"https://www.youtube.com/watch?v={orig_vid}", "format": "json"},
                    timeout=5,
                )
                if oe.ok:
                    od = oe.json()
                    raw_t = str(od.get("title") or "")
                    raw_a = str(od.get("author_name") or "")
                    pt, pa = clean_mv_title(raw_t)
                    if _is_dup(orig_vid, pt or raw_t, pa or raw_a):
                        skipped_existing += 1
                        continue
                    vid, clean_t, clean_a, was_up = maybe_upgrade_mv_to_audio(
                        orig_vid, raw_t, raw_a, 0, prefer_audio=prefer_audio_over_mv
                    )
                    if was_up:
                        upgraded_mv += 1
            except Exception:
                pass
            final_t = clean_t or vid
            final_a = clean_a or "YouTube"
            if _is_dup(vid, final_t, final_a):
                skipped_existing += 1
                continue
            if not _is_seen_in_batch(vid, final_t, final_a):
                _mark_seen(vid, final_t, final_a)
                resolved.append({
                    "video_id": vid,
                    "url": f"https://www.youtube.com/watch?v={vid}",
                    "title": final_t,
                    "artist": final_a,
                    "source": "YouTube Link",
                    "prefer_custom_meta": was_up,
                })
            continue

        # 4) Plain song name
        if _is_dup("", line, ""):
            skipped_existing += 1
            continue
        hit = find_best_official_audio(line, "", target_dur=0, strict=False)
        if not hit:
            errors.append(f"Không tìm thấy bài: {line}")
            continue
        vid = hit["video_id"]
        final_t = hit["title"] or line
        final_a = hit["artist"] or ""
        if _is_dup(vid, final_t, final_a):
            skipped_existing += 1
            continue
        if not _is_seen_in_batch(vid, final_t, final_a):
            _mark_seen(vid, final_t, final_a)
            resolved.append({
                "video_id": vid,
                "url": f"https://www.youtube.com/watch?v={vid}",
                "title": final_t,
                "artist": final_a,
                "source": "Tìm kiếm tên bài",
                "prefer_custom_meta": hit["source"] == "ytmusic",
            })

    return {
        "items": resolved,
        "skipped_existing": skipped_existing,
        "upgraded_mv": upgraded_mv,
        "errors": errors[:15],
    }


def _load_local_batch() -> list[dict]:
    if _LOCAL_BATCH_FILE.exists():
        try:
            d = json.loads(_LOCAL_BATCH_FILE.read_text(encoding="utf-8"))
            if isinstance(d, list):
                return d
        except Exception:
            pass
    return []


def _save_local_batch(items: list[dict]) -> None:
    try:
        CACHE_DIR.mkdir(parents=True, exist_ok=True)
        tmp = _LOCAL_BATCH_FILE.with_suffix(".tmp")
        tmp.write_text(json.dumps(items, ensure_ascii=False, indent=2), encoding="utf-8")
        tmp.replace(_LOCAL_BATCH_FILE)
    except Exception:
        pass


def _pull_batch_queue(force: bool = False) -> list[dict]:
    global _last_batch_pull
    now = time.time()
    if not force and (now - _last_batch_pull) < 12.0:
        return _load_local_batch()
    if not is_cloud_sync_enabled():
        return _load_local_batch()
    raw = download_remote_bytes(_REMOTE_BATCH_PATH)
    _last_batch_pull = time.time()
    if not raw:
        return _load_local_batch()
    try:
        d = json.loads(raw.decode("utf-8"))
        if isinstance(d, list):
            _save_local_batch(d)
            return d
    except Exception:
        pass
    return _load_local_batch()


def _push_batch_queue(items: list[dict], reason: str = "update") -> bool:
    _save_local_batch(items)
    if not is_cloud_sync_enabled():
        return False
    payload = json.dumps(items, ensure_ascii=False, indent=2).encode("utf-8")
    return upload_remote_bytes(_REMOTE_BATCH_PATH, payload, f"Update Kaggle batch queue ({reason})")


def list_kaggle_batch_queue(force_refresh: bool = False) -> list[dict]:
    with _batch_lock:
        items = _pull_batch_queue(force=force_refresh)
    # Tự đánh dấu done nếu bài đã tồn tại trong songs_cache cục bộ
    out = []
    for it in items:
        vid = it.get("video_id") or ""
        status = it.get("status") or "pending"
        if status == "pending" and vid and (CACHE_DIR / vid / "meta.json").exists():
            status = "done"
        out.append({**it, "status": status})
    return out


def enqueue_kaggle_batch_items(new_items: list[dict]) -> dict:
    with _batch_lock:
        existing = _pull_batch_queue(force=True)
        by_id = {str(x.get("video_id")): x for x in existing if x.get("video_id")}
        added = 0
        now = round(time.time(), 3)
        for it in new_items:
            vid = str(it.get("video_id") or "").strip()
            if not vid:
                continue
            cur = by_id.get(vid)
            if cur and cur.get("status") == "pending":
                continue
            entry = {
                "video_id": vid,
                "url": it.get("url") or f"https://www.youtube.com/watch?v={vid}",
                "title": str(it.get("title") or vid),
                "artist": str(it.get("artist") or ""),
                "source": str(it.get("source") or ""),
                "prefer_custom_meta": bool(it.get("prefer_custom_meta")),
                "status": "pending",
                "added_at": now,
            }
            existing = [x for x in existing if x.get("video_id") != vid]
            existing.insert(0, entry)
            by_id[vid] = entry
            added += 1
        existing = existing[:400]
        synced = _push_batch_queue(existing, f"add {added} songs")
    pending_total = sum(1 for x in existing if x.get("status") == "pending")
    return {"added": added, "pending_total": pending_total, "synced_hf": synced}


def remove_kaggle_batch_item(video_id: str) -> bool:
    with _batch_lock:
        items = _pull_batch_queue(force=True)
        if video_id == "__clear_pending__":
            new_items = [x for x in items if x.get("status") != "pending"]
        elif video_id == "__clear_done__":
            new_items = [x for x in items if x.get("status") == "pending"]
        else:
            new_items = [x for x in items if x.get("video_id") != video_id]
        if len(new_items) == len(items):
            return False
        _push_batch_queue(new_items, f"remove {video_id}")
        return True
