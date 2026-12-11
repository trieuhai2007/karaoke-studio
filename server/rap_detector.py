"""Bộ phát hiện đoạn Rap đa phương thức (Multimodal Rap Section Detector).

Kết hợp 3 tầng tín hiệu:
  1. Âm học trên track `vocals.mp3` (librosa.yin): tỷ lệ giữ nốt ngân >= 140ms, độ ổn định cao độ F0,
     độ phẳng phổ phụ âm — đặc trưng vật lý phân biệt hát ngân nốt vs rap nhả chữ.
  2. Nhịp chữ & cấu trúc từ TTML/LRC (đã loại bỏ lời bè x-bg và ad-lib trong ngoặc):
     tốc độ âm tiết/giây theo ngôn ngữ (Việt/Anh/Hàn/Nhật/Trung), độ dài âm tiết trung vị,
     tỷ lệ từ ngân dài, và mật độ gieo vần cuối câu.
  3. Làm mượt theo chuỗi câu (3-line smoothing + hysteresis + lọc cụm >= 3 câu & >= 7 giây)
     để bám chuẩn biên câu lời và không báo nhầm trên nhạc Ballad.
"""
from __future__ import annotations

import re
import unicodedata
import xml.etree.ElementTree as ET
from pathlib import Path

import numpy as np

_TTML_NS = "http://www.w3.org/ns/ttml"
_TTM_NS = "http://www.w3.org/ns/ttml#metadata"

_CJK_HANGUL_RE = re.compile(r"[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7a3]")
_LATIN_WORD_RE = re.compile(r"[A-Za-zÀ-ỹ]+")
_VI_DIACRITIC_RE = re.compile(r"[àáảãạăắằẳẵặâấầẩẫậđèéẻẽẹêếềểễệìíỉĩịòóỏõọôốồổỗộơớờởỡợùúủũụưứừửữựỳýỷỹỵ]")
_VOWEL_GROUP_RE = re.compile(r"[aeiouy]+")
_PAREN_ADLIB_RE = re.compile(r"\([^)]*\)|\[[^\]]*\]|（[^）]*）")
_LRC_LINE_RE = re.compile(r"^\[(\d+):(\d+(?:\.\d+)?)\](.*)$")
_ENHANCED_WORD_RE = re.compile(r"<(\d+):(\d+(?:\.\d+)?)>([^<]*)")
_META_LINE_RE = re.compile(
    r"^(?:(?:sáng tác|nhạc sĩ|tác giả|trình bày|ca sĩ|lyricist|composer|producer|arranger|"
    r"written by|performed by|music by|vocal|lyrics)\s*[:：\-]|"
    r"[\[(（]?\s*(?:intro|music|instrumental|interlude|outro|nhạc dạo|giang tấu)\s*[\])）]?)$",
    re.IGNORECASE,
)
_RAPPER_HINT_RE = re.compile(
    r"\b(?:feat\.?|ft\.?|cùng với|x\s+|rap|đen|binz|karik|suboi|low g|b ray|bray|tlinh|mck|"
    r"hieuthuhai|rhymastic|wowy|andree|obito|wxrdie|gducky|datmaniac|bigbang|blackpink|bts|"
    r"stray kids|xg|eminem|drake|kendrick|nicki|cardi|megan|wiz khalifa|snoop|post malone)\b",
    re.IGNORECASE,
)


def _parse_ts(val: str | None) -> float:
    if not val:
        return 0.0
    s = val.strip().rstrip("s")
    parts = s.split(":")
    try:
        if len(parts) == 3:
            return int(parts[0]) * 3600 + int(parts[1]) * 60 + float(parts[2])
        if len(parts) == 2:
            return int(parts[0]) * 60 + float(parts[1])
        return float(parts[0])
    except ValueError:
        return 0.0


def _strip_accents(text: str) -> str:
    nfd = unicodedata.normalize("NFD", text.lower())
    return "".join(ch for ch in nfd if unicodedata.category(ch) != "Mn").replace("đ", "d")


