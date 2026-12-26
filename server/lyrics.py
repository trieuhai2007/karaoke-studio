from __future__ import annotations

import logging

import base64
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait as futures_wait
import json
import os
import re
import time
import unicodedata
import xml.etree.ElementTree as ET
import zlib
from xml.sax.saxutils import escape as xml_escape

import requests
logger = logging.getLogger(__name__)

try:
    import pykakasi as _pykakasi
    _kks = _pykakasi.kakasi()
except Exception:
    _kks = None

try:
    from pypinyin import Style as _PinyinStyle, lazy_pinyin as _lazy_pinyin
except Exception:
    _PinyinStyle = None
    _lazy_pinyin = None

_KO_INIT = ["g", "kk", "n", "d", "tt", "r", "m", "b", "pp", "s", "ss", "", "j", "jj", "ch", "k", "t", "p", "h"]
_KO_MED = ["a", "ae", "ya", "yae", "eo", "e", "yeo", "ye", "o", "wa", "wae", "oe", "yo", "u", "wo", "we", "wi", "yu", "eu", "ui", "i"]
_KO_FIN = ["", "k", "k", "k", "n", "n", "n", "t", "l", "l", "l", "l", "l", "l", "l", "l", "m", "p", "p", "t", "t", "ng", "t", "t", "k", "t", "p", "t"]


def preserve_original_lyrics(data: dict) -> None:
    """Keep the first saved lyrics before an edit, so restore can return to it."""
    if data.get("original_lrc") or data.get("original_ttml"):
        return
    ttml = (data.get("ttml") or "").strip()
    if ttml:
        data["original_ttml"] = ttml
        return
    lrc = (data.get("lrc") or "").strip()
    if lrc:
        data["original_lrc"] = lrc


_CLEAN_FEAT_BRACKET_RE = re.compile(
    r"[\(\[【]\s*(?:feat\.?|ft\.?|featuring|cùng\s+với|hợp\s+tác(?:\s+với)?|with)\s+([^)\]】]+?)\s*[\)\]】]",
    flags=re.I,
)
_CLEAN_FEAT_TAIL_RE = re.compile(
    r"\s+(?:feat\.?|ft\.?|featuring|cùng\s+với)\s+([^\(\[【\|]+)$",
    flags=re.I,
)


def clean_song_title(raw_title: str) -> tuple[str, str]:
    """Làm sạch tiêu đề YouTube và tách '(feat. ...)' / '(cùng với ...)' sang phần ca sĩ."""
    feats: list[str] = []

    def _collect(match: re.Match) -> str:
        val = re.sub(r"\s+", " ", match.group(1) or "").strip(" ,;-–—")
        if val:
            feats.append(val)
        return " "

    cleaned = _CLEAN_FEAT_BRACKET_RE.sub(_collect, raw_title or "")
    cleaned = _CLEAN_FEAT_TAIL_RE.sub(_collect, cleaned)
    cleaned = re.sub(r"[\(\[].*?[\)\]]", "", cleaned)
    cleaned = re.sub(r"(?i)\b(official|mv|music video|lyric|lyrics|audio|hd|4k|visualizer)\b", "", cleaned)
    cleaned = re.sub(r"\s+", " ", cleaned).strip(" -_|")

    artist = ""
    title = cleaned
    if " - " in cleaned:
        parts = cleaned.split(" - ", 1)
        artist = parts[0].strip()
        title = parts[1].strip()

    for f_raw in feats:
        for piece in re.split(r"\s*,\s*", f_raw):
            p_clean = piece.strip(" ,;-–—")
            if p_clean and p_clean.lower() not in artist.lower():
                artist = f"{artist}, {p_clean}" if artist else p_clean

    return title, artist


