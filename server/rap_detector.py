"""Bộ phát hiện đoạn Rap v2 — Tập trung vào Độ Giai Điệu & Sóng Hài Giọng Hát (Vocal Melodicity & Harmonicity).

Nguyên lý cốt lõi (không phụ thuộc tốc độ nhanh hay chậm của bài hát):
  1. Sóng hài giọng hát (Autocorrelation Harmonicity — FFT vectorized, nhanh gấp ~10x YIN):
     - Giọng HÁT ngân vang có sóng hài tuần hoàn cực rõ: `harm ~ 0.86–0.95`, `hi_harm (>=0.78) ~ 0.72–0.95`.
     - Giọng ĐỌC / RAP giàu phụ âm bật hơi & ngắt chữ: `harm ~ 0.65–0.82`, `hi_harm ~ 0.25–0.60`.
  2. Tỷ lệ giữ nốt giai điệu (`tonal_hold >= 160ms` với `harm >= 0.70` & `|Δpitch| < 0.45st`):
     - Giọng HÁT: `0.42–0.76` (ngân nốt rõ ràng).
     - Giọng RAP: `0.10–0.28` (nhả âm tiết ngắt nhịp liên tục, hầu như không ngân nốt).
  3. Biên độ lên xuống giai điệu vĩ mô (`macro_melodic_range`, lọc trung vị 300ms để khử dấu thanh tiếng Việt):
     - Giọng HÁT lên xuống theo cung bậc nốt nhạc (`6–18 bán cung`).
     - Giọng RAP phẳng / hẹp quanh giọng nói (`1.5–5.8 bán cung`), thường hạ quãng giọng (`pitch_shift < -2st`).
  4. Đồng bộ theo biên câu lời (TTML/LRC, loại bỏ câu bè `x-bg`, vocal chop & điệp khúc lặp) để
     cắt mốc bắt đầu/kết thúc chuẩn theo câu và không cắt ngang nửa chữ.
"""
from __future__ import annotations

import re
import unicodedata
import xml.etree.ElementTree as ET
from pathlib import Path