def _count_syllables(text: str) -> int:
    clean = _PAREN_ADLIB_RE.sub(" ", text or "").strip()
    if not clean:
        return 0
    cjk = len(_CJK_HANGUL_RE.findall(clean))
    latin_words = _LATIN_WORD_RE.findall(clean)
    latin_syl = 0
    for w in latin_words:
        wl = w.lower()
        if _VI_DIACRITIC_RE.search(wl):
            latin_syl += 1
        else:
            # Từ tiếng Việt không dấu thường ngắn (<= 5 ký tự) hoặc tiếng Anh đếm cụm nguyên âm
            vg = _VOWEL_GROUP_RE.findall(wl)
            syl = len(vg) if vg else 1
            if wl.endswith("e") and syl > 1 and not wl.endswith("le"):
                syl -= 1
            latin_syl += max(1, syl)
    return cjk + latin_syl


def _rhyme_key(text: str) -> str:
    """Rút khóa gieo vần từ âm tiết cuối câu (hỗ trợ tiếng Việt, Anh, Hàn)."""
    clean = _PAREN_ADLIB_RE.sub(" ", text or "").strip()
    tokens = re.findall(r"[A-Za-zÀ-ỹ]+|[\uac00-\ud7a3]", clean)
    if not tokens:
        return ""
    last = tokens[-1]
    if "\uac00" <= last <= "\ud7a3":
        # Hangul: lấy nguyên âm giữa + phụ âm cuối
        code = ord(last) - 0xAC00
        vowel = (code % (21 * 28)) // 28
        coda = code % 28
        return f"kr_{vowel}_{coda}"
    # Tiếng Việt / Anh: bỏ thanh điệu, lấy phần vần từ nguyên âm cuối trở đi
    plain = _strip_accents(last)
    m = re.search(r"[aeiouy][a-z]*$", plain)
    if m:
        return m.group(0)[-3:]
    return plain[-2:]


def _clean_main_text(text: str) -> str:
    return re.sub(r"\s+", " ", _PAREN_ADLIB_RE.sub(" ", text or "")).strip()


