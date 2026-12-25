"""Kiểm tra độ khớp nội dung lời bài hát (đối chiếu LRCLIB -> NetEase) và kiểm tra bất thường timing."""
from __future__ import annotations

import difflib
import html as _html
import logging
import re
import unicodedata

import requests

logger = logging.getLogger(__name__)

_LYR_CREDIT_LINE_RE = re.compile(
    r"^(?:"
    r"(?:sáng tác|nhạc sĩ|tác giả|trình bày|ca sĩ|lyricist|composer|producer|arranger|arranged by|written by|performed by|music by|vocal|lyrics)\s*[:：\-]|"
    r"(?:作词|作曲|编曲|制作人|演唱|混音|母带|监制|和声|吉他|贝斯|鼓|弦乐|词|曲)\s*[:：]|"
    r"[\[(（]?\s*(?:intro|music|instrumental|interlude|outro|nhạc dạo|giang tấu)\s*[\])）]?"
    r")",
    flags=re.IGNORECASE,
)
_CJK_RE = re.compile(r"[\u3040-\u30ff\u3400-\u9fff]")
_HEADERS = {"User-Agent": "PersonalKaraokeLocal/1.0 (https://localhost; contact@localhost)"}


def _norm_text(text: str) -> str:
    s = unicodedata.normalize("NFKC", text or "").lower().replace("đ", "d")
    s = unicodedata.normalize("NFD", s)
    s = "".join(ch for ch in s if unicodedata.category(ch) != "Mn")
    return re.sub(r"[^a-z0-9\u3040-\u30ff\u3400-\u9fff\uac00-\ud7a3]+", " ", s).strip()


def _norm_key(text: str) -> str:
    return _norm_text(text).replace(" ", "")


def _split_artists_norm(artist: str) -> list[str]:
    parts = re.split(r"[,&/;]|(?:\b(?:feat\.?|ft\.?|x)\b)", artist or "", flags=re.IGNORECASE)
    return [k for k in (_norm_key(p) for p in parts) if k]


def _artist_matches(norm_artists: list[str], raw_cand_artist: str, raw_cand_album: str = "") -> bool:
    if not norm_artists:
        return True
    cand_parts = _split_artists_norm(raw_cand_artist)
    na = _norm_key(raw_cand_artist)
    nc = _norm_key(raw_cand_album)
    for qa in norm_artists:
        if qa == na or qa in cand_parts:
            return True
        if na and (qa in na or na in qa):
            return True
        if nc and (qa in nc or nc in qa):
            return True
    return False


def _parse_ttml_ts(ts: str) -> float | None:
    s = (ts or "").strip()
    if not s:
        return None
    try:
        if s.endswith("ms"):
            return float(s[:-2]) / 1000.0
        if s.endswith("s"):
            return float(s[:-1])
        parts = s.split(":")
        if len(parts) == 3:
            return int(parts[0]) * 3600 + int(parts[1]) * 60 + float(parts[2])
        if len(parts) == 2:
            return int(parts[0]) * 60 + float(parts[1])
    except (ValueError, TypeError):
        return None
    return None


def extract_plain_lines(lrc: str = "", ttml: str = "") -> tuple[list[str], list[float]]:
    """Tách danh sách dòng lời thuần (bỏ metadata/credit) và mốc thời gian bắt đầu từng dòng."""
    lines: list[str] = []
    times: list[float] = []
    if ttml and "<p" in ttml.lower():
        for m in re.finditer(r"<p\b([^>]*)>(.*?)</p>", ttml, flags=re.IGNORECASE | re.DOTALL):
            attrs, inner = m.group(1) or "", m.group(2) or ""
            body = re.sub(r"<[^>]+>", "", inner)
            body = re.sub(r"\s+", " ", _html.unescape(body)).strip()
            if not body or _LYR_CREDIT_LINE_RE.match(body):
                continue
            lines.append(body)
            bm = re.search(r'\bbegin="([^"]+)"', attrs, flags=re.IGNORECASE)
            if bm:
                t_val = _parse_ttml_ts(bm.group(1))
                if t_val is not None:
                    times.append(t_val)
    elif lrc:
        for raw in lrc.splitlines():
            s = raw.strip()
            if not s or re.match(r"^\[(?:ar|ti|al|by|offset|length|re|ve):", s, flags=re.IGNORECASE):
                continue
            ms = list(re.finditer(r"\[(\d{1,3}):(\d{1,2}(?:[.,]\d{1,3})?)\]", s))
            body = re.sub(r"\[\d{1,3}:\d{1,2}(?:[.,]\d{1,3})?\]", "", s)
            body = re.sub(r"<\d{1,3}:\d{1,2}(?:[.,]\d{1,3})?>", "", body).strip()
            if not body or _LYR_CREDIT_LINE_RE.match(body):
                continue
            lines.append(body)
            if ms:
                mm = int(ms[0].group(1))
                ss = float(ms[0].group(2).replace(",", "."))
                times.append(mm * 60 + ss)
    return lines, times


