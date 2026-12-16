from __future__ import annotations

import base64
import json
import os
import re
import xml.etree.ElementTree as ET
import zlib
from xml.sax.saxutils import escape as xml_escape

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


def _yaml_ms(item: dict, keys: tuple[str, ...]) -> float | None:
    for k in keys:
        if k in item and item[k] is not None:
            try:
                v = float(item[k])
                # Nếu key không chứa 'ms' và giá trị nhỏ hơn 1000 -> đang ở đơn vị giây
                if "ms" not in k.lower() and v < 1000.0:
                    return v * 1000.0
                return v
            except (TypeError, ValueError):
                pass
    return None


def yaml_lyrics_to_ttml(text: str) -> str:
    """Chuyển đổi định dạng lời bài hát YAML (word-by-word hoặc line-by-line có start_ms/end_ms) sang AMLL TTML chuẩn."""
    if not text:
        return ""
    s = text.lstrip("\ufeff").strip()
    if not s or "lines:" not in s or ("start_ms:" not in s and "startTime" not in s and "start:" not in s):
        return ""
    try:
        import yaml
        doc = yaml.safe_load(s)
    except Exception:
        return ""
    if not isinstance(doc, dict) or not isinstance(doc.get("lines"), list):
        return ""

    raw_lines = [ln for ln in doc["lines"] if isinstance(ln, dict)]
    if not raw_lines:
        return ""

    from xml.sax.saxutils import escape as xml_escape

    has_any_words = False
    p_nodes: list[str] = []
    max_end_ms = 0.0

    for idx, ln in enumerate(raw_lines):
        line_start = _yaml_ms(ln, ("start_ms", "startTimeMs", "start_time_ms", "startTime", "start"))
        if line_start is None:
            continue

        words = ln.get("words")
        word_spans: list[str] = []
        word_ends: list[float] = []
        line_end = _yaml_ms(ln, ("end_ms", "endTimeMs", "end_time_ms", "endTime", "end"))

        if isinstance(words, list) and words:
            valid_words = [w for w in words if isinstance(w, dict) and w.get("text") is not None]
            for wi, w in enumerate(valid_words):
                w_text = str(w.get("text") or "")
                if not w_text:
                    continue
                wb = _yaml_ms(w, ("start_ms", "startTimeMs", "start_time_ms", "startTime", "start"))
                if wb is None:
                    wb = line_start
                we = _yaml_ms(w, ("end_ms", "endTimeMs", "end_time_ms", "endTime", "end"))
                if we is None:
                    if wi + 1 < len(valid_words):
                        nwb = _yaml_ms(valid_words[wi + 1], ("start_ms", "startTimeMs", "start_time_ms", "startTime", "start"))
                        we = nwb if (nwb is not None and nwb > wb) else (line_end if line_end is not None else wb + 3500.0)
                    else:
                        we = line_end if line_end is not None else wb + 3500.0
                if we <= wb:
                    we = wb + 60.0
                word_ends.append(we)
                max_end_ms = max(max_end_ms, we)
                word_spans.append(
                    f'<span begin="{_fmt_ttml_time(wb / 1000.0)}" end="{_fmt_ttml_time(we / 1000.0)}">{xml_escape(w_text)}</span>'
                )

        # Determine line_end: prefer explicit line end, else max of word ends, else infer from next line, else default
        if line_end is None:
            if word_ends:
                line_end = max(word_ends)
            else:
                next_start = None
                for nxt in raw_lines[idx + 1 :]:
                    ns = _yaml_ms(nxt, ("start_ms", "startTimeMs", "start_time_ms", "startTime", "start"))
                    if ns is not None and ns > line_start:
                        next_start = ns
                        break
                line_end = min(next_start, line_start + 8000.0) if next_start else (line_start + 3500.0)
        else:
            # If explicit line_end exists but words extend beyond it, extend line_end to cover all words
            if word_ends:
                line_end = max(line_end, max(word_ends))

        if line_end <= line_start:
            line_end = line_start + 400.0

        max_end_ms = max(max_end_ms, line_end)
        agent = str(ln.get("agent") or ln.get("singer") or "v1").strip() or "v1"
        if agent not in ("v1", "v2"):
            agent = "v1"

        if word_spans:
            has_any_words = True
            p_nodes.append(
                f'      <p begin="{_fmt_ttml_time(line_start / 1000.0)}" end="{_fmt_ttml_time(line_end / 1000.0)}" '
                f'ttm:agent="{agent}" itunes:key="L{len(p_nodes) + 1}">{"".join(word_spans)}</p>'
            )
        else:
            line_text = str(ln.get("text") or "").strip()
            if not line_text:
                continue
            p_nodes.append(
                f'      <p begin="{_fmt_ttml_time(line_start / 1000.0)}" end="{_fmt_ttml_time(line_end / 1000.0)}" '
                f'ttm:agent="{agent}" itunes:key="L{len(p_nodes) + 1}">{xml_escape(line_text)}</p>'
            )

    if not p_nodes:
        return ""

    meta = doc.get("metadata") if isinstance(doc.get("metadata"), dict) else {}
    dur_ms = _yaml_ms(meta, ("duration_ms", "durationMs", "duration")) or max_end_ms
    timing_attr = "Word" if has_any_words else "Line"
    return (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        f'<tt xmlns="http://www.w3.org/ns/ttml" xmlns:ttm="http://www.w3.org/ns/ttml#metadata" '
        f'xmlns:itunes="http://music.apple.com/lyric-ttml-internal" itunes:timing="{timing_attr}">\n'
        '  <head><metadata><ttm:agent type="person" xml:id="v1"/><ttm:agent type="person" xml:id="v2"/></metadata></head>\n'
        f'  <body dur="{_fmt_ttml_time(dur_ms / 1000.0)}"><div>\n'
        + "\n".join(p_nodes)
        + "\n  </div></body>\n</tt>\n"
    )


