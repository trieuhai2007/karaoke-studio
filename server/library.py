from __future__ import annotations

import logging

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

from server.aligner import align_song_lyrics_sync, is_aligner_ready
from server.cloud_sync import upload_song_async, upload_song_sync
from server.config import AUDIO_EXTS, CACHE_DIR, THUMBS_DIR, JobCancelledError, cancelled_jobs, check_cancelled, jobs_status
from server.lyrics import clean_song_title, fetch_lyrics_with_meta, is_ttml_content
from server.separator import run_separation

logger = logging.getLogger(__name__)

def _read_image_size_fast(path: Path) -> tuple[int, int] | None:
    """Đọc nhanh (width, height) từ header JPEG/PNG/WEBP mà không giải mã toàn bộ ảnh."""
    try:
        with path.open("rb") as f:
            data = f.read(65536)
    except OSError:
        return None
    n = len(data)
    if n < 24:
        return None

    # PNG: signature + IHDR width/height
    if data[:8] == b"\x89PNG\r\n\x1a\n" and data[12:16] == b"IHDR":
        w = int.from_bytes(data[16:20], "big")
        h = int.from_bytes(data[20:24], "big")
        return (w, h) if w > 0 and h > 0 else None

    # GIF
    if data[:6] in (b"GIF87a", b"GIF89a"):
        w = int.from_bytes(data[6:8], "little")
        h = int.from_bytes(data[8:10], "little")
        return (w, h) if w > 0 and h > 0 else None

    # WEBP (RIFF....WEBP)
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP" and n >= 30:
        chunk = data[12:16]
        if chunk == b"VP8X":
            w = 1 + int.from_bytes(data[24:27], "little")
            h = 1 + int.from_bytes(data[27:30], "little")
            return (w, h) if w > 0 and h > 0 else None
        if chunk == b"VP8L" and n >= 25:
            bits = int.from_bytes(data[21:25], "little")
            w = (bits & 0x3FFF) + 1
            h = ((bits >> 14) & 0x3FFF) + 1
            return (w, h) if w > 0 and h > 0 else None
        if chunk == b"VP8 " and n >= 30 and data[23:26] == b"\x9d\x01\x2a":
            w = int.from_bytes(data[26:28], "little") & 0x3FFF
            h = int.from_bytes(data[28:30], "little") & 0x3FFF
            return (w, h) if w > 0 and h > 0 else None

    # JPEG: walk markers until SOFn
    if data[:2] == b"\xff\xd8":
        i = 2
        while i + 9 < n:
            if data[i] != 0xFF:
                i += 1
                continue
            while i < n and data[i] == 0xFF:
                i += 1
            if i >= n:
                break
            marker = data[i]
            i += 1
            if marker in (0xD8, 0xD9, 0x01) or (0xD0 <= marker <= 0xD7):
                continue
            if marker in (0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7, 0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF):
                if i + 7 <= n:
                    h = int.from_bytes(data[i + 3:i + 5], "big")
                    w = int.from_bytes(data[i + 5:i + 7], "big")
                    return (w, h) if w > 0 and h > 0 else None
                return None
            if i + 2 > n:
                break
            seg_len = int.from_bytes(data[i:i + 2], "big")
            if seg_len < 2:
                break
            i += seg_len
        return None

    # Fallback Pillow if available
    try:
        from PIL import Image
        with Image.open(path) as im:
            return im.size
    except Exception:
        return None


