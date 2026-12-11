from __future__ import annotations

import json
import re
import xml.etree.ElementTree as ET
import requests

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


def clean_song_title(raw_title: str) -> tuple[str, str]:
    """Làm sạch tiêu đề YouTube để tăng tỷ lệ tìm trúng lyrics."""
    cleaned = re.sub(r"[\(\[].*?[\)\]]", "", raw_title)
    cleaned = re.sub(r"(?i)\b(official|mv|music video|lyric|lyrics|audio|hd|4k|visualizer)\b", "", cleaned)
    cleaned = re.sub(r"\s+", " ", cleaned).strip(" -_|")

    if " - " in cleaned:
        parts = cleaned.split(" - ", 1)
        return parts[1].strip(), parts[0].strip()
    return cleaned, ""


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


def extract_ttml_from_input(text: str) -> str:
    """Chuẩn hóa & trích xuất chuỗi XML TTML (hỗ trợ cả file có BOM hoặc JSON xuất từ Apple Music API)."""
    if not text:
        return ""
    s = text.lstrip("\ufeff").strip()
    if not s:
        return ""
    if s.startswith("{") or s.startswith("["):
        try:
            parsed = json.loads(s)
            found = _find_ttml_in_json(parsed)
            if found:
                s = found.lstrip("\ufeff").strip()
        except Exception:
            pass
    if re.search(r"<\s*(?:\?xml|tt\b)", s, re.IGNORECASE):
        return s
    return ""


def is_ttml_content(text: str) -> bool:
    return bool(extract_ttml_from_input(text))


def fetch_lyricsplus(track_name: str, artist_name: str, duration: int) -> tuple[str, bool]:
    """Lấy lời từ LyricsPlus (Apple Music / Musixmatch Word / Spotify). Trả về (lrc, is_word_synced)."""
    mirrors = [
        "https://lyricsplus.binimum.org",
        "https://lyricsplus.prjktla.workers.dev",
        "https://lyrics-plus-backend.vercel.app",
    ]
    params = {
        "title": track_name,
        "artist": artist_name,
        "source": "apple,lyricsplus,musixmatch-word,musixmatch,spotify",
    }
    if duration > 0:
        params["duration"] = str(duration)

    for base in mirrors:
        try:
            resp = requests.get(
                f"{base}/v2/lyrics/get",
                params=params,
                headers={"User-Agent": "PersonalKaraokeLocal/1.0"},
                timeout=4,
            )
            if resp.status_code != 200:
                continue
            data = resp.json()
            lines = data.get("lyrics") or []
            if not lines:
                continue

            lrc_type = str(data.get("type", "")).lower()
            out_lines = []
            has_word = False

            for item in lines:
                line_ms = item.get("time", 0)
                line_ts = _fmt_lrc_time(line_ms / 1000.0)
                syllabus = item.get("syllabus") or []

                if lrc_type == "word" and syllabus:
                    has_word = True
                    chunks = []
                    for w in syllabus:
                        w_ts = _fmt_lrc_time(w.get("time", line_ms) / 1000.0)
                        w_text = w.get("text", "")
                        chunks.append(f"<{w_ts}>{w_text}")
                    out_lines.append(f"[{line_ts}]{''.join(chunks)}")
                else:
                    text = (item.get("text") or "").strip()
                    if text:
                        out_lines.append(f"[{line_ts}] {text}")

            if out_lines:
                print(f"[Lyrics] Tìm thấy từ LyricsPlus ({base}) | word_sync={has_word}")
                return "\n".join(out_lines), has_word
        except Exception as e:
            print(f"[LyricsPlus Error] {base}: {e}")
    return "", False