def extract_ttml_from_input(text: str) -> str:
    """Chuẩn hóa & trích xuất chuỗi XML TTML (hỗ trợ cả file có BOM, JSON Apple Music API, hoặc YAML word-by-word)."""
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
    try:
        root = ET.fromstring(ttml_text.lstrip("\ufeff").strip())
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


def _lyricsplus_to_ttml(lines: list[dict], duration: int = 0) -> str:
    """Dựng TTML giữ nguyên cả mốc begin & end chuẩn phòng thu từ LyricsPlus."""
    p_lines: list[str] = []
    max_t = float(duration or 0)
    for idx, item in enumerate(lines, start=1):
        if not isinstance(item, dict):
            continue
        syls = item.get("syllabus") or []
        if not syls:
            continue
        st_line = float(item.get("time") or 0) / 1000.0
        dur_line = float(item.get("duration") or 0) / 1000.0
        spans: list[str] = []
        l_start: float | None = None
        l_end: float | None = None
        for s_i, sy in enumerate(syls):
            sy_txt = str(sy.get("text") or "")
            if not sy_txt:
                continue
            ws = float(sy.get("time") or (st_line * 1000.0)) / 1000.0
            wdur = float(sy.get("duration") or 0) / 1000.0
            if wdur > 0.01:
                we = ws + wdur
            elif s_i + 1 < len(syls) and syls[s_i + 1].get("time"):
                we = max(ws + 0.06, float(syls[s_i + 1]["time"]) / 1000.0)
            else:
                we = max(ws + 0.15, st_line + dur_line if dur_line > 0 else ws + 0.35)
            if l_start is None:
                l_start = ws
            l_end = max(l_end or we, we)
            max_t = max(max_t, we)
            spans.append(f'<span begin="{_fmt_ttml_time(ws)}" end="{_fmt_ttml_time(we)}">{xml_escape(sy_txt)}</span>')
        if spans and l_start is not None:
            l_end = max(l_end or (l_start + 0.2), st_line + dur_line) if dur_line > 0 else (l_end or l_start + 0.2)
            p_lines.append(
                f'      <p begin="{_fmt_ttml_time(l_start)}" end="{_fmt_ttml_time(l_end)}" '
                f'ttm:agent="v1" itunes:key="L{idx}">{"".join(spans)}</p>'
            )
    if not p_lines:
        return ""
    dur_s = _fmt_ttml_time(max(1.0, max_t))
    return (
        '<?xml version="1.0" encoding="utf-8"?>\n'
        '<tt xmlns="http://www.w3.org/ns/ttml" xmlns:ttm="http://www.w3.org/ns/ttml#metadata" '
        'xmlns:itunes="http://music.apple.com/lyric-ttml-internal" itunes:timing="Word">\n'
        '  <head><metadata><ttm:agent type="person" xml:id="v1"/></metadata></head>\n'
        f'  <body dur="{dur_s}"><div>\n'
        + "\n".join(p_lines)
        + "\n  </div></body>\n</tt>\n"
    )