def _token_overlap(a_norm: str, b_norm: str) -> float:
    # For CJK text without spaces, compare character bigrams instead of whole giant lines
    if _CJK_RE.search(a_norm) and _CJK_RE.search(b_norm) and (a_norm.count(" ") < 3 or b_norm.count(" ") < 3):
        sa = a_norm.replace(" ", "")
        sb = b_norm.replace(" ", "")
        if len(sa) >= 2 and len(sb) >= 2:
            ba = {sa[i : i + 2] for i in range(len(sa) - 1)}
            bb = {sb[i : i + 2] for i in range(len(sb) - 1)}
            return (len(ba & bb) / len(ba | bb)) if (ba | bb) else 0.0
    toks_a = set(a_norm.split())
    toks_b = set(b_norm.split())
    return (len(toks_a & toks_b) / len(toks_a | toks_b)) if (toks_a | toks_b) else 0.0


def _fetch_lrclib_reference(title: str, artist: str, duration: int, norm_t: str, norm_artists: list[str]) -> str:
    main_a = (artist or "").split(",")[0].split("&")[0].strip()
    q = f"{title} {main_a}".strip()
    try:
        r = requests.get(
            "https://lrclib.net/api/search",
            params={"q": q},
            headers=_HEADERS,
            timeout=6,
        )
        if not r.ok:
            return ""
        cands = []
        for row in (r.json() or []):
            plain = str(row.get("plainLyrics") or "").strip()
            if not plain:
                synced = str(row.get("syncedLyrics") or "").strip()
                if synced:
                    pl, _ = extract_plain_lines(lrc=synced)
                    plain = "\n".join(pl)
            if len(plain) < 40:
                continue
            rt = _norm_key(row.get("trackName") or row.get("name") or "")
            if not rt or (rt != norm_t and norm_t not in rt and rt not in norm_t):
                continue
            if not _artist_matches(norm_artists, str(row.get("artistName") or ""), str(row.get("albumName") or "")):
                continue
            rdur = int(row.get("duration") or 0)
            dd = abs(rdur - duration) if (duration > 0 and rdur > 0) else 0
            if duration > 0 and rdur > 0 and dd > 10:
                continue
            cands.append((0 if rt == norm_t else 1, dd, plain))
        if cands:
            cands.sort(key=lambda x: (x[0], x[1]))
            return cands[0][2]
    except Exception as exc:
        logger.debug("lrclib reference lookup failed: %s", exc)
    return ""


def _fetch_netease_reference(title: str, artist: str, duration: int, norm_t: str, norm_artists: list[str]) -> str:
    main_a = (artist or "").split(",")[0].split("&")[0].strip()
    q = f"{title} {main_a}".strip()
    try:
        r = requests.get(
            "https://music.163.com/api/search/get",
            params={"s": q, "type": 1, "limit": 8},
            headers={**_HEADERS, "Referer": "https://music.163.com/"},
            timeout=6,
        )
        if not r.ok:
            return ""
        songs = ((r.json() or {}).get("result") or {}).get("songs") or []
        cands = []
        for s in songs:
            if not isinstance(s, dict):
                continue
            sid = s.get("id")
            if not sid:
                continue
            rt = _norm_key(str(s.get("name") or ""))
            if not rt or (rt != norm_t and norm_t not in rt and rt not in norm_t):
                continue
            ar_names = ", ".join(str(a.get("name") or "") for a in (s.get("artists") or []) if isinstance(a, dict))
            al_name = str((s.get("album") or {}).get("name") or "")
            if not _artist_matches(norm_artists, ar_names, al_name):
                continue
            rdur = int(round((s.get("duration") or 0) / 1000.0))
            dd = abs(rdur - duration) if (duration > 0 and rdur > 0) else 0
            if duration > 0 and rdur > 0 and dd > 10:
                continue
            cands.append((0 if rt == norm_t else 1, dd, sid))
        if not cands:
            return ""
        cands.sort(key=lambda x: (x[0], x[1]))
        sid = cands[0][2]
        lr = requests.get(
            "https://music.163.com/api/song/lyric",
            params={"id": sid, "lv": -1},
            headers={**_HEADERS, "Referer": "https://music.163.com/"},
            timeout=6,
        )
        if not lr.ok:
            return ""
        raw_lrc = str(((lr.json() or {}).get("lrc") or {}).get("lyric") or "").strip()
        if not raw_lrc:
            return ""
        pl, _ = extract_plain_lines(lrc=raw_lrc)
        plain = "\n".join(pl).strip()
        return plain if len(plain) >= 40 else ""
    except Exception as exc:
        logger.debug("netease reference lookup failed: %s", exc)
    return ""


