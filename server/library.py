from __future__ import annotations

import hashlib
import json
import re
import shutil
import subprocess
import time
import unicodedata
import uuid
from pathlib import Path

from mutagen import File as MutagenFile
import requests

from server.cloud_sync import upload_song_async
from server.config import AUDIO_EXTS, CACHE_DIR, THUMBS_DIR, JobCancelledError, cancelled_jobs, check_cancelled, jobs_status
from server.lyrics import clean_song_title, fetch_lyrics_with_meta
from server.separator import run_separation


def ensure_song_thumbnail(video_id: str, song_dir: Path, thumb_url: str = "") -> Path | None:
    """Đảm bảo ảnh bìa thumb.jpg nằm ngay trong thư mục bài hát (ưu tiên chuyển từ _thumbs nếu có)."""
    if not song_dir.exists():
        return None
    song_thumb = song_dir / "thumb.jpg"
    shared_thumb = THUMBS_DIR / f"{video_id}.jpg"

    if song_thumb.exists() and song_thumb.stat().st_size > 1000:
        # Dọn bản trùng ở _thumbs nếu đã nằm gọn trong thư mục bài hát
        if shared_thumb.exists():
            try:
                shared_thumb.unlink()
            except OSError:
                pass
        return song_thumb

    if shared_thumb.exists() and shared_thumb.stat().st_size > 1000:
        try:
            shutil.move(str(shared_thumb), str(song_thumb))
            return song_thumb
        except Exception:
            try:
                shutil.copy2(shared_thumb, song_thumb)
                return song_thumb
            except Exception:
                pass

    candidates: list[str] = []
    if thumb_url and thumb_url.startswith("http") and ".webp" not in thumb_url.lower():
        candidates.append(thumb_url)
    candidates.extend([
        f"https://i.ytimg.com/vi/{video_id}/maxresdefault.jpg",
        f"https://i.ytimg.com/vi/{video_id}/hqdefault.jpg",
    ])
    for url in candidates:
        try:
            r = requests.get(url, timeout=5)
            ctype = (r.headers.get("content-type") or "").lower()
            if r.status_code == 200 and len(r.content) > 1000 and "webp" not in ctype:
                song_thumb.write_bytes(r.content)
                return song_thumb
        except Exception:
            continue
    return None


def get_cache_size_bytes() -> int:
    total = 0
    if CACHE_DIR.exists():
        for p in CACHE_DIR.rglob("*"):
            if p.is_file():
                try:
                    total += p.stat().st_size
                except OSError:
                    pass
    return total


def iter_song_dirs() -> list[Path]:
    """Liệt kê các thư mục bài hát hợp lệ, bỏ qua _thumbs và thư mục ẩn."""
    if not CACHE_DIR.exists():
        return []
    return [
        d for d in sorted(CACHE_DIR.iterdir())
        if d.is_dir() and not d.name.startswith("_") and not d.name.startswith(".")
    ]


def _normalize_search_text(text: str) -> str:
    s = (text or "").lower().replace("đ", "d")
    s = unicodedata.normalize("NFD", s)
    s = "".join(ch for ch in s if unicodedata.category(ch) != "Mn")
    return re.sub(r"[^a-z0-9]+", " ", s).strip()