def _fmt_lrc_time(seconds: float) -> str:
    seconds = max(0.0, float(seconds))
    m = int(seconds // 60)
    s = seconds - m * 60
    return f"{m:02d}:{s:05.2f}"


def _parse_ttml_time(ts: str) -> float:
    if not ts:
        return 0.0
    ts = ts.strip()
    if ts.endswith("ms"):
        return float(ts[:-2]) / 1000.0
    if ts.endswith("s"):
        return float(ts[:-1])
    parts = ts.split(":")
    if len(parts) == 3:
        return int(parts[0]) * 3600 + int(parts[1]) * 60 + float(parts[2])
    if len(parts) == 2:
        return int(parts[0]) * 60 + float(parts[1])
    return float(ts)


def _find_ttml_in_json(obj) -> str:
    if isinstance(obj, dict):
        for key in ("ttml", "TTML", "lyrics"):
            val = obj.get(key)
            if isinstance(val, str) and "<tt" in val.lower():
                return val
        for val in obj.values():
            found = _find_ttml_in_json(val)
            if found:
                return found
    elif isinstance(obj, list):
        for item in obj:
            found = _find_ttml_in_json(item)
            if found:
                return found
    return ""


_YAML_START_KEYS = ("start_ms", "startTimeMs", "start_time_ms", "startTime", "begin_ms", "begin", "start", "time_ms", "time", "t")
_YAML_END_KEYS = ("end_ms", "endTimeMs", "end_time_ms", "endTime", "end")
_YAML_DUR_KEYS = ("duration_ms", "durationMs", "dur_ms", "duration", "dur")
_YAML_WORD_LIST_KEYS = ("words", "syllables", "tokens", "segments")
_YAML_TEXT_KEYS = ("text", "word", "lyric", "content", "str")


def _is_cjk_char(ch: str) -> bool:
    if not ch:
        return False
    cp = ord(ch)
    return (
        0x3040 <= cp <= 0x30FF  # Hiragana + Katakana
        or 0x3400 <= cp <= 0x4DBF  # CJK Ext A
        or 0x4E00 <= cp <= 0x9FFF  # CJK Unified
        or 0xAC00 <= cp <= 0xD7AF  # Hangul
        or 0xFF66 <= cp <= 0xFF9F  # Halfwidth Katakana
    )


def _needs_space_between(prev_text: str, next_text: str, join_flag: bool = False) -> bool:
    if join_flag or not prev_text or not next_text:
        return False
    if prev_text[-1].isspace() or next_text[0].isspace():
        return False
    if prev_text[-1] in "([{\"'“‘/-" or next_text[0] in ",.!?;:)]}\"'”’…":
        return False
    if _is_cjk_char(prev_text[-1]) and _is_cjk_char(next_text[0]):
        return False
    return True


def _parse_yaml_ts_ms(val: object, key: str, scale_ms: float = 1.0) -> float | None:
    if val is None or isinstance(val, bool):
        return None
    if isinstance(val, str):
        raw = val.strip()
        if not raw:
            return None
        low = raw.lower()
        if low.endswith("ms"):
            try:
                return float(low[:-2].strip())
            except ValueError:
                return None
        if low.endswith("s") and ":" not in low:
            try:
                return float(low[:-1].strip()) * 1000.0
            except ValueError:
                return None
        if ":" in raw:
            sec = _parse_ttml_time(raw)
            return sec * 1000.0 if sec >= 0.0 else None
        try:
            num = float(raw)
        except ValueError:
            return None
    elif isinstance(val, (int, float)):
        num = float(val)
    else:
        return None

    if num < 0:
        return None
    kl = key.lower()
    if "ms" in kl or "millis" in kl:
        return num
    return num * scale_ms


def _yaml_ms(item: dict, keys: tuple[str, ...], scale_ms: float = 1.0) -> float | None:
    for k in keys:
        if k in item and item[k] is not None:
            parsed = _parse_yaml_ts_ms(item[k], k, scale_ms=scale_ms)
            if parsed is not None:
                return parsed
    return None


def _detect_yaml_time_scale(raw_lines: list[dict]) -> float:
    """Phát hiện đơn vị thời gian toàn văn bản (1.0 = ms, 1000.0 = giây) để tránh nhầm start=500ms thành 500,000ms."""
    plain_nums: list[float] = []
    has_fractional = False

    def _collect(d: dict) -> None:
        nonlocal has_fractional
        for k in (*_YAML_START_KEYS, *_YAML_END_KEYS):
            if "ms" in k.lower() or "millis" in k.lower():
                continue
            v = d.get(k)
            if isinstance(v, bool) or v is None:
                continue
            if isinstance(v, (int, float)):
                fv = float(v)
                if fv > 0:
                    plain_nums.append(fv)
                    if isinstance(v, float) and abs(fv - round(fv)) > 1e-4:
                        has_fractional = True

    for ln in raw_lines:
        _collect(ln)
        for wk in _YAML_WORD_LIST_KEYS:
            wlist = ln.get(wk)
            if isinstance(wlist, list):
                for w in wlist:
                    if isinstance(w, dict):
                        _collect(w)

    if not plain_nums:
        return 1.0
    max_v = max(plain_nums)
    if max_v >= 1800.0:
        return 1.0
    if has_fractional or max_v <= 900.0:
        return 1000.0
    return 1.0


def _yaml_text_of(item: dict) -> str:
    for k in _YAML_TEXT_KEYS:
        v = item.get(k)
        if v is not None:
            return str(v)
    return ""


def _yaml_words_of(item: dict) -> list[dict]:
    for k in _YAML_WORD_LIST_KEYS:
        wlist = item.get(k)
        if isinstance(wlist, list) and wlist:
            return [w for w in wlist if isinstance(w, dict) and _yaml_text_of(w)]
    return []


def _normalize_yaml_agent(raw: object) -> str:
    s = str(raw or "").strip().lower()
    if s in ("v2", "2", "right", "female", "opposite", "duet", "b"):
        return "v2"
    return "v1"


def _build_word_spans(
    valid_words: list[dict],
    line_start: float,
    line_end: float | None,
    next_line_start: float | None,
    scale_ms: float,
    xml_escape,
) -> tuple[str, float, float]:
    """Chuẩn hóa timing từng từ (đơn điệu, chống chồng chéo, không treo từ cuối, giữ khoảng trắng chuẩn AMLL)."""
    parsed: list[dict] = []
    for w in valid_words:
        w_text = _yaml_text_of(w)
        if not w_text:
            continue
        wb = _yaml_ms(w, _YAML_START_KEYS, scale_ms=scale_ms)
        we = _yaml_ms(w, _YAML_END_KEYS, scale_ms=scale_ms)
        if we is None and wb is not None:
            wdur = _yaml_ms(w, _YAML_DUR_KEYS, scale_ms=scale_ms)
            if wdur is not None and wdur > 0:
                we = wb + wdur
        join_flag = bool(w.get("join") or w.get("part") or w.get("is_syllable"))
        parsed.append({"text": w_text, "wb": wb, "we": we, "join": join_flag})

    if not parsed:
        return "", line_start, line_end or (line_start + 400.0)

    # Pass 1: điền wb còn thiếu & chuẩn hóa đơn điệu
    prev_wb = line_start
    for idx, item in enumerate(parsed):
        wb = item["wb"]
        if wb is None:
            wb = parsed[idx - 1]["we"] if (idx > 0 and parsed[idx - 1]["we"] is not None) else prev_wb
        if wb < prev_wb:
            wb = prev_wb
        item["wb"] = wb
        prev_wb = wb

    # Pass 2: điền we còn thiếu + xử lý overlap nhẹ giữa từ liền kề
    n = len(parsed)
    for idx, item in enumerate(parsed):
        wb = item["wb"]
        we = item["we"]
        next_wb = parsed[idx + 1]["wb"] if idx + 1 < n else None
        if we is None:
            if next_wb is not None and next_wb > wb:
                we = next_wb
            elif line_end is not None and line_end > wb:
                we = line_end
            elif idx + 1 == n and next_line_start is not None and next_line_start > wb + 60.0:
                we = min(next_line_start - 40.0, wb + 600.0)
            else:
                we = wb + (500.0 if idx + 1 == n else 350.0)
        if next_wb is not None and we > next_wb and next_wb > wb + 30.0:
            we = next_wb
        if we <= wb:
            pad = min(next_wb - wb, 250.0) if (next_wb is not None and next_wb > wb) else 150.0
            we = wb + max(60.0, pad)
        item["we"] = we

    # Pass 3: ghép span + tự chèn khoảng trắng giữa các từ Latin/Việt nếu YAML không có sẵn
    parts: list[str] = []
    for idx, item in enumerate(parsed):
        if idx > 0 and _needs_space_between(parsed[idx - 1]["text"], item["text"], join_flag=item["join"]):
            parts.append(" ")
        parts.append(
            f'<span begin="{_fmt_ttml_time(item["wb"] / 1000.0)}" '
            f'end="{_fmt_ttml_time(item["we"] / 1000.0)}">{xml_escape(item["text"])}</span>'
        )
    return "".join(parts), parsed[0]["wb"], max(it["we"] for it in parsed)


def yaml_lyrics_to_ttml(text: str) -> str:
    """Chuyển đổi định dạng lời bài hát YAML (word-by-word, line-by-line, bg vocal, dịch/phiên âm, section) sang AMLL TTML chuẩn."""
    if not text:
        return ""
    s = text.lstrip("\ufeff").strip()
    if not s or s.startswith("<") or s.startswith("{"):
        return ""
    # Nhanh chóng bỏ qua văn bản không có dấu hiệu YAML cấu trúc
    if ":" not in s:
        return ""
    try:
        import yaml
        doc = yaml.safe_load(s)
    except Exception:
        return ""

    meta: dict = {}
    raw_lines_obj = None
    if isinstance(doc, dict):
        meta = doc.get("metadata") if isinstance(doc.get("metadata"), dict) else {}
        raw_lines_obj = doc.get("lines") if isinstance(doc.get("lines"), list) else doc.get("lyrics")
    elif isinstance(doc, list):
        raw_lines_obj = doc

    if not isinstance(raw_lines_obj, list):
        return ""

    raw_lines = [ln for ln in raw_lines_obj if isinstance(ln, dict)]
    if not raw_lines:
        return ""

    scale_ms = _detect_yaml_time_scale(raw_lines)

    # Suy luận line_start (nếu thiếu thì lấy từ từ đầu tiên) và sắp xếp ổn định theo thời gian
    prepared: list[tuple[float, int, dict]] = []
    for orig_idx, ln in enumerate(raw_lines):
        ls = _yaml_ms(ln, _YAML_START_KEYS, scale_ms=scale_ms)
        if ls is None:
            words = _yaml_words_of(ln)
            w_starts = [ws for ws in (_yaml_ms(w, _YAML_START_KEYS, scale_ms=scale_ms) for w in words) if ws is not None]
            if w_starts:
                ls = min(w_starts)
        if ls is None:
            continue
        prepared.append((ls, orig_idx, ln))

    if not prepared:
        return ""

    prepared.sort(key=lambda t: (t[0], t[1]))

    from xml.sax.saxutils import escape as xml_escape

    has_any_words = False
    max_end_ms = 0.0
    # Nhóm các câu theo section/songPart để xuất <div itunes:songPart="...">
    sections: list[tuple[str, list[str]]] = []
    line_counter = 0

    for idx, (line_start, _orig_idx, ln) in enumerate(prepared):
        next_line_start = None
        for nxt_start, _, _ in prepared[idx + 1 :]:
            if nxt_start > line_start:
                next_line_start = nxt_start
                break

        line_end = _yaml_ms(ln, _YAML_END_KEYS, scale_ms=scale_ms)
        if line_end is None:
            ldur = _yaml_ms(ln, _YAML_DUR_KEYS, scale_ms=scale_ms)
            if ldur is not None and ldur > 0:
                line_end = line_start + ldur

        valid_words = _yaml_words_of(ln)
        inner_html = ""
        if valid_words:
            has_any_words = True
            spans_html, first_wb, last_we = _build_word_spans(
                valid_words, line_start, line_end, next_line_start, scale_ms, xml_escape
            )
            inner_html = spans_html
            line_start = min(line_start, first_wb)
            line_end = max(line_end, last_we) if line_end is not None else last_we
        else:
            line_text = _yaml_text_of(ln).strip()
            if not line_text:
                continue
            inner_html = xml_escape(line_text)
            if line_end is None:
                line_end = min(next_line_start, line_start + 8000.0) if next_line_start else (line_start + 3500.0)

        # Hỗ trợ background vocal (ttm:role="x-bg")
        bg_obj = ln.get("bg") or ln.get("background") or ln.get("background_vocal") or ln.get("bg_words")
        if bg_obj:
            bg_html = ""
            bg_begin = line_start
            bg_end = line_end
            if isinstance(bg_obj, list):
                bg_words = [w for w in bg_obj if isinstance(w, dict) and _yaml_text_of(w)]
                if bg_words:
                    has_any_words = True
                    bg_html, bg_begin, bg_end = _build_word_spans(
                        bg_words, line_start, line_end, next_line_start, scale_ms, xml_escape
                    )
            elif isinstance(bg_obj, dict):
                bg_words = _yaml_words_of(bg_obj)
                bg_s = _yaml_ms(bg_obj, _YAML_START_KEYS, scale_ms=scale_ms) or line_start
                bg_e = _yaml_ms(bg_obj, _YAML_END_KEYS, scale_ms=scale_ms)
                if bg_words:
                    has_any_words = True
                    bg_html, bg_begin, bg_end = _build_word_spans(
                        bg_words, bg_s, bg_e, next_line_start, scale_ms, xml_escape
                    )
                else:
                    bg_txt = _yaml_text_of(bg_obj).strip()
                    if bg_txt:
                        bg_html = xml_escape(bg_txt)
                        bg_begin = bg_s
                        bg_end = bg_e if (bg_e is not None and bg_e > bg_s) else max(line_end, bg_s + 400.0)
            elif isinstance(bg_obj, str) and bg_obj.strip():
                bg_html = xml_escape(bg_obj.strip())
            if bg_html:
                inner_html += (
                    f'<span ttm:role="x-bg" begin="{_fmt_ttml_time(bg_begin / 1000.0)}" '
                    f'end="{_fmt_ttml_time(bg_end / 1000.0)}">{bg_html}</span>'
                )
                line_end = max(line_end, bg_end)

        # Hỗ trợ dịch & phiên âm inline chuẩn AMLL
        trans_txt = str(ln.get("translation") or ln.get("trans") or "").strip()
        if trans_txt:
            inner_html += f'<span ttm:role="x-translation">{xml_escape(trans_txt)}</span>'
        roman_txt = str(
            ln.get("romanization") or ln.get("romaji") or ln.get("pinyin") or ln.get("transliteration") or ""
        ).strip()
        if roman_txt:
            inner_html += f'<span ttm:role="x-roman">{xml_escape(roman_txt)}</span>'

        if line_end <= line_start:
            line_end = line_start + 400.0
        max_end_ms = max(max_end_ms, line_end)

        agent = _normalize_yaml_agent(ln.get("agent") or ln.get("singer") or ln.get("voice") or ("v2" if ln.get("opposite") else "v1"))
        line_counter += 1
        p_xml = (
            f'      <p begin="{_fmt_ttml_time(line_start / 1000.0)}" end="{_fmt_ttml_time(line_end / 1000.0)}" '
            f'ttm:agent="{agent}" itunes:key="L{line_counter}">{inner_html}</p>'
        )

        part_name = str(ln.get("part") or ln.get("section") or ln.get("song_part") or "").strip()
        if not sections or sections[-1][0] != part_name:
            sections.append((part_name, [p_xml]))
        else:
            sections[-1][1].append(p_xml)

    if not sections:
        return ""

    dur_ms = _yaml_ms(meta, _YAML_DUR_KEYS, scale_ms=scale_ms) or max_end_ms
    dur_ms = max(dur_ms, max_end_ms)
    timing_attr = "Word" if has_any_words else "Line"

    div_blocks: list[str] = []
    for part_name, nodes in sections:
        part_attr = f' itunes:songPart="{xml_escape(part_name)}"' if part_name else ""
        div_blocks.append(f"    <div{part_attr}>\n" + "\n".join(nodes) + "\n    </div>")

    return (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        f'<tt xmlns="http://www.w3.org/ns/ttml" xmlns:ttm="http://www.w3.org/ns/ttml#metadata" '
        f'xmlns:itunes="http://music.apple.com/lyric-ttml-internal" itunes:timing="{timing_attr}">\n'
        '  <head><metadata><ttm:agent type="person" xml:id="v1"/><ttm:agent type="person" xml:id="v2"/></metadata></head>\n'
        f'  <body dur="{_fmt_ttml_time(dur_ms / 1000.0)}">\n'
        + "\n".join(div_blocks)
        + "\n  </body>\n</tt>\n"
    )


def zing_lyrics_json_to_ttml(parsed: object) -> str:
    """Chuyển JSON karaoke của Zing MP3 ({data:{sentences:[...]}} hoặc {sentences:[...]}) sang AMLL TTML Word-by-Word."""
    if not isinstance(parsed, dict):
        return ""
    container = parsed.get("data") if isinstance(parsed.get("data"), dict) else parsed
    raw_sentences = container.get("sentences")
    if not isinstance(raw_sentences, list) or not raw_sentences:
        return ""

    # Pre-collect valid word lists so zero-duration final words can be padded safely without overlapping next line.
    cleaned_lines: list[list[dict]] = []
    for sent in raw_sentences:
        if not isinstance(sent, dict):
            continue
        words = sent.get("words")
        if not isinstance(words, list):
            continue
        valid = [
            w for w in words
            if isinstance(w, dict)
            and str(w.get("data") or "").strip()
            and w.get("startTime") is not None
        ]
        if valid:
            cleaned_lines.append(valid)
    if not cleaned_lines:
        return ""

    p_nodes: list[str] = []
    max_end_ms = 0
    for idx, words in enumerate(cleaned_lines):
        next_line_start: int | None = None
        if idx + 1 < len(cleaned_lines):
            try:
                next_line_start = int(round(float(cleaned_lines[idx + 1][0]["startTime"])))
            except (TypeError, ValueError):
                next_line_start = None

        spans: list[str] = []
        line_start_ms: int | None = None
        line_end_ms = 0
        prev_end_ms = 0
        last_i = len(words) - 1

        for wi, w in enumerate(words):
            txt = str(w.get("data") or "").strip()
            if not txt:
                continue
            try:
                wb = int(round(float(w["startTime"])))
                raw_we = w.get("endTime")
                we = int(round(float(raw_we))) if raw_we is not None else wb
            except (TypeError, ValueError):
                continue

            if wi > 0 and wb < prev_end_ms:
                wb = prev_end_ms

            if we <= wb:
                if wi < last_i:
                    try:
                        nxt_wb = int(round(float(words[wi + 1]["startTime"])))
                        we = max(wb + 60, nxt_wb)
                    except (TypeError, ValueError):
                        we = wb + 200
                elif next_line_start is not None and next_line_start > wb + 60:
                    we = min(wb + 350, next_line_start - 20)
                else:
                    we = wb + 350

            if line_start_ms is None:
                line_start_ms = wb
            line_end_ms = max(line_end_ms, we)
            prev_end_ms = we
            max_end_ms = max(max_end_ms, we)

            display_txt = f"{txt} " if wi < last_i else txt
            safe_txt = (
                display_txt.replace("&", "&amp;")
                .replace("<", "&lt;")
                .replace(">", "&gt;")
            )
            spans.append(
                f'<span begin="{_fmt_ttml_time(wb / 1000.0)}" end="{_fmt_ttml_time(we / 1000.0)}">{safe_txt}</span>'
            )

        if spans and line_start_ms is not None:
            p_nodes.append(
                f'      <p begin="{_fmt_ttml_time(line_start_ms / 1000.0)}" '
                f'end="{_fmt_ttml_time(line_end_ms / 1000.0)}" '
                f'ttm:agent="v1" itunes:key="L{idx + 1}">{"".join(spans)}</p>'
            )

    if not p_nodes:
        return ""

    return (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<tt xmlns="http://www.w3.org/ns/ttml" xmlns:ttm="http://www.w3.org/ns/ttml#metadata" '
        'xmlns:itunes="http://music.apple.com/lyric-ttml-internal" itunes:timing="Word">\n'
        '  <head><metadata><ttm:agent type="person" xml:id="v1"/></metadata></head>\n'
        f'  <body dur="{_fmt_ttml_time(max_end_ms / 1000.0)}"><div>\n'
        + "\n".join(p_nodes)
        + "\n  </div></body>\n</tt>\n"
    )


def extract_ttml_from_input(text: str) -> str:
    """Chuẩn hóa & trích xuất chuỗi XML TTML (hỗ trợ cả file có BOM, JSON Apple Music/Zing MP3, hoặc YAML word-by-word)."""
    if not text:
        return ""
    s = text.lstrip("\ufeff").strip()
    if not s:
        return ""
    if s.startswith("{") or s.startswith("["):
        try:
            parsed = json.loads(s)
            zing_ttml = zing_lyrics_json_to_ttml(parsed)
            if zing_ttml:
                return zing_ttml
            found = _find_ttml_in_json(parsed)
            if found:
                s = found.lstrip("\ufeff").strip()
        except Exception:
            pass
    if re.search(r"<\s*(?:\?xml|tt\b)", s, re.IGNORECASE):
        return s
    yaml_ttml = yaml_lyrics_to_ttml(s)
    if yaml_ttml:
        return yaml_ttml
    return ""


def is_ttml_content(text: str) -> bool:
    return bool(extract_ttml_from_input(text))


def _fmt_ttml_time(seconds: float) -> str:
    seconds = max(0.0, float(seconds))
    total_ms = int(round(seconds * 1000))
    m, rem_ms = divmod(total_ms, 60_000)
    s, ms = divmod(rem_ms, 1000)
    return f"{m}:{s:02d}.{ms:03d}" if m > 0 else f"{s}.{ms:03d}"


def _clean_artist_variants(artist_name: str) -> list[str]:
    """Tạo biến thể tên ca sĩ sạch (bỏ - Topic / Official / VEVO, thử thêm ca sĩ chính khi nhiều nghệ sĩ)."""
    a = re.sub(r"(?i)\s*-\s*topic$", "", artist_name or "").strip()
    a = re.sub(r"(?i)\b(official|vevo|music|entertainment|records|channel)\b", "", a).strip(" -_|")
    out: list[str] = []
    if a:
        out.append(a)
    primary = re.split(r"(?i)\s*(?:,|&|feat\.?|ft\.?|x\s+)\s*", a)[0].strip() if a else ""
    if primary and primary not in out:
        out.append(primary)
    if "" not in out:
        out.append("")
    return out


def ttml_has_word_spans(ttml_text: str) -> bool:
    """Return True when the TTML has timed spans inside lyric lines."""
    raw = (ttml_text or "").lstrip("\ufeff").strip()
    if not raw:
        return False
    try:
        try:
            root = ET.fromstring(raw)
        except ET.ParseError:
            # Auto-patch missing standard TTML namespaces (e.g. lrc.red uses itunes:key without xmlns:itunes)
            m = re.search(r"<tt\b([^>]*)>", raw, flags=re.IGNORECASE)
            if not m:
                return False
            attrs = m.group(1)
            inject = []
            for pfx, uri in (
                ("ttm", "http://www.w3.org/ns/ttml#metadata"),
                ("itunes", "http://music.apple.com/lyric-ttml-internal"),
                ("ttp", "http://www.w3.org/ns/ttml#parameter"),
                ("lrc", "http://lrc.red/lyric-ttml-internal"),
            ):
                if f"{pfx}:" in raw and not re.search(rf"\bxmlns:{pfx}\s*=", attrs):
                    inject.append(f' xmlns:{pfx}="{uri}"')
            patched = raw[: m.end() - 1] + "".join(inject) + raw[m.end() - 1 :] if inject else raw
            root = ET.fromstring(patched)
        for p in root.iter():
            if not (p.tag.endswith("}p") or p.tag == "p"):
                continue
            # TTML may wrap timed word spans in another inline element; inspect
            # all descendants instead of only the paragraph's direct children.
            for el in p.iter():
                if el is p:
                    continue
                if (el.tag.endswith("}span") or el.tag == "span") and el.attrib.get("begin"):
                    return True
    except Exception:
        pass
    return False


_VERSION_WORDS = frozenset({
    "live", "remix", "remixed", "mix", "acoustic", "unplugged", "instrumental",
    "karaoke", "cappella", "acapella", "demo", "edit", "version", "cover",
    "sped", "slowed", "reverb", "nightcore", "lofi", "orchestral", "extended",
})
_ISRC_RE = re.compile(r"^[A-Z]{2}[A-Z0-9]{3}\d{7}$")
_ENHANCED_LRC_WORD_RE = re.compile(r"<\d{1,2}:\d{2}(?:\.\d{1,3})?>")
_LRCLIB_NOISE_RE = re.compile(
    r"\s*[\(\[]\s*(?:feat\.?|ft\.?|featuring|with|prod\.?|produced by|official|lyrical|video|audio|music video|visualizer|mv|hd|4k|hq|full song)[^\)\]]*[\)\]]"
    r"|\s*\b(?:official\s+(?:music\s+)?(?:video|audio)|lyrical(?:\s+video)?|full\s+song|4k\s+video|hd\s+video|music\s+video)\b",
    re.IGNORECASE,
)


def _extract_version_words(title: str) -> set[str]:
    """Tách các từ khóa phiên bản (live, remix, acoustic, slowed, sped...) trong ngoặc hoặc sau dấu ' - '."""
    raw = str(title or "")
    bracket_parts = re.findall(r"[\(\[]([^\)\]]*)[\)\]]", raw)
    tail = raw.split(" - ", 1)[1] if " - " in raw else ""
    combined = _netease_norm(" ".join(bracket_parts) + " " + tail)
    return {w for w in combined.split() if w in _VERSION_WORDS}


def _lrclib_clean(text: str) -> str:
    s = str(text or "").strip()
    s = _LRCLIB_NOISE_RE.sub(" ", s)
    s = s.split(" | ", 1)[0]
    s = re.sub(r"\s+", " ", s).strip(" -|")
    return s or str(text or "").strip()


def _lyricsplus_to_ttml(lines: list[dict], duration: int = 0, metadata: dict | None = None) -> str:
    """Dựng TTML giữ nguyên cả mốc begin/end, song ca (v1/v2) và giọng bè (x-bg) từ LyricsPlus."""
    p_lines: list[str] = []
    max_t = float(duration or 0)
    has_v2 = False
    first_singer: str | None = None
    agents_meta = (metadata or {}).get("agents") if isinstance(metadata, dict) else {}
    agent_types: dict[str, str] = {}
    if isinstance(agents_meta, dict):
        for aid, ainfo in agents_meta.items():
            if isinstance(ainfo, dict) and ainfo.get("type"):
                agent_types[str(ainfo.get("alias") or aid)] = str(ainfo.get("type"))

    for idx, item in enumerate(lines, start=1):
        if not isinstance(item, dict):
            continue
        syls = item.get("syllabus") or []
        if not syls:
            continue
        st_line = float(item.get("time") or 0) / 1000.0
        dur_line = float(item.get("duration") or 0) / 1000.0
        elem = item.get("element")
        is_line_bg = False
        agent_id = "v1"
        if isinstance(elem, dict):
            is_line_bg = bool(elem.get("isBackground") or elem.get("background"))
            singer = str(elem.get("singer") or "").strip()
            if singer:
                if first_singer is None:
                    first_singer = singer
                if singer != first_singer or agent_types.get(singer) == "other" or singer.lower() in ("v2", "opposite", "right"):
                    agent_id = "v2"
                    has_v2 = True
        elif isinstance(elem, list):
            low_tags = {str(t).lower() for t in elem}
            if low_tags & {"opposite", "right", "v2"}:
                agent_id = "v2"
                has_v2 = True
            if low_tags & {"background", "bg", "x-bg"}:
                is_line_bg = True

        main_spans: list[str] = []
        bg_spans: list[str] = []
        l_start: float | None = None
        l_end: float | None = None
        bg_start: float | None = None
        bg_end: float | None = None

        for s_i, sy in enumerate(syls):
            if not isinstance(sy, dict):
                continue
            sy_txt = str(sy.get("text") or "")
            if not sy_txt:
                continue
            ws = float(sy.get("time") or (st_line * 1000.0)) / 1000.0
            wdur = float(sy.get("duration") or 0) / 1000.0
            if wdur > 0.01:
                we = ws + wdur
            elif s_i + 1 < len(syls) and isinstance(syls[s_i + 1], dict) and syls[s_i + 1].get("time"):
                we = max(ws + 0.06, float(syls[s_i + 1]["time"]) / 1000.0)
            else:
                we = max(ws + 0.15, st_line + dur_line if dur_line > 0 else ws + 0.35)
            if l_start is None:
                l_start = ws
            l_end = max(l_end or we, we)
            max_t = max(max_t, we)
            span_html = f'<span begin="{_fmt_ttml_time(ws)}" end="{_fmt_ttml_time(we)}">{xml_escape(sy_txt)}</span>'
            if sy.get("isBackground") or sy.get("background"):
                bg_start = ws if bg_start is None else min(bg_start, ws)
                bg_end = max(bg_end or we, we)
                bg_spans.append(span_html)
            else:
                main_spans.append(span_html)

        if (main_spans or bg_spans) and l_start is not None:
            l_end = max(l_end or (l_start + 0.2), st_line + dur_line) if dur_line > 0 else (l_end or l_start + 0.2)
            inner = "".join(main_spans)
            if bg_spans and bg_start is not None:
                inner += f'<span ttm:role="x-bg" begin="{_fmt_ttml_time(bg_start)}" end="{_fmt_ttml_time(bg_end or l_end)}">{"".join(bg_spans)}</span>'
            if is_line_bg and main_spans and not bg_spans:
                inner = f'<span ttm:role="x-bg" begin="{_fmt_ttml_time(l_start)}" end="{_fmt_ttml_time(l_end)}">{inner}</span>'
            p_lines.append(
                f'      <p begin="{_fmt_ttml_time(l_start)}" end="{_fmt_ttml_time(l_end)}" '
                f'ttm:agent="{agent_id}" itunes:key="L{idx}">{inner}</p>'
            )
    if not p_lines:
        return ""
    dur_s = _fmt_ttml_time(max(1.0, max_t))
    agents_xml = '<ttm:agent type="person" xml:id="v1"/>' + ('<ttm:agent type="other" xml:id="v2"/>' if has_v2 else "")
    return (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<tt xmlns="http://www.w3.org/ns/ttml" xmlns:ttm="http://www.w3.org/ns/ttml#metadata" '
        'xmlns:itunes="http://music.apple.com/lyric-ttml-internal" itunes:timing="Word">\n'
        f'  <head><metadata>{agents_xml}</metadata></head>\n'
        f'  <body dur="{dur_s}"><div>\n'
        + "\n".join(p_lines)
        + "\n  </div></body>\n</tt>\n"
    )


def fetch_unison(track_name: str, artist_name: str, duration: int, video_id: str = "", album: str = "") -> tuple[str, bool]:
    """Lấy lời Word-by-Word (TTML hoặc Enhanced LRC) từ Unison (unison.boidu.dev + unison.betterlyrics.org).
    Hỗ trợ tra theo video_id trước, nếu miss tự fallback sang song + artist + album + duration (không cần video_id)."""
    hosts = (
        "https://unison.boidu.dev/lyrics",
        "https://unison.betterlyrics.org/lyrics",
    )
    clean_a = (_clean_artist_variants(artist_name) or [""])[0]
    param_attempts: list[dict[str, str]] = []
    base_params: dict[str, str] = {"song": track_name, "artist": clean_a}
    if duration > 0:
        base_params["duration"] = str(int(duration))
    if album:
        base_params["album"] = album
    if video_id and len(video_id) == 11:
        param_attempts.append({"v": video_id, **base_params})
    if track_name:
        param_attempts.append(base_params)

    fallback_line = ""
    headers = {"User-Agent": "PersonalKaraokeLocal/1.0", "Accept": "application/json"}
    for params in param_attempts:
        for host in hosts:
            try:
                resp = requests.get(host, params=params, headers=headers, timeout=6)
                if resp.status_code != 200:
                    continue
                data = resp.json()
                if not isinstance(data, dict) or not data.get("success"):
                    continue
                payload = data.get("data") or {}
                raw_text = str(payload.get("lyrics") or "").strip()
                if not raw_text:
                    continue
                fmt = str(payload.get("format") or "").strip().lower()
                sync_type = str(payload.get("syncType") or "").strip().lower()
                if sync_type == "plain":
                    continue
                ttml = extract_ttml_from_input(raw_text) if (fmt == "ttml" or "<tt" in raw_text[:400].lower()) else ""
                if ttml:
                    if ttml_has_word_spans(ttml):
                        logger.info("[Lyrics] Tìm thấy Word-by-Word TTML từ Unison (%s)", host)
                        return ttml, True
                    if not fallback_line:
                        fallback_line = ttml
                    continue
                if _ENHANCED_LRC_WORD_RE.search(raw_text):
                    logger.info("[Lyrics] Tìm thấy Word-by-Word Enhanced LRC từ Unison (%s)", host)
                    return raw_text, True
                if re.search(r"\[\d{1,2}:\d{2}", raw_text) and not fallback_line:
                    fallback_line = raw_text
            except Exception as e:
                logger.debug("[Unison Error] %s: %s", host, e)
    if fallback_line:
        return fallback_line, False
    return "", False


def fetch_lyricsplus(
    track_name: str,
    artist_name: str,
    duration: int,
    isrc: str = "",
    album: str = "",
) -> tuple[str, bool]:
    """Lấy lời từ LyricsPlus (2 mirror sống từ BitChord-PC: lyricsplus.prjktla.my.id & lyricsplus.binimum.org).
    Hỗ trợ truyền ISRC + bảo toàn song ca (v1/v2) & bè (x-bg)."""
    mirrors = (
        "https://lyricsplus.prjktla.my.id",
        "https://lyricsplus.binimum.org",
    )
    fallback_line = ""
    for a_var in _clean_artist_variants(artist_name)[:2]:
        params = {
            "title": track_name,
            "artist": a_var,
            "source": "apple,lyricsplus,musixmatch-word,musixmatch,spotify",
        }
        if duration > 0:
            params["duration"] = str(int(duration))
        if album:
            params["album"] = album
        if isrc and _ISRC_RE.match(isrc.strip().upper()):
            params["isrc"] = isrc.strip().upper()

        for base in mirrors:
            try:
                resp = requests.get(
                    f"{base}/v2/lyrics/get",
                    params=params,
                    headers={"User-Agent": "PersonalKaraokeLocal/1.0"},
                    timeout=4.5,
                )
                if resp.status_code != 200:
                    continue
                data = resp.json()
                lines = data.get("lyrics") or []
                if not lines:
                    continue

                has_word = any(isinstance(it.get("syllabus"), list) and len(it.get("syllabus")) > 0 for it in lines if isinstance(it, dict))
                if has_word:
                    ttml = _lyricsplus_to_ttml(lines, duration, metadata=data.get("metadata"))
                    if ttml:
                        logger.info("[Lyrics] Tìm thấy Word-by-Word TTML từ LyricsPlus (%s)", base)
                        return ttml, True

                out_lines = []
                for item in lines:
                    if not isinstance(item, dict):
                        continue
                    line_ts = _fmt_lrc_time(float(item.get("time") or 0) / 1000.0)
                    text = (item.get("text") or "").strip()
                    if text:
                        out_lines.append(f"[{line_ts}] {text}")
                if out_lines and not fallback_line:
                    fallback_line = "\n".join(out_lines)
                break
            except Exception as e:
                logger.debug("[LyricsPlus Error] %s: %s", base, e)
    if fallback_line:
        logger.info("[Lyrics] Tìm thấy Line-by-Line từ LyricsPlus")
        return fallback_line, False
    return "", False


# BetterLyrics mirrors (official API primary + boidu.dev fallback).
# Check the more specific key first: "qq/getLyrics" before "getLyrics".
_BETTERLYRICS_MIRRORS = {
    "qq/getLyrics": [
        "https://lyrics-api.boidu.dev/qq/getLyrics",
        "https://lyrics.api.dacubeking.com/lyrics",
    ],
    "getLyrics": [
        "https://api.betterlyrics.org/getLyrics",
        "https://lyrics-api.boidu.dev/getLyrics",
    ],
}


def _query_betterlyrics_endpoint(
    endpoint_url: str,
    track_name: str,
    artist_name: str,
    duration: int,
    label: str,
    album: str = "",
    video_id: str = "",
) -> tuple[str, bool]:
    """Gọi BetterLyrics (api.betterlyrics.org/getLyrics) hoặc BetterLyrics Portato/Potato (/qq/getLyrics).
    Có thể đặt BETTERLYRICS_API_KEY để lấy lời chưa có trong cache (X-API-Key)."""
    api_key = os.getenv("BETTERLYRICS_API_KEY", "").strip()

    mirrors = next(
        (urls for key, urls in _BETTERLYRICS_MIRRORS.items() if key in endpoint_url),
        [endpoint_url],
    )

    for a_var in _clean_artist_variants(artist_name)[:2]:
        if not a_var:
            continue
        params: dict[str, str] = {"s": track_name, "a": a_var}
        if album:
            params["al"] = album
        if duration > 0:
            params["d"] = str(duration)
        if video_id:
            params["videoId"] = video_id

        for mirror_url in mirrors:
            headers = {"User-Agent": "PersonalKaraokeLocal/1.0"}
            # Send the key only to the official API, never to third-party mirrors.
            if api_key and "api.betterlyrics.org" in mirror_url:
                headers["X-API-Key"] = api_key
            try:
                resp = requests.get(mirror_url, params=params, headers=headers, timeout=8)
                if resp.status_code != 200:
                    continue
                body_txt = resp.text.strip()
                if not body_txt:
                    continue
                ttml_str = ""
                lrc_str = ""
                if body_txt.startswith("{"):
                    data = resp.json()
                    ttml_str = extract_ttml_from_input(data.get("ttml") or data.get("lyrics") or "")
                    if not ttml_str:
                        cand = data.get("lrc") or data.get("lyrics") or data.get("syncedLyrics") or ""
                        if isinstance(cand, str) and cand.strip():
                            lrc_str = cand.strip()
                else:
                    ttml_str = extract_ttml_from_input(body_txt)
                    if not ttml_str:
                        lrc_str = body_txt

                if ttml_str:
                    is_w = ttml_has_word_spans(ttml_str)
                    logger.info(f"[Lyrics] Tìm thấy TTML từ {label} | word_sync={is_w}")
                    return ttml_str, is_w
                if lrc_str:
                    is_w = bool(re.search(r"<\d{1,2}:\d{2}(?:\.\d{1,3})?>", lrc_str))
                    logger.info(f"[Lyrics] Tìm thấy LRC từ {label} | word_sync={is_w}")
                    return lrc_str, is_w
            except Exception as e:
                logger.warning(f"[{label} Error ({mirror_url})]: {e}")
    return "", False


def fetch_betterlyrics(
    track_name: str,
    artist_name: str,
    duration: int,
    album: str = "",
    video_id: str = "",
) -> tuple[str, bool]:
    """Lấy lời Word-by-Word TTML từ BetterLyrics (api.betterlyrics.org/getLyrics)."""
    return _query_betterlyrics_endpoint(
        "https://api.betterlyrics.org/getLyrics",
        track_name,
        artist_name,
        duration,
        "BetterLyrics",
        album=album,
        video_id=video_id,
    )


def fetch_betterlyrics_potato(track_name: str, artist_name: str, duration: int) -> tuple[str, bool]:
    """Lấy lời Word-by-Word từ BetterLyrics Portato/Potato (QQ Music relay trên boidu.dev/qq/getLyrics)."""
    return _query_betterlyrics_endpoint(
        "https://lyrics-api.boidu.dev/qq/getLyrics", track_name, artist_name, duration, "BetterLyrics Potato"
    )


def fetch_binilyrics(track_name: str, artist_name: str, duration: int) -> tuple[str, bool]:
    """Lấy lời TTML Word-by-Word từ BiniLyrics (lyrics-api.binimum.org)."""
    headers = {"User-Agent": "PersonalKaraokeLocal/1.0 (https://localhost; contact@localhost)"}
    fallback_line = ""
    try:
        results = []
        for a_var in _clean_artist_variants(artist_name)[:2]:
            params = {"track": track_name}
            if a_var:
                params["artist"] = a_var
            resp = requests.get("https://lyrics-api.binimum.org/", params=params, headers=headers, timeout=5)
            if resp.status_code == 200:
                results = resp.json().get("results") or []
                if results:
                    break
        if not results:
            return "", False

        # Ưu tiên kết quả timing_type == "word" và sát thời lượng nhất
        results.sort(
            key=lambda x: (
                0 if str(x.get("timing_type") or "").lower() == "word" else 1,
                abs((x.get("duration") or 0) - duration) if duration > 0 else 0,
            )
        )
        for item in results[:2]:
            lurl = str(item.get("lyricsUrl") or "").strip()
            if not lurl:
                continue
            r2 = requests.get(lurl, headers=headers, timeout=5)
            if r2.status_code != 200 or not r2.text.strip():
                continue
            raw = r2.text.strip()
            ttml = extract_ttml_from_input(raw)
            if ttml:
                is_w = ttml_has_word_spans(ttml)
                if is_w:
                    logger.info("[Lyrics] Tìm thấy Word-by-Word TTML từ BiniLyrics")
                    return ttml, True
                if not fallback_line:
                    fallback_line = ttml
            elif not fallback_line:
                fallback_line = raw
    except Exception as e:
        logger.warning(f"[BiniLyrics Error] {e}")
    if fallback_line:
        logger.info("[Lyrics] Tìm thấy Line-by-Line từ BiniLyrics")
        return fallback_line, False
    return "", False


def identify_isrc_via_binilyrics(
    track_name: str,
    artist_name: str,
    duration: int,
    album: str = "",
) -> tuple[str, str]:
    """Tra nhanh ISRC + lyricsUrl từ BiniLyrics (timeout 2.5s) để dùng chung cho lrc.red & LyricsPlus."""
    headers = {"User-Agent": "PersonalKaraokeLocal/1.0 (https://localhost; contact@localhost)"}
    try:
        clean_a = (_clean_artist_variants(artist_name) or [""])[0]
        params: dict[str, str] = {"track": track_name}
        if clean_a:
            params["artist"] = clean_a
        if album:
            params["album"] = album
        if duration > 0:
            params["duration"] = str(int(duration))
        resp = requests.get("https://lyrics-api.binimum.org/", params=params, headers=headers, timeout=2.5)
        if resp.status_code != 200:
            return "", ""
        results = resp.json().get("results") or []
        if not results:
            return "", ""
        results.sort(
            key=lambda x: (
                0 if str(x.get("timing_type") or "").lower() == "word" else 1,
                abs((x.get("duration") or 0) - duration) if duration > 0 else 0,
            )
        )
        top = results[0] if isinstance(results[0], dict) else {}
        isrc = str(top.get("isrc") or "").strip().upper()
        if not _ISRC_RE.match(isrc):
            isrc = ""
        lurl = str(top.get("lyricsUrl") or "").strip()
        return isrc, lurl
    except Exception:
        return "", ""


def fetch_lrcred(track_name: str, artist_name: str, duration: int, isrc: str = "") -> tuple[str, bool]:
    """Lấy lời từ lrc.red — ưu tiên ISRC trực tiếp, hỗ trợ TTML, YAML/YML và LRC, lọc VERSION_WORDS."""
    headers = {"User-Agent": "PersonalKaraokeLocal/1.0 (https://localhost; contact@localhost)"}
    wanted_ver = _extract_version_words(track_name)
    try:
        if isrc and _ISRC_RE.match(isrc.strip().upper()):
            code = isrc.strip().upper()
            ttml_resp = requests.get(f"https://lrc.red/s/{code}.ttml", headers=headers, timeout=5)
            if ttml_resp.status_code == 200 and ttml_resp.text.strip():
                raw_ttml = ttml_resp.text.strip()
                if ttml_has_word_spans(raw_ttml):
                    logger.info("[Lyrics] Tìm thấy Word-by-Word TTML từ lrc.red (ISRC=%s)", code)
                    return raw_ttml, True
        queries: list[str] = []
        for a_var in _clean_artist_variants(artist_name):
            q = f"{track_name} {a_var}".strip()
            if q and q not in queries:
                queries.append(q)
        title_only = (track_name or "").strip()
        if title_only and title_only not in queries:
            queries.append(title_only)

        seen_isrcs: set[str] = set()
        fallback_lrc = ""
        for q in queries:
            resp = requests.get("https://lrc.red/search.json", params={"q": q}, headers=headers, timeout=5)
            if resp.status_code != 200:
                continue
            hits = resp.json().get("hits") or []
            if not hits:
                continue
            hits = [
                h for h in hits
                if isinstance(h, dict) and _extract_version_words(str(h.get("title") or "")) == wanted_ver
            ]
            if not hits:
                continue
            if duration > 0:
                hits.sort(key=lambda x: abs((x.get("duration") or 0) - duration))

            for hit in hits[:3]:
                hit_isrc = str(hit.get("isrc") or "").strip()
                if not hit_isrc or hit_isrc in seen_isrcs:
                    continue
                seen_isrcs.add(hit_isrc)

                # 1) TTML (Word-by-Word ưu tiên cao nhất)
                ttml_resp = requests.get(f"https://lrc.red/s/{hit_isrc}.ttml", headers=headers, timeout=5)
                if ttml_resp.status_code == 200 and ttml_resp.text.strip():
                    raw_ttml = ttml_resp.text.strip()
                    if ttml_has_word_spans(raw_ttml):
                        logger.info("[Lyrics] Tìm thấy Word-by-Word TTML gốc từ lrc.red")
                        return raw_ttml, True
                    if not fallback_lrc:
                        fallback_lrc = raw_ttml

                # 2) YAML / YML (chuyển sang AMLL TTML bằng yaml_lyrics_to_ttml)
                for yext in ("yaml", "yml"):
                    y_resp = requests.get(f"https://lrc.red/s/{hit_isrc}.{yext}", headers=headers, timeout=5)
                    if y_resp.status_code == 200 and y_resp.text.strip():
                        conv = yaml_lyrics_to_ttml(y_resp.text)
                        if conv:
                            if ttml_has_word_spans(conv):
                                logger.info("[Lyrics] Tìm thấy Word-by-Word YAML (.%s) từ lrc.red", yext)
                                return conv, True
                            if not fallback_lrc:
                                fallback_lrc = conv
                            break

                # 3) LRC line-by-line fallback
                if not fallback_lrc:
                    lrc_resp = requests.get(f"https://lrc.red/s/{hit_isrc}.lrc", headers=headers, timeout=5)
                    if lrc_resp.status_code == 200 and lrc_resp.text.strip():
                        fallback_lrc = lrc_resp.text.strip()

            if fallback_lrc and len(seen_isrcs) >= 2:
                break

        if fallback_lrc:
            logger.info("[Lyrics] Tìm thấy Line-by-Line từ lrc.red")
            return fallback_lrc, False
    except Exception as e:
        logger.warning(f"[lrc.red Error] {e}")
    return "", False


_KRC_XOR_KEY = bytes([64, 71, 97, 119, 94, 50, 116, 71, 81, 54, 49, 45, 206, 210, 110, 105])
_KRC_LINE_RE = re.compile(r"^\[(\d+),(\d+)\](.*)$")
_KRC_WORD_RE = re.compile(r"<(\d+),(\d+),\d+>([^<]*)")
_KRC_CREDIT_RE = re.compile(
    r"(?i)^\s*(?:lyrics\s*by|composed\s*by|written\s*by|produced\s*by|arranged\s*by|词|曲|编曲|制作人|作词|作曲|演唱|混音)\s*[:：]"
)


def _krc_to_ttml(krc_text: str, duration: int = 0) -> tuple[str, bool]:
    """Chuyển lời KuGou .krc (word-by-word ms) thành TTML chuẩn giữ đủ begin & end từng chữ."""
    p_lines: list[str] = []
    max_t = float(duration or 0)
    idx = 0
    for raw in krc_text.splitlines():
        m = _KRC_LINE_RE.match(raw.strip())
        if not m:
            continue
        line_start_ms = int(m.group(1))
        line_dur_ms = int(m.group(2))
        body = m.group(3)
        word_matches = list(_KRC_WORD_RE.finditer(body))
        if not word_matches:
            continue
        plain_line = "".join(wm.group(3) for wm in word_matches).strip()
        if not plain_line:
            continue
        # Bỏ các dòng credit của KuGou (Lyrics by：..., Composed by：...)
        if _KRC_CREDIT_RE.match(plain_line):
            continue
        spans: list[str] = []
        l_start: float | None = None
        l_end: float | None = None
        for wm in word_matches:
            off_ms = int(wm.group(1))
            wdur_ms = int(wm.group(2))
            w_txt = wm.group(3)
            if not w_txt:
                continue
            if w_txt.strip() == "" and spans:
                # Giữ khoảng trắng tự nhiên sau từ trước thay vì tạo span rỗng
                spans[-1] = spans[-1] + w_txt
                continue
            ws = (line_start_ms + off_ms) / 1000.0
            we = (line_start_ms + off_ms + max(40, wdur_ms)) / 1000.0
            if l_start is None:
                l_start = ws
            l_end = max(l_end or we, we)
            max_t = max(max_t, we)
            spans.append(f'<span begin="{_fmt_ttml_time(ws)}" end="{_fmt_ttml_time(we)}">{xml_escape(w_txt)}</span>')
        if spans and l_start is not None:
            idx += 1
            l_end = max(l_end or (l_start + 0.2), (line_start_ms + line_dur_ms) / 1000.0)
            p_lines.append(
                f'      <p begin="{_fmt_ttml_time(l_start)}" end="{_fmt_ttml_time(l_end)}" '
                f'ttm:agent="v1" itunes:key="L{idx}">{"".join(spans).rstrip()}</p>'
            )
    if len(p_lines) < 3:
        return "", False
    dur_s = _fmt_ttml_time(max(1.0, max_t))
    ttml = (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<tt xmlns="http://www.w3.org/ns/ttml" xmlns:ttm="http://www.w3.org/ns/ttml#metadata" '
        'xmlns:itunes="http://music.apple.com/lyric-ttml-internal" itunes:timing="Word">\n'
        '  <head><metadata><ttm:agent type="person" xml:id="v1"/></metadata></head>\n'
        f'  <body dur="{dur_s}"><div>\n'
        + "\n".join(p_lines)
        + "\n  </div></body>\n</tt>\n"
    )
    return ttml, True


def fetch_kugou(track_name: str, artist_name: str, duration: int) -> tuple[str, bool]:
    """Lấy lời Word-by-Word (.krc giải mã XOR+zlib -> TTML) hoặc Line-by-Line (.lrc) từ KuGou."""
    headers = {"User-Agent": "Mozilla/5.0"}
    clean_a = _clean_artist_variants(artist_name)[0]
    keyword = f"{clean_a} - {track_name}".strip(" -") if clean_a else track_name.strip()
    if not keyword:
        return "", False
    try:
        params: dict[str, object] = {"ver": 1, "man": "yes", "client": "mobi", "keyword": keyword}
        if duration > 0:
            params["duration"] = int(duration * 1000)
        resp = requests.get("http://krcs.kugou.com/search", params=params, headers=headers, timeout=5)
        if resp.status_code != 200:
            return "", False
        cands = resp.json().get("candidates") or []
        if not cands:
            return "", False
        if duration > 0:
            cands.sort(key=lambda x: abs((x.get("duration") or 0) - duration * 1000))
        c0 = cands[0]
        if duration > 0 and c0.get("duration") and abs(int(c0["duration"]) / 1000.0 - duration) > 12:
            return "", False
        lid, akey = c0.get("id"), c0.get("accesskey")
        if not lid or not akey:
            return "", False

        # Ưu tiên tải KRC (word-by-word) trước
        dl_krc = requests.get(
            "http://lyrics.kugou.com/download",
            params={"ver": 1, "client": "pc", "id": lid, "accesskey": akey, "fmt": "krc", "charset": "utf8"},
            headers=headers,
            timeout=5,
        )
        if dl_krc.status_code == 200:
            b64 = dl_krc.json().get("content") or ""
            if b64:
                raw = base64.b64decode(b64)
                if len(raw) > 8:
                    enc = raw[4:]
                    dec = bytes(enc[i] ^ _KRC_XOR_KEY[i % 16] for i in range(len(enc)))
                    krc_txt = zlib.decompress(dec).decode("utf-8", errors="replace")
                    ttml, ok_w = _krc_to_ttml(krc_txt, duration)
                    if ok_w and ttml:
                        logger.info("[Lyrics] Tìm thấy Word-by-Word KRC -> TTML từ KuGou")
                        return ttml, True

        # Fallback LRC line-by-line trên KuGou
        dl_lrc = requests.get(
            "http://lyrics.kugou.com/download",
            params={"ver": 1, "client": "pc", "id": lid, "accesskey": akey, "fmt": "lrc", "charset": "utf8"},
            headers=headers,
            timeout=5,
        )
        if dl_lrc.status_code == 200:
            b64 = dl_lrc.json().get("content") or ""
            if b64:
                lrc_txt = base64.b64decode(b64).decode("utf-8", errors="replace").strip()
                if lrc_txt and re.search(r"\[\d{2}:\d{2}", lrc_txt):
                    logger.info("[Lyrics] Tìm thấy Line-by-Line LRC từ KuGou")
                    return lrc_txt, False
    except Exception as e:
        logger.warning(f"[KuGou Error] {e}")
    return "", False


def _find_json_key_recursive(obj, target_key: str):
    if isinstance(obj, dict):
        if target_key in obj:
            return obj[target_key]
        for v in obj.values():
            res = _find_json_key_recursive(v, target_key)
            if res is not None:
                return res
    elif isinstance(obj, list):
        for it in obj:
            res = _find_json_key_recursive(it, target_key)
            if res is not None:
                return res
    return None


def fetch_ytmusic_timed_lyrics(track_name: str, artist_name: str, video_id: str = "") -> str:
    """Lấy lời Line-by-Line đồng bộ thời gian có sẵn trực tiếp trên YouTube Music (ANDROID_MUSIC Innertube)."""
    vid = (video_id or "").strip()
    if len(vid) != 11:
        try:
            from server.ytmusic import search_ytmusic_songs
            q = f"{track_name} {_clean_artist_variants(artist_name)[0]}".strip()
            hits = search_ytmusic_songs(q, limit=1, timeout=4.0) if q else []
            if hits:
                vid = str(hits[0].get("video_id") or "")
        except Exception:
            pass
    if len(vid) != 11:
        return ""

    headers = {
        "User-Agent": "com.google.android.apps.youtube.music/7.27.52 (Linux; U; Android 14) gzip",
        "Content-Type": "application/json",
        "X-YouTube-Client-Name": "21",
        "X-YouTube-Client-Version": "7.27.52",
        "Origin": "https://music.youtube.com",
    }
    ctx = {
        "client": {
            "clientName": "ANDROID_MUSIC",
            "clientVersion": "7.27.52",
            "osName": "Android",
            "osVersion": "14",
            "androidSdkVersion": 34,
            "hl": "vi",
            "gl": "VN",
        }
    }
    try:
        r1 = requests.post(
            "https://music.youtube.com/youtubei/v1/next?prettyPrint=false",
            json={"context": ctx, "videoId": vid},
            headers=headers,
            timeout=5,
        )
        if r1.status_code != 200:
            return ""
        m = re.search(r'"browseId"\s*:\s*"(MPLYt[^"]+)"', r1.text)
        if not m:
            return ""
        r2 = requests.post(
            "https://music.youtube.com/youtubei/v1/browse?prettyPrint=false",
            json={"context": ctx, "browseId": m.group(1)},
            headers=headers,
            timeout=5,
        )
        if r2.status_code != 200:
            return ""
        timed_list = _find_json_key_recursive(r2.json(), "timedLyricsData")
        if not isinstance(timed_list, list) or not timed_list:
            return ""
        out_lines = []
        for entry in timed_list:
            if not isinstance(entry, dict):
                continue
            txt = str(entry.get("lyricLine") or "").strip()
            cue = entry.get("cueRange") or {}
            st_ms = cue.get("startTimeMilliseconds")
            if txt and st_ms is not None:
                out_lines.append(f"[{_fmt_lrc_time(int(st_ms) / 1000.0)}] {txt}")
        if out_lines:
            logger.info(f"[Lyrics] Tìm thấy Line-by-Line sẵn trên YouTube Music ({len(out_lines)} dòng)")
            return "\n".join(out_lines)
    except Exception as e:
        logger.warning(f"[YTM Timed Lyrics Error] {e}")
    return ""


_NETEASE_BASE = "https://music.163.com"
_NETEASE_YRC_LINE_RE = re.compile(r"^\[(\d+),(\d+)\](.*)$")
_NETEASE_YRC_WORD_RE = re.compile(r"\((\d+),(\d+),\d+\)([^\(]*)")
_NETEASE_CREDIT_PREFIXES = (
    "作词", "作曲", "编曲", "制作人", "混音", "母带", "录音", "监制",
    "词：", "曲：", "词:", "曲:", "OP:", "SP:", "出品", "发行",
)


def _netease_norm(text: str) -> str:
    s = unicodedata.normalize("NFKC", text or "").lower()
    s = re.sub(r"[\s\-_~·•.,!?;:'\"()\[\]{}<>《》【】「」『』/\\|&+]+", "", s)
    return s.strip()


def _netease_names(obj: dict) -> list[str]:
    out: list[str] = []
    for key in ("name", "alia", "alias", "tns", "transNames"):
        val = obj.get(key)
        if isinstance(val, str):
            n = _netease_norm(val)
            if n:
                out.append(n)
        elif isinstance(val, list):
            for item in val:
                if isinstance(item, str):
                    n = _netease_norm(item)
                    if n:
                        out.append(n)
    return out


def _netease_is_notice_or_credit(line_text: str) -> bool:
    t = (line_text or "").strip()
    if not t:
        return True
    if "纯音乐，请欣赏" in t or "纯音乐,请欣赏" in t or "版权" in t:
        return True
    for pref in _NETEASE_CREDIT_PREFIXES:
        if t.startswith(pref):
            return True
    return False


def _clean_netease_title(title: str) -> str:
    s = (title or "").strip()
    s = re.sub(r"\s*[\(\[【](?:official\s*(?:music\s*)?video|mv|audio|lyrics?|visualizer|feat\.?[^)\]】]*|ft\.?[^)\]】]*)[\)\]】]", "", s, flags=re.IGNORECASE)
    return s.strip()


def _netease_match_ids(songs: list[dict], title: str, artist: str, duration_ms: int) -> list[int]:
    """Khớp bài hát trên NetEase theo tên/tên phụ, ca sĩ và độ dài (tránh nhầm bản cover).
    Trả về tối đa 3 song ID của cùng bản thu (single + album) để tìm bản có lời từng chữ YRC."""
    if not isinstance(songs, list) or not songs:
        return []
    clean_title = _clean_netease_title(title)
    titles = {_netease_norm(title), _netease_norm(clean_title)}
    titles.discard("")
    # Nếu tiêu đề có dạng "Gốc - Bản dịch", thêm phần trước dấu " - "
    if " - " in title:
        pre = _netease_norm(title.split(" - ", 1)[0])
        if pre:
            titles.add(pre)
    target_artist = _netease_norm(artist.split(",")[0].split("&")[0].split("feat")[0])
    if not titles:
        return []

    named_hits: list[tuple[int, int, int]] = []  # (aliased, delta_ms, id)
    fallback_hits: list[tuple[int, int, int]] = []

    for song in songs:
        if not isinstance(song, dict):
            continue
        sid = song.get("id")
        length = song.get("dt") or song.get("duration") or 0
        if not isinstance(sid, int):
            continue
        delta = abs(int(length) - duration_ms) if duration_ms > 0 and length else 0
        if duration_ms > 0 and length and delta > 4500:
            continue

        names = _netease_names(song)
        if not any(n in titles for n in names):
            continue

        primary_name = _netease_norm(song.get("name") or "")
        aliased = 0 if primary_name in titles else 1
        artists = song.get("ar") or song.get("artists") or []
        artist_matched = False
        if target_artist:
            for ar in artists:
                if isinstance(ar, dict):
                    ar_names = _netease_names(ar)
                    if any(target_artist == an or target_artist in an or an in target_artist for an in ar_names):
                        artist_matched = True
                        break
        if artist_matched:
            named_hits.append((aliased, delta, sid))
        elif duration_ms > 0 and delta <= 1200:
            # Khớp đa ngôn ngữ (ví dụ ca sĩ ghi tiếng Anh nhưng NetEase ghi tiếng Nhật/Trung) nếu độ dài khớp sát ±1.2s
            fallback_hits.append((aliased, delta, sid))

    picks = named_hits if named_hits else fallback_hits
    picks.sort(key=lambda x: (x[0], x[1], x[2]))
    seen: list[int] = []
    for _, _, sid in picks:
        if sid not in seen:
            seen.append(sid)
        if len(seen) >= 3:
            break
    return seen


def parse_netease_yrc_to_ttml(yrc_text: str) -> str:
    """Chuyển định dạng NetEase YRC `[line_ms,dur](word_ms,dur,0)word...` sang AMLL TTML Word-by-Word."""
    if not yrc_text or "(" not in yrc_text:
        return ""
    from xml.sax.saxutils import escape as xml_escape

    p_nodes: list[str] = []
    max_end_ms = 0

    for raw in yrc_text.splitlines():
        s = raw.strip()
        if not s or s.startswith("{"):
            continue
        m = _NETEASE_YRC_LINE_RE.match(s)
        if not m:
            continue
        line_start = int(m.group(1))
        line_dur = int(m.group(2))
        body = m.group(3)

        spans: list[str] = []
        full_text_parts: list[str] = []
        line_end = line_start + max(line_dur, 100)

        for wm in _NETEASE_YRC_WORD_RE.finditer(body):
            ws = int(wm.group(1))
            wd = int(wm.group(2))
            wt = wm.group(3)
            if not wt:
                continue
            we = ws + max(wd, 40)
            if we > line_end:
                line_end = we
            full_text_parts.append(wt)
            spans.append(
                f'<span begin="{_fmt_ttml_time(ws / 1000.0)}" end="{_fmt_ttml_time(we / 1000.0)}">{xml_escape(wt)}</span>'
            )

        line_text = "".join(full_text_parts).strip()
        if not spans or _netease_is_notice_or_credit(line_text):
            continue
        max_end_ms = max(max_end_ms, line_end)
        p_nodes.append(
            f'      <p begin="{_fmt_ttml_time(line_start / 1000.0)}" end="{_fmt_ttml_time(line_end / 1000.0)}">{"".join(spans)}</p>'
        )

    if len(p_nodes) < 3:
        return ""
    total_dur = _fmt_ttml_time(max(max_end_ms / 1000.0, 1.0))
    return (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<tt xmlns="http://www.w3.org/ns/ttml" xmlns:ttm="http://www.w3.org/ns/ttml#metadata">\n'
        f'  <body dur="{total_dur}">\n'
        '    <div>\n'
        + "\n".join(p_nodes)
        + "\n    </div>\n  </body>\n</tt>"
    )


def _clean_netease_lrc(lrc_text: str) -> str:
    if not lrc_text:
        return ""
    kept: list[str] = []
    timestamps: set[str] = set()
    for raw in lrc_text.splitlines():
        s = raw.strip()
        if not s or s.startswith("{"):
            continue
        m = re.match(r"^(\[\d{1,2}:\d{2}(?:\.\d{1,3})?\])(.*)$", s)
        if not m:
            continue
        ts, txt = m.group(1), m.group(2).strip()
        if _netease_is_notice_or_credit(txt):
            continue
        timestamps.add(ts)
        kept.append(f"{ts}{txt}")
    if len(kept) < 3 or len(timestamps) < 2:
        return ""
    return "\n".join(kept)


def fetch_netease(track_name: str, artist_name: str, duration: int) -> tuple[str, bool]:
    """Lấy lời từ NetEase Cloud Music (ưu tiên YRC chạy từng chữ, dự phòng LRC từng dòng).
    Học theo kỹ thuật của ytm-rs: nếu bản Single chỉ có LRC thì kiểm tra thêm tối đa 2 bản phát hành khác để tìm YRC."""
    if not track_name:
        return "", False
    clean_title = _clean_netease_title(track_name)
    if " - " in clean_title:
        clean_title = clean_title.split(" - ", 1)[0].strip()
    main_artist = (artist_name or "").split(",")[0].split("&")[0].strip()
    query = f"{clean_title} {main_artist}".strip()
    if not query:
        return "", False

    headers = {
        "Referer": _NETEASE_BASE,
        "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36",
    }
    try:
        res = requests.get(
            f"{_NETEASE_BASE}/api/cloudsearch/pc",
            params={"s": query, "type": "1", "limit": "10"},
            headers=headers,
            timeout=5,
        )
        if res.status_code != 200:
            return "", False
        songs = ((res.json() or {}).get("result") or {}).get("songs") or []
    except Exception:
        return "", False

    dur_ms = int(duration * 1000) if duration and duration > 0 else 0
    candidate_ids = _netease_match_ids(songs, track_name, artist_name, dur_ms)
    if not candidate_ids:
        return "", False

    fallback_lrc = ""
    for sid in candidate_ids:
        try:
            lres = requests.get(
                f"{_NETEASE_BASE}/api/song/lyric/v1",
                params={"id": str(sid), "lv": "-1", "tv": "-1", "rv": "-1", "yv": "-1"},
                headers=headers,
                timeout=5,
            )
            if lres.status_code != 200:
                continue
            payload = lres.json() or {}
            yrc_raw = ((payload.get("yrc") or {}).get("lyric") or "").strip()
            if yrc_raw:
                ttml = parse_netease_yrc_to_ttml(yrc_raw)
                if ttml:
                    logger.info("[NetEase] Word-by-Word YRC found for '%s' (id=%s)", track_name, sid)
                    return ttml, True
            if not fallback_lrc:
                lrc_raw = ((payload.get("lrc") or {}).get("lyric") or "").strip()
                cleaned = _clean_netease_lrc(lrc_raw)
                if cleaned:
                    fallback_lrc = cleaned
        except Exception:
            continue

    if fallback_lrc:
        logger.info("[NetEase] Line-synced LRC found for '%s'", track_name)
        return fallback_lrc, False
    return "", False


def fetch_lrclib_only(track_name: str, artist_name: str, duration: int) -> tuple[str, bool]:
    """Tìm lời đồng bộ từ LRCLIB: ưu tiên /api/get khớp chính xác -> /api/search, lọc VERSION_WORDS và nhận diện Enhanced LRC."""
    headers = {"User-Agent": "PersonalKaraokeLocal/1.0"}
    clean_t = _lrclib_clean(track_name)
    artist_variants = [_lrclib_clean(a) for a in _clean_artist_variants(artist_name) if _lrclib_clean(a)]
    norm_t = _netease_norm(clean_t)
    norm_artists = [_netease_norm(a) for a in artist_variants if _netease_norm(a)]
    wanted_ver = _extract_version_words(track_name)

    def _finish_lrc(synced: str) -> tuple[str, bool]:
        is_w = bool(_ENHANCED_LRC_WORD_RE.search(synced))
        logger.info("[Lyrics] Tìm thấy từ LRCLIB | word_sync=%s", is_w)
        return synced, is_w

    # 1) Exact match via /api/get (nhanh và chính xác nhất theo duration)
    if clean_t and artist_variants:
        try:
            get_params: dict[str, object] = {"track_name": clean_t, "artist_name": artist_variants[0]}
            if duration > 0:
                get_params["duration"] = int(duration)
            r_exact = requests.get("https://lrclib.net/api/get", params=get_params, headers=headers, timeout=5)
            if r_exact.status_code == 200:
                exact_data = r_exact.json()
                synced_exact = str((exact_data or {}).get("syncedLyrics") or "").strip() if isinstance(exact_data, dict) else ""
                if synced_exact:
                    return _finish_lrc(synced_exact)
        except Exception as exc:
            logger.debug("[LRCLIB /api/get] %s", exc)

    def _matches_row(row: dict, require_artist: bool) -> bool:
        if not row.get("syncedLyrics"):
            return False
        raw_rt = str(row.get("trackName") or row.get("name") or "")
        if _extract_version_words(raw_rt) != wanted_ver:
            return False
        rt = _netease_norm(raw_rt)
        if norm_t and rt and (rt != norm_t and norm_t not in rt and rt not in norm_t):
            return False
        if require_artist and norm_artists:
            ra = _netease_norm(str(row.get("artistName") or ""))
            if not ra or not any(na == ra or na in ra or ra in na for na in norm_artists):
                return False
        rd = int(row.get("duration") or 0)
        if duration > 0 and rd > 0 and abs(rd - duration) > 12:
            return False
        return True

    def _query_lrclib(params: dict) -> list[dict]:
        try:
            resp = requests.get("https://lrclib.net/api/search", params=params, headers=headers, timeout=8)
            if resp.status_code != 200:
                return []
            data = resp.json()
            return data if isinstance(data, list) else []
        except Exception as exc:
            logger.debug("[LRCLIB query %s] %s", params, exc)
            return []

    try:
        param_attempts: list[tuple[dict, bool]] = []
        for a_var in artist_variants[:2]:
            if clean_t and a_var:
                param_attempts.append(({"track_name": clean_t, "artist_name": a_var}, False))
                param_attempts.append(({"q": f"{clean_t} {a_var}".strip()}, False))
        if clean_t:
            param_attempts.append(({"q": clean_t}, bool(norm_artists)))

        seen_ids: set[object] = set()
        synced_candidates: list[dict] = []
        for params, req_artist in param_attempts:
            rows = _query_lrclib(params)
            for row in rows:
                if not isinstance(row, dict):
                    continue
                rid = row.get("id")
                if rid is not None and rid in seen_ids:
                    continue
                if not _matches_row(row, require_artist=req_artist):
                    continue
                if rid is not None:
                    seen_ids.add(rid)
                synced_candidates.append(row)
            if synced_candidates:
                break

        if not synced_candidates:
            return "", False

        if duration > 0:
            synced_candidates.sort(key=lambda x: abs((x.get("duration") or 0) - duration))

        return _finish_lrc(str(synced_candidates[0].get("syncedLyrics") or ""))
    except Exception as e:
        logger.warning(f"[LRCLIB Error] {e}")
        return "", False


_HOMOGLYPH_MAP = str.maketrans({
    "\u03f9": "C",  # Ϲ Greek Lunate Sigma
    "\u03f2": "c",  # ϲ
    "\u0405": "S",  # Ѕ Cyrillic Dze
    "\u0455": "s",  # ѕ
    "\u0443": "y",  # у Cyrillic u
    "\u0435": "e",  # е
    "\u0430": "a",  # а
    "\u043e": "o",  # о
    "\u0440": "p",  # р
    "\u0441": "c",  # с
    "\u0445": "x",  # х
    "\u0456": "i",  # і
    "\u0410": "A",  # А
    "\u0412": "B",  # В
    "\u0415": "E",  # Е
    "\u041a": "K",  # К
    "\u041c": "M",  # М
    "\u041d": "H",  # Н
    "\u041e": "O",  # О
    "\u0420": "P",  # Р
    "\u0421": "C",  # С
    "\u0422": "T",  # Т
    "\u0425": "X",  # Х
})


def normalize_lyric_homoglyphs(text: str) -> str:
    """Sửa ký tự giả Cyrillic/Greek (Ϲ, Ѕ, у, е...) thường bị cài chống cào trong lời nhạc Việt."""
    if not text:
        return text
    if not re.search(r"[\u03f2\u03f9\u0400-\u04ff]", text):
        return text
    # Chỉ thay thế nếu bài không thực sự là tiếng Nga/Cyrillic (tỷ lệ chữ Cyrillic < 20% chữ cái)
    plain = re.sub(r"<[^>]+>", " ", text)
    cyr = len(re.findall(r"[\u0400-\u04ff]", plain))
    lat = len(re.findall(r"[A-Za-zÀ-ỹ]", plain))
    if lat > 20 and cyr / max(1, cyr + lat) < 0.20:
        return text.translate(_HOMOGLYPH_MAP)
    return text


def is_chinese_song(track_name: str = "", artist_name: str = "", album: str = "") -> bool:
    """Nhận diện bài hát tiếng Trung (có chữ Hán ở tên bài/bài hát, không có Kana tiếng Nhật)."""
    all_text = f"{track_name or ''} {artist_name or ''} {album or ''}"
    name_text = f"{track_name or ''} {album or ''}"
    return bool(_HANZI_RE.search(name_text)) and not bool(_KANA_RE.search(all_text))


_TITLE_JUNK_BRACKET_RE = re.compile(
    r"\s*[\(\[【](?:official\s*(?:music\s*|lyric\s*|hd\s*)?(?:video|audio|mv|visualizer|clip|performance)"
    r"|m/?v|lyrics?(?:\s*video)?|audio|hd|4k|hq|full\s*audio|lyric\s*video|color\s*coded[^)\]】]*)"
    r"[\)\]】]",
    re.IGNORECASE,
)
_TITLE_JUNK_TAIL_RE = re.compile(
    r"\s*(?:\||//)\s*(?:official\s*(?:music\s*)?(?:video|audio|mv)|lyrics?|mv|visualizer).*$",
    re.IGNORECASE,
)
_ARTIST_TOPIC_RE = re.compile(r"\s*-\s*topic\s*$", re.IGNORECASE)


def sanitize_lyric_query(track_name: str, artist_name: str) -> tuple[str, str]:
    """Chuẩn hóa tên bài & ca sĩ trước khi hỏi các API lời (loại bỏ rác YouTube như Official MV, Lyrics, - Topic)."""
    t = (track_name or "").strip()
    a = (artist_name or "").strip()

    # Loại bỏ hậu tố "- Topic" thường gặp trên YouTube Music auto-generated channels
    a = _ARTIST_TOPIC_RE.sub("", a).strip()

    # Nếu tên bài có dạng "Artist - Song Title" và trùng tên ca sĩ ở đầu, bóc riêng phần tên bài
    if " - " in t and a:
        left, right = t.split(" - ", 1)
        if _netease_norm(left) == _netease_norm(a) and right.strip():
            t = right.strip()

    t = _TITLE_JUNK_BRACKET_RE.sub("", t)
    t = _TITLE_JUNK_TAIL_RE.sub("", t)
    t = re.sub(r"\s+", " ", t).strip(" -|")
    a = re.sub(r"\s+", " ", a).strip()
    return (t or (track_name or "").strip()), a


def fetch_lyrics_with_meta(
    track_name: str,
    artist_name: str,
    duration: int,
    video_id: str = "",
    album: str = "",
    exclude_sources: list[str] | set[str] | None = None,
) -> tuple[str, str, bool]:
    """Gọi SONG SONG tất cả nguồn Word-by-Word theo thứ tự ưu tiên:
    Unison -> [KuGou cho bài tiếng Trung] -> LyricsPlus -> BetterLyrics -> BetterLyrics Potato -> NetEase -> BiniLyrics -> LRCLIB -> lrc.red.
    Trả về ngay khi nguồn ưu tiên cao nhất có Word-by-Word (không chờ các nguồn chậm hơn).
    Chỉ rơi về Line-by-Line (ưu tiên từ các nguồn trên -> YouTube Music) khi không có Word-by-Word.
    KuGou chỉ bật cho bài tiếng Trung để tránh làm hỏng dấu & chính tả tiếng Việt.
    Trả về (ttml_or_lrc, source, is_word).
    """
    excluded = {str(s).strip().lower() for s in (exclude_sources or []) if str(s).strip()}
    clean_track, clean_artist = sanitize_lyric_query(track_name, artist_name)
    raw_track = (track_name or "").strip() or clean_track
    raw_artist = (artist_name or "").strip() or clean_artist

    # Bước tiền tra nhanh ISRC từ BiniLyrics (~2.5s) để truyền chính xác sang LyricsPlus & lrc.red
    detected_isrc = ""
    if "binilyrics" not in excluded and clean_track:
        detected_isrc, _ = identify_isrc_via_binilyrics(clean_track, clean_artist, duration, album=album)

    tasks: list[tuple[str, object]] = []
    if "unison" not in excluded:
        tasks.append(("Unison", lambda: fetch_unison(clean_track, clean_artist, duration, video_id, album)))
    if is_chinese_song(raw_track, raw_artist, album) and "kugou" not in excluded:
        tasks.append(("KuGou", lambda: fetch_kugou(clean_track, clean_artist, duration)))
    for name, fn in (
        ("LyricsPlus", lambda: fetch_lyricsplus(clean_track, clean_artist, duration, isrc=detected_isrc, album=album)),
        ("BetterLyrics", lambda: fetch_betterlyrics(clean_track, clean_artist, duration, album=album, video_id=video_id)),
        ("BetterLyrics Potato", lambda: fetch_betterlyrics_potato(clean_track, clean_artist, duration)),
        ("NetEase", lambda: fetch_netease(clean_track, clean_artist, duration)),
        ("BiniLyrics", lambda: fetch_binilyrics(clean_track, clean_artist, duration)),
        ("LRCLIB", lambda: fetch_lrclib_only(clean_track, clean_artist, duration)),
        ("lrc.red", lambda: fetch_lrcred(clean_track, clean_artist, duration, isrc=detected_isrc)),
    ):
        if name.lower() not in excluded:
            tasks.append((name, fn))

    def _safe_call(idx: int, name: str, fn) -> tuple[int, str, str, bool]:
        try:
            txt, is_w = fn()
            return idx, name, (txt or ""), bool(is_w)
        except Exception as exc:
            logger.debug("[Lyrics:%s] fetch failed: %s", name, exc)
            return idx, name, "", False

    results: dict[int, tuple[str, str, bool]] = {}
    if tasks:
        first_word_at: float | None = None
        deadline = time.monotonic() + 8.5
        grace_sec = 2.0

        executor = ThreadPoolExecutor(max_workers=len(tasks), thread_name_prefix="lyrics")
        try:
            future_to_idx = {
                executor.submit(_safe_call, idx, name, fn): idx
                for idx, (name, fn) in enumerate(tasks)
            }
            pending = set(future_to_idx.keys())

            while pending:
                now = time.monotonic()
                remaining = deadline - now
                if first_word_at is not None:
                    remaining = min(remaining, (first_word_at + grace_sec) - now)
                if remaining <= 0:
                    break

                done, pending = futures_wait(pending, timeout=remaining, return_when=FIRST_COMPLETED)
                if not done:
                    break
                for fut in done:
                    idx, name, txt, is_w = fut.result()
                    results[idx] = (name, txt, is_w)
                    if txt and is_w and first_word_at is None:
                        first_word_at = time.monotonic()

                # Nếu đã có bản Word-by-Word và mọi nguồn ưu tiên cao hơn nó đều đã xong -> trả về ngay!
                best_word_idx = next(
                    (i for i in sorted(results) if results[i][1] and results[i][2]),
                    None,
                )
                if best_word_idx is not None and all(i in results for i in range(best_word_idx)):
                    name, txt, _ = results[best_word_idx]
                    return normalize_lyric_homoglyphs(txt), name, True
        finally:
            executor.shutdown(wait=False, cancel_futures=True)

    # Chọn bản Word-by-Word ưu tiên cao nhất trong các nguồn đã kịp trả về
    for idx in sorted(results):
        name, txt, is_w = results[idx]
        if txt and is_w:
            return normalize_lyric_homoglyphs(txt), name, True

    # Dự phòng Line-by-Line theo đúng thứ tự ưu tiên nguồn (BiniLyrics -> LRCLIB -> lrc.red -> ...)
    for idx in sorted(results):
        name, txt, _ = results[idx]
        if txt:
            return normalize_lyric_homoglyphs(txt), name, False

    # Cuối cùng rơi về Line-by-Line sẵn trực tiếp trên YouTube Music
    if "youtube music" not in excluded:
        ytm_lrc = fetch_ytmusic_timed_lyrics(clean_track, clean_artist, video_id=video_id)
        if ytm_lrc:
            return normalize_lyric_homoglyphs(ytm_lrc), "YouTube Music", False

    return "", "", False


def _summarize_lyric_candidate(source: str, content: str, is_word: bool) -> dict:
    clean = normalize_lyric_homoglyphs(content or "").strip()
    is_ttml = "<tt" in clean[:400].lower()
    if is_ttml:
        plain_lines = [re.sub(r"<[^>]+>", "", m).strip() for m in re.findall(r"<p\b[^>]*>(.*?)</p>", clean, flags=re.S | re.I)]
        plain_lines = [ln for ln in plain_lines if ln]
    else:
        plain_lines = [re.sub(r"\[[^\]]+\]|<[^>]+>", "", ln).strip() for ln in clean.splitlines()]
        plain_lines = [ln for ln in plain_lines if ln]
    preview = " / ".join(plain_lines[:2])[:140]
    return {
        "source": source,
        "is_word": bool(is_word),
        "format": "ttml" if is_ttml else "lrc",
        "line_count": len(plain_lines),
        "preview": preview,
        "content": clean,
    }


def fetch_all_lyrics_candidates(
    track_name: str,
    artist_name: str,
    duration: int,
    video_id: str = "",
    album: str = "",
) -> list[dict]:
    """Dành cho Admin: hỏi ĐỒNG THỜI tất cả nguồn lời và trả về toàn bộ ứng viên khả dụng để chọn & AI sync."""
    clean_track, clean_artist = sanitize_lyric_query(track_name, artist_name)
    raw_track = (track_name or "").strip() or clean_track
    raw_artist = (artist_name or "").strip() or clean_artist
    detected_isrc = ""
    if clean_track:
        detected_isrc, _ = identify_isrc_via_binilyrics(clean_track, clean_artist, duration, album=album)

    tasks: list[tuple[str, object]] = [
        ("Unison", lambda: fetch_unison(clean_track, clean_artist, duration, video_id, album)),
    ]
    if is_chinese_song(raw_track, raw_artist, album):
        tasks.append(("KuGou", lambda: fetch_kugou(clean_track, clean_artist, duration)))
    tasks.extend([
        ("LyricsPlus", lambda: fetch_lyricsplus(clean_track, clean_artist, duration, isrc=detected_isrc, album=album)),
        ("BetterLyrics", lambda: fetch_betterlyrics(clean_track, clean_artist, duration, album=album, video_id=video_id)),
        ("BetterLyrics Potato", lambda: fetch_betterlyrics_potato(clean_track, clean_artist, duration)),
        ("NetEase", lambda: fetch_netease(clean_track, clean_artist, duration)),
        ("BiniLyrics", lambda: fetch_binilyrics(clean_track, clean_artist, duration)),
        ("LRCLIB", lambda: fetch_lrclib_only(clean_track, clean_artist, duration)),
        ("lrc.red", lambda: fetch_lrcred(clean_track, clean_artist, duration, isrc=detected_isrc)),
        ("YouTube Music", lambda: (fetch_ytmusic_timed_lyrics(clean_track, clean_artist, video_id=video_id), False)),
    ])

    def _safe(idx: int, name: str, fn) -> tuple[int, str, str, bool]:
        try:
            txt, is_w = fn()
            return idx, name, (txt or ""), bool(is_w)
        except Exception as exc:
            logger.debug("[LyricsCandidates:%s] %s", name, exc)
            return idx, name, "", False

    collected: list[tuple[int, dict]] = []
    executor = ThreadPoolExecutor(max_workers=len(tasks), thread_name_prefix="lyr-cand")
    try:
        futs = [executor.submit(_safe, i, n, fn) for i, (n, fn) in enumerate(tasks)]
        done, _ = futures_wait(futs, timeout=7.5)
        for fut in done:
            idx, name, txt, is_w = fut.result()
            if txt and txt.strip():
                collected.append((idx, _summarize_lyric_candidate(name, txt, is_w)))
    finally:
        executor.shutdown(wait=False, cancel_futures=True)

    # Sắp xếp: Word-by-Word lên trước, sau đó giữ đúng thứ tự ưu tiên nguồn
    collected.sort(key=lambda pair: (0 if pair[1]["is_word"] else 1, pair[0]))
    return [item for _, item in collected]


def _romanize_korean(text: str) -> str:
    out = []
    for ch in text:
        code_pt = ord(ch)
        if 0xAC00 <= code_pt <= 0xD7A3:
            s_idx = code_pt - 0xAC00
            out.append(_KO_INIT[s_idx // 588] + _KO_MED[(s_idx % 588) // 28] + _KO_FIN[s_idx % 28])
        else:
            out.append(ch)
    return "".join(out)


def _romanize_japanese(text: str) -> str:
    try:
        from server.jp_romanizer import romanize_japanese_line_cutlet
        rom = romanize_japanese_line_cutlet(text)
        if rom:
            return rom
    except Exception:
        pass
    if not _kks:
        return ""
    res = _kks.convert(text)
    return " ".join(item.get("hepburn", "") for item in res if item.get("hepburn")).strip()


_HANZI_CHUNK_RE = re.compile(r"[\u3400-\u4DBF\u4E00-\u9FFF]+|[^\u3400-\u4DBF\u4E00-\u9FFF]+")
_KANA_RE = re.compile(r"[\u3040-\u30FF]")
_HANGUL_RE = re.compile(r"[\uAC00-\uD7A3]")
_HANZI_RE = re.compile(r"[\u3400-\u4DBF\u4E00-\u9FFF]")


def _romanize_chinese(text: str) -> str:
    """Chuyển chữ Hán (Giản thể & Phồn thể) sang Pinyin có dấu thanh điệu, giữ nguyên từ tiếng Anh & dấu câu."""
    if not _lazy_pinyin or not _PinyinStyle:
        return ""
    parts: list[str] = []
    for chunk in _HANZI_CHUNK_RE.findall(text):
        if _HANZI_RE.search(chunk):
            py = " ".join(p for p in _lazy_pinyin(chunk, style=_PinyinStyle.TONE) if p)
            if py:
                if parts and parts[-1] and parts[-1][-1].isalnum():
                    parts.append(" ")
                parts.append(py)
        else:
            if parts and chunk and chunk[0].isalnum() and parts[-1] and parts[-1][-1].isalnum():
                parts.append(" ")
            parts.append(chunk)
    return re.sub(r"\s+", " ", "".join(parts)).strip()


def romanize_lines_list(lines: list[str]) -> list[str]:
    # Nhận diện cấp toàn bài: có Hiragana/Katakana => tiếng Nhật (Kanji đọc theo Nhật);
    # không có Kana nhưng có chữ Hán => tiếng Trung (đọc theo Pinyin)!
    song_has_kana = any(bool(line and _KANA_RE.search(line)) for line in lines)

    results = []
    for line in lines:
        if not line or not line.strip():
            results.append("")
            continue
        has_ko = bool(_HANGUL_RE.search(line))
        has_kana = bool(_KANA_RE.search(line))
        has_hanzi = bool(_HANZI_RE.search(line))

        if has_ko:
            results.append(_romanize_korean(line))
        elif has_kana or (has_hanzi and song_has_kana):
            results.append(_romanize_japanese(line))
        elif has_hanzi:
            results.append(_romanize_chinese(line))
        else:
            results.append("")
    return results