def fetch_unison(track_name: str, artist_name: str, duration: int, video_id: str = "", album: str = "") -> tuple[str, bool]:
    """Lấy lời Word-by-Word TTML từ Unison (BetterLyrics public DB).
    Cần video_id (YouTube ID) để tra cứu. Trả về (ttml, is_word_synced)."""
    if not video_id or len(video_id) != 11:
        return "", False
    try:
        params = {
            "v": video_id,
            "song": track_name,
            "artist": artist_name,
            "duration": str(duration),
        }
        if album:
            params["album"] = album
        resp = requests.get(
            "https://unison.betterlyrics.org/lyrics",
            params=params,
            headers={"User-Agent": "PersonalKaraokeLocal/1.0", "Accept": "application/json"},
            timeout=8,
        )
        if resp.status_code != 200:
            return "", False
        data = resp.json()
        if not data.get("success"):
            return "", False
        ttml = data.get("data", {}).get("lyrics") or ""
        if not ttml:
            return "", False
        # Unison luôn trả về word-level TTML
        if ttml_has_word_spans(ttml):
            print(f"[Lyrics] Tìm thấy Word-by-Word TTML từ Unison (videoId={video_id})")
            return ttml, True
        return ttml, False
    except Exception as e:
        print(f"[Unison Error] {e}")
        return "", False