def parse_lyric_lines_for_rap(ttml: str = "", lrc: str = "") -> list[dict]:
    """Trích danh sách câu lời chính (đã loại lời bè x-bg và ad-lib) kèm chỉ số nhịp chữ."""
    lines: list[dict] = []

    if ttml and "<p" in ttml:
        try:
            root = ET.fromstring(ttml)
            for p in root.iter(f"{{{_TTML_NS}}}p"):
                b = _parse_ts(p.attrib.get("begin"))
                e = _parse_ts(p.attrib.get("end"))
                if e <= b or (e - b) > 35.0:
                    continue
                agent = p.attrib.get(f"{{{_TTM_NS}}}agent", "")

                # Chỉ lấy span trực tiếp của giọng chính (bỏ x-bg, x-roman, x-translation)
                main_spans: list[tuple[float, float, str]] = []
                in_paren = False
                for child in list(p):
                    tag = child.tag.split("}")[-1]
                    if tag != "span":
                        continue
                    role = child.attrib.get(f"{{{_TTM_NS}}}role", "")
                    if role in ("x-bg", "x-roman", "x-translation"):
                        continue
                    sb = _parse_ts(child.attrib.get("begin"))
                    se = _parse_ts(child.attrib.get("end"))
                    txt = (child.text or "").strip()
                    if not txt:
                        continue
                    if "(" in txt or "（" in txt:
                        in_paren = True
                    if in_paren:
                        if ")" in txt or "）" in txt:
                            in_paren = False
                        continue
                    if se > sb:
                        main_spans.append((sb, se, txt))

                if main_spans:
                    raw_txt = " ".join(x[2] for x in main_spans)
                    txt = _clean_main_text(raw_txt)
                    line_b = main_spans[0][0]
                    line_e = max(x[1] for x in main_spans)
                    wdurs = [max(0.03, x[1] - x[0]) for x in main_spans]
                else:
                    # Fallback cho TTML dòng không có span từng chữ
                    parts = []
                    if p.text:
                        parts.append(p.text)
                    for child in list(p):
                        role = child.attrib.get(f"{{{_TTM_NS}}}role", "")
                        if role not in ("x-bg", "x-roman", "x-translation"):
                            parts.append("".join(child.itertext()))
                        if child.tail:
                            parts.append(child.tail)
                    txt = _clean_main_text("".join(parts))
                    line_b, line_e = b, e
                    wdurs = []

                if not txt or _META_LINE_RE.match(txt):
                    continue
                syl = _count_syllables(txt)
                if syl < 2:
                    continue
                dur = max(0.35, line_e - line_b)
                sps = syl / dur
                med_wd = float(np.median(wdurs)) if wdurs else (dur / max(1, syl))
                max_wd = float(max(wdurs)) if wdurs else (dur / max(1, syl))
                long_ratio = (sum(1 for w in wdurs if w >= 0.55) / len(wdurs)) if wdurs else 0.0
                short_ratio = (sum(1 for w in wdurs if w <= 0.22) / len(wdurs)) if wdurs else 0.0
                lines.append({
                    "start": round(line_b, 2),
                    "end": round(line_e, 2),
                    "text": txt,
                    "syllables": syl,
                    "sps": sps,
                    "has_words": bool(wdurs),
                    "med_wd": med_wd,
                    "max_wd": max_wd,
                    "long_ratio": long_ratio,
                    "short_ratio": short_ratio,
                    "agent": agent,
                    "rhyme": _rhyme_key(txt),
                })
        except Exception:
            lines = []

    if not lines and lrc:
        parsed_raw: list[tuple[float, str, list[tuple[float, str]]]] = []
        for raw in lrc.splitlines():
            m = _LRC_LINE_RE.match(raw.strip())
            if not m:
                continue
            t0 = int(m.group(1)) * 60 + float(m.group(2))
            body = m.group(3).strip()
            w_matches = list(_ENHANCED_WORD_RE.finditer(body))
            if w_matches:
                words = [(int(wm.group(1)) * 60 + float(wm.group(2)), wm.group(3).strip()) for wm in w_matches if wm.group(3).strip()]
                txt = _clean_main_text(" ".join(w[1] for w in words))
            else:
                words = []
                txt = _clean_main_text(body)
            if txt and not _META_LINE_RE.match(txt):
                parsed_raw.append((t0, txt, words))

        parsed_raw.sort(key=lambda x: x[0])
        for idx, (t0, txt, words) in enumerate(parsed_raw):
            t1 = parsed_raw[idx + 1][0] if idx + 1 < len(parsed_raw) else (t0 + 4.0)
            t1 = min(t1, t0 + 10.0)
            if t1 <= t0 + 0.3:
                continue
            syl = _count_syllables(txt)
            if syl < 2:
                continue
            dur = max(0.35, t1 - t0)
            wdurs = []
            if len(words) >= 2:
                for k in range(len(words) - 1):
                    wdurs.append(max(0.04, min(2.0, words[k + 1][0] - words[k][0])))
            lines.append({
                "start": round(t0, 2),
                "end": round(t1, 2),
                "text": txt,
                "syllables": syl,
                "sps": syl / dur,
                "has_words": bool(wdurs),
                "med_wd": float(np.median(wdurs)) if wdurs else (dur / max(1, syl)),
                "max_wd": float(max(wdurs)) if wdurs else (dur / max(1, syl)),
                "long_ratio": (sum(1 for w in wdurs if w >= 0.55) / len(wdurs)) if wdurs else 0.0,
                "short_ratio": (sum(1 for w in wdurs if w <= 0.22) / len(wdurs)) if wdurs else 0.0,
                "agent": "",
                "rhyme": _rhyme_key(txt),
            })

    lines.sort(key=lambda x: x["start"])
    return lines


