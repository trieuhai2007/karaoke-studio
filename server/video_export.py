from __future__ import annotations

import logging
import math
import re
import subprocess
import threading
import time
import xml.etree.ElementTree as ET
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np

from server.audio_utils import find_ffmpeg, find_ffprobe

logger = logging.getLogger(__name__)

# Mặc định Full HD 1080p @ 30fps
VIDEO_WIDTH = 1920
VIDEO_HEIGHT = 1080
VIDEO_FPS = 30
MAX_DURATION_SEC = 1200.0  # 20 phút

_QUALITY_PRESETS: dict[str, tuple[int, int]] = {
    "1080p": (1920, 1080),
    "720p": (1280, 720),
    "9:16": (1080, 1920),
    "portrait": (1080, 1920),
}

_vt_encoder_checked = False
_vt_encoder_available = False


def has_videotoolbox_h264(ffmpeg: str) -> bool:
    """Kiểm tra xem ffmpeg hiện tại có encoder phần cứng h264_videotoolbox (Apple Silicon / Mac) không."""
    global _vt_encoder_checked, _vt_encoder_available
    if _vt_encoder_checked:
        return _vt_encoder_available
    _vt_encoder_checked = True
    try:
        out = subprocess.check_output(
            [ffmpeg, "-hide_banner", "-encoders"],
            stderr=subprocess.DEVNULL,
            timeout=6,
        ).decode("utf-8", errors="ignore")
        _vt_encoder_available = "h264_videotoolbox" in out
    except Exception:
        _vt_encoder_available = False
    return _vt_encoder_available

_CJK_RE = re.compile(r"[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]")
_KANA_RE = re.compile(r"[\u3040-\u30ff]")
_KR_JP_ZH_RE = re.compile(r"[\uac00-\ud7a3\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff]")


class ExportCancelledError(RuntimeError):
    """Người dùng đã hủy quá trình xuất video."""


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


def _ease_out_cubic(t: float) -> float:
    t = max(0.0, min(1.0, t))
    inv = 1.0 - t
    return 1.0 - inv * inv * inv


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
                for child in elem:
                    if _local_tag(child.tag) != "span":
                        continue
                    c_role = _attr_role(child)
                    if c_role in ("x-translation", "x-roman", "x-bg"):
                        continue
                    w_text = "".join(child.itertext()).strip()
                    if not w_text:
                        continue
                    w_start = _parse_ttml_time_ms(child.get("begin"))
                    w_end = _parse_ttml_time_ms(child.get("end"))
                    tail_has_space = bool(child.tail and any(ch.isspace() for ch in child.tail))
                    if w_start is not None:
                        ws = max(0, w_start + offset_ms)
                        we = max(ws + 40, (w_end + offset_ms) if w_end is not None else ws + 250)
                        words.append(LyricWord(text=w_text, start_ms=ws, end_ms=we, space_after=tail_has_space))

                if words:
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
        for p in (
            "/Library/Fonts/Arial Unicode.ttf",
            "/System/Library/Fonts/Hiragino Sans GB.ttc",
            "/System/Library/Fonts/STHeiti Medium.ttc",
            "/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc",
            "/usr/share/fonts/truetype/noto/NotoSansCJK-Bold.ttc",
            r"C:\Windows\Fonts\msyhbd.ttc",
            r"C:\Windows\Fonts\YuGothB.ttc",
        ):
            if Path(p).is_file():
                return p

    if bold:
        for p in (
            "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
            "/System/Library/Fonts/SFNS.ttf",
            "/System/Library/Fonts/HelveticaNeue.ttc",
            "/Library/Fonts/Arial Unicode.ttf",
            "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
            "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
            r"C:\Windows\Fonts\arialbd.ttf",
        ):
            if Path(p).is_file():
                return p

    for p in (
        "/System/Library/Fonts/Supplemental/Arial.ttf",
        "/System/Library/Fonts/SFNS.ttf",
        "/Library/Fonts/Arial Unicode.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
        r"C:\Windows\Fonts\arial.ttf",
    ):
        if Path(p).is_file():
            return p
    return None


def _load_font(ImageFont, path: str | None, size: int):
    if path:
        try:
            return ImageFont.truetype(path, max(10, int(round(size))))
        except Exception:
            pass
    return ImageFont.load_default()


def _wrap_text(font, text: str, max_width: int) -> list[str]:
    if not text:
        return []
    if font.getlength(text) <= max_width:
        return [text]
    if " " not in text:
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


def _alpha_composite_region(dst_rgb: np.ndarray, src_rgba: np.ndarray, y0: int, x0: int = 0, opacity: float = 1.0) -> None:
    """Alpha-blend nhanh một mảng RGBA lên vùng (y0, x0) của ảnh RGB (uint8) bằng NumPy."""
    if opacity <= 0.004:
        return
    h, w = dst_rgb.shape[:2]
    sh, sw = src_rgba.shape[:2]
    dy0 = max(0, y0)
    dx0 = max(0, x0)
    dy1 = min(h, y0 + sh)
    dx1 = min(w, x0 + sw)
    if dy1 <= dy0 or dx1 <= dx0:
        return
    sy0 = dy0 - y0
    sx0 = dx0 - x0
    src_crop = src_rgba[sy0:sy0 + (dy1 - dy0), sx0:sx0 + (dx1 - dx0)]
    alpha = (src_crop[:, :, 3:4].astype(np.float32) * (opacity / 255.0))
    if not np.any(alpha):
        return
    dst_slice = dst_rgb[dy0:dy1, dx0:dx1].astype(np.float32)
    blended = src_crop[:, :, :3].astype(np.float32) * alpha + dst_slice * (1.0 - alpha)
    dst_rgb[dy0:dy1, dx0:dx1] = np.clip(blended, 0, 255).astype(np.uint8)