def fetch_lyricsplus(track_name: str, artist_name: str, duration: int) -> tuple[str, bool]:
    """Lấy lời từ LyricsPlus (Apple Music / Musixmatch Word / Spotify). Trả về (ttml_or_lrc, is_word_synced)."""
    mirrors = (
        "https://lyricsplus.binimum.org",
        "https://lyricsplus.prjktla.workers.dev",
        "https://lyrics-plus-backend.vercel.app",
    )
    fallback_line = ""
    for a_var in _clean_artist_variants(artist_name)[:2]:
        params = {
            "title": track_name,
            "artist": a_var,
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

                has_word = any(isinstance(it.get("syllabus"), list) and len(it.get("syllabus")) > 0 for it in lines if isinstance(it, dict))
                if has_word:
                    ttml = _lyricsplus_to_ttml(lines, duration)
                    if ttml:
                        print(f"[Lyrics] Tìm thấy Word-by-Word TTML từ LyricsPlus ({base})")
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
                print(f"[LyricsPlus Error] {base}: {e}")
    if fallback_line:
        print("[Lyrics] Tìm thấy Line-by-Line từ LyricsPlus")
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
                    print(f"[Lyrics] Tìm thấy TTML từ {label} | word_sync={is_w}")
                    return ttml_str, is_w
                if lrc_str:
                    is_w = bool(re.search(r"<\d{1,2}:\d{2}(?:\.\d{1,3})?>", lrc_str))
                    print(f"[Lyrics] Tìm thấy LRC từ {label} | word_sync={is_w}")
                    return lrc_str, is_w
            except Exception as e:
                print(f"[{label} Error ({mirror_url})]: {e}")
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
                    print("[Lyrics] Tìm thấy Word-by-Word TTML từ BiniLyrics")
                    return ttml, True
                if not fallback_line:
                    fallback_line = ttml
            elif not fallback_line:
                fallback_line = raw
    except Exception as e:
        print(f"[BiniLyrics Error] {e}")
    if fallback_line:
        print("[Lyrics] Tìm thấy Line-by-Line từ BiniLyrics")
        return fallback_line, False
    return "", False


def fetch_lrcred(track_name: str, artist_name: str, duration: int) -> tuple[str, bool]:
    """Lấy lời từ lrc.red — giữ nguyên TTML Word-by-Word gốc (có đủ begin & end từng chữ)."""
    headers = {"User-Agent": "PersonalKaraokeLocal/1.0 (https://localhost; contact@localhost)"}
    try:
        queries: list[str] = []
        for a_var in _clean_artist_variants(artist_name):
            q = f"{track_name} {a_var}".strip()
            if q and q not in queries:
                queries.append(q)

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

        fallback_lrc = ""
        for hit in hits[:2]:
            isrc = hit.get("isrc")
            if not isrc:
                continue
            ttml_resp = requests.get(f"https://lrc.red/s/{isrc}.ttml", headers=headers, timeout=5)
            if ttml_resp.status_code == 200 and ttml_resp.text.strip():
                raw_ttml = ttml_resp.text.strip()
                if ttml_has_word_spans(raw_ttml):
                    print("[Lyrics] Tìm thấy Word-by-Word TTML gốc từ lrc.red")
                    return raw_ttml, True
                if not fallback_lrc:
                    fallback_lrc = raw_ttml
            if not fallback_lrc:
                lrc_resp = requests.get(f"https://lrc.red/s/{isrc}.lrc", headers=headers, timeout=5)
                if lrc_resp.status_code == 200 and lrc_resp.text.strip():
                    fallback_lrc = lrc_resp.text.strip()
        if fallback_lrc:
            print("[Lyrics] Tìm thấy Line-by-Line từ lrc.red")
            return fallback_lrc, False
    except Exception as e:
        print(f"[lrc.red Error] {e}")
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
                        print("[Lyrics] Tìm thấy Word-by-Word KRC -> TTML từ KuGou")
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
                    print("[Lyrics] Tìm thấy Line-by-Line LRC từ KuGou")
                    return lrc_txt, False
    except Exception as e:
        print(f"[KuGou Error] {e}")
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
            print(f"[Lyrics] Tìm thấy Line-by-Line sẵn trên YouTube Music ({len(out_lines)} dòng)")
            return "\n".join(out_lines)
    except Exception as e:
        print(f"[YTM Timed Lyrics Error] {e}")
    return ""


def fetch_lrclib_only(track_name: str, artist_name: str, duration: int) -> tuple[str, bool]:
    """Tìm lời đồng bộ theo dòng từ LRCLIB API. Trả về (lyrics, is_word_synced)."""
    try:
        clean_a = _clean_artist_variants(artist_name)[0]
        query = f"{track_name} {clean_a}".strip()
        resp = requests.get(
            "https://lrclib.net/api/search",
            params={"q": query},
            headers={"User-Agent": "PersonalKaraokeLocal/1.0"},
            timeout=10,
        )
        if resp.status_code != 200:
            return "", False

        results = resp.json()
        if not results:
            return "", False

        synced_candidates = [r for r in results if r.get("syncedLyrics")]
        if not synced_candidates:
            return "", False

        if duration > 0:
            synced_candidates.sort(key=lambda x: abs((x.get("duration") or 0) - duration))

        print("[Lyrics] Tìm thấy từ LRCLIB | word_sync=False")
        return synced_candidates[0].get("syncedLyrics", ""), False
    except Exception as e:
        print(f"[LRCLIB Error] {e}")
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


def fetch_lyrics_with_meta(
    track_name: str,
    artist_name: str,
    duration: int,
    video_id: str = "",
    album: str = "",
) -> tuple[str, str, bool]:
    """Ưu tiên tuyệt đối lời Word-by-Word sẵn (Unison -> [KuGou cho bài tiếng Trung] -> LyricsPlus -> BetterLyrics -> BetterLyrics Potato -> LRCLIB -> lrc.red -> BiniLyrics),
    chỉ rơi về Line-by-Line (YouTube Music -> fallback từ các nguồn trên) khi không có Word-by-Word.
    KuGou chỉ bật cho bài tiếng Trung để tránh làm hỏng dấu & chính tả tiếng Việt.
    Trả về (ttml_or_lrc, source, is_word).
    """
    found_lrc = ""
    source = ""

    # 1) Unison - ưu tiên #1 (cần video_id)
    if video_id and len(video_id) == 11:
        txt, is_w = fetch_unison(track_name, artist_name, duration, video_id, album)
        if txt and is_w:
            return normalize_lyric_homoglyphs(txt), "Unison", True
        if txt and not found_lrc:
            found_lrc, source = txt, "Unison"

    # 2) Các nguồn ưu tiên Word-by-Word chuẩn phòng thu
    # Thứ tự: [KuGou] -> LyricsPlus -> BetterLyrics -> BetterLyrics Potato -> LRCLIB -> lrc.red -> BiniLyrics
    sources: list[tuple[str, object]] = []
    if is_chinese_song(track_name, artist_name, album):
        sources.append(("KuGou", fetch_kugou))
    sources.extend([
        ("LyricsPlus", fetch_lyricsplus),
        ("BetterLyrics", lambda t, a, d: fetch_betterlyrics(t, a, d, album=album, video_id=video_id)),
        ("BetterLyrics Potato", fetch_betterlyrics_potato),
        ("LRCLIB", fetch_lrclib_only),
        ("lrc.red", fetch_lrcred),
        ("BiniLyrics", fetch_binilyrics),
    ])
    for name, fn in sources:
        txt, is_w = fn(track_name, artist_name, duration)
        if txt and is_w:
            return normalize_lyric_homoglyphs(txt), name, True
        if txt and not found_lrc:
            found_lrc, source = txt, name

    # 3) Lời Line-by-Line sẵn trực tiếp trên YouTube Music
    ytm_lrc = fetch_ytmusic_timed_lyrics(track_name, artist_name, video_id=video_id)
    if ytm_lrc:
        return normalize_lyric_homoglyphs(ytm_lrc), "YouTube Music", False

    if found_lrc:
        return normalize_lyric_homoglyphs(found_lrc), source, False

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
