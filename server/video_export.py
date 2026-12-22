from __future__ import annotations

import logging
import math
import re
import subprocess
import sys
import xml.etree.ElementTree as ET
from dataclasses import dataclass, field
from pathlib import Path

from server.audio_utils import find_ffmpeg, find_ffprobe

logger = logging.getLogger(__name__)

VIDEO_WIDTH = 1280
VIDEO_HEIGHT = 720
VIDEO_FPS = 20
MAX_DURATION_SEC = 1200.0  # 20 phút

_CJK_RE = re.compile(r"[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]")


@dataclass
class LyricWord:
    text: str
    start_ms: int
    end_ms: int
    space_after: bool = True


@dataclass
class LyricLine:
    start_ms: int
    end_ms: int
    text: str
    words: list[LyricWord] = field(default_factory=list)
    is_bg: bool = False


def _parse_ttml_time_ms(ts: str | None) -> int | None:
    if not ts:
        return None
    s = ts.strip()
    if not s:
        return None
    try:
        if s.endswith("ms"):
            return int(round(float(s[:-2])))
        if s.endswith("s"):
            return int(round(float(s[:-1]) * 1000.0))
        if s.endswith("m"):
            return int(round(float(s[:-1]) * 60_000.0))
        parts = s.split(":")
        if len(parts) == 3:
            return int(round((int(parts[0]) * 3600 + int(parts[1]) * 60 + float(parts[2])) * 1000.0))
        if len(parts) == 2:
            return int(round((int(parts[0]) * 60 + float(parts[1])) * 1000.0))
        return int(round(float(s) * 1000.0))
    except (ValueError, TypeError):
        return None


def _local_tag(tag: str) -> str:
    return tag.rsplit("}", 1)[-1].lower() if tag else ""


def _attr_role(elem: ET.Element) -> str:
    for k, v in elem.attrib.items():
        if _local_tag(k) == "role":
            return str(v or "").strip().lower()
    return ""