def inspect_song_artwork(song_dir: Path) -> dict:
    """Kiểm tra nhanh tình trạng ảnh bìa thumb.jpg: ok (vuông >= 300px), wide (không vuông), low_res, missing."""
    thumb = song_dir / "thumb.jpg"
    if not thumb.exists():
        return {"status": "missing", "width": 0, "height": 0, "size_bytes": 0}
    try:
        sz = thumb.stat().st_size
    except OSError:
        return {"status": "missing", "width": 0, "height": 0, "size_bytes": 0}
    if sz < 1000:
        return {"status": "missing", "width": 0, "height": 0, "size_bytes": sz}

    dims = _read_image_size_fast(thumb)
    if not dims:
        return {"status": "missing", "width": 0, "height": 0, "size_bytes": sz}
    w, h = dims
    ratio = (w / h) if h > 0 else 0.0
    if 0.90 <= ratio <= 1.12:
        status = "ok" if min(w, h) >= 300 else "low_res"
    else:
        status = "wide"
    return {"status": status, "width": w, "height": h, "size_bytes": sz}


def save_artwork_bytes(song_dir: Path, raw_bytes: bytes, square_size: int = 600) -> dict | None:
    """Chuyển mọi định dạng ảnh (JPG/PNG/WEBP/GIF) sang JPEG vuông 1:1 sạch, ghi nguyên tử vào thumb.jpg."""
    if not song_dir.exists() or not raw_bytes or len(raw_bytes) < 1000:
        return None
    head = raw_bytes[:64].lstrip().lower()
    if head.startswith((b"<!doctype", b"<html", b"{", b"[", b"<?xml")):
        return None

    dst = song_dir / "thumb.jpg"
    tmp_out = song_dir / f".thumb_{uuid.uuid4().hex[:8]}.jpg.tmp"
    cropped = False
    target = max(128, min(int(square_size or 600), 1200))

    # 1) Ưu tiên Pillow nếu có (nhanh, sắc nét, xử lý EXIF rotate)
    try:
        import io
        from PIL import Image, ImageOps

        with Image.open(io.BytesIO(raw_bytes)) as im:
            im = ImageOps.exif_transpose(im)
            if im.mode in ("RGBA", "LA", "P"):
                bg = Image.new("RGB", im.size, (18, 18, 24))
                rgba = im.convert("RGBA")
                bg.paste(rgba, mask=rgba.split()[-1])
                im = bg
            elif im.mode != "RGB":
                im = im.convert("RGB")
            w, h = im.size
            if w < 100 or h < 100:
                return None
            ratio = w / h if h else 1.0
            if ratio < 0.92 or ratio > 1.08:
                side = min(w, h)
                left = (w - side) // 2
                top = (h - side) // 2
                im = im.crop((left, top, left + side, top + side))
                cropped = True
            side_now = min(im.size)
            if side_now > target or im.size[0] != im.size[1]:
                out_dim = min(side_now, target)
                im = im.resize((out_dim, out_dim), Image.Resampling.LANCZOS)
            im.save(tmp_out, format="JPEG", quality=88, optimize=True)
        if tmp_out.exists() and tmp_out.stat().st_size > 1000:
            tmp_out.replace(dst)
            dims = _read_image_size_fast(dst) or (target, target)
            return {"width": dims[0], "height": dims[1], "bytes": dst.stat().st_size, "cropped": cropped}
    except ImportError:
        pass
    except Exception as exc:
        logger.debug("Pillow artwork conversion failed for %s: %s", song_dir.name, exc)
    finally:
        if tmp_out.exists() and tmp_out != dst:
            tmp_out.unlink(missing_ok=True)

    # 2) Fallback ffmpeg (luôn có sẵn trên Render Cloud / macOS không cài Pillow)
    tmp_in = song_dir / f".thumb_in_{uuid.uuid4().hex[:8]}"
    try:
        tmp_in.write_bytes(raw_bytes)
        vf = (
            f"crop='min(iw,ih)':'min(iw,ih)':'(iw-min(iw,ih))/2':'(ih-min(iw,ih))/2',"
            f"scale='min({target},iw)':'min({target},ih)'"
        )
        res = subprocess.run(
            ["ffmpeg", "-y", "-i", str(tmp_in), "-frames:v", "1", "-vf", vf, "-q:v", "3", str(tmp_out)],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=15,
        )
        if res.returncode == 0 and tmp_out.exists() and tmp_out.stat().st_size > 1000:
            tmp_out.replace(dst)
            dims = _read_image_size_fast(dst) or (0, 0)
            return {"width": dims[0], "height": dims[1], "bytes": dst.stat().st_size, "cropped": True}
    except Exception as exc:
        logger.debug("ffmpeg artwork conversion failed for %s: %s", song_dir.name, exc)
    finally:
        tmp_in.unlink(missing_ok=True)
        tmp_out.unlink(missing_ok=True)
    return None