import numpy as np
from scipy.ndimage import median_filter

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
_VOCALIZE_TOKEN_RE = re.compile(
    r"^(?:oh+|ooh+|ah+|aah+|eh+|uh+|hm+|mm+|la+|na+|da+|ya+|yeah+|hey+|woah+|whoa+|ayy+|ey+|ha+)$",
    re.IGNORECASE,
)
_RAPPER_HINT_RE = re.compile(
    r"\b(?:feat\.?|ft\.?|cùng với|rap|đen|binz|karik|suboi|low g|b ray|bray|tlinh|mck|"
    r"hieuthuhai|rhymastic|wowy|andree|obito|wxrdie|gducky|datmaniac|bigdaddy|ricky star|"
    r"mr\.?a|da lab|bigbang|blackpink|bts|stray kids|xg|eminem|drake|kendrick|nicki|cardi|"
    r"megan|wiz khalifa|snoop|post malone)\b",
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
            vg = _VOWEL_GROUP_RE.findall(wl)
            syl = len(vg) if vg else 1
            if wl.endswith("e") and syl > 1 and not wl.endswith("le"):
                syl -= 1
            latin_syl += max(1, syl)
    return cjk + latin_syl


def _rhyme_key(text: str) -> str:
    clean = _PAREN_ADLIB_RE.sub(" ", text or "").strip()
    tokens = re.findall(r"[A-Za-zÀ-ỹ]+|[\uac00-\ud7a3]", clean)
    if not tokens:
        return ""
    last = tokens[-1]
    if "\uac00" <= last <= "\ud7a3":
        code = ord(last) - 0xAC00
        vowel = (code % (21 * 28)) // 28
        coda = code % 28
        return f"kr_{vowel}_{coda}"
    plain = _strip_accents(last)
    m = re.search(r"[aeiouy][a-z]*$", plain)
    return m.group(0)[-3:] if m else plain[-2:]


def _clean_main_text(text: str) -> str:
    return re.sub(r"\s+", " ", _PAREN_ADLIB_RE.sub(" ", text or "")).strip()


def _is_vocalize_line(text: str) -> bool:
    tokens = re.findall(r"[A-Za-zÀ-ỹ]+|[\u3040-\u30ff\u4e00-\u9fff\uac00-\ud7a3]", text or "")
    if not tokens:
        return True
    non_voc = [t for t in tokens if not _VOCALIZE_TOKEN_RE.match(t)]
    return len(non_voc) <= 1


def _segment_lexical_diversity(seg_lines: list[dict]) -> tuple[float, float]:
    all_words: list[str] = []
    norm_lines: list[str] = []
    for ln in seg_lines:
        norm = re.sub(r"[^\w\s]", "", ln["text"].lower(), flags=re.UNICODE).strip()
        norm_lines.append(norm)
        all_words.extend(re.findall(r"[A-Za-zÀ-ỹ0-9]+|[\u3040-\u30ff\u4e00-\u9fff\uac00-\ud7a3]", norm))
    if not all_words:
        return 0.0, 0.0
    return len(set(all_words)) / len(all_words), len(set(norm_lines)) / max(1, len(norm_lines))


def parse_lyric_lines_for_rap(ttml: str = "", lrc: str = "") -> list[dict]:
    """Trích danh sách câu lời chính (đã lọc x-bg & ad-lib) kèm chỉ số câu/âm tiết."""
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

                main_spans: list[tuple[float, float, str]] = []
                in_paren = False
                for child in list(p):
                    if child.tag.split("}")[-1] != "span":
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
                    txt = _clean_main_text(" ".join(x[2] for x in main_spans))
                    line_b = main_spans[0][0]
                    line_e = max(x[1] for x in main_spans)
                    wdurs = [max(0.03, x[1] - x[0]) for x in main_spans]
                else:
                    parts = [p.text or ""]
                    for child in list(p):
                        role = child.attrib.get(f"{{{_TTM_NS}}}role", "")
                        if role not in ("x-bg", "x-roman", "x-translation"):
                            parts.append("".join(child.itertext()))
                        if child.tail:
                            parts.append(child.tail)
                    txt = _clean_main_text("".join(parts))
                    line_b, line_e, wdurs = b, e, []

                if not txt or _META_LINE_RE.match(txt):
                    continue
                syl = _count_syllables(txt)
                if syl < 2:
                    continue
                dur = max(0.35, line_e - line_b)
                lines.append({
                    "start": round(line_b, 2),
                    "end": round(line_e, 2),
                    "text": txt,
                    "syllables": syl,
                    "sps": syl / dur,
                    "has_words": bool(wdurs),
                    "med_wd": float(np.median(wdurs)) if wdurs else (dur / max(1, syl)),
                    "max_wd": float(max(wdurs)) if wdurs else (dur / max(1, syl)),
                    "long_ratio": (sum(1 for w in wdurs if w >= 0.55) / len(wdurs)) if wdurs else 0.0,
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
            t1 = min((parsed_raw[idx + 1][0] if idx + 1 < len(parsed_raw) else (t0 + 4.0)), t0 + 10.0)
            if t1 <= t0 + 0.3:
                continue
            syl = _count_syllables(txt)
            if syl < 2:
                continue
            dur = max(0.35, t1 - t0)
            wdurs = [max(0.04, min(2.0, words[k + 1][0] - words[k][0])) for k in range(len(words) - 1)] if len(words) >= 2 else []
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
                "agent": "",
                "rhyme": _rhyme_key(txt),
            })

    lines.sort(key=lambda x: x["start"])
    return lines


def _autocorr_pitch_and_harmonicity(
    y: np.ndarray,
    sr: int = 16000,
    frame_length: int = 1024,
    hop_length: int = 320,
    fmin: float = 70.0,
    fmax: float = 680.0,
) -> tuple[np.ndarray, np.ndarray]:
    """Tính nhanh F0 và độ sóng hài (normalized autocorrelation peak) bằng FFT (~10x nhanh hơn YIN)."""
    import librosa

    min_lag = max(2, int(sr / fmax))
    max_lag = min(frame_length - 2, int(sr / fmin))
    frames = librosa.util.frame(y, frame_length=frame_length, hop_length=hop_length)
    frames = frames - np.mean(frames, axis=0, keepdims=True)
    energy = np.sum(frames * frames, axis=0) + 1e-10
    n_fft = 2048
    spec = np.fft.rfft(frames, n=n_fft, axis=0)
    ac = np.fft.irfft(spec * np.conj(spec), n=n_fft, axis=0)[: max_lag + 1]
    ac_norm = ac / energy[None, :]
    sub = ac_norm[min_lag : max_lag + 1]
    peak_idx = np.argmax(sub, axis=0) + min_lag
    peak_val = np.clip(np.max(sub, axis=0), 0.0, 1.0)
    f0 = sr / np.maximum(peak_idx, 1)
    return f0, peak_val


def _extract_vocal_melody_context(vocals_path: Path) -> dict | None:
    """Trích chuỗi khung âm học toàn bài từ vocals.mp3 (chỉ giải mã 1 lần ~0.15s/bài)."""
    if not vocals_path.exists():
        return None
    try:
        import librosa
    except Exception:
        return None

    try:
        y, sr = librosa.load(str(vocals_path), sr=16000, mono=True)
    except Exception:
        return None
    if y is None or len(y) < sr * 4:
        return None

    hop = 320  # 20ms
    win = 1024
    f0, harm = _autocorr_pitch_and_harmonicity(y, sr=sr, frame_length=win, hop_length=hop)
    rms = librosa.feature.rms(y=y, frame_length=win, hop_length=hop)[0]
    n_frames = min(len(f0), len(rms), len(harm))
    f0 = f0[:n_frames]
    harm = harm[:n_frames]
    rms = rms[:n_frames]
    semi = 12.0 * np.log2(np.maximum(f0, 1.0) / 220.0)

    nz = rms[rms > 1e-5]
    if len(nz) < 25:
        return None
    rms_thresh = float(np.percentile(nz, 30)) * 0.45
    active_all = rms > rms_thresh
    voiced_all = active_all & (harm > 0.58)
    song_pitch_med = float(np.median(semi[voiced_all])) if voiced_all.sum() > 20 else 0.0

    # Chuỗi onset để đo nhịp ngắt chữ (staccato flow)
    onset_env = librosa.onset.onset_strength(y=y, sr=sr, hop_length=hop)[:n_frames]
    return {
        "sr": sr,
        "hop": hop,
        "n_frames": n_frames,
        "semi": semi,
        "harm": harm,
        "rms": rms,
        "rms_thresh": rms_thresh,
        "song_pitch_med": song_pitch_med,
        "onset_env": onset_env,
    }


def _measure_window_melodicity(ctx: dict, t0: float, t1: float) -> dict | None:
    """Đo độ giai điệu vs thuần đọc trong khoảng [t0, t1] giây."""
    sr = ctx["sr"]
    hop = ctx["hop"]
    i0 = max(0, int(t0 * sr / hop))
    i1 = min(ctx["n_frames"], int(t1 * sr / hop))
    if i1 - i0 < 12:
        return None

    r = ctx["rms"][i0:i1]
    h = ctx["harm"][i0:i1]
    s = ctx["semi"][i0:i1]
    act = r > ctx["rms_thresh"]
    act_cnt = int(act.sum())
    if act_cnt < 10:
        return None

    med_harm = float(np.median(h[act]))
    hi_harm = float(np.mean(h[act] >= 0.78))

    # Tonal note hold: khung liên tiếp có sóng hài trong (harm >= 0.70) VÀ giữ cao độ (|ds| < 0.45st) >= 160ms (8 khung)
    ds = np.abs(np.diff(s))
    good = act[:-1] & act[1:] & (h[:-1] >= 0.70) & (h[1:] >= 0.70) & (ds < 0.45)
    cur = 0
    sust = 0
    for g in good:
        if g:
            cur += 1
        else:
            if cur >= 8:
                sust += cur
            cur = 0
    if cur >= 8:
        sust += cur
    tonal_hold = sust / max(1, act_cnt)

    # Biên độ giai điệu vĩ mô (lọc trung vị 300ms để bỏ qua thanh điệu ngắn tiếng Việt)
    voiced = act & (h > 0.58)
    if int(voiced.sum()) >= 12:
        k_size = min(15, int(voiced.sum()) | 1)
        sv = median_filter(s[voiced], size=max(3, k_size))
        p10, p90 = np.percentile(sv, [10, 90])
        melodic_range = float(p90 - p10)
        pitch_shift = float(np.median(sv) - ctx["song_pitch_med"])
    else:
        melodic_range = 0.0
        pitch_shift = 0.0

    # Mật độ ngắt nhịp (onset rate)
    oe = ctx["onset_env"][i0:i1]
    onset_mean = float(np.mean(oe)) if len(oe) else 0.0

    return {
        "med_harm": med_harm,
        "hi_harm": hi_harm,
        "tonal_hold": tonal_hold,
        "melodic_range": melodic_range,
        "pitch_shift": pitch_shift,
        "onset_mean": onset_mean,
    }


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
    """Phát hiện đoạn Rap v2 dựa trên Độ Giai Điệu & Sóng Hài Giọng Hát (vocals.mp3) + cấu trúc lời."""
    lines = parse_lyric_lines_for_rap(ttml=ttml, lrc=lrc)
    if len(lines) < 3:
        return {"rap_sections": [], "rap_meta": {"mode": "none", "is_full_rap": False, "rap_ratio": 0.0}}

    vocals_path = (Path(song_dir) / "vocals.mp3") if song_dir else Path("/nonexistent")
    ctx = _extract_vocal_melody_context(vocals_path)

    # Tỷ lệ gieo vần lân cận ±2 câu
    rhyme_scores: list[float] = []
    for i, ln in enumerate(lines):
        rk = ln["rhyme"]
        if not rk:
            rhyme_scores.append(0.0)
            continue
        matches = sum(1 for j in range(max(0, i - 2), min(len(lines), i + 3)) if j != i and lines[j]["rhyme"] == rk)
        rhyme_scores.append(_clamp01(matches / 2.0))

    med_sps = float(np.median([ln["sps"] for ln in lines]))
    artist_rap_hint = bool(_RAPPER_HINT_RE.search(f"{title} {artist}"))
    has_audio = ctx is not None

    raw_scores: list[float] = []
    line_audio: list[dict | None] = []

    for i, ln in enumerate(lines):
        # Với âm học, đo trên cửa sổ ngữ cảnh tối thiểu 3.0s quanh câu để đo được biên độ giai điệu chính xác
        m = None
        if ctx is not None:
            t0 = ln["start"]
            t1 = ln["end"]
            if (t1 - t0) < 2.2:
                pad = (2.2 - (t1 - t0)) * 0.5
                t0 = max(0.0, t0 - pad)
                t1 = t1 + pad
            m = _measure_window_melodicity(ctx, t0, t1)
        line_audio.append(m)

        sps = ln["sps"]
        if m is not None:
            # --- LÕI CHÍNH: PHÂN BIỆT HÁT CÓ GIAI ĐIỆU vs THUẦN ĐỌC/RAP ---
            # 1. Độ giữ nốt trong trẻo >= 160ms (hát: 0.42–0.76 ; rap: 0.14–0.26)
            hold_rap = _lin(0.36 - m["tonal_hold"], 0.0, 0.20)
            # 2. Tỷ lệ sóng hài cao (hát: 0.72–0.94 ; rap: 0.25–0.62)
            hih_rap = _lin(0.70 - m["hi_harm"], 0.0, 0.28)
            harm_rap = _lin(0.86 - m["med_harm"], 0.0, 0.14)
            # 3. Biên độ giai điệu phẳng/hẹp (hát lên xuống 7–18st ; rap phẳng 1.5–5.5st)
            flat_melody = _lin(7.0 - m["melodic_range"], 0.0, 4.5)
            # 4. Hạ quãng về giọng nói (rap thường thấp hơn giọng hát điệp khúc >= 2.5st)
            low_reg_bonus = _lin(-m["pitch_shift"], 2.0, 8.0)

            vocal_rap_score = (
                0.38 * hold_rap
                + 0.28 * hih_rap
                + 0.16 * harm_rap
                + 0.13 * flat_melody
                + 0.05 * low_reg_bonus
            )

            # Tín hiệu phụ từ lời (chỉ chiếm 15% — KHÔNG ép rap phải nhanh hơn bài gốc!)
            flow_bonus = 0.55 * _lin(sps, 2.8, 5.2) + 0.45 * rhyme_scores[i]
            score = 0.85 * vocal_rap_score + 0.15 * flow_bonus

            # CHẶN CỨNG GIỌNG HÁT CÓ GIAI ĐIỆU RÕ:
            # - Nếu sóng hài cao như hát chuẩn (hi_harm >= 0.72 & med_harm >= 0.86) -> HÁT (loại Super Shy, Thủy Triều!)
            if m["hi_harm"] >= 0.71 and m["med_harm"] >= 0.85:
                score *= 0.22
            # - Nếu ngân giữ nốt rõ (tonal_hold >= 0.40) -> HÁT
            if m["tonal_hold"] >= 0.40:
                score *= 0.25
            # - Nếu giai điệu bay lên xuống mạnh (>= 8.5 bán cung) -> HÁT (loại đôi mắt kẻ tình si, ballad cao trào!)
            if m["melodic_range"] >= 8.5:
                score *= 0.30
        else:
            # Fallback bảo thủ khi không có vocals.mp3 cục bộ (chỉ bắt các đoạn rap cực rõ ràng để tránh báo nhầm)
            sps_abs = _lin(sps, 3.8, 5.8)
            sps_rel = _lin(sps / max(1.5, med_sps), 1.25, 1.75)
            no_hold = _lin(0.60 - ln["max_wd"], 0.0, 0.28) if ln["has_words"] else 0.5
            score = 0.45 * sps_abs + 0.25 * sps_rel + 0.15 * no_hold + 0.15 * rhyme_scores[i]
            if not artist_rap_hint:
                score *= 0.72
            if sps < 4.1 or (ln["has_words"] and ln["long_ratio"] > 0.08):
                score *= 0.30

        raw_scores.append(round(_clamp01(score), 4))

    # Làm mượt theo chuỗi 3 câu
    n = len(lines)
    smooth_scores: list[float] = []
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

    # Hysteresis segmentation
    seed_th = 0.56 if has_audio else 0.62
    ext_th = 0.40 if has_audio else 0.48

    is_rap = [False] * n
    for i in range(n):
        if smooth_scores[i] >= seed_th and not _is_vocalize_line(lines[i]["text"]):
            is_rap[i] = True
    changed = True
    while changed:
        changed = False
        for i in range(n):
            if is_rap[i]:
                for nb in (i - 1, i + 1):
                    if 0 <= nb < n and not is_rap[nb] and not _is_vocalize_line(lines[nb]["text"]):
                        gap = (lines[i]["start"] - lines[nb]["end"]) if nb < i else (lines[nb]["start"] - lines[i]["end"])
                        if gap < 2.8 and (smooth_scores[nb] >= ext_th or raw_scores[nb] >= seed_th):
                            is_rap[nb] = True
                            changed = True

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
            if gap < 3.8 and (seg[0] - prev_j) <= 2:
                merged[-1] = (prev_i, seg[1])
                continue
        merged.append(seg)

    # Đếm lặp câu điệp khúc trên toàn bài
    line_norm_counts: dict[str, int] = {}
    for ln in lines:
        norm = re.sub(r"[^\w\s]", "", ln["text"].lower(), flags=re.UNICODE).strip()
        if len(norm) >= 8:
            line_norm_counts[norm] = line_norm_counts.get(norm, 0) + 1

    rap_sections: list[dict] = []
    total_rap_sec = 0.0
    for a, b in merged:
        seg_lines = lines[a : b + 1]
        n_lines = len(seg_lines)
        start_sec = float(seg_lines[0]["start"])
        end_sec = float(seg_lines[-1]["end"])
        seg_dur = end_sec - start_sec
        avg_conf = float(np.mean(smooth_scores[a : b + 1]))

        if not ((n_lines >= 3 and seg_dur >= 7.0) or (n_lines >= 2 and seg_dur >= 6.5 and avg_conf >= 0.72)):
            continue

        # Kiểm định giai điệu CẤP CỤM (segment-level acoustic verification trên toàn cụm [start, end]):
        # Rất quan trọng: trên cả đoạn 10-30 giây, hát thật sẽ lộ rõ biên độ giai điệu & sóng hài ngân!
        if ctx is not None:
            seg_m = _measure_window_melodicity(ctx, start_sec, end_sec)
            if seg_m is not None:
                # Nếu cả đoạn giữ sóng hài hát rõ (hi_harm >= 0.67) HOẶC ngân nốt rõ (tonal_hold >= 0.34)
                # HOẶC giai điệu lên xuống cực rộng (>= 9.5 bán cung mà không phải tụt quãng rap) -> loại!
                if seg_m["hi_harm"] >= 0.67 or seg_m["tonal_hold"] >= 0.34:
                    continue
                if seg_m["melodic_range"] >= 9.5 and seg_m["hi_harm"] >= 0.55:
                    continue

        word_div, line_div = _segment_lexical_diversity(seg_lines)
        if word_div < 0.42 or line_div < 0.60:
            continue
        repeated_elsewhere = sum(
            1 for ln in seg_lines
            if line_norm_counts.get(re.sub(r"[^\w\s]", "", ln["text"].lower(), flags=re.UNICODE).strip(), 0) >= 3
        )
        if repeated_elsewhere / max(1, n_lines) >= 0.50:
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

    total_lyric_sec = sum(max(0.5, ln["end"] - ln["start"]) for ln in lines)
    rap_ratio = round(min(1.0, total_rap_sec / max(10.0, total_lyric_sec)), 3)
    is_full_rap = rap_ratio >= 0.68

    return {
        "rap_sections": rap_sections,
        "rap_meta": {
            "mode": "vocal_melody_v2" if has_audio else "lyrics_conservative_v2",
            "is_full_rap": is_full_rap,
            "rap_ratio": rap_ratio,
        },
    }