def parse_lyrics_to_lines(text: str, offset_ms: int = 0) -> list[LyricLine]:
    """Chuyển TTML (ưu tiên word-by-word) hoặc LRC sang danh sách dòng có mốc thời gian chuẩn."""
    if not text:
        return []
    raw = text.lstrip("\ufeff").strip()
    if not raw:
        return []

    lines: list[LyricLine] = []

    if raw.startswith("<?xml") or "<tt" in raw.lower() or "<p " in raw.lower():
        try:
            root = ET.fromstring(raw)
            for elem in root.iter():
                if _local_tag(elem.tag) != "p":
                    continue
                role = _attr_role(elem)
                if role in ("x-translation", "x-roman"):
                    continue
                p_start = _parse_ttml_time_ms(elem.get("begin"))
                p_end = _parse_ttml_time_ms(elem.get("end"))

                words: list[LyricWord] = []
                # Duyệt các thẻ span con trực tiếp hoặc lồng (bỏ qua translation/roman)
                for child in elem:
                    if _local_tag(child.tag) != "span":
                        continue
                    c_role = _attr_role(child)
                    if c_role in ("x-translation", "x-roman"):
                        continue
                    if c_role == "x-bg":
                        # Bỏ qua bè nền trong bản xuất video cơ bản để dòng chữ gọn rõ
                        continue
                    w_text = "".join(child.itertext()).strip()
                    if not w_text:
                        continue
                    w_start = _parse_ttml_time_ms(child.get("begin"))
                    w_end = _parse_ttml_time_ms(child.get("end"))
                    tail_has_space = bool(child.tail and any(ch.isspace() for ch in child.tail))
                    # Nếu TTML không ghi tail nhưng không phải CJK, tự thêm khoảng trắng nhẹ giữa từ
                    if w_start is not None:
                        ws = max(0, w_start + offset_ms)
                        we = max(ws + 40, (w_end + offset_ms) if w_end is not None else ws + 250)
                        words.append(LyricWord(text=w_text, start_ms=ws, end_ms=we, space_after=tail_has_space))

                if words:
                    # Nếu không có khoảng trắng tail nào và toàn bộ là Latin/Việt -> chèn space
                    has_cjk = bool(_CJK_RE.search("".join(w.text for w in words)))
                    if not has_cjk and not any(w.space_after for w in words[:-1]):
                        for w in words[:-1]:
                            w.space_after = True
                    line_text = "".join(
                        w.text + (" " if (w.space_after and i < len(words) - 1) else "")
                        for i, w in enumerate(words)
                    ).strip()
                    ls = words[0].start_ms if p_start is None else max(0, p_start + offset_ms)
                    le = words[-1].end_ms if p_end is None else max(ls + 120, p_end + offset_ms)
                    if line_text:
                        lines.append(LyricLine(start_ms=ls, end_ms=le, text=line_text, words=words))
                else:
                    # Fallback text thuần trong <p>
                    parts: list[str] = []
                    if elem.text and elem.text.strip():
                        parts.append(elem.text.strip())
                    for child in elem:
                        if _local_tag(child.tag) == "span" and _attr_role(child) in ("x-translation", "x-roman", "x-bg"):
                            continue
                        t = "".join(child.itertext()).strip()
                        if t:
                            parts.append(t)
                        if child.tail and child.tail.strip():
                            parts.append(child.tail.strip())
                    line_text = " ".join(parts).strip()
                    if line_text and p_start is not None:
                        ls = max(0, p_start + offset_ms)
                        le = max(ls + 200, (p_end + offset_ms) if p_end is not None else ls + 3000)
                        lines.append(LyricLine(start_ms=ls, end_ms=le, text=line_text))
        except Exception as exc:
            logger.warning(f"[Video Export] TTML parse error, fallback LRC: {exc}")
            lines = []

    if not lines:
        ts_re = re.compile(r"\[(\d+):(\d+(?:\.\d+)?)\]")
        parsed: list[tuple[int, str]] = []
        for raw_line in raw.splitlines():
            s = raw_line.strip()
            if not s:
                continue
            matches = list(ts_re.finditer(s))
            if not matches:
                continue
            lyric_text = s[matches[-1].end():].strip()
            if not lyric_text:
                continue
            for m in matches:
                mins = int(m.group(1))
                secs = float(m.group(2))
                ms = int(round((mins * 60 + secs) * 1000.0)) + offset_ms
                if ms >= 0:
                    parsed.append((ms, lyric_text))
        parsed.sort(key=lambda x: x[0])
        for i, (ms, txt) in enumerate(parsed):
            if i + 1 < len(parsed):
                next_ms = parsed[i + 1][0]
                end_ms = min(max(ms + 400, next_ms), ms + 8000)
            else:
                end_ms = ms + 4500
            lines.append(LyricLine(start_ms=ms, end_ms=end_ms, text=txt))

    lines.sort(key=lambda ln: ln.start_ms)
    # Đảm bảo end_ms hợp lý cho câu chưa có end hoặc chồng quá mức
    for i, ln in enumerate(lines):
        if i + 1 < len(lines) and ln.end_ms > lines[i + 1].start_ms + 80:
            ln.end_ms = max(ln.start_ms + 250, lines[i + 1].start_ms)
        if ln.end_ms <= ln.start_ms:
            ln.end_ms = ln.start_ms + 3000
    return lines


def _probe_audio_duration_sec(audio_path: Path) -> float:
    ffprobe = find_ffprobe()
    if ffprobe:
        try:
            out = subprocess.check_output(
                [
                    ffprobe, "-v", "error",
                    "-show_entries", "format=duration",
                    "-of", "default=noprint_wrappers=1:nokey=1",
                    str(audio_path),
                ],
                stderr=subprocess.DEVNULL,
                timeout=10,
            ).decode("utf-8", errors="ignore").strip()
            val = float(out)
            if math.isfinite(val) and val > 0:
                return val
        except Exception:
            pass
    try:
        from mutagen import File as MutagenFile
        m = MutagenFile(str(audio_path))
        if m and m.info and getattr(m.info, "length", None):
            return float(m.info.length)
    except Exception:
        pass
    return 0.0