def save_artwork_from_url(
    song_dir: Path,
    url: str,
    square_size: int = 600,
    timeout: float = 8.0,
) -> dict | None:
    """Tải ảnh bìa từ URL (Spotify / iTunes / Deezer / YT) và lưu thành JPEG vuông 1:1."""
    clean_url = (url or "").strip()
    if not clean_url.startswith(("http://", "https://")):
        return None
    try:
        r = requests.get(
            clean_url,
            timeout=timeout,
            headers={"User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36"},
        )
        if r.status_code != 200:
            return None
        ctype = (r.headers.get("content-type") or "").lower()
        if ctype and not (ctype.startswith("image/") or "octet-stream" in ctype):
            return None
        if len(r.content) < 1000 or len(r.content) > 12 * 1024 * 1024:
            return None
        return save_artwork_bytes(song_dir, r.content, square_size=square_size)
    except Exception as exc:
        logger.debug("download artwork failed %s: %s", clean_url, exc)
        return None


def ensure_song_thumbnail(
    video_id: str,
    song_dir: Path,
    thumb_url: str = "",
    force: bool = False,
) -> Path | None:
    """Đảm bảo ảnh bìa thumb.jpg vuông 1:1 sạch nằm ngay trong thư mục bài hát."""
    if not song_dir.exists():
        return None
    song_thumb = song_dir / "thumb.jpg"
    shared_thumb = THUMBS_DIR / f"{video_id}.jpg"

    if not force and song_thumb.exists() and song_thumb.stat().st_size > 1000:
        # Dọn bản trùng ở _thumbs nếu đã nằm gọn trong thư mục bài hát
        if shared_thumb.exists():
            try:
                shared_thumb.unlink()
            except OSError:
                pass
        return song_thumb

    if not force and shared_thumb.exists() and shared_thumb.stat().st_size > 1000:
        try:
            raw = shared_thumb.read_bytes()
            if save_artwork_bytes(song_dir, raw):
                shared_thumb.unlink(missing_ok=True)
                return song_thumb
            shutil.move(str(shared_thumb), str(song_thumb))
            return song_thumb
        except Exception:
            try:
                shutil.copy2(shared_thumb, song_thumb)
                return song_thumb
            except Exception:
                pass

    candidates: list[str] = []
    if thumb_url and thumb_url.startswith(("http://", "https://")):
        candidates.append(thumb_url)
    candidates.extend([
        f"https://i.ytimg.com/vi/{video_id}/maxresdefault.jpg",
        f"https://i.ytimg.com/vi/{video_id}/hqdefault.jpg",
    ])
    for url in candidates:
        if save_artwork_from_url(song_dir, url, square_size=600, timeout=6.0):
            return song_thumb
    return song_thumb if (song_thumb.exists() and song_thumb.stat().st_size > 1000) else None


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
    return re.sub(r"[^a-z0-9\u3040-\u30ff\u4e00-\u9fff\uac00-\ud7a3]+", " ", s).strip()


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
            from server.audio_utils import encode_audio_to_mp3, find_downloaded_raw_audio, normalize_audio_loudness

            jobs_status[video_id] = {
                "status": "downloading",
                "message": "Đang tải lại bản gốc YouTube để tách beat lại...",
            }
            for stale_orig in song_dir.glob("original.*"):
                if stale_orig.suffix.lower() not in (".json", ".jpg", ".png", ".webp"):
                    stale_orig.unlink(missing_ok=True)
            ydl_opts = {
                **YDL_BASE_OPTS,
                "format": "bestaudio*/best",
                "outtmpl": str(song_dir / "original.%(ext)s"),
                "noplaylist": True,
                "postprocessors": [],
            }
            with yt_dlp.YoutubeDL(ydl_opts) as ydl:
                ydl.extract_info(f"https://www.youtube.com/watch?v={video_id}", download=True)
            orig_mp3 = song_dir / "original.mp3"
            raw_orig = find_downloaded_raw_audio(song_dir, "original")
            if raw_orig and raw_orig != orig_mp3:
                encode_audio_to_mp3(raw_orig, orig_mp3, bitrate_kbps=256)
                raw_orig.unlink(missing_ok=True)
            if orig_mp3.exists():
                normalize_audio_loudness(orig_mp3)
                return
        except Exception as exc:
            logger.info(f"[Reseparate Redownload Fallback] {video_id}: {exc}")

    # 2. Fallback: ghép tạm instrumental.mp3 + vocals.mp3 bằng ffmpeg để làm nguồn tách lại
    inst = song_dir / "instrumental.mp3"
    voc = song_dir / "vocals.mp3"
    if inst.exists() and voc.exists():
        from server.audio_utils import find_ffmpeg, resolve_target_bitrate_kbps
        ffmpeg = find_ffmpeg() or "ffmpeg"
        mix_bitrate = f"{resolve_target_bitrate_kbps(inst, cap_kbps=256)}k"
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
                "-c:a", "libmp3lame", "-b:a", mix_bitrate,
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

    data["thumbnail"] = f"/api/thumb/{vid}{qs}"
    return data