def _alpha_composite_karaoke_row(
    dst_rgb: np.ndarray,
    lit_rgba: np.ndarray,
    y0: int,
    lead_x: float,
    feather_px: float,
    opacity: float = 1.0,
) -> None:
    """Quét mượt kiểu Apple Music Sing: mép dẫn có dải mờ cosine mềm (sub-pixel smooth, không cắt cứng)."""
    if opacity <= 0.004 or lead_x <= -feather_px * 0.5:
        return
    h, w = dst_rgb.shape[:2]
    sh, sw = lit_rgba.shape[:2]
    dy0 = max(0, y0)
    dy1 = min(h, y0 + sh)
    if dy1 <= dy0:
        return
    sy0 = dy0 - y0
    sy1 = sy0 + (dy1 - dy0)

    # Nếu đã quét vượt toàn bộ chiều rộng -> fast path
    if lead_x >= sw + feather_px * 0.5:
        _alpha_composite_region(dst_rgb, lit_rgba, y0, 0, opacity=opacity)
        return

    half_f = max(1.0, feather_px * 0.5)
    x_end = min(w, sw, int(math.ceil(lead_x + half_f)))
    if x_end <= 0:
        return

    # Xây mặt nạ ngang 1D với dải chuyển tiếp cosine siêu mượt
    xs = np.arange(x_end, dtype=np.float32)
    t = np.clip((lead_x + half_f - xs) / max(1.0, feather_px), 0.0, 1.0)
    # Cosine ease giúp mép sáng tan cực mềm giống Apple Music Sing
    sweep_mask = (0.5 - 0.5 * np.cos(np.pi * t))[None, :, None]

    src_crop = lit_rgba[sy0:sy1, :x_end]
    alpha = (src_crop[:, :, 3:4].astype(np.float32) * (opacity / 255.0)) * sweep_mask
    dst_slice = dst_rgb[dy0:dy1, :x_end].astype(np.float32)
    blended = src_crop[:, :, :3].astype(np.float32) * alpha + dst_slice * (1.0 - alpha)
    dst_rgb[dy0:dy1, :x_end] = np.clip(blended, 0, 255).astype(np.uint8)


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
    width: int,
    height: int,
    scale: float,
) -> np.ndarray:
    base = None
    cover_thumb = None
    thumb_sz = int(round(86 * scale))

    if bg_path and bg_path.exists() and bg_path.stat().st_size > 500:
        try:
            src = Image.open(bg_path).convert("RGB")
            sw, sh = src.size
            if sw > 0 and sh > 0:
                fill_s = max(width / sw, height / sh)
                nw, nh = int(round(sw * fill_s)), int(round(sh * fill_s))
                resized = src.resize((nw, nh), Image.Resampling.LANCZOS)
                left = (nw - width) // 2
                top = (nh - height) // 2
                cropped = resized.crop((left, top, left + width, top + height))
                blurred = cropped.filter(ImageFilter.GaussianBlur(radius=int(round(44 * scale))))
                dark = ImageEnhance.Brightness(blurred).enhance(0.36)
                base = ImageEnhance.Color(dark).enhance(1.32).convert("RGBA")

                side = min(sw, sh)
                cl = (sw - side) // 2
                ct = (sh - side) // 2
                sq = src.crop((cl, ct, cl + side, ct + side)).resize((thumb_sz, thumb_sz), Image.Resampling.LANCZOS)
                cover_thumb = sq.convert("RGBA")
        except Exception as exc:
            logger.warning(f"[Video Export] Background image load warning: {exc}")

    if base is None:
        arr = np.zeros((height, width, 4), dtype=np.uint8)
        ty = np.linspace(0.0, 1.0, height, dtype=np.float32)[:, None]
        tx = np.linspace(0.0, 1.0, width, dtype=np.float32)[None, :]
        arr[:, :, 0] = np.clip(12 + 28 * ty + 14 * (1 - tx), 0, 255).astype(np.uint8)
        arr[:, :, 1] = np.clip(13 + 8 * ty + 4 * tx, 0, 255).astype(np.uint8)
        arr[:, :, 2] = np.clip(28 + 38 * ty + 18 * tx, 0, 255).astype(np.uint8)
        arr[:, :, 3] = 255
        base = Image.fromarray(arr, mode="RGBA")

    # Vignette dọc tinh tế giúp chữ trung tâm nổi bật mà nền vẫn có chiều sâu
    vig_y = np.linspace(0.0, 1.0, height, dtype=np.float32)[:, None]
    vig_a = (95.0 - 40.0 * np.sin(np.pi * vig_y) + 65.0 * np.clip((vig_y - 0.65) / 0.35, 0.0, 1.0))
    vig_arr = np.zeros((height, width, 4), dtype=np.uint8)
    vig_arr[:, :, 0] = 6
    vig_arr[:, :, 1] = 6
    vig_arr[:, :, 2] = 14
    vig_arr[:, :, 3] = np.clip(vig_a, 0, 190).astype(np.uint8)
    base = Image.alpha_composite(base, Image.fromarray(vig_arr, mode="RGBA"))

    pad_x = int(round(52 * scale))
    pad_y = int(round(40 * scale))
    text_x = pad_x
    if cover_thumb is not None:
        mask = Image.new("L", (thumb_sz, thumb_sz), 0)
        ImageDraw.Draw(mask).rounded_rectangle(
            (0, 0, thumb_sz, thumb_sz),
            radius=int(round(16 * scale)),
            fill=255,
        )
        base.paste(cover_thumb, (pad_x, pad_y), mask)
        text_x = pad_x + thumb_sz + int(round(22 * scale))

    td_layer = Image.new("RGBA", (width, height), (0, 0, 0, 0))
    td = ImageDraw.Draw(td_layer)
    max_title_w = width - text_x - int(round(230 * scale))
    disp_title = title.strip() or "Karaoke"
    while len(disp_title) > 4 and font_title.getlength(disp_title) > max_title_w:
        disp_title = disp_title[:-2].rstrip() + "…"
    disp_artist = artist.strip()
    while len(disp_artist) > 4 and font_artist.getlength(disp_artist) > max_title_w:
        disp_artist = disp_artist[:-2].rstrip() + "…"

    td.text((text_x, pad_y + int(round(11 * scale))), disp_title, font=font_title, fill=(255, 255, 255, 245))
    if disp_artist:
        td.text((text_x, pad_y + int(round(51 * scale))), disp_artist, font=font_artist, fill=(255, 255, 255, 168))

    # Badge góc phải
    badge_txt = "KARAOKE STUDIO"
    bw = font_artist.getlength(badge_txt)
    bx1 = width - pad_x
    bx0 = bx1 - bw - int(round(32 * scale))
    by0 = pad_y + int(round(22 * scale))
    bh = int(round(40 * scale))
    td.rounded_rectangle(
        (bx0, by0, bx1, by0 + bh),
        radius=bh // 2,
        fill=(255, 77, 141, 40),
        outline=(255, 140, 190, 115),
        width=max(1, int(round(scale))),
    )
    td.text(
        (bx0 + int(round(16 * scale)), by0 + int(round(9 * scale))),
        badge_txt,
        font=font_artist,
        fill=(255, 220, 234, 225),
    )

    # Track nền progress bar đáy
    bar_margin = int(round(56 * scale))
    bar_y = height - int(round(42 * scale))
    bar_h = max(4, int(round(6 * scale)))
    td.rounded_rectangle(
        (bar_margin, bar_y, width - bar_margin, bar_y + bar_h),
        radius=bar_h // 2,
        fill=(255, 255, 255, 48),
    )

    base = Image.alpha_composite(base, td_layer)
    return np.array(base.convert("RGB"), dtype=np.uint8)