def _pick_font_path(has_cjk: bool, bold: bool = True) -> str | None:
    if has_cjk:
        cjk_candidates = (
            "/Library/Fonts/Arial Unicode.ttf",
            "/System/Library/Fonts/Hiragino Sans GB.ttc",
            "/System/Library/Fonts/STHeiti Medium.ttc",
            "/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc",
            "/usr/share/fonts/truetype/noto/NotoSansCJK-Bold.ttc",
            r"C:\Windows\Fonts\msyhbd.ttc",
            r"C:\Windows\Fonts\YuGothB.ttc",
        )
        for p in cjk_candidates:
            if Path(p).is_file():
                return p

    if bold:
        bold_candidates = (
            "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
            "/System/Library/Fonts/SFNS.ttf",
            "/System/Library/Fonts/HelveticaNeue.ttc",
            "/Library/Fonts/Arial Unicode.ttf",
            "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
            "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
            r"C:\Windows\Fonts\arialbd.ttf",
        )
        for p in bold_candidates:
            if Path(p).is_file():
                return p

    regular_candidates = (
        "/System/Library/Fonts/Supplemental/Arial.ttf",
        "/System/Library/Fonts/SFNS.ttf",
        "/Library/Fonts/Arial Unicode.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
        r"C:\Windows\Fonts\arial.ttf",
    )
    for p in regular_candidates:
        if Path(p).is_file():
            return p
    return None


def _load_font(ImageFont, path: str | None, size: int):
    if path:
        try:
            return ImageFont.truetype(path, size)
        except Exception:
            pass
    return ImageFont.load_default()


def _build_background(
    Image,
    ImageDraw,
    ImageEnhance,
    ImageFilter,
    bg_path: Path | None,
    title: str,
    artist: str,
    font_title,
    font_artist,
):
    w, h = VIDEO_WIDTH, VIDEO_HEIGHT
    base = None
    cover_thumb = None

    if bg_path and bg_path.exists() and bg_path.stat().st_size > 500:
        try:
            src = Image.open(bg_path).convert("RGB")
            sw, sh = src.size
            if sw > 0 and sh > 0:
                # Center-crop fill 1280x720
                scale = max(w / sw, h / sh)
                nw, nh = int(round(sw * scale)), int(round(sh * scale))
                resized = src.resize((nw, nh), Image.Resampling.LANCZOS)
                left = (nw - w) // 2
                top = (nh - h) // 2
                cropped = resized.crop((left, top, left + w, top + h))
                blurred = cropped.filter(ImageFilter.GaussianBlur(radius=30))
                dark = ImageEnhance.Brightness(blurred).enhance(0.32)
                base = ImageEnhance.Color(dark).enhance(1.15).convert("RGBA")

                # Square cover thumbnail (1:1)
                side = min(sw, sh)
                cl = (sw - side) // 2
                ct = (sh - side) // 2
                sq = src.crop((cl, ct, cl + side, ct + side)).resize((84, 84), Image.Resampling.LANCZOS)
                cover_thumb = sq.convert("RGBA")
        except Exception as exc:
            logger.warning(f"[Video Export] Background image load warning: {exc}")

    if base is None:
        base = Image.new("RGBA", (w, h), (13, 14, 28, 255))
        grad = ImageDraw.Draw(base)
        for y in range(h):
            t = y / max(1, h - 1)
            r = int(13 + 22 * t)
            g = int(14 + 6 * t)
            b = int(30 + 28 * t)
            grad.line([(0, y), (w, y)], fill=(r, g, b, 255))

    # Overlay vignette tối nhẹ để chữ karaoke luôn nổi bật
    overlay = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    od = ImageDraw.Draw(overlay)
    for y in range(h):
        t = y / max(1, h - 1)
        alpha = int(110 - 35 * math.sin(math.pi * t) + 60 * max(0.0, t - 0.65) / 0.35)
        od.line([(0, y), (w, y)], fill=(8, 8, 16, max(0, min(200, alpha))))
    base = Image.alpha_composite(base, overlay)

    # Header card: ảnh bìa vuông nhỏ + tên bài hát + nghệ sĩ
    pad_x, pad_y = 48, 38
    text_x = pad_x
    if cover_thumb is not None:
        mask = Image.new("L", (84, 84), 0)
        ImageDraw.Draw(mask).rounded_rectangle((0, 0, 84, 84), radius=14, fill=255)
        base.paste(cover_thumb, (pad_x, pad_y), mask)
        text_x = pad_x + 84 + 20

    td_layer = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    td = ImageDraw.Draw(td_layer)
    max_title_w = w - text_x - 210
    disp_title = title.strip() or "Karaoke"
    while len(disp_title) > 4 and font_title.getlength(disp_title) > max_title_w:
        disp_title = disp_title[:-2].rstrip() + "…"
    disp_artist = artist.strip()
    while len(disp_artist) > 4 and font_artist.getlength(disp_artist) > max_title_w:
        disp_artist = disp_artist[:-2].rstrip() + "…"

    td.text((text_x, pad_y + 10), disp_title, font=font_title, fill=(255, 255, 255, 240))
    if disp_artist:
        td.text((text_x, pad_y + 50), disp_artist, font=font_artist, fill=(255, 255, 255, 165))
    base = Image.alpha_composite(base, td_layer)

    # Nhãn nhỏ góc phải
    badge_txt = "KARAOKE STUDIO"
    bw = font_artist.getlength(badge_txt)
    bx0 = w - 48 - bw - 28
    by0 = pad_y + 22
    bd = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    bdd = ImageDraw.Draw(bd)
    bdd.rounded_rectangle((bx0, by0, w - 48, by0 + 38), radius=19, fill=(255, 77, 141, 45), outline=(255, 130, 180, 120), width=1)
    bdd.text((bx0 + 14, by0 + 8), badge_txt, font=font_artist, fill=(255, 210, 228, 220))
    base = Image.alpha_composite(base, bd)

    # Track nền cho progress bar ở đáy
    bar_margin = 56
    bar_y = h - 42
    bar_layer = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    ImageDraw.Draw(bar_layer).rounded_rectangle(
        (bar_margin, bar_y, w - bar_margin, bar_y + 6),
        radius=3,
        fill=(255, 255, 255, 48),
    )
    base = Image.alpha_composite(base, bar_layer)

    return base