def fetch_lrcred(track_name: str, artist_name: str, duration: int) -> tuple[str, bool]:
    """Lấy lời từ lrc.red (TTML word-by-word hoặc LRC line-by-line). Trả về (lrc, is_word_synced)."""
    headers = {"User-Agent": "PersonalKaraokeLocal/1.0 (https://localhost; contact@localhost)"}
    try:
        queries = []
        full_q = f"{track_name} {artist_name}".strip()
        if full_q:
            queries.append(full_q)
        clean_t = (track_name or "").strip()
        if clean_t and clean_t not in queries:
            queries.append(clean_t)

        hits = []
        for q in queries:
            resp = requests.get("https://lrc.red/search.json", params={"q": q}, headers=headers, timeout=5)
            if resp.status_code == 200:
                hits = resp.json().get("hits") or []
                if hits:
                    break
        if not hits:
            return "", False

        if duration > 0:
            hits.sort(key=lambda x: abs((x.get("duration") or 0) - duration))

        isrc = hits[0].get("isrc")
        if not isrc:
            return "", False

        ttml_resp = requests.get(f"https://lrc.red/s/{isrc}.ttml", headers=headers, timeout=4)
        if ttml_resp.status_code == 200 and ttml_resp.text.strip():
            root = ET.fromstring(ttml_resp.text)
            out_lines = []
            has_word = False

            for p in root.iter():
                if not p.tag.endswith("}p") and p.tag != "p":
                    continue
                begin = p.attrib.get("begin")
                if not begin:
                    continue
                line_ts = _fmt_lrc_time(_parse_ttml_time(begin))

                spans = [el for el in p if el.tag.endswith("}span") or el.tag == "span"]
                timed_spans = [s for s in spans if s.attrib.get("begin")]

                if timed_spans:
                    has_word = True
                    chunks = []
                    for s in timed_spans:
                        w_ts = _fmt_lrc_time(_parse_ttml_time(s.attrib["begin"]))
                        w_text = "".join(s.itertext())
                        tail = s.tail or ""
                        chunks.append(f"<{w_ts}>{w_text}{tail}")
                    out_lines.append(f"[{line_ts}]{''.join(chunks)}")
                else:
                    text = "".join(p.itertext()).strip()
                    if text:
                        out_lines.append(f"[{line_ts}] {text}")

            if out_lines:
                print(f"[Lyrics] Tìm thấy từ lrc.red (TTML) | word_sync={has_word}")
                return "\n".join(out_lines), has_word

        lrc_resp = requests.get(f"https://lrc.red/s/{isrc}.lrc", headers=headers, timeout=4)
        if lrc_resp.status_code == 200 and lrc_resp.text.strip():
            print("[Lyrics] Tìm thấy từ lrc.red (LRC) | word_sync=False")
            return lrc_resp.text.strip(), False
    except Exception as e:
        print(f"[lrc.red Error] {e}")
    return "", False


def fetch_lrclib_only(track_name: str, artist_name: str, duration: int) -> str:
    """Tìm lời đồng bộ theo dòng từ LRCLIB API."""
    try:
        query = f"{track_name} {artist_name}".strip()
        resp = requests.get(
            "https://lrclib.net/api/search",
            params={"q": query},
            headers={"User-Agent": "PersonalKaraokeLocal/1.0"},
            timeout=15,
        )
        if resp.status_code != 200:
            return ""

        results = resp.json()
        if not results:
            return ""

        synced_candidates = [r for r in results if r.get("syncedLyrics")]
        if not synced_candidates:
            return ""

        if duration > 0:
            synced_candidates.sort(key=lambda x: abs((x.get("duration") or 0) - duration))

        print("[Lyrics] Tìm thấy từ LRCLIB | word_sync=False")
        return synced_candidates[0].get("syncedLyrics", "")
    except Exception as e:
        print(f"[LRCLIB Error] {e}")
        return ""


def fetch_lyrics_with_meta(track_name: str, artist_name: str, duration: int) -> tuple[str, str, bool]:
    """Ưu tiên tìm lời Word-by-Word (LyricsPlus -> lrc.red), fallback Line-by-Line (LRCLIB).
    Trả về (lrc, source, is_word).
    """
    found_lrc = ""
    source = ""
    is_word = False

    lrc, w = fetch_lyricsplus(track_name, artist_name, duration)
    if lrc and w:
        return lrc, "LyricsPlus", True
    if lrc:
        found_lrc, source, is_word = lrc, "LyricsPlus", False

    lrc2, w2 = fetch_lrcred(track_name, artist_name, duration)
    if lrc2 and w2:
        return lrc2, "lrc.red", True
    if lrc2 and not found_lrc:
        found_lrc, source, is_word = lrc2, "lrc.red", False

    if found_lrc:
        return found_lrc, source, is_word

    lrc3 = fetch_lrclib_only(track_name, artist_name, duration)
    if lrc3:
        return lrc3, "LRCLIB", False

    return "", "", False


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