def _layout_active_words(font, line: LyricLine, width: int, max_width: int, center_y: int, line_height: int) -> list[dict]:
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

    laid_out: list[dict] = []
    for r_idx, row in enumerate(rows):
        full_text = "".join(_piece(it["word"], it["is_last"]) for it in row)
        row_w = font.getlength(full_text)
        x0 = (width - row_w) / 2.0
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
            })
            prefix += _piece(w, it["is_last"])
        laid_out.append({
            "text": full_text,
            "x": x0,
            "y": y,
            "words": row_items,
            "row_w": row_w,
        })
    return laid_out


def _render_row_rgba(Image, ImageDraw, ImageFilter, text: str, x: float, font, width: int, row_h: int, pad_top: int, mode: str, scale: float) -> np.ndarray:
    """Vẽ 1 dòng text riêng thành mảng RGBA (compact theo chiều cao row_h để composite cực nhanh)."""
    img = Image.new("RGBA", (width, row_h), (0, 0, 0, 0))
    if mode == "dim":
        dd = ImageDraw.Draw(img)
        dd.text((x + 2 * scale, pad_top + 3 * scale), text, font=font, fill=(0, 0, 0, 145))
        dd.text((x, pad_top), text, font=font, fill=(255, 255, 255, 118))
    elif mode == "lit":
        # Glow hồng-trắng mềm kiểu Apple Music Sing (blur thực sự thay vì stroke cứng)
        glow = Image.new("RGBA", (width, row_h), (0, 0, 0, 0))
        gd = ImageDraw.Draw(glow)
        gd.text((x, pad_top), text, font=font, fill=(255, 105, 165, 155))
        glow = glow.filter(ImageFilter.GaussianBlur(radius=max(2, int(round(7 * scale)))))
        img = Image.alpha_composite(img, glow)
        ld = ImageDraw.Draw(img)
        ld.text((x + 1 * scale, pad_top + 2 * scale), text, font=font, fill=(0, 0, 0, 130))
        ld.text((x, pad_top), text, font=font, fill=(255, 252, 254, 255))
    elif mode == "next":
        nd = ImageDraw.Draw(img)
        nd.text((x + 1 * scale, pad_top + 2 * scale), text, font=font, fill=(0, 0, 0, 115))
        nd.text((x, pad_top), text, font=font, fill=(255, 255, 255, 128))
    elif mode == "prev":
        pd = ImageDraw.Draw(img)
        pd.text((x, pad_top), text, font=font, fill=(255, 255, 255, 76))
    return np.array(img, dtype=np.uint8)