def _extract_vocal_audio_per_line(vocals_path: Path, lines: list[dict]) -> list[dict | None]:
    """Đo đặc trưng âm học vật lý (giữ nốt >= 140ms, độ ổn định F0, flatness) cho từng câu lời."""
    if not vocals_path.exists() or not lines:
        return [None] * len(lines)
    try:
        import librosa
    except Exception:
        return [None] * len(lines)

    try:
        y, sr = librosa.load(str(vocals_path), sr=16000, mono=True)
    except Exception:
        return [None] * len(lines)

    if y is None or len(y) < sr * 3:
        return [None] * len(lines)

    hop = 320  # 20ms / frame
    win = 1024
    f0 = librosa.yin(y, fmin=65, fmax=750, sr=sr, frame_length=win, hop_length=hop)
    rms = librosa.feature.rms(y=y, frame_length=win, hop_length=hop)[0]
    flat = librosa.feature.spectral_flatness(y=y, n_fft=win, hop_length=hop)[0]

    n_frames = min(len(f0), len(rms), len(flat))
    f0 = f0[:n_frames]
    rms = rms[:n_frames]
    flat = flat[:n_frames]

    semi = 12.0 * np.log2(np.maximum(f0, 1.0) / 440.0)
    nz_rms = rms[rms > 1e-5]
    if len(nz_rms) < 20:
        return [None] * len(lines)
    rms_thresh = float(np.percentile(nz_rms, 30)) * 0.45

    out: list[dict | None] = []
    for ln in lines:
        i0 = max(0, int(ln["start"] * sr / hop))
        i1 = min(n_frames, int(ln["end"] * sr / hop))
        if i1 - i0 < 10:
            out.append(None)
            continue
        r = rms[i0:i1]
        active = r > rms_thresh
        act_cnt = int(active.sum())
        if act_cnt < 8:
            out.append(None)
            continue

        s = semi[i0:i1]
        ds = np.abs(np.diff(s))
        act_pair = active[:-1] & active[1:]
        pair_cnt = int(act_pair.sum())
        if pair_cnt < 6:
            out.append(None)
            continue

        stable_ratio = float(np.mean(ds[act_pair] < 0.35))

        # Đếm số khung nằm trong nốt giữ cao độ ổn định >= 140ms (7 khung liên tiếp)
        cur = 0
        sust_frames = 0
        for k in range(len(ds)):
            if act_pair[k] and ds[k] < 0.45:
                cur += 1
            else:
                if cur >= 7:
                    sust_frames += cur
                cur = 0
        if cur >= 7:
            sust_frames += cur
        sust_ratio = sust_frames / max(1, act_cnt)

        med_flat = float(np.median(flat[i0:i1][active]))
        out.append({
            "sustained_ratio": sust_ratio,
            "pitch_stability": stable_ratio,
            "flatness": med_flat,
        })
    return out


_VOCALIZE_TOKEN_RE = re.compile(
    r"^(?:oh+|ooh+|ah+|aah+|eh+|uh+|hm+|mm+|la+|na+|da+|ya+|yeah+|hey+|woah+|whoa+|ayy+|ey+|ha+)$",
    re.IGNORECASE,
)


def _is_vocalize_line(text: str) -> bool:
    tokens = re.findall(r"[A-Za-zÀ-ỹ]+|[\u3040-\u30ff\u4e00-\u9fff\uac00-\ud7a3]", text or "")
    if not tokens:
        return True
    non_voc = [t for t in tokens if not _VOCALIZE_TOKEN_RE.match(t)]
    return len(non_voc) <= 1


def _segment_lexical_diversity(seg_lines: list[dict]) -> tuple[float, float]:
    """Trả về (tỷ lệ từ duy nhất, tỷ lệ câu duy nhất) để loại điệp khúc lặp & đoạn vocal chop."""
    all_words: list[str] = []
    norm_lines: list[str] = []
    for ln in seg_lines:
        txt = ln["text"].lower()
        norm = re.sub(r"[^\w\s]", "", txt, flags=re.UNICODE).strip()
        norm_lines.append(norm)
        all_words.extend(re.findall(r"[A-Za-zÀ-ỹ0-9]+|[\u3040-\u30ff\u4e00-\u9fff\uac00-\ud7a3]", norm))
    if not all_words:
        return 0.0, 0.0
    word_div = len(set(all_words)) / len(all_words)
    line_div = len(set(norm_lines)) / max(1, len(norm_lines))
    return word_div, line_div