def _is_unseparated_copy(song_dir: Path) -> bool:
    """Phát hiện bài có instrumental.mp3 thực chất chỉ là bản copy nguyên từ original.mp3 (chưa tách giọng)."""
    orig = song_dir / "original.mp3"
    inst = song_dir / "instrumental.mp3"
    voc = song_dir / "vocals.mp3"
    if voc.exists() or not orig.exists() or not inst.exists():
        return False
    try:
        if orig.stat().st_size != inst.stat().st_size:
            return False
        h1 = hashlib.md5(orig.read_bytes()).hexdigest()
        h2 = hashlib.md5(inst.read_bytes()).hexdigest()
        return h1 == h2
    except OSError:
        return False


def _fetch_youtube_oembed_info(video_id: str) -> tuple[str, str]:
    """Lấy nhanh tên bài & tên kênh YouTube bằng oEmbed (0.2s, không bị YouTube chặn)."""
    if not video_id or len(video_id) != 11:
        return "", ""
    try:
        r = requests.get(
            "https://www.youtube.com/oembed",
            params={"url": f"https://www.youtube.com/watch?v={video_id}", "format": "json"},
            timeout=6,
        )
        if r.ok:
            data = r.json()
            raw_title = str(data.get("title") or "").strip()
            author = str(data.get("author_name") or "").strip()
            author = re.sub(r"\s*-\s*Topic$", "", author, flags=re.IGNORECASE).strip()
            if raw_title:
                parsed_t, parsed_a = clean_song_title(raw_title)
                return parsed_t or raw_title, parsed_a or author
    except Exception:
        pass
    return "", ""