def _compute_row_lead_x(row: dict, t_ms: int, feather_px: float) -> float:
    """Tính tọa độ dẫn (sub-pixel float) cho mép quét mềm của 1 dòng."""
    words = row["words"]
    if not words:
        return -feather_px
    # Trước từ đầu tiên
    if t_ms <= words[0]["word"].start_ms:
        return words[0]["x_start"] - feather_px * 0.6
    # Quét liên tục từ đầu đến cuối từng từ
    for idx, wi in enumerate(words):
        w = wi["word"]
        if t_ms < w.start_ms:
            # Khoảng nghỉ ngắn giữa từ trước và từ hiện tại -> giữ ở cuối từ trước
            return words[idx - 1]["x_end"]
        if t_ms <= w.end_ms:
            frac = (t_ms - w.start_ms) / max(1.0, float(w.end_ms - w.start_ms))
            # Nội suy nhẹ để chuyển tiếp mượt ở từng từ
            return wi["x_start"] + (wi["x_end"] - wi["x_start"]) * frac
    # Đã qua từ cuối cùng
    return words[-1]["x_end"] + feather_px * 0.8


def _find_node() -> str | None:
    import os
    import shutil
    found = shutil.which("node")
    if found:
        return found
    for cand in ("/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"):
        if os.path.isfile(cand) and os.access(cand, os.X_OK):
            return cand
    return None


def _find_playwright_path() -> str | None:
    repo_root = Path(__file__).resolve().parent.parent
    candidates = [
        repo_root / "node_modules" / "playwright",
        Path.home() / "node_modules" / "playwright",
    ]
    for p in candidates:
        if p.exists():
            return str(p)
    return None


def _build_export_romanization(
    meta: dict,
    lines: list[LyricLine],
    include_romanization: bool,
) -> tuple[list[str], list[str], dict[str, str]]:
    """Chuẩn bị romanization/pinyin cho xuất video:
    - saved_roman_lines: roman_lines đã lưu sẵn trong meta.json (ưu tiên cao nhất, ví dụ Lyrical Nonsense/Manual/MeCab).
    - auto_roman_lines: tự sinh theo từng câu bằng server.lyrics.romanize_lines_list (Nhật/Hàn/Trung).
    - word_roman_map: map từng từ đơn -> pinyin/romanization để AMLL tô sáng theo từng từ (Trung/Hàn)."""
    if not include_romanization or not lines:
        return [], [], {}

    saved_raw = meta.get("roman_lines")
    saved_lines = [str(x or "").strip() for x in saved_raw] if isinstance(saved_raw, list) else []
    has_saved = any(saved_lines)

    line_texts = [ln.text for ln in lines]
    has_cjk = any(bool(_KR_JP_ZH_RE.search(t)) for t in line_texts)
    if not has_saved and not has_cjk:
        return [], [], {}

    try:
        from server.lyrics import romanize_lines_list
    except Exception as exc:
        logger.warning("[Video Export] Cannot import romanize_lines_list: %s", exc)
        return saved_lines, [], {}

    auto_lines: list[str] = []
    if has_cjk:
        try:
            auto_lines = romanize_lines_list(line_texts)
        except Exception as exc:
            logger.warning("[Video Export] Auto romanize lines failed: %s", exc)
            auto_lines = []

    song_has_kana = any(bool(_KANA_RE.search(t)) for t in line_texts)
    word_map: dict[str, str] = {}
    if has_cjk and not song_has_kana:
        # Trung (Pinyin) & Hàn (Hangul): romanize theo từng từ để AMLL đồng bộ quét màu từng âm tiết
        unique_words: list[str] = []
        seen: set[str] = set()
        for ln in lines:
            for w in ln.words:
                wt = w.text.strip()
                if wt and _KR_JP_ZH_RE.search(wt) and wt not in seen:
                    seen.add(wt)
                    unique_words.append(wt)
        if unique_words:
            try:
                rom_words = romanize_lines_list(unique_words)
                for orig_w, rom_w in zip(unique_words, rom_words):
                    rw = (rom_w or "").strip()
                    if rw:
                        word_map[orig_w] = rw
            except Exception as exc:
                logger.warning("[Video Export] Auto romanize words failed: %s", exc)

    return saved_lines, auto_lines, word_map