def _clamp01(x: float) -> float:
    return max(0.0, min(1.0, x))


def _lin(x: float, lo: float, hi: float) -> float:
    if hi == lo:
        return 0.0
    return _clamp01((x - lo) / (hi - lo))


def detect_rap_sections(
    song_dir: Path | str | None = None,
    *,
    ttml: str = "",
    lrc: str = "",
    title: str = "",
    artist: str = "",
    duration: float = 0.0,
) -> dict:
    """Phát hiện các đoạn Rap trong bài hát, trả về dict chuẩn để lưu vào `meta.json`.

    Returns:
        {
          "rap_sections": [{"id": "rap_1", "start": 121.0, "end": 133.4, "confidence": 0.88, "lines": 9, "source": "auto"}],
          "rap_meta": {"mode": "audio+lyrics" | "lyrics_only", "is_full_rap": bool, "rap_ratio": float}
        }
    """
    lines = parse_lyric_lines_for_rap(ttml=ttml, lrc=lrc)
    if len(lines) < 3:
        return {"rap_sections": [], "rap_meta": {"mode": "none", "is_full_rap": False, "rap_ratio": 0.0}}

    vocals_path = (Path(song_dir) / "vocals.mp3") if song_dir else Path("/nonexistent")
    audio_feats = _extract_vocal_audio_per_line(vocals_path, lines)
    has_audio = sum(1 for a in audio_feats if a is not None) >= max(3, int(len(lines) * 0.35))

    # Tỷ lệ gieo vần cuối câu trong cửa sổ lân cận ±2 câu
    rhyme_scores: list[float] = []
    for i, ln in enumerate(lines):
        rk = ln["rhyme"]
        if not rk:
            rhyme_scores.append(0.0)
            continue
        matches = 0
        for j in range(max(0, i - 2), min(len(lines), i + 3)):
            if j != i and lines[j]["rhyme"] == rk:
                matches += 1
        rhyme_scores.append(_clamp01(matches / 2.0))

    # Tốc độ trung vị của cả bài & kiểm tra xem có nhiều agent (v2) không
    med_sps = float(np.median([ln["sps"] for ln in lines]))
    agents = {ln["agent"] for ln in lines if ln["agent"]}
    has_multi_agent = len(agents) >= 2
    artist_rap_hint = bool(_RAPPER_HINT_RE.search(f"{title} {artist}"))

    raw_scores: list[float] = []
    for i, ln in enumerate(lines):
        sps = ln["sps"]
        af = audio_feats[i] if has_audio else None

        # 1. Điểm nhịp chữ + gieo vần (0..1)
        sps_abs = _lin(sps, 3.3, 5.4)
        sps_rel = _lin(sps / max(1.5, med_sps), 1.15, 1.65)
        if ln["has_words"]:
            wd_fast = _lin(0.24 - ln["med_wd"], 0.0, 0.10)
            no_hold = _lin(0.68 - ln["max_wd"], 0.0, 0.32) * (1.0 - _lin(ln["long_ratio"], 0.05, 0.25))
            cadence_score = 0.42 * sps_abs + 0.13 * sps_rel + 0.20 * wd_fast + 0.15 * no_hold + 0.10 * rhyme_scores[i]
        else:
            cadence_score = 0.55 * sps_abs + 0.25 * sps_rel + 0.20 * rhyme_scores[i]

        # 2. Điểm ngữ cảnh
        ctx_bonus = 0.0
        if has_multi_agent and ln["agent"] == "v2":
            ctx_bonus += 0.5
        if artist_rap_hint:
            ctx_bonus += 0.3
        ctx_bonus = _clamp01(ctx_bonus)

        # 3. Hợp nhất với Âm học vocals.mp3 (khi có)
        if af is not None:
            sust = af["sustained_ratio"]
            stab = af["pitch_stability"]
            flat = af["flatness"]
            sust_rap = _lin(0.60 - sust, 0.0, 0.30)       # <= 0.30 => 1.0 ; >= 0.60 => 0.0
            stab_rap = _lin(0.80 - stab, 0.0, 0.26)       # <= 0.54 => 1.0 ; >= 0.80 => 0.0
            flat_rap = _lin(flat, 0.00025, 0.0012)
            audio_score = 0.58 * sust_rap + 0.32 * stab_rap + 0.10 * flat_rap

            score = 0.62 * audio_score + 0.33 * cadence_score + 0.05 * ctx_bonus

            # Chặn cứng: giữ nốt hát rõ rệt -> không bao giờ là rap
            if sust >= 0.64 and stab >= 0.78:
                score *= 0.25
            # Câu quá chậm (< 2.5 âm tiết/s) -> hầu như là hát ballad/spoken intro
            if sps < 2.5:
                score *= 0.35
            # Nếu câu vừa nhanh (>= 4.1 sps) vừa không giữ nốt (sust <= 0.45) -> tăng độ tin cậy
            if sps >= 4.1 and sust <= 0.46 and (not ln["has_words"] or ln["max_wd"] < 0.62):
                score = min(1.0, score + 0.12)
        else:
            # Fallback chỉ có TTML/LRC (bài Official Inst hoặc chưa có vocals.mp3 cục bộ)
            score = 0.88 * cadence_score + 0.12 * ctx_bonus
            # Siết chặt để tránh báo nhầm ballad nhanh
            if sps < 3.9:
                score *= 0.35
            if ln["has_words"] and (ln["long_ratio"] > 0.10 or ln["max_wd"] > 0.68):
                score *= 0.45
            if not artist_rap_hint and sps < max(4.3, med_sps * 1.38):
                score *= 0.55

        raw_scores.append(round(_clamp01(score), 4))

    # 4. Làm mượt cửa sổ 3 câu [0.22, 0.56, 0.22] theo trục câu lời (chỉ làm mượt khi 2 câu gần nhau < 4s)
    smooth_scores: list[float] = []
    n = len(lines)
    for i in range(n):
        w_sum = 0.56
        val = 0.56 * raw_scores[i]
        if i > 0 and (lines[i]["start"] - lines[i - 1]["end"]) < 4.0:
            val += 0.22 * raw_scores[i - 1]
            w_sum += 0.22
        if i + 1 < n and (lines[i + 1]["start"] - lines[i]["end"]) < 4.0:
            val += 0.22 * raw_scores[i + 1]
            w_sum += 0.22
        smooth_scores.append(val / w_sum)

    # 5. Hysteresis segmentation: seed >= seed_th, mở rộng sang câu kề >= ext_th
    seed_th = 0.56 if has_audio else 0.59
    ext_th = 0.39 if has_audio else 0.45

    is_rap = [False] * n
    for i in range(n):
        if smooth_scores[i] >= seed_th and not _is_vocalize_line(lines[i]["text"]):
            is_rap[i] = True
    # Mở rộng 2 chiều tới các câu kế cận đạt ngưỡng mở rộng và sát nhịp (< 2.5s)
    changed = True
    while changed:
        changed = False
        for i in range(n):
            if is_rap[i]:
                if (
                    i > 0
                    and not is_rap[i - 1]
                    and not _is_vocalize_line(lines[i - 1]["text"])
                    and (smooth_scores[i - 1] >= ext_th or raw_scores[i - 1] >= seed_th)
                    and (lines[i]["start"] - lines[i - 1]["end"]) < 2.5
                ):
                    is_rap[i - 1] = True
                    changed = True
                if (
                    i + 1 < n
                    and not is_rap[i + 1]
                    and not _is_vocalize_line(lines[i + 1]["text"])
                    and (smooth_scores[i + 1] >= ext_th or raw_scores[i + 1] >= seed_th)
                    and (lines[i + 1]["start"] - lines[i]["end"]) < 2.5
                ):
                    is_rap[i + 1] = True
                    changed = True

    # Gom các đoạn liên tiếp & gộp khoảng hở nhỏ (< 3.5s) giữa 2 đoạn rap
    segments: list[tuple[int, int]] = []
    i = 0
    while i < n:
        if not is_rap[i]:
            i += 1
            continue
        j = i
        while j + 1 < n and is_rap[j + 1] and (lines[j + 1]["start"] - lines[j]["end"]) < 4.5:
            j += 1
        segments.append((i, j))
        i = j + 1

    merged: list[tuple[int, int]] = []
    for seg in segments:
        if merged:
            prev_i, prev_j = merged[-1]
            gap = lines[seg[0]]["start"] - lines[prev_j]["end"]
            # Chỉ gộp nếu khoảng hở < 3.5s và không có quá 1 câu hát xen giữa
            if gap < 3.5 and (seg[0] - prev_j) <= 2:
                merged[-1] = (prev_i, seg[1])
                continue
        merged.append(seg)

    # Phát hiện câu điệp khúc (lặp >= 2 lần ở các phần khác nhau của bài) để tránh nhận nhầm chorus nhanh
    line_norm_counts: dict[str, int] = {}
    for ln in lines:
        norm = re.sub(r"[^\w\s]", "", ln["text"].lower(), flags=re.UNICODE).strip()
        if len(norm) >= 8:
            line_norm_counts[norm] = line_norm_counts.get(norm, 0) + 1

    rap_sections: list[dict] = []
    total_rap_sec = 0.0
    for idx_s, (a, b) in enumerate(merged):
        seg_lines = lines[a : b + 1]
        n_lines = len(seg_lines)
        start_sec = float(seg_lines[0]["start"])
        end_sec = float(seg_lines[-1]["end"])
        seg_dur = end_sec - start_sec
        avg_conf = float(np.mean(smooth_scores[a : b + 1]))
        peak_conf = float(np.max(raw_scores[a : b + 1]))

        # Lọc cụm nhiễu cơ bản
        if not ((n_lines >= 3 and seg_dur >= 7.0) or (n_lines >= 2 and seg_dur >= 6.5 and avg_conf >= 0.72)):
            continue
        if peak_conf < (0.60 if has_audio else 0.62):
            continue

        # Lọc vocal chop ("oh oh oh") và điệp khúc/outro lặp lời nhiều lần
        word_div, line_div = _segment_lexical_diversity(seg_lines)
        if word_div < 0.42 or line_div < 0.60:
            continue
        repeated_elsewhere = sum(
            1 for ln in seg_lines
            if line_norm_counts.get(re.sub(r"[^\w\s]", "", ln["text"].lower(), flags=re.UNICODE).strip(), 0) >= 3
        )
        if repeated_elsewhere / max(1, n_lines) >= 0.50:
            continue

        # Với đoạn độ tin cậy trung bình (< 0.65), yêu cầu tốc độ âm tiết thực sự rõ ràng (>= 3.6 sps)
        avg_sps = float(np.mean([ln["sps"] for ln in seg_lines]))
        if avg_conf < 0.64 and avg_sps < 3.6:
            continue

        total_rap_sec += seg_dur
        rap_sections.append({
            "id": f"rap_{len(rap_sections) + 1}",
            "start": round(start_sec, 2),
            "end": round(end_sec, 2),
            "confidence": round(avg_conf, 3),
            "lines": n_lines,
            "source": "auto",
            "preview": seg_lines[0]["text"][:48],
        })

    # Tính tỷ lệ rap trên tổng thời lượng có lời để nhận diện bài Full-Rap
    total_lyric_sec = sum(max(0.5, ln["end"] - ln["start"]) for ln in lines)
    rap_ratio = round(min(1.0, total_rap_sec / max(10.0, total_lyric_sec)), 3)
    is_full_rap = rap_ratio >= 0.68

    return {
        "rap_sections": rap_sections,
        "rap_meta": {
            "mode": "audio+lyrics" if has_audio else "lyrics_only",
            "is_full_rap": is_full_rap,
            "rap_ratio": rap_ratio,
        },
    }