def _resolve_missing_song_info(song_dir: Path, meta: dict) -> tuple[str, str, int]:
    """Khôi phục tên bài, ca sĩ, thời lượng thật từ .prefetch.json hoặc YouTube oEmbed nếu bị thiếu/trùng video_id."""
    vid = song_dir.name
    placeholder_artists = {"", "imported / local", "unknown", "youtube"}

    title = str(meta.get("title") or "").strip()
    artist = str(meta.get("artist") or "").strip()
    duration = int(meta.get("duration") or 0)

    needs_title = (not title) or (title == vid)
    needs_artist = artist.lower() in placeholder_artists

    # 1) Ưu tiên đọc .prefetch.json có sẵn trên đĩa (không tốn mạng)
    prefetch_file = song_dir / ".prefetch.json"
    if (needs_title or needs_artist or duration <= 0) and prefetch_file.exists():
        try:
            pf = json.loads(prefetch_file.read_text(encoding="utf-8"))
            if isinstance(pf, dict):
                pf_t = str(pf.get("title") or "").strip()
                pf_a = str(pf.get("artist") or "").strip()
                pf_d = int(pf.get("duration") or 0)
                if needs_title and pf_t and pf_t != vid:
                    title = pf_t
                    needs_title = False
                if needs_artist and pf_a and pf_a.lower() not in placeholder_artists:
                    artist = pf_a
                    needs_artist = False
                if duration <= 0 and pf_d > 0:
                    duration = pf_d
        except Exception:
            pass

    # 2) Nếu vẫn thiếu và vid là YouTube ID 11 ký tự -> tra YouTube oEmbed
    if needs_title or needs_artist:
        oe_t, oe_a = _fetch_youtube_oembed_info(vid)
        if needs_title and oe_t:
            title = oe_t
        if needs_artist and oe_a:
            artist = oe_a

    # Dọn số thứ tự đầu tên bài (vd: "04 Chiec Khan Gio Am" -> "Chiec Khan Gio Am")
    if title:
        cleaned_num = re.sub(r"^\d{1,2}\s*[-._]?\s+(?=[A-Za-zÀ-ỹ])", "", title).strip()
        if cleaned_num:
            title = cleaned_num

    if duration <= 0:
        orig_mp3 = song_dir / "original.mp3"
        inst_mp3 = song_dir / "instrumental.mp3"
        probe_src = orig_mp3 if orig_mp3.exists() else inst_mp3
        if probe_src.exists():
            duration = probe_audio_duration(probe_src)

    return title or vid, artist or "Imported / Local", duration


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
    unseparated = _is_unseparated_copy(song_dir)

    missing = []
    if not meta_ok:
        missing.append("meta.json")
    if not (has_source or has_orig) and not (has_inst and has_vocals):
        missing.append("original.mp3")
    if not has_inst:
        missing.append("instrumental.mp3")
    elif unseparated and meta.get("karaoke_mode") != "official_inst":
        missing.append("chưa tách beat")
    if (meta.get("title") or vid) == vid:
        missing.append("tên bài")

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
        "unseparated_copy": unseparated,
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

    for tmp_f in song_dir.glob("*.tmp"):
        try:
            tmp_f.unlink()
        except Exception:
            pass

    ensure_song_thumbnail(vid, song_dir)
    title, artist, duration = _resolve_missing_song_info(song_dir, meta)
    cleanup_redundant_original(song_dir)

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
        **({"original_lrc": meta["original_lrc"]} if meta.get("original_lrc") else {}),
        **({"original_ttml": meta["original_ttml"]} if meta.get("original_ttml") else {}),
        "offset_ms": int(meta.get("offset_ms") or 0),
        "pitch": int(meta.get("pitch") or 0),
        "favorite": bool(meta.get("favorite", False)),
        **({"karaoke_mode": meta["karaoke_mode"]} if meta.get("karaoke_mode") else {}),
        "updated_at": round(time.time(), 3),
    }
    meta_file.write_text(json.dumps(normalized_meta, ensure_ascii=False, indent=2), encoding="utf-8")
    return inspect_song_dir(song_dir)