def _render_karaoke_video_amll(
    song_dir: Path,
    meta: dict,
    output_path: Path,
    include_vocals: bool,
    include_guide_vocal: bool,
    background_path: Path | None,
    width: int,
    height: int,
    fps: int,
    duration_sec: float,
    ffmpeg: str,
    on_progress: Callable[[int, str], None] | None,
    cancel_event: threading.Event | None,
    include_romanization: bool = True,
    saved_roman_lines: list[str] | None = None,
    auto_roman_lines: list[str] | None = None,
    word_roman_map: dict[str, str] | None = None,
    clip_start_sec: float = 0.0,
    clip_duration_sec: float | None = None,
    use_hw_encoder: bool = True,
) -> Path | None:
    """Chạy worker Playwright + static/amll-bundle.js để xuất video giống hệt 100% giao diện Apple Music trên app.
    Trả về None nếu môi trường không có Node/Playwright để fallback về Pillow."""
    import json
    import tempfile

    repo_root = Path(__file__).resolve().parent.parent
    worker_js = repo_root / "scripts" / "amll_export_worker.js"
    amll_bundle = repo_root / "static" / "amll-bundle.js"
    amll_css = repo_root / "static" / "amll-bundle.css"
    node_bin = _find_node()
    pw_path = _find_playwright_path()

    if not node_bin or not pw_path or not worker_js.exists() or not amll_bundle.exists():
        logger.info("[Video Export] AMLL worker unavailable (node=%s, pw=%s) -> fallback Pillow", node_bin, pw_path)
        return None

    inst_path = song_dir / "instrumental.mp3"
    voc_path = song_dir / "vocals.mp3"
    bg_file = background_path if (background_path and background_path.exists()) else (song_dir / "thumb.jpg")
    if not bg_file.exists():
        legacy = song_dir / "thumbnail.jpg"
        bg_file = legacy if legacy.exists() else None

    cfg = {
        "amll_bundle_path": str(amll_bundle),
        "amll_css_path": str(amll_css) if amll_css.exists() else "",
        "output_path": str(output_path),
        "ffmpeg_path": ffmpeg,
        "inst_path": str(inst_path),
        "voc_path": str(voc_path) if voc_path.exists() else "",
        "include_vocals": bool(include_vocals),
        "include_guide_vocal": bool(include_guide_vocal),
        "cover_path": str(bg_file) if bg_file else "",
        "title": str(meta.get("title") or song_dir.name),
        "artist": str(meta.get("artist") or ""),
        "ttml": str(meta.get("ttml") or ""),
        "lrc": str(meta.get("lrc") or ""),
        "include_romanization": bool(include_romanization),
        "roman_lines": list(saved_roman_lines if saved_roman_lines is not None else (meta.get("roman_lines") or [])),
        "auto_roman_lines": list(auto_roman_lines or []),
        "word_roman_map": dict(word_roman_map or {}),
        "offset_ms": int(meta.get("offset_ms") or 0),
        "duration_sec": float(clip_duration_sec if clip_duration_sec else duration_sec),
        "full_duration_sec": float(duration_sec),
        "start_sec": float(max(0.0, clip_start_sec or 0.0)),
        "width": int(width),
        "height": int(height),
        "fps": int(fps),
        "use_hw_encoder": bool(use_hw_encoder and has_videotoolbox_h264(ffmpeg)),
        "playwright_path": pw_path,
    }

    with tempfile.NamedTemporaryFile("w", suffix=".json", encoding="utf-8", delete=False) as tf:
        json.dump(cfg, tf, ensure_ascii=False)
        cfg_path = Path(tf.name)

    proc = None
    stderr_lines: list[str] = []

    try:
        proc = subprocess.Popen(
            [node_bin, str(worker_js), str(cfg_path)],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            bufsize=1,
        )

        def _drain_stderr() -> None:
            if not proc or not proc.stderr:
                return
            for line in proc.stderr:
                if len(stderr_lines) < 40:
                    stderr_lines.append(line.rstrip("\n"))

        t_err = threading.Thread(target=_drain_stderr, daemon=True)
        t_err.start()

        assert proc.stdout is not None
        for line in proc.stdout:
            if cancel_event is not None and cancel_event.is_set():
                try:
                    proc.terminate()
                    proc.wait(timeout=4)
                except Exception:
                    try:
                        proc.kill()
                    except Exception:
                        pass
                output_path.unlink(missing_ok=True)
                raise ExportCancelledError("Đã hủy xuất video.")

            s = line.strip()
            if s.startswith("PROGRESS:") and on_progress:
                parts = s.split(":", 2)
                if len(parts) == 3:
                    try:
                        pct = int(parts[1])
                        on_progress(max(0, min(100, pct)), parts[2])
                    except ValueError:
                        pass

        # Double check cancel after stdout closes
        if cancel_event is not None and cancel_event.is_set():
            output_path.unlink(missing_ok=True)
            raise ExportCancelledError("Đã hủy xuất video.")

        rc = proc.wait(timeout=60)
        t_err.join(timeout=2)

        if rc == 0 and output_path.exists() and output_path.stat().st_size > 10_000:
            return output_path

        err_txt = "\n".join(stderr_lines).strip()
        if "CANCELLED" in err_txt or rc == 130:
            output_path.unlink(missing_ok=True)
            raise ExportCancelledError("Đã hủy xuất video.")
        logger.warning("[Video Export] AMLL worker failed (rc=%s): %s -> fallback Pillow", rc, err_txt[:400])
        output_path.unlink(missing_ok=True)
        return None
    except ExportCancelledError:
        raise
    except Exception as exc:
        if proc and proc.poll() is None:
            try:
                proc.kill()
            except Exception:
                pass
        logger.warning("[Video Export] AMLL worker exception: %s -> fallback Pillow", exc)
        output_path.unlink(missing_ok=True)
        return None
    finally:
        cfg_path.unlink(missing_ok=True)