def fetch_reference_plain_lyrics(title: str, artist: str, duration: int = 0) -> tuple[str, str]:
    """Lấy lời tham chiếu chuẩn (LRCLIB -> fallback NetEase, lọc chặt tên bài + ca sĩ + ±10s)."""
    norm_t = _norm_key(title)
    norm_artists = _split_artists_norm(artist)
    if not norm_t:
        return "", ""
    ref = _fetch_lrclib_reference(title, artist, duration, norm_t, norm_artists)
    if ref:
        return ref, "lrclib"
    ref = _fetch_netease_reference(title, artist, duration, norm_t, norm_artists)
    if ref:
        return ref, "netease"
    return "", ""


def verify_lyrics_match(
    lrc: str = "",
    ttml: str = "",
    title: str = "",
    artist: str = "",
    duration: int = 0,
    ref_text: str = "",
    ref_source: str = "",
) -> dict:
    """Đối chiếu lời hiện tại với lời tham chiếu chuẩn và kiểm tra bất thường mốc thời gian."""
    cur_lines, cur_times = extract_plain_lines(lrc=lrc, ttml=ttml)
    timing_issue = ""
    timing_ok = True
    if len(cur_times) >= 2:
        backwards = sum(1 for i in range(1, len(cur_times)) if cur_times[i] + 0.05 < cur_times[i - 1])
        if backwards > 0:
            timing_ok = False
            timing_issue = f"backwards_ts:{backwards}"
        elif duration > 30 and max(cur_times) > duration + 15:
            timing_ok = False
            timing_issue = "exceeds_duration"
        elif duration > 60 and max(cur_times) < duration * 0.4:
            timing_ok = False
            timing_issue = "truncated_timing"

    if not cur_lines:
        return {
            "status": "missing",
            "score": 0.0,
            "seq_ratio": 0.0,
            "token_overlap": 0.0,
            "char_ratio": 0.0,
            "ref_source": "",
            "timing_ok": False,
            "timing_issue": "empty",
        }

    if not ref_text:
        ref_text, ref_source = fetch_reference_plain_lyrics(title, artist, duration)
    if not ref_text:
        return {
            "status": "unverified",
            "score": -1.0,
            "seq_ratio": 0.0,
            "token_overlap": 0.0,
            "char_ratio": 0.0,
            "ref_source": "",
            "timing_ok": timing_ok,
            "timing_issue": timing_issue,
        }

    ref_lines = [ln.strip() for ln in ref_text.splitlines() if ln.strip() and not _LYR_CREDIT_LINE_RE.match(ln.strip())]
    a_norm = _norm_text(" ".join(cur_lines))
    b_norm = _norm_text(" ".join(ref_lines))
    if not a_norm or not b_norm:
        return {
            "status": "unverified",
            "score": -1.0,
            "seq_ratio": 0.0,
            "token_overlap": 0.0,
            "char_ratio": 0.0,
            "ref_source": ref_source,
            "timing_ok": timing_ok,
            "timing_issue": timing_issue,
        }

    seq_ratio = difflib.SequenceMatcher(None, a_norm, b_norm).ratio()
    tok_overlap = _token_overlap(a_norm, b_norm)
    char_ratio = min(len(a_norm), len(b_norm)) / max(len(a_norm), len(b_norm))
    score = round(0.55 * seq_ratio + 0.30 * tok_overlap + 0.15 * char_ratio, 3)
    status = "matched" if score >= 0.85 else ("partial" if score >= 0.60 else "mismatch")
    return {
        "status": status,
        "score": score,
        "seq_ratio": round(seq_ratio, 3),
        "token_overlap": round(tok_overlap, 3),
        "char_ratio": round(char_ratio, 3),
        "ref_source": ref_source,
        "timing_ok": timing_ok,
        "timing_issue": timing_issue,
    }