def search_local_library(query: str, limit: int = 5) -> list[dict]:
    """Tìm nhanh bài hát đã lưu trong thư viện local (hỗ trợ không dấu tiếng Việt)."""
    norm_q = _normalize_search_text(query)
    if not norm_q:
        return []
    tokens = norm_q.split()
    scored: list[tuple[int, dict]] = []

    for song_dir in iter_song_dirs():
        meta_file = song_dir / "meta.json"
        if not meta_file.exists():
            continue
        try:
            data = json.loads(meta_file.read_text(encoding="utf-8"))
        except Exception:
            continue

        vid = data.get("video_id") or song_dir.name
        title = data.get("title") or vid
        artist = data.get("artist") or "Thư viện"
        norm_title = _normalize_search_text(title)
        norm_artist = _normalize_search_text(artist)
        haystack = f"{norm_title} {norm_artist}".strip()

        if not all(tok in haystack for tok in tokens):
            continue

        score = 50
        if norm_q == norm_title:
            score += 100
        elif norm_q in norm_title:
            score += 60
        elif norm_q in haystack:
            score += 30
        if (song_dir / "vocals.mp3").exists():
            score += 10

        dur_sec = int(data.get("duration") or 0)
        dur_str = ""
        if dur_sec > 0:
            m, s = divmod(dur_sec, 60)
            dur_str = f"{m}:{s:02d}"

        scored.append((
            score,
            {
                "video_id": vid,
                "title": title,
                "channel": artist,
                "artist": artist,
                "duration": dur_str,
                "duration_sec": dur_sec,
                "thumbnail": f"/api/thumb/{vid}",
                "url": f"https://www.youtube.com/watch?v={vid}",
                "is_cached": True,
                "source": "library",
                "badge": "Có sẵn",
            },
        ))

    scored.sort(key=lambda pair: pair[0], reverse=True)
    return [item for _, item in scored[:limit]]


def slug_id(raw: str) -> str:
    cleaned = re.sub(r"[^A-Za-z0-9_-]+", "_", (raw or "").strip()).strip("_-")
    if len(cleaned) >= 3 and not cleaned.startswith("_"):
        return cleaned[:32]
    h = hashlib.md5((raw or str(time.time())).encode("utf-8")).hexdigest()[:11]
    return f"imp_{h}"


def probe_audio_duration(audio_path: Path) -> int:
    try:
        m = MutagenFile(str(audio_path))
        if m and m.info and getattr(m.info, "length", None):
            return int(round(m.info.length))
    except Exception:
        pass
    return 0