def _wrap_text(font, text: str, max_width: int) -> list[str]:
    if not text:
        return []
    if font.getlength(text) <= max_width:
        return [text]
    if " " not in text:
        # CJK không khoảng trắng: bẻ theo ký tự
        rows: list[str] = []
        cur = ""
        for ch in text:
            if cur and font.getlength(cur + ch) > max_width:
                rows.append(cur)
                cur = ch
            else:
                cur += ch
        if cur:
            rows.append(cur)
        return rows

    words = text.split(" ")
    rows = []
    cur = ""
    for w in words:
        cand = w if not cur else f"{cur} {w}"
        if cur and font.getlength(cand) > max_width:
            rows.append(cur)
            cur = w
        else:
            cur = cand
    if cur:
        rows.append(cur)
    return rows


def _layout_active_words(font, line: LyricLine, max_width: int, center_y: int, line_height: int) -> list[list[dict]]:
    """Tính tọa độ x/y từng từ cho dòng active (hỗ trợ cả TTML có word timings và wrap nhiều dòng)."""
    rows: list[list[dict]] = []
    cur_row: list[LyricWord] = []
    cur_str = ""

    def _piece(w: LyricWord, is_last: bool) -> str:
        return w.text + (" " if (w.space_after and not is_last) else "")

    for idx, word in enumerate(line.words):
        cand_piece = word.text + (" " if (word.space_after and idx < len(line.words) - 1) else "")
        cand = cur_str + cand_piece
        if cur_row and font.getlength(cand.rstrip()) > max_width:
            rows.append([{"word": rw, "is_last": (i == len(cur_row) - 1)} for i, rw in enumerate(cur_row)])
            cur_row = [word]
            cur_str = cand_piece
        else:
            cur_row.append(word)
            cur_str = cand
    if cur_row:
        rows.append([{"word": rw, "is_last": (i == len(cur_row) - 1)} for i, rw in enumerate(cur_row)])

    total_h = len(rows) * line_height
    start_y = int(round(center_y - total_h / 2))

    laid_out: list[list[dict]] = []
    for r_idx, row in enumerate(rows):
        full_text = "".join(_piece(it["word"], it["is_last"]) for it in row)
        row_w = font.getlength(full_text)
        x0 = (VIDEO_WIDTH - row_w) / 2.0
        y = start_y + r_idx * line_height
        prefix = ""
        row_items: list[dict] = []
        for it in row:
            w = it["word"]
            px_start = x0 + font.getlength(prefix)
            px_end = x0 + font.getlength(prefix + w.text)
            row_items.append({
                "word": w,
                "x_start": px_start,
                "x_end": px_end,
                "y": y,
            })
            prefix += _piece(w, it["is_last"])
        laid_out.append([{
            "text": full_text,
            "x": x0,
            "y": y,
            "words": row_items,
            "row_w": row_w,
        }])
    return laid_out