def recover_single_song_dir(song_dir: Path, prefer_engine: str = "", sync_cloud: bool = True) -> dict:
    """Khôi phục trọn vẹn 1 bài thiếu thông tin / chưa tách beat: lấy tên thật + tách AI + tìm/căn lời + nén + đồng bộ Cloud."""
    vid = song_dir.name
    meta_file = song_dir / "meta.json"
    meta: dict = {}
    if meta_file.exists():
        try:
            loaded = json.loads(meta_file.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                meta = loaded
        except Exception:
            meta = {}

    title, artist, duration = _resolve_missing_song_info(song_dir, meta)
    ensure_song_thumbnail(vid, song_dir)

    inst_mp3 = song_dir / "instrumental.mp3"
    orig_mp3 = song_dir / "original.mp3"
    need_sep = (not inst_mp3.exists()) or _is_unseparated_copy(song_dir)

    sep_info: dict = {}
    if need_sep:
        if not orig_mp3.exists():
            _ensure_reseparate_source(song_dir, vid)
        if inst_mp3.exists() and _is_unseparated_copy(song_dir):
            inst_mp3.unlink(missing_ok=True)
        jobs_status[vid] = {"status": "separating", "message": f"🔧 Đang tách beat khôi phục cho '{title}'..."}
        sep_info = run_separation(song_dir, vid, prefer_engine=prefer_engine) or {}

    lrc_content = str(meta.get("lrc") or "").strip()
    ttml_content = str(meta.get("ttml") or "").strip()
    is_word_lrc = False
    if not lrc_content and not ttml_content:
        jobs_status[vid] = {"status": "fetching_lyrics", "message": f"🔍 Đang tìm lời cho '{title}'..."}
        lrc_content, _, is_word_lrc = fetch_lyrics_with_meta(title, artist, duration)

    aligned_now = False
    if (
        lrc_content
        and not ttml_content
        and not is_word_lrc
        and not is_ttml_content(lrc_content)
        and is_aligner_ready()
    ):
        try:
            jobs_status[vid] = {"status": "separating", "message": f"✨ Đang căn lời từng chữ AI cho '{title}'..."}
            ttml_content = align_song_lyrics_sync(song_dir, vid, lrc_content)
            aligned_now = True
        except Exception as align_err:
            logger.warning(f"[Recover AutoAlign Warning] {vid}: {align_err}")
    if aligned_now and lrc_content and not meta.get("original_lrc") and not meta.get("original_ttml"):
        meta["original_lrc"] = lrc_content

    from server.audio_utils import compress_song_dir_audio

    cleanup_redundant_original(song_dir)
    compress_song_dir_audio(song_dir)

    final_meta = {
        "video_id": vid,
        "title": title,
        "artist": artist,
        "duration": duration,
        "instrumental_url": f"/cache/{vid}/instrumental.mp3",
        "vocals_url": f"/cache/{vid}/vocals.mp3" if (song_dir / "vocals.mp3").exists() else "",
        "original_url": f"/cache/{vid}/original.mp3" if orig_mp3.exists() else "",
        "lrc": lrc_content,
        **({"ttml": ttml_content} if ttml_content else {}),
        **({"original_lrc": meta["original_lrc"]} if meta.get("original_lrc") else {}),
        **({"original_ttml": meta["original_ttml"]} if meta.get("original_ttml") else {}),
        "offset_ms": int(meta.get("offset_ms") or 0),
        "pitch": int(meta.get("pitch") or 0),
        "favorite": bool(meta.get("favorite", False)),
        "karaoke_mode": sep_info.get("karaoke_mode") or meta.get("karaoke_mode") or "backing",
        "updated_at": round(time.time(), 3),
    }
    meta_file.write_text(json.dumps(final_meta, ensure_ascii=False, indent=2), encoding="utf-8")
    (song_dir / ".prefetch.json").unlink(missing_ok=True)
    if sync_cloud:
        upload_song_sync(vid, "recover")
    jobs_status[vid] = {"status": "done", "message": "Khôi phục hoàn tất!", "data": final_meta}
    return final_meta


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
        logger.info(f"[Reseparate Cancelled] {video_id}")
        jobs_status[video_id] = {"status": "cancelled", "message": "Đã hủy tác vụ tách beat."}
    except Exception as e:
        logger.warning(f"[Reseparate Error] {video_id}: {e}")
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