def cleanup_redundant_original(song_dir: Path) -> int:
    """Xóa original.mp3 / source.mp3 nếu bài đã có đủ cả instrumental.mp3 và vocals.mp3 (>10KB) để tiết kiệm ổ cứng."""
    inst = song_dir / "instrumental.mp3"
    voc = song_dir / "vocals.mp3"
    if not (inst.exists() and inst.stat().st_size > 10_000 and voc.exists() and voc.stat().st_size > 10_000):
        return 0
    freed = 0
    for name in ("original.mp3", "source.mp3"):
        p = song_dir / name
        if p.exists():
            try:
                sz = p.stat().st_size
                p.unlink()
                freed += sz
            except OSError:
                pass
    meta_file = song_dir / "meta.json"
    if freed > 0 and meta_file.exists():
        try:
            meta = json.loads(meta_file.read_text(encoding="utf-8"))
            if isinstance(meta, dict) and meta.get("original_url"):
                meta["original_url"] = ""
                meta_file.write_text(json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8")
        except Exception:
            pass
    return freed


def _ensure_reseparate_source(song_dir: Path, video_id: str) -> None:
    """Đảm bảo có file original.mp3 để tách lại beat ngay cả khi original.mp3 trước đó đã được dọn gọn."""
    if (song_dir / "original.mp3").exists() or (song_dir / "source.mp3").exists():
        return

    # 1. Nếu là video_id YouTube chuẩn (11 ký tự) -> tải lại bản gốc từ YouTube
    if re.fullmatch(r"[A-Za-z0-9_-]{11}", video_id) and not video_id.startswith("imp_"):
        try:
            import yt_dlp
            from server.config import YDL_BASE_OPTS
            from server.audio_utils import normalize_audio_loudness

            jobs_status[video_id] = {
                "status": "downloading",
                "message": "Đang tải lại bản gốc YouTube để tách beat lại...",
            }
            ydl_opts = {
                **YDL_BASE_OPTS,
                "format": "bestaudio*/best",
                "outtmpl": str(song_dir / "original.%(ext)s"),
                "noplaylist": True,
                "postprocessors": [{
                    "key": "FFmpegExtractAudio",
                    "preferredcodec": "mp3",
                    "preferredquality": "192",
                }],
            }
            with yt_dlp.YoutubeDL(ydl_opts) as ydl:
                ydl.extract_info(f"https://www.youtube.com/watch?v={video_id}", download=True)
            if (song_dir / "original.mp3").exists():
                normalize_audio_loudness(song_dir / "original.mp3")
                return
        except Exception as exc:
            print(f"[Reseparate Redownload Fallback] {video_id}: {exc}", flush=True)

    # 2. Fallback: ghép tạm instrumental.mp3 + vocals.mp3 bằng ffmpeg để làm nguồn tách lại
    inst = song_dir / "instrumental.mp3"
    voc = song_dir / "vocals.mp3"
    if inst.exists() and voc.exists():
        from server.audio_utils import find_ffmpeg
        ffmpeg = find_ffmpeg() or "ffmpeg"
        jobs_status[video_id] = {
            "status": "separating",
            "message": "Đang ghép lại bản gốc từ stems để tách beat lại...",
        }
        subprocess.run(
            [
                ffmpeg, "-y",
                "-i", str(inst),
                "-i", str(voc),
                "-filter_complex", "amix=inputs=2:duration=longest:dropout_transition=0:normalize=0",
                "-c:a", "libmp3lame", "-b:a", "192k",
                str(song_dir / "original.mp3"),
            ],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            check=True,
            timeout=90,
        )


def enrich_meta_urls(song_dir: Path, data: dict) -> dict:
    """Đảm bảo các URL âm thanh khớp với file thực tế trên đĩa (kèm ?v= chống cache cũ khi tách lại)."""
    vid = song_dir.name
    ver = int(float(data.get("updated_at") or 0))
    qs = f"?v={ver}" if ver > 0 else ""

    def _with_ver(url: str) -> str:
        if not url:
            return ""
        base = url.split("?", 1)[0]
        return f"{base}{qs}"

    if (song_dir / "instrumental.mp3").exists():
        data["instrumental_url"] = f"/cache/{vid}/instrumental.mp3{qs}"
    elif data.get("instrumental_url"):
        data["instrumental_url"] = _with_ver(str(data["instrumental_url"]))

    if (song_dir / "vocals.mp3").exists():
        data["vocals_url"] = f"/cache/{vid}/vocals.mp3{qs}"
    else:
        data["vocals_url"] = _with_ver(str(data.get("vocals_url") or ""))

    if (song_dir / "original.mp3").exists():
        data["original_url"] = f"/cache/{vid}/original.mp3{qs}"
    elif (song_dir / "source.mp3").exists():
        data["original_url"] = f"/cache/{vid}/source.mp3{qs}"
    elif data.get("original_url"):
        data["original_url"] = _with_ver(str(data["original_url"]))
    else:
        data["original_url"] = ""
    return data


def inspect_song_dir(song_dir: Path) -> dict:
    vid = song_dir.name
    meta_file = song_dir / "meta.json"
    meta = {}
    meta_ok = False
    if meta_file.exists():
        try:
            loaded = json.loads(meta_file.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                meta = loaded
                meta_ok = True
        except Exception:
            meta_ok = False

    has_source = (song_dir / "source.mp3").exists()
    has_orig = (song_dir / "original.mp3").exists()
    has_inst = (song_dir / "instrumental.mp3").exists()
    has_vocals = (song_dir / "vocals.mp3").exists()

    missing = []
    if not meta_ok:
        missing.append("meta.json")
    if not (has_source or has_orig) and not (has_inst and has_vocals):
        missing.append("original.mp3")
    if not has_inst:
        missing.append("instrumental.mp3")

    return {
        "video_id": vid,
        "title": meta.get("title") or vid,
        "artist": meta.get("artist") or "Unknown",
        "duration": int(meta.get("duration") or 0),
        "has_lyrics": bool(meta.get("lrc") or meta.get("ttml")),
        "has_source": has_source,
        "has_original": has_orig,
        "has_instrumental": has_inst,
        "has_vocals": has_vocals,
        "favorite": bool(meta.get("favorite", False)),
        "pitch": int(meta.get("pitch") or 0),
        "karaoke_mode": meta.get("karaoke_mode") or "",
        "missing": missing,
        "is_incomplete": len(missing) > 0,
    }


def normalize_single_dir(song_dir: Path) -> dict:
    vid = song_dir.name
    meta_file = song_dir / "meta.json"
    meta = {}
    if meta_file.exists():
        try:
            loaded = json.loads(meta_file.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                meta = loaded
        except Exception:
            meta = {}

    source_mp3 = song_dir / "source.mp3"
    orig_mp3 = song_dir / "original.mp3"
    inst_mp3 = song_dir / "instrumental.mp3"

    audio_candidates = [
        p for p in song_dir.iterdir()
        if p.is_file() and p.suffix.lower() in AUDIO_EXTS and p.name not in ("instrumental.mp3", "vocals.mp3")
    ]

    # Chuẩn hóa về 1 file gốc duy nhất: original.mp3
    if not orig_mp3.exists():
        if source_mp3.exists():
            shutil.move(str(source_mp3), str(orig_mp3))
        elif audio_candidates:
            pick = audio_candidates[0]
            if pick.suffix.lower() == ".mp3":
                shutil.copy2(pick, orig_mp3)
            else:
                try:
                    subprocess.run(
                        ["ffmpeg", "-y", "-i", str(pick), "-b:a", "192k", str(orig_mp3)],
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                        check=True,
                    )
                except Exception:
                    shutil.copy2(pick, orig_mp3)

    # Nếu có cả original.mp3 và source.mp3 trùng nhau -> xóa source.mp3 để tiết kiệm ổ cứng
    if orig_mp3.exists() and source_mp3.exists():
        try:
            source_mp3.unlink()
        except Exception:
            pass

    if not inst_mp3.exists() and orig_mp3.exists():
        shutil.copy2(orig_mp3, inst_mp3)

    for tmp_f in song_dir.glob("*.tmp"):
        try:
            tmp_f.unlink()
        except Exception:
            pass

    ensure_song_thumbnail(vid, song_dir)

    duration = int(meta.get("duration") or 0)
    if duration <= 0:
        probe_src = orig_mp3 if orig_mp3.exists() else inst_mp3
        if probe_src.exists():
            duration = probe_audio_duration(probe_src)

    cleanup_redundant_original(song_dir)

    title = (meta.get("title") or vid).strip()
    artist = (meta.get("artist") or "Imported / Local").strip()
    normalized_meta = {
        "video_id": vid,
        "title": title,
        "artist": artist,
        "duration": duration,
        "instrumental_url": f"/cache/{vid}/instrumental.mp3" if inst_mp3.exists() else "",
        "vocals_url": f"/cache/{vid}/vocals.mp3" if (song_dir / "vocals.mp3").exists() else "",
        "original_url": f"/cache/{vid}/original.mp3" if orig_mp3.exists() else "",
        "lrc": meta.get("lrc") or "",
        **({"ttml": meta["ttml"]} if meta.get("ttml") else {}),
        "offset_ms": int(meta.get("offset_ms") or 0),
        "pitch": int(meta.get("pitch") or 0),
        "favorite": bool(meta.get("favorite", False)),
        **({"karaoke_mode": meta["karaoke_mode"]} if meta.get("karaoke_mode") else {}),
    }
    meta_file.write_text(json.dumps(normalized_meta, ensure_ascii=False, indent=2), encoding="utf-8")
    return inspect_song_dir(song_dir)


def reseparate_song_pipeline(video_id: str) -> None:
    """Tách beat lại (hoặc tách lần đầu cho bài import) cho một bài đã có trong thư viện."""
    song_dir = CACHE_DIR / video_id
    meta_file = song_dir / "meta.json"
    try:
        check_cancelled(video_id)
        if not song_dir.exists() or not meta_file.exists():
            raise Exception("Không tìm thấy thư mục bài hát để tách lại.")

        meta_data = json.loads(meta_file.read_text(encoding="utf-8"))
        jobs_status[video_id] = {"status": "separating", "message": "Đang chuẩn bị tách beat cho bài hát..."}

        _ensure_reseparate_source(song_dir, video_id)
        check_cancelled(video_id)

        sep_info = run_separation(song_dir, video_id) or {}
        check_cancelled(video_id)
        if sep_info.get("karaoke_mode"):
            meta_data["karaoke_mode"] = sep_info["karaoke_mode"]

        # Tự tìm lời nếu bài chưa có lời
        if not meta_data.get("lrc") and not meta_data.get("ttml"):
            jobs_status[video_id] = {"status": "fetching_lyrics", "message": "Đang tìm lời bài hát..."}
            lrc, _, _ = fetch_lyrics_with_meta(
                meta_data.get("title", ""),
                meta_data.get("artist", ""),
                int(meta_data.get("duration") or 0),
            )
            if lrc:
                meta_data["lrc"] = lrc

        check_cancelled(video_id)
        cleanup_redundant_original(song_dir)
        enrich_meta_urls(song_dir, meta_data)
        meta_data["updated_at"] = round(time.time(), 3)
        meta_file.write_text(json.dumps(meta_data, ensure_ascii=False, indent=2), encoding="utf-8")
        upload_song_async(video_id, "reseparate")
        jobs_status[video_id] = {"status": "done", "message": "Tách beat hoàn tất!", "data": meta_data}
    except JobCancelledError:
        print(f"[Reseparate Cancelled] {video_id}")
        jobs_status[video_id] = {"status": "cancelled", "message": "Đã hủy tác vụ tách beat."}
    except Exception as e:
        print(f"[Reseparate Error] {video_id}: {e}")
        jobs_status[video_id] = {"status": "error", "message": str(e)}
    finally:
        cancelled_jobs.discard(video_id)


def save_imported_audio(
    orig_name: str,
    raw_bytes: bytes,
    title: str,
    artist: str,
    use_as_instrumental: bool,
    separate_now: bool,
) -> tuple[str, dict]:
    ext = Path(orig_name).suffix.lower() or ".mp3"
    stem = Path(orig_name).stem
    clean_title, clean_artist = clean_song_title(stem)
    final_title = (title or "").strip() or clean_title or stem
    final_artist = (artist or "").strip() or clean_artist or "Imported"

    vid = slug_id(f"{final_title}_{final_artist}")
    song_dir = CACHE_DIR / vid
    if (song_dir / "meta.json").exists():
        vid = f"{vid[:20]}_{uuid.uuid4().hex[:6]}"
        song_dir = CACHE_DIR / vid
    song_dir.mkdir(parents=True, exist_ok=True)

    orig_mp3 = song_dir / "original.mp3"
    if ext == ".mp3":
        orig_mp3.write_bytes(raw_bytes)
    else:
        tmp_upload = song_dir / f"upload{ext}"
        tmp_upload.write_bytes(raw_bytes)
        try:
            subprocess.run(
                ["ffmpeg", "-y", "-i", str(tmp_upload), "-b:a", "192k", str(orig_mp3)],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                check=True,
            )
            tmp_upload.unlink(missing_ok=True)
        except Exception:
            shutil.move(str(tmp_upload), str(orig_mp3))

    try:
        from server.audio_utils import normalize_audio_loudness
        normalize_audio_loudness(orig_mp3)
    except Exception:
        pass

    duration = probe_audio_duration(orig_mp3)

    if use_as_instrumental or not separate_now:
        shutil.copy2(orig_mp3, song_dir / "instrumental.mp3")

    lrc_content = ""
    if not separate_now:
        lrc_content, _, _ = fetch_lyrics_with_meta(final_title, final_artist, duration)

    meta_data = {
        "video_id": vid,
        "title": final_title,
        "artist": final_artist,
        "duration": duration,
        "instrumental_url": f"/cache/{vid}/instrumental.mp3" if (song_dir / "instrumental.mp3").exists() else "",
        "vocals_url": "",
        "original_url": f"/cache/{vid}/original.mp3",
        "lrc": lrc_content,
        "offset_ms": 0,
        "pitch": 0,
        "favorite": False,
    }
    (song_dir / "meta.json").write_text(json.dumps(meta_data, ensure_ascii=False, indent=2), encoding="utf-8")
    return vid, meta_data