def _render_active_line_layers(Image, ImageDraw, text: str, font_active, max_width: int, line_height: int, rows_data):
    """Pre-render 2 layer cho dòng active: dim (chưa hát) và lit (đang/đã hát)."""
    band_h = 300
    dim_img = Image.new("RGBA", (VIDEO_WIDTH, band_h), (0, 0, 0, 0))
    lit_img = Image.new("RGBA", (VIDEO_WIDTH, band_h), (0, 0, 0, 0))
    dd = ImageDraw.Draw(dim_img)
    ld = ImageDraw.Draw(lit_img)

    # Dịch y vào bên trong band_h (center ở band_h // 2)
    band_offset_y = (VIDEO_HEIGHT // 2) - (band_h // 2)

    for row_wrap in rows_data:
        row = row_wrap[0]
        rx = row["x"]
        ry = row["y"] - band_offset_y
        rtxt = row["text"]
        # Shadow tối sắc nét để dễ đọc trên mọi nền
        dd.text((rx + 2, ry + 3), rtxt, font=font_active, fill=(0, 0, 0, 150))
        dd.text((rx, ry), rtxt, font=font_active, fill=(255, 255, 255, 118))

        # Lit layer: glow hồng nhẹ + chữ trắng rực rỡ + viền tối mảnh
        ld.text((rx, ry), rtxt, font=font_active, fill=(255, 77, 141, 140), stroke_width=4, stroke_fill=(255, 77, 141, 95))
        ld.text((rx + 1, ry + 2), rtxt, font=font_active, fill=(0, 0, 0, 140))
        ld.text((rx, ry), rtxt, font=font_active, fill=(255, 245, 248, 255), stroke_width=1, stroke_fill=(255, 210, 228, 200))

    return dim_img, lit_img, band_offset_y


def render_karaoke_video(
    song_dir: Path,
    meta: dict,
    output_path: Path,
    include_vocals: bool = False,
    include_guide_vocal: bool = False,
    background_path: Path | None = None,
    fps: int = VIDEO_FPS,
) -> Path:
    """Xuất video karaoke MP4 bằng Pillow + ffmpeg rawvideo pipe (không cần libass/libfreetype)."""
    try:
        from PIL import Image, ImageDraw, ImageEnhance, ImageFilter, ImageFont
    except ImportError as exc:
        raise RuntimeError("Thiếu thư viện Pillow để vẽ chữ karaoke. Chạy: pip install pillow") from exc

    ffmpeg = find_ffmpeg()
    if not ffmpeg:
        raise RuntimeError("Không tìm thấy ffmpeg trên máy.")

    inst_path = song_dir / "instrumental.mp3"
    voc_path = song_dir / "vocals.mp3"
    if not inst_path.exists():
        raise FileNotFoundError("Không tìm thấy file nhạc nền (instrumental.mp3).")

    lyrics_raw = str(meta.get("ttml") or meta.get("lrc") or "").strip()
    if not lyrics_raw:
        raise ValueError("Bài hát chưa có lời để xuất video.")

    offset_ms = int(meta.get("offset_ms") or 0)
    lines = parse_lyrics_to_lines(lyrics_raw, offset_ms=offset_ms)
    if not lines:
        raise ValueError("Không thể phân tích mốc thời gian của lời bài hát.")

    duration_sec = _probe_audio_duration_sec(inst_path)
    if duration_sec <= 0:
        duration_sec = max(10.0, (lines[-1].end_ms + 3000) / 1000.0)
    duration_sec = min(duration_sec, MAX_DURATION_SEC)
    total_frames = max(1, int(round(duration_sec * fps)))

    has_cjk = bool(_CJK_RE.search(" ".join(ln.text for ln in lines) + " " + str(meta.get("title") or "")))
    font_bold_path = _pick_font_path(has_cjk=has_cjk, bold=True)
    font_reg_path = _pick_font_path(has_cjk=has_cjk, bold=False)

    font_title = _load_font(ImageFont, font_bold_path, 30)
    font_artist = _load_font(ImageFont, font_reg_path, 20)
    font_active_lg = _load_font(ImageFont, font_bold_path, 52)
    font_active_md = _load_font(ImageFont, font_bold_path, 42)
    font_active_sm = _load_font(ImageFont, font_bold_path, 34)
    font_sub = _load_font(ImageFont, font_bold_path, 30)
    font_prev = _load_font(ImageFont, font_reg_path, 26)

    bg_file = background_path if (background_path and background_path.exists()) else (song_dir / "thumb.jpg")
    if not bg_file.exists():
        legacy = song_dir / "thumbnail.jpg"
        bg_file = legacy if legacy.exists() else None

    base_bg = _build_background(
        Image, ImageDraw, ImageEnhance, ImageFilter,
        bg_file,
        str(meta.get("title") or song_dir.name),
        str(meta.get("artist") or ""),
        font_title,
        font_artist,
    )

    # Xây lệnh ffmpeg nhận rawvideo rgb24 từ stdin
    cmd = [
        ffmpeg, "-y",
        "-f", "rawvideo",
        "-vcodec", "rawvideo",
        "-pix_fmt", "rgb24",
        "-s", f"{VIDEO_WIDTH}x{VIDEO_HEIGHT}",
        "-r", str(fps),
        "-i", "pipe:0",
        "-i", str(inst_path),
    ]

    use_voc = (include_vocals or include_guide_vocal) and voc_path.exists()
    if use_voc:
        cmd.extend(["-i", str(voc_path)])
        voc_gain = "1.0" if include_vocals else "0.35"
        cmd.extend([
            "-filter_complex",
            f"[1:a]volume=1.0[inst];[2:a]volume={voc_gain}[voc];[inst][voc]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[aout]",
            "-map", "0:v",
            "-map", "[aout]",
        ])
    else:
        cmd.extend(["-map", "0:v", "-map", "1:a"])

    cmd.extend([
        "-c:v", "libx264",
        "-preset", "veryfast",
        "-crf", "22",
        "-pix_fmt", "yuv420p",
        "-movflags", "+faststart",
        "-c:a", "aac",
        "-b:a", "192k",
        "-shortest",
        str(output_path),
    ])

    max_text_w = VIDEO_WIDTH - 140
    center_y = VIDEO_HEIGHT // 2 - 4
    bar_margin = 56
    bar_y = VIDEO_HEIGHT - 42
    bar_w = VIDEO_WIDTH - bar_margin * 2

    # Cache tĩnh theo active_idx
    cached_scene_idx: int | None = None
    scene_frame = None
    active_dim_img = None
    active_lit_img = None
    active_band_y = 0
    active_lh = 68
    active_rows_data: list[list[dict]] = []
    active_has_words = False
    cached_frame_key = None
    cached_rgb_bytes = b""

    def _choose_active_font(ln: LyricLine):
        if len(_wrap_text(font_active_lg, ln.text, max_text_w)) <= 2:
            return font_active_lg, 68
        if len(_wrap_text(font_active_md, ln.text, max_text_w)) <= 2:
            return font_active_md, 56
        return font_active_sm, 46

    def _build_scene(idx: int):
        """Pre-render nền + câu trước + câu sau (+ layer dim/lit nếu idx >= 0)."""
        nonlocal cached_scene_idx, scene_frame, active_dim_img, active_lit_img, active_band_y, active_lh, active_rows_data, active_has_words
        frame = base_bg.copy()
        text_layer = Image.new("RGBA", (VIDEO_WIDTH, VIDEO_HEIGHT), (0, 0, 0, 0))
        draw = ImageDraw.Draw(text_layer)

        prev_idx = idx - 1 if idx > 0 else -1
        next_idx = idx + 1 if (idx >= 0 and idx + 1 < len(lines)) else (-1)

        if 0 <= prev_idx < len(lines):
            prev_rows = _wrap_text(font_prev, lines[prev_idx].text, max_text_w)[:1]
            if prev_rows:
                pw = font_prev.getlength(prev_rows[0])
                draw.text(((VIDEO_WIDTH - pw) / 2, 190), prev_rows[0], font=font_prev, fill=(255, 255, 255, 80))

        if 0 <= next_idx < len(lines):
            next_rows = _wrap_text(font_sub, lines[next_idx].text, max_text_w)[:2]
            ny = 492
            for row in next_rows:
                nw = font_sub.getlength(row)
                draw.text(((VIDEO_WIDTH - nw) / 2 + 1, ny + 2), row, font=font_sub, fill=(0, 0, 0, 120))
                draw.text(((VIDEO_WIDTH - nw) / 2, ny), row, font=font_sub, fill=(255, 255, 255, 128))
                ny += 42
        frame = Image.alpha_composite(frame, text_layer)

        active_dim_img = None
        active_lit_img = None
        active_rows_data = []
        active_has_words = False

        if 0 <= idx < len(lines):
            ln = lines[idx]
            f_act, lh = _choose_active_font(ln)
            active_lh = lh
            if ln.words:
                active_has_words = True
                active_rows_data = _layout_active_words(f_act, ln, max_text_w, center_y, lh)
            else:
                wrapped = _wrap_text(f_act, ln.text, max_text_w)[:3]
                start_y = int(round(center_y - (len(wrapped) * lh) / 2))
                for r_i, r_txt in enumerate(wrapped):
                    rw = f_act.getlength(r_txt)
                    active_rows_data.append([{
                        "text": r_txt,
                        "x": (VIDEO_WIDTH - rw) / 2.0,
                        "y": start_y + r_i * lh,
                        "words": [],
                        "row_w": rw,
                    }])
            active_dim_img, active_lit_img, active_band_y = _render_active_line_layers(
                Image, ImageDraw, ln.text, f_act, max_text_w, lh, active_rows_data
            )
            if not active_has_words:
                # LRC: hiển thị sáng luôn toàn dòng active
                frame.alpha_composite(active_lit_img, (0, active_band_y))
        scene_frame = frame
        cached_scene_idx = idx

    def _find_line_state(t_ms: int) -> tuple[int, int, int]:
        """Trả về (active_idx, upcoming_idx, dots_lit_0_to_3)."""
        while cursor[0] + 1 < len(lines) and t_ms >= lines[cursor[0] + 1].start_ms:
            cursor[0] += 1
        cur = cursor[0]
        if 0 <= cur < len(lines) and lines[cur].start_ms <= t_ms <= lines[cur].end_ms + 220:
            return cur, cur + 1 if cur + 1 < len(lines) else -1, 0

        up = cur + 1 if (cur >= 0) else 0
        if 0 <= up < len(lines):
            delta = lines[up].start_ms - t_ms
            if 0 < delta <= 3800:
                dots = 3 if delta <= 1050 else (2 if delta <= 2100 else 1)
                return -1, up, dots
            return -1, up, 0
        return -1, -1, 0

    proc = subprocess.Popen(
        cmd,
        stdin=subprocess.PIPE,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
    )

    cursor = [-1]
    stderr_out = b""
    try:
        assert proc.stdin is not None
        for f_idx in range(total_frames):
            t_ms = int(round((f_idx / fps) * 1000.0))
            active_idx, upcoming_idx, dots = _find_line_state(t_ms)
            prog_px = int(round(bar_w * min(1.0, max(0.0, t_ms / max(1.0, duration_sec * 1000.0)))))

            # Dùng key để tái sử dụng raw bytes cho khung không đổi (tăng tốc cực mạnh với LRC & đoạn nghỉ)
            if active_idx >= 0 and active_has_words:
                frame_key = ("w", active_idx, f_idx)
            else:
                frame_key = ("s", active_idx, upcoming_idx, dots, prog_px)

            if frame_key != cached_frame_key:
                scene_id = active_idx if active_idx >= 0 else (-1000 - upcoming_idx)
                if scene_id != cached_scene_idx:
                    _build_scene(active_idx)
                    cached_scene_idx = scene_id

                comp = scene_frame.copy()
                overlay_dyn = None

                if active_idx >= 0 and active_has_words and active_dim_img is not None and active_lit_img is not None:
                    comp.alpha_composite(active_dim_img, (0, active_band_y))
                    # Vẽ từng dòng sweep theo word timing
                    for row_wrap in active_rows_data:
                        row = row_wrap[0]
                        words = row["words"]
                        if not words:
                            continue
                        ry0 = max(0, int(row["y"] - active_band_y - 6))
                        ry1 = min(active_lit_img.height, int(row["y"] - active_band_y + active_lh - 6))
                        clip_x = 0.0
                        for w_info in words:
                            w = w_info["word"]
                            if t_ms >= w.end_ms:
                                clip_x = max(clip_x, w_info["x_end"] + 4.0)
                            elif t_ms > w.start_ms:
                                frac = (t_ms - w.start_ms) / max(1.0, float(w.end_ms - w.start_ms))
                                cur_x = w_info["x_start"] + (w_info["x_end"] - w_info["x_start"]) * frac
                                clip_x = max(clip_x, cur_x)
                                break
                            else:
                                break
                        cx = int(round(min(VIDEO_WIDTH, clip_x)))
                        if cx > 0 and ry1 > ry0:
                            strip = active_lit_img.crop((0, ry0, cx, ry1))
                            comp.alpha_composite(strip, (0, active_band_y + ry0))
                elif active_idx < 0 and 0 <= upcoming_idx < len(lines):
                    # Intro / interlude: 3 chấm đếm nhịp + câu sắp vào
                    overlay_dyn = Image.new("RGBA", (VIDEO_WIDTH, VIDEO_HEIGHT), (0, 0, 0, 0))
                    cdraw = ImageDraw.Draw(overlay_dyn)
                    if dots > 0:
                        dot_r = 11
                        gap = 34
                        cx0 = VIDEO_WIDTH // 2 - gap
                        cy = center_y - 38
                        for d_i in range(3):
                            lit = d_i < dots
                            dx = cx0 + d_i * gap
                            fill = (255, 107, 157, 255) if lit else (255, 255, 255, 65)
                            cdraw.ellipse((dx - dot_r, cy - dot_r, dx + dot_r, cy + dot_r), fill=fill)
                    up_rows = _wrap_text(font_sub, lines[upcoming_idx].text, max_text_w)[:2]
                    uy = center_y + (6 if dots > 0 else -18)
                    for row in up_rows:
                        uw = font_sub.getlength(row)
                        cdraw.text(((VIDEO_WIDTH - uw) / 2 + 1, uy + 2), row, font=font_sub, fill=(0, 0, 0, 120))
                        cdraw.text(((VIDEO_WIDTH - uw) / 2, uy), row, font=font_sub, fill=(255, 255, 255, 175))
                        uy += 42
                    comp = Image.alpha_composite(comp, overlay_dyn)

                # Vẽ thanh tiến trình đáy
                rgb_comp = comp.convert("RGB")
                if prog_px > 0:
                    ImageDraw.Draw(rgb_comp, "RGBA").rounded_rectangle(
                        (bar_margin, bar_y, bar_margin + prog_px, bar_y + 6),
                        radius=3,
                        fill=(255, 94, 156, 255),
                    )

                cached_rgb_bytes = rgb_comp.tobytes()
                cached_frame_key = frame_key

            proc.stdin.write(cached_rgb_bytes)

        proc.stdin.close()
        stderr_out = proc.stderr.read() if proc.stderr else b""
        rc = proc.wait(timeout=180)
    except BrokenPipeError:
        stderr_out = proc.stderr.read() if proc.stderr else b""
        rc = proc.wait(timeout=30)
    except Exception:
        try:
            proc.kill()
        except Exception:
            pass
        raise

    if rc != 0 or not output_path.exists() or output_path.stat().st_size < 10_000:
        err_msg = stderr_out.decode("utf-8", errors="ignore").strip()[:500]
        raise RuntimeError(f"Lỗi ffmpeg khi xuất video (code {rc}): {err_msg}")

    return output_path