def render_karaoke_video(
    song_dir: Path,
    meta: dict,
    output_path: Path,
    include_vocals: bool = False,
    include_guide_vocal: bool = False,
    background_path: Path | None = None,
    quality: str = "1080p",
    fps: int = VIDEO_FPS,
    on_progress: Callable[[int, str], None] | None = None,
    cancel_event: threading.Event | None = None,
    engine: str = "auto",  # "auto" (AMLL -> Pillow fallback) | "amll" | "pillow"
    include_romanization: bool = True,
    start_sec: float = 0.0,
    end_sec: float | None = None,
) -> Path:
    """Xuất video karaoke MP4 Full HD (ưu tiên engine Apple Music AMLL thật qua Playwright, fallback Pillow)."""
    def _report(pct: int, msg: str) -> None:
        if on_progress:
            try:
                on_progress(max(0, min(100, int(pct))), msg)
            except Exception:
                pass

    _report(2, "Đang chuẩn bị tài nguyên & lời bài hát...")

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

    q_key = (quality or "1080p").lower().strip()
    width, height = _QUALITY_PRESETS.get(q_key, (VIDEO_WIDTH, VIDEO_HEIGHT))
    fps = int(max(15, min(60, fps or VIDEO_FPS)))

    offset_ms = int(meta.get("offset_ms") or 0)
    duration_sec = _probe_audio_duration_sec(inst_path)
    lines = parse_lyrics_to_lines(lyrics_raw, offset_ms=offset_ms)
    if duration_sec <= 0 and lines:
        duration_sec = max(10.0, (lines[-1].end_ms + 3000) / 1000.0)
    duration_sec = min(max(1.0, duration_sec or 10.0), MAX_DURATION_SEC)

    clip_start = max(0.0, min(float(start_sec or 0.0), max(0.0, duration_sec - 1.0)))
    if end_sec is not None and float(end_sec) > clip_start + 0.5:
        clip_end = min(duration_sec, float(end_sec))
    else:
        clip_end = duration_sec
    clip_duration = max(1.0, clip_end - clip_start)

    saved_rom, auto_rom, word_rom_map = _build_export_romanization(meta, lines, include_romanization)

    # Ưu tiên engine Apple Music (AMLL) thật bằng Playwright
    if engine in ("auto", "amll"):
        amll_out = _render_karaoke_video_amll(
            song_dir=song_dir,
            meta=meta,
            output_path=output_path,
            include_vocals=include_vocals,
            include_guide_vocal=include_guide_vocal,
            background_path=background_path,
            width=width,
            height=height,
            fps=fps,
            duration_sec=duration_sec,
            ffmpeg=ffmpeg,
            on_progress=on_progress,
            cancel_event=cancel_event,
            include_romanization=include_romanization,
            saved_roman_lines=saved_rom,
            auto_roman_lines=auto_rom,
            word_roman_map=word_rom_map,
            clip_start_sec=clip_start,
            clip_duration_sec=clip_duration,
        )
        if amll_out is not None:
            return amll_out
        if engine == "amll":
            raise RuntimeError("Không thể khởi chạy engine Apple Music (AMLL) qua Playwright.")

    try:
        from PIL import Image, ImageDraw, ImageEnhance, ImageFilter, ImageFont
    except ImportError as exc:
        raise RuntimeError("Thiếu thư viện Pillow để vẽ chữ karaoke. Chạy: pip install pillow") from exc

    if not lines:
        raise ValueError("Không thể phân tích mốc thời gian của lời bài hát.")

    q_key = (quality or "1080p").lower().strip()
    width, height = _QUALITY_PRESETS.get(q_key, (VIDEO_WIDTH, VIDEO_HEIGHT))
    fps = int(max(15, min(60, fps or VIDEO_FPS)))
    scale = width / 1280.0
    feather_px = 46.0 * scale

    duration_sec = _probe_audio_duration_sec(inst_path)
    if duration_sec <= 0:
        duration_sec = max(10.0, (lines[-1].end_ms + 3000) / 1000.0)
    duration_sec = min(duration_sec, MAX_DURATION_SEC)
    total_frames = max(1, int(round(duration_sec * fps)))

    has_cjk = bool(_CJK_RE.search(" ".join(ln.text for ln in lines) + " " + str(meta.get("title") or "")))
    font_bold_path = _pick_font_path(has_cjk=has_cjk, bold=True)
    font_reg_path = _pick_font_path(has_cjk=has_cjk, bold=False)

    font_title = _load_font(ImageFont, font_bold_path, round(30 * scale))
    font_artist = _load_font(ImageFont, font_reg_path, round(20 * scale))
    font_active_lg = _load_font(ImageFont, font_bold_path, round(54 * scale))
    font_active_md = _load_font(ImageFont, font_bold_path, round(44 * scale))
    font_active_sm = _load_font(ImageFont, font_bold_path, round(35 * scale))
    font_sub = _load_font(ImageFont, font_bold_path, round(31 * scale))
    font_prev = _load_font(ImageFont, font_reg_path, round(27 * scale))

    bg_file = background_path if (background_path and background_path.exists()) else (song_dir / "thumb.jpg")
    if not bg_file.exists():
        legacy = song_dir / "thumbnail.jpg"
        bg_file = legacy if legacy.exists() else None

    _report(5, f"Đang dựng nền {width}×{height} & khởi động ffmpeg...")
    base_bg_rgb = _build_background(
        Image, ImageDraw, ImageEnhance, ImageFilter,
        bg_file,
        str(meta.get("title") or song_dir.name),
        str(meta.get("artist") or ""),
        font_title,
        font_artist,
        width=width,
        height=height,
        scale=scale,
    )

    cmd = [
        ffmpeg, "-y",
        "-f", "rawvideo",
        "-vcodec", "rawvideo",
        "-pix_fmt", "rgb24",
        "-s", f"{width}x{height}",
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
        "-crf", "20",
        "-pix_fmt", "yuv420p",
        "-movflags", "+faststart",
        "-c:a", "aac",
        "-b:a", "192k",
        "-shortest",
        str(output_path),
    ])

    max_text_w = int(round(width - 150 * scale))
    center_y = int(round(height * 0.50))
    prev_y = int(round(height * 0.255))
    next_y = int(round(height * 0.685))
    bar_margin = int(round(56 * scale))
    bar_y = height - int(round(42 * scale))
    bar_h = max(4, int(round(6 * scale)))
    bar_w = width - bar_margin * 2
    slide_px = 16.0 * scale

    # Pre-cache render assets cho scene hiện tại
    cached_scene_idx: int | None = None
    scene_static_rgb: np.ndarray = base_bg_rgb
    cached_active_rows: list[dict] = []
    cached_has_words = False
    cached_up_rows: list[tuple[np.ndarray, int]] = []
    cached_frame_key = None
    cached_rgb_bytes = b""

    def _choose_active_font(ln: LyricLine):
        if len(_wrap_text(font_active_lg, ln.text, max_text_w)) <= 2:
            return font_active_lg, int(round(72 * scale)), int(round(108 * scale)), int(round(20 * scale))
        if len(_wrap_text(font_active_md, ln.text, max_text_w)) <= 2:
            return font_active_md, int(round(59 * scale)), int(round(92 * scale)), int(round(18 * scale))
        return font_active_sm, int(round(48 * scale)), int(round(76 * scale)), int(round(15 * scale))

    def _prepare_scene(idx: int, up_idx: int) -> None:
        nonlocal scene_static_rgb, cached_active_rows, cached_has_words, cached_up_rows
        scene_static_rgb = base_bg_rgb.copy()
        cached_active_rows = []
        cached_has_words = False
        cached_up_rows = []

        if 0 <= idx < len(lines):
            # Previous line
            if idx - 1 >= 0:
                prev_rows = _wrap_text(font_prev, lines[idx - 1].text, max_text_w)[:1]
                if prev_rows:
                    pw = font_prev.getlength(prev_rows[0])
                    p_rgba = _render_row_rgba(
                        Image, ImageDraw, ImageFilter,
                        prev_rows[0], (width - pw) / 2.0, font_prev, width,
                        int(round(56 * scale)), int(round(10 * scale)), "prev", scale,
                    )
                    _alpha_composite_region(scene_static_rgb, p_rgba, prev_y)

            # Next line
            if idx + 1 < len(lines):
                next_rows = _wrap_text(font_sub, lines[idx + 1].text, max_text_w)[:2]
                ny = next_y
                for nr in next_rows:
                    nw = font_sub.getlength(nr)
                    n_rgba = _render_row_rgba(
                        Image, ImageDraw, ImageFilter,
                        nr, (width - nw) / 2.0, font_sub, width,
                        int(round(62 * scale)), int(round(10 * scale)), "next", scale,
                    )
                    _alpha_composite_region(scene_static_rgb, n_rgba, ny)
                    ny += int(round(44 * scale))

            # Active line rows (dim + soft-glow lit)
            ln = lines[idx]
            f_act, lh, row_h, pad_top = _choose_active_font(ln)
            if ln.words:
                cached_has_words = True
                raw_rows = _layout_active_words(f_act, ln, width, max_text_w, center_y, lh)
            else:
                wrapped = _wrap_text(f_act, ln.text, max_text_w)[:3]
                start_y = int(round(center_y - (len(wrapped) * lh) / 2))
                raw_rows = []
                for r_i, r_txt in enumerate(wrapped):
                    rw = f_act.getlength(r_txt)
                    raw_rows.append({
                        "text": r_txt,
                        "x": (width - rw) / 2.0,
                        "y": start_y + r_i * lh,
                        "words": [],
                        "row_w": rw,
                    })

            for r in raw_rows:
                dim_rgba = _render_row_rgba(
                    Image, ImageDraw, ImageFilter,
                    r["text"], r["x"], f_act, width, row_h, pad_top, "dim", scale,
                )
                lit_rgba = _render_row_rgba(
                    Image, ImageDraw, ImageFilter,
                    r["text"], r["x"], f_act, width, row_h, pad_top, "lit", scale,
                )
                cached_active_rows.append({
                    **r,
                    "dim_rgba": dim_rgba,
                    "lit_rgba": lit_rgba,
                    "draw_y": int(round(r["y"] - pad_top)),
                })
        elif 0 <= up_idx < len(lines):
            # Intro / interlude upcoming line preview
            up_rows = _wrap_text(font_sub, lines[up_idx].text, max_text_w)[:2]
            uy = int(round(center_y + 6 * scale))
            for ur in up_rows:
                uw = font_sub.getlength(ur)
                u_rgba = _render_row_rgba(
                    Image, ImageDraw, ImageFilter,
                    ur, (width - uw) / 2.0, font_sub, width,
                    int(round(62 * scale)), int(round(10 * scale)), "next", scale,
                )
                cached_up_rows.append((u_rgba, uy))
                uy += int(round(44 * scale))

    # Pre-render dot sprites cho intro/interlude (1 lần duy nhất)
    dot_r = int(round(11 * scale))
    dot_gap = int(round(36 * scale))
    dot_strip_w = dot_gap * 2 + dot_r * 4
    dot_strip_h = dot_r * 4
    dot_sprites: dict[int, np.ndarray] = {}
    for d_lit in range(1, 4):
        sp = Image.new("RGBA", (dot_strip_w, dot_strip_h), (0, 0, 0, 0))
        spd = ImageDraw.Draw(sp)
        cy = dot_strip_h // 2
        cx0 = dot_strip_w // 2 - dot_gap
        for d_i in range(3):
            dx = cx0 + d_i * dot_gap
            if d_i < d_lit:
                spd.ellipse((dx - dot_r - 3, cy - dot_r - 3, dx + dot_r + 3, cy + dot_r + 3), fill=(255, 94, 156, 75))
                spd.ellipse((dx - dot_r, cy - dot_r, dx + dot_r, cy + dot_r), fill=(255, 110, 165, 255))
            else:
                spd.ellipse((dx - dot_r, cy - dot_r, dx + dot_r, cy + dot_r), fill=(255, 255, 255, 68))
        dot_sprites[d_lit] = np.array(sp, dtype=np.uint8)

    dot_x0 = (width - dot_strip_w) // 2
    dot_y0 = int(round(center_y - 44 * scale)) - dot_strip_h // 2

    def _draw_progress_bar(rgb: np.ndarray, prog_px: int) -> None:
        if prog_px <= 0:
            return
        x1 = min(width - bar_margin, bar_margin + prog_px)
        # Gradient tím → hồng mịn giống nút app
        span = max(1, x1 - bar_margin)
        ts = np.linspace(0.0, 1.0, span, dtype=np.float32)
        c_r = (168 + (255 - 168) * ts).astype(np.uint8)
        c_g = (85 + (94 - 85) * ts).astype(np.uint8)
        c_b = (247 + (156 - 247) * ts).astype(np.uint8)
        rgb[bar_y:bar_y + bar_h, bar_margin:x1, 0] = c_r[None, :]
        rgb[bar_y:bar_y + bar_h, bar_margin:x1, 1] = c_g[None, :]
        rgb[bar_y:bar_y + bar_h, bar_margin:x1, 2] = c_b[None, :]

    def _find_line_state(t_ms: int) -> tuple[int, int, int]:
        while cursor[0] + 1 < len(lines) and t_ms >= lines[cursor[0] + 1].start_ms:
            cursor[0] += 1
        cur = cursor[0]
        if 0 <= cur < len(lines) and lines[cur].start_ms <= t_ms <= lines[cur].end_ms + 240:
            return cur, cur + 1 if cur + 1 < len(lines) else -1, 0

        up = cur + 1 if cur >= 0 else 0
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
    last_reported_pct = -1
    last_report_ts = 0.0

    try:
        assert proc.stdin is not None
        for f_idx in range(total_frames):
            if cancel_event is not None and cancel_event.is_set():
                try:
                    proc.kill()
                    proc.wait(timeout=5)
                except Exception:
                    pass
                output_path.unlink(missing_ok=True)
                raise ExportCancelledError("Đã hủy xuất video.")

            t_ms = int(round((f_idx / fps) * 1000.0))
            active_idx, upcoming_idx, dots = _find_line_state(t_ms)
            prog_px = int(round(bar_w * min(1.0, max(0.0, t_ms / max(1.0, duration_sec * 1000.0)))))

            # Kiểm tra có đang trong đoạn chuyển cảnh mượt 220ms không
            in_transition = False
            enter_ease = 1.0
            if 0 <= active_idx < len(lines):
                dt_in = t_ms - lines[active_idx].start_ms
                if 0 <= dt_in < 220:
                    enter_ease = _ease_out_cubic(dt_in / 220.0)
                    in_transition = True

            if (active_idx >= 0 and cached_has_words) or in_transition:
                frame_key = ("d", active_idx, upcoming_idx, f_idx)
            else:
                frame_key = ("s", active_idx, upcoming_idx, dots, prog_px)

            if frame_key != cached_frame_key:
                scene_id = active_idx if active_idx >= 0 else (-1000 - upcoming_idx)
                if scene_id != cached_scene_idx:
                    _prepare_scene(active_idx, upcoming_idx)
                    cached_scene_idx = scene_id

                comp_rgb = scene_static_rgb.copy()

                if 0 <= active_idx < len(lines):
                    y_shift = int(round((1.0 - enter_ease) * slide_px))
                    if cached_has_words:
                        for row in cached_active_rows:
                            ry = row["draw_y"] + y_shift
                            _alpha_composite_region(comp_rgb, row["dim_rgba"], ry, opacity=enter_ease)
                            lead_x = _compute_row_lead_x(row, t_ms, feather_px)
                            _alpha_composite_karaoke_row(
                                comp_rgb, row["lit_rgba"], ry,
                                lead_x=lead_x, feather_px=feather_px, opacity=enter_ease,
                            )
                    else:
                        for row in cached_active_rows:
                            ry = row["draw_y"] + y_shift
                            _alpha_composite_region(comp_rgb, row["lit_rgba"], ry, opacity=enter_ease)
                elif active_idx < 0 and 0 <= upcoming_idx < len(lines):
                    if dots > 0 and dots in dot_sprites:
                        _alpha_composite_region(comp_rgb, dot_sprites[dots], dot_y0, dot_x0)
                    for u_rgba, uy in cached_up_rows:
                        _alpha_composite_region(comp_rgb, u_rgba, uy if dots > 0 else int(round(uy - 24 * scale)))

                _draw_progress_bar(comp_rgb, prog_px)
                cached_rgb_bytes = comp_rgb.tobytes()
                cached_frame_key = frame_key

            proc.stdin.write(cached_rgb_bytes)
            if on_progress:
                now = time.monotonic()
                pct = 6 + int((f_idx + 1) * 89 / max(1, total_frames))
                if (pct > last_reported_pct and (now - last_report_ts) >= 0.22) or f_idx + 1 == total_frames:
                    cur_s = int(t_ms // 1000)
                    tot_s = int(round(duration_sec))
                    _report(pct, f"Đang xuất {width}×{height} {fps}fps ({cur_s // 60}:{cur_s % 60:02d} / {tot_s // 60}:{tot_s % 60:02d})...")
                    last_reported_pct = pct
                    last_report_ts = now

        _report(96, "Đang hoàn tất đóng gói MP4...")
        proc.stdin.close()
        stderr_out = proc.stderr.read() if proc.stderr else b""
        rc = proc.wait(timeout=240)
    except ExportCancelledError:
        raise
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

    _report(100, "Xuất video hoàn tất!")
    return output_path
