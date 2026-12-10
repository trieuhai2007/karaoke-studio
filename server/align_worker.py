from __future__ import annotations

import math
import os
import re
import sys
import unicodedata
import xml.etree.ElementTree as ET
from pathlib import Path
from xml.sax.saxutils import escape as xml_escape

try:
    import pykakasi as _pykakasi
    _kks = _pykakasi.kakasi()
except Exception:
    _kks = None

_KO_INIT = ["g", "kk", "n", "d", "tt", "r", "m", "b", "pp", "s", "ss", "", "j", "jj", "ch", "k", "t", "p", "h"]
_KO_MED = ["a", "ae", "ya", "yae", "eo", "e", "yeo", "ye", "o", "wa", "wae", "oe", "yo", "u", "wo", "we", "wi", "yu", "eu", "ui", "i"]
_KO_FIN = ["", "k", "k", "k", "n", "n", "n", "t", "l", "l", "l", "l", "l", "l", "l", "l", "m", "p", "p", "t", "t", "ng", "t", "t", "k", "t", "p", "t"]

_META_LINE_RE = re.compile(
    r"^(?:(?:sáng tác|nhạc sĩ|tác giả|trình bày|ca sĩ|lyricist|composer|producer|arranger|arranged by|written by|performed by|music by|vocal|lyrics)\s*[:：\-]|[\[(（]?\s*(?:intro|music|instrumental|interlude|outro|nhạc dạo|giang tấu)\s*[\])）]?)$",
    re.IGNORECASE,
)
_LRC_TS_RE = re.compile(r"\[(\d{1,3}):(\d{1,2}(?:[.,]\d{1,3})?)\]")
_ENH_WORD_RE = re.compile(r"<\d{1,3}:\d{1,2}(?:[.,]\d{1,3})?>")
_CJK_NO_SPACE_RE = re.compile(r"[\u3040-\u30FF\u4E00-\u9FFF]")
_HANGUL_RE = re.compile(r"[\uAC00-\uD7A3]")
_VALID_MMS_RE = re.compile(r"[^a-z']")

_DIGIT_MAP = {
    "0": "o",
    "1": "mot",
    "2": "hai",
    "3": "ba",
    "4": "bon",
    "5": "nam",
    "6": "sau",
    "7": "bay",
    "8": "tam",
    "9": "chin",
}


def emit(msg: str) -> None:
    print(f"PROGRESS:{msg}", flush=True)


def _fmt_ttml_time(sec: float) -> str:
    sec = max(0.0, float(sec))
    total_ms = int(round(sec * 1000))
    m, rem_ms = divmod(total_ms, 60_000)
    s, ms = divmod(rem_ms, 1000)
    if m > 0:
        return f"{m}:{s:02d}.{ms:03d}"
    return f"{s}.{ms:03d}"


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


def _romanize_korean(text: str) -> str:
    out: list[str] = []
    for ch in text:
        code = ord(ch)
        if 0xAC00 <= code <= 0xD7A3:
            idx = code - 0xAC00
            out.append(_KO_INIT[idx // 588] + _KO_MED[(idx % 588) // 28] + _KO_FIN[idx % 28])
        else:
            out.append(ch)
    return "".join(out)


def _normalize_word_for_mms(word: str) -> str:
    s = (word or "").strip()
    if not s:
        return ""
    if _HANGUL_RE.search(s):
        s = _romanize_korean(s)
    if _kks is not None and _CJK_NO_SPACE_RE.search(s):
        try:
            s = "".join(item.get("hepburn", item.get("orig", "")) for item in _kks.convert(s))
        except Exception:
            pass
    s = s.replace("đ", "d").replace("Đ", "d").replace("’", "'").replace("`", "'")
    s = unicodedata.normalize("NFD", s)
    s = "".join(ch for ch in s if unicodedata.category(ch) != "Mn")
    s = s.lower()
    if any(ch.isdigit() for ch in s):
        s = "".join(_DIGIT_MAP.get(ch, ch) for ch in s)
    s = _VALID_MMS_RE.sub("", s)
    s = s.strip("'")
    return s


def tokenize_line_words(text: str) -> list[tuple[str, str, bool]]:
    """Tách 1 dòng lời thành danh sách (display_text, mms_token, add_trailing_space)."""
    clean = re.sub(r"\s+", " ", (text or "").strip())
    if not clean:
        return []

    raw_items: list[tuple[str, bool]] = []
    # Nếu là tiếng Nhật/Trung không có dấu cách -> tách cụm âm/từ tự nhiên
    if _CJK_NO_SPACE_RE.search(clean) and " " not in clean:
        if _kks is not None:
            try:
                for item in _kks.convert(clean):
                    orig = item.get("orig", "")
                    if orig:
                        raw_items.append((orig, False))
            except Exception:
                raw_items = [(ch, False) for ch in clean]
        else:
            raw_items = [(ch, False) for ch in clean]
    else:
        parts = clean.split(" ")
        for idx, part in enumerate(parts):
            if part:
                raw_items.append((part, idx < len(parts) - 1))

    result: list[tuple[str, str, bool]] = []
    for disp, has_space in raw_items:
        norm = _normalize_word_for_mms(disp)
        if not norm:
            # Gắn dấu câu/ký hiệu đứng riêng vào từ trước để không làm rỗng token CTC
            if result:
                prev_disp, prev_norm, prev_sp = result[-1]
                sep = " " if prev_sp else ""
                result[-1] = (f"{prev_disp}{sep}{disp}", prev_norm, has_space)
            else:
                result.append((disp, "*", has_space))
        else:
            result.append((disp, norm, has_space))
    return result


def parse_input_lyrics(raw_text: str) -> tuple[list[dict], bool]:
    """Đọc TTML, LRC (line hoặc enhanced) hoặc plain text -> (lines, has_timestamps)."""
    s = (raw_text or "").lstrip("\ufeff").strip()
    if not s:
        return [], False

    # 1. TTML XML
    if re.search(r"<\s*(?:\?xml|tt\b)", s, re.IGNORECASE):
        try:
            root = ET.fromstring(s)
            lines: list[dict] = []
            for p in root.iter():
                if not (p.tag.endswith("}p") or p.tag == "p"):
                    continue
                txt = re.sub(r"\s+", " ", "".join(p.itertext())).strip()
                if not txt:
                    continue
                b = p.attrib.get("begin")
                e = p.attrib.get("end")
                lines.append({
                    "start": _parse_ttml_time(b) if b else None,
                    "end": _parse_ttml_time(e) if e else None,
                    "text": txt,
                })
            if lines:
                has_ts = any(l["start"] is not None for l in lines)
                if has_ts:
                    lines.sort(key=lambda x: x["start"] if x["start"] is not None else 0.0)
                return lines, has_ts
        except Exception:
            pass

    # 2. LRC (có [mm:ss.xx])
    timed_lines: list[dict] = []
    plain_lines: list[dict] = []
    for raw_line in s.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        matches = list(_LRC_TS_RE.finditer(line))
        if matches:
            body = _LRC_TS_RE.sub("", line)
            body = _ENH_WORD_RE.sub("", body)
            body = re.sub(r"\s+", " ", body).strip()
            if not body:
                continue
            for m in matches:
                mm = int(m.group(1))
                ss = float(m.group(2).replace(",", "."))
                timed_lines.append({"start": mm * 60.0 + ss, "end": None, "text": body})
        elif not (line.startswith("[") and line.endswith("]")):
            plain_lines.append({"start": None, "end": None, "text": line})

    if timed_lines:
        timed_lines.sort(key=lambda x: x["start"])
        return timed_lines, True
    return plain_lines, False


def _compute_vocal_rms_envelope(waveform_16k, sr: int, hop_length: int = 160):
    """Tính đường bao năng lượng giọng hát (10ms/khung) để biết ca sĩ còn đang ngân hay đã nghỉ hơi."""
    import numpy as np
    if len(waveform_16k) < hop_length:
        return np.zeros(1, dtype=np.float32), hop_length / float(sr)
    n_frames = len(waveform_16k) // hop_length
    trimmed = waveform_16k[: n_frames * hop_length].reshape(n_frames, hop_length)
    rms = np.sqrt(np.mean(trimmed * trimmed, axis=1) + 1e-10)
    # Làm mượt nhẹ 3 khung (30ms)
    if len(rms) >= 3:
        kernel = np.array([0.25, 0.5, 0.25], dtype=np.float32)
        rms = np.convolve(rms, kernel, mode="same")
    return rms, hop_length / float(sr)


def _estimate_line_vocal_end(
    rms_env,
    frame_sec: float,
    line_start: float,
    max_end: float,
    num_words: int,
) -> float:
    """Hướng A (VAD-lite): Tìm biên kết thúc thực tế của giọng hát trong câu để cắt sạch phần nhạc dạo/giang tấu phía sau."""
    import numpy as np

    if max_end <= line_start + 1.2:
        return max_end
    s_f = max(0, int(round(line_start / frame_sec)))
    e_f = min(len(rms_env) - 1, int(round(max_end / frame_sec)))
    if e_f - s_f < 60:
        return max_end

    seg = rms_env[s_f : e_f + 1]
    noise_floor = float(np.percentile(seg, 15))
    peak = float(np.percentile(seg, 95))
    if peak <= 0.008:
        return max_end

    # Ngưỡng giọng hát thực sự (cao hơn nhiễu nền/reverb để không bám sang nhạc dạo)
    active_thresh = max(0.016, noise_floor + (peak - noise_floor) * 0.24)
    min_sung_frames = max(25, int(round(min(2.2, num_words * 0.085) / frame_sec)))
    silence_break_frames = 55  # >= 0.55s lặng rõ ràng -> hết câu hát, phía sau là nhạc dạo!

    active_seen = 0
    silent_streak = 0
    last_active_f = s_f

    for idx in range(len(seg)):
        f = s_f + idx
        if seg[idx] >= active_thresh:
            active_seen += 1
            silent_streak = 0
            last_active_f = f
        else:
            if active_seen >= min_sung_frames:
                silent_streak += 1
                if silent_streak >= silence_break_frames:
                    return min(max_end, (last_active_f + 1) * frame_sec + 0.22)

    return max_end


def _find_sustain_end(
    rms_env,
    frame_sec: float,
    min_end_sec: float,
    max_end_sec: float,
    word_peak_rms: float,
    ratio: float = 0.28,
) -> float:
    """Tìm thời điểm giọng hát dứt ngân thật sự theo ngưỡng chặt (tránh kéo sang reverb hoặc nhạc dạo)."""
    if max_end_sec <= min_end_sec + 0.02 or word_peak_rms <= 1e-6:
        return min_end_sec
    thresh = max(0.015, word_peak_rms * ratio)
    s_f = max(0, int(round(min_end_sec / frame_sec)))
    e_f = min(len(rms_env) - 1, int(round(max_end_sec / frame_sec)))
    if e_f <= s_f:
        return min_end_sec

    last_active = s_f
    silent_streak = 0
    for f in range(s_f, e_f + 1):
        if rms_env[f] >= thresh:
            last_active = f
            silent_streak = 0
        else:
            silent_streak += 1
            if silent_streak >= 6:  # 60ms lặng -> ngắt gọn
                break
    return max(min_end_sec, min(max_end_sec, (last_active + 1) * frame_sec))


def _repair_low_confidence_words(
    aligned: list[dict],
    line_start: float,
    max_line_end: float,
) -> list[dict]:
    """Hướng C: Dùng điểm tin cậy CTC (score) làm neo để sửa mượt các từ bị AI bắt trượt / kéo bất thường."""
    n = len(aligned)
    if n < 3:
        return aligned

    def _is_reliable(idx: int) -> bool:
        w = aligned[idx]
        dur = w["end"] - w["start"]
        score = float(w.get("score", 1.0))
        if score < 0.28:
            return False
        if idx < n - 1 and dur > 1.35:
            return False
        if dur < 0.03:
            return False
        return True

    reliable = [_is_reliable(i) for i in range(n)]
    if all(reliable) or not any(reliable):
        return aligned

    i = 0
    while i < n:
        if reliable[i]:
            i += 1
            continue
        j = i
        while j < n and not reliable[j]:
            j += 1
        # Sửa cụm từ [i .. j-1] giữa 2 neo tin cậy (i-1) và (j)
        left_bound = aligned[i - 1]["end"] if i > 0 else max(0.0, min(line_start, aligned[j]["start"] - 0.15 * (j - i)))
        right_bound = aligned[j]["start"] if j < n else min(max_line_end, left_bound + max(0.35, 0.28 * (j - i)))
        span = right_bound - left_bound
        if span >= 0.06 * (j - i):
            weights = [max(1, int(aligned[k].get("tok_len") or len(aligned[k]["text"]))) for k in range(i, j)]
            total_w = float(sum(weights))
            cur_t = left_bound
            for k, wt in zip(range(i, j), weights):
                seg = span * (wt / total_w)
                nxt_t = min(right_bound, cur_t + seg)
                aligned[k]["start"] = cur_t
                aligned[k]["end"] = max(cur_t + 0.05, nxt_t)
                cur_t = nxt_t
        i = j

    return aligned


def _smooth_aligned_line(
    aligned: list[dict],
    rms_env,
    frame_sec: float,
    max_line_end: float,
) -> list[dict]:
    """Hướng B: Làm mượt thông minh dựa theo năng lượng giọng hát thật (không nối cứng qua khoảng nghỉ nhịp):
    - Bù nhẹ độ trễ mở âm CTC (-20ms).
    - Chỉ nối liền cur.end = nxt.start khi khoảng hở cực nhỏ (<= 0.11s) HOẶC giọng hát thực sự ngân liên tục qua khoảng hở.
    - Khi có nhịp nghỉ thật giữa 2 từ, chỉ nới nhẹ đuôi nguyên âm (+0.05s..0.08s theo RMS) rồi dừng gọn đúng phách!
    - Chữ cuối câu chỉ kéo ngân tối đa 1.85s theo ngưỡng RMS chặt để tuyệt đối không tràn sang nhạc dạo.
    """
    if not aligned:
        return aligned

    # 1. Bù nhẹ attack -20ms cho điểm mở đầu từng từ
    for i, w in enumerate(aligned):
        min_s = aligned[i - 1]["start"] + 0.05 if i > 0 else 0.0
        w["start"] = max(min_s, w["start"] - 0.020)
        if w["end"] < w["start"] + 0.07:
            w["end"] = w["start"] + 0.07

    def _slice_peak(t0: float, t1: float) -> float:
        f0 = max(0, int(round(t0 / frame_sec)))
        f1 = min(len(rms_env), int(round(max(t0 + 0.04, t1) / frame_sec)))
        return float(rms_env[f0:f1].max()) if f1 > f0 else 0.04

    # 2. Xử lý khoảng chuyển tiếp giữa các từ trong cùng 1 câu
    for i in range(len(aligned) - 1):
        cur = aligned[i]
        nxt = aligned[i + 1]
        gap = nxt["start"] - cur["end"]
        if gap <= 0:
            mid = (cur["end"] + nxt["start"]) / 2.0
            cur["end"] = max(cur["start"] + 0.05, min(nxt["start"], mid))
            nxt["start"] = cur["end"]
            if nxt["end"] < nxt["start"] + 0.07:
                nxt["end"] = nxt["start"] + 0.07
            continue

        # Khoảng hở <= 0.11s -> hát liền hơi không nghỉ -> nối sát mượt
        if gap <= 0.11:
            cur["end"] = nxt["start"]
            continue

        word_peak = _slice_peak(cur["start"], cur["end"])
        has_punct_pause = bool(re.search(r"[,.;!?…—–]$", (cur.get("text") or "").strip()))

        # Kiểm tra xem trong khoảng hở [cur.end .. nxt.start] ca sĩ có thực sự ngân nối liên tục hay nghỉ nhịp
        g0 = max(0, int(round(cur["end"] / frame_sec)))
        g1 = min(len(rms_env), int(round(nxt["start"] / frame_sec)))
        continuous_voice = False
        if not has_punct_pause and gap <= 0.42 and g1 > g0 + 2:
            gap_slice = rms_env[g0:g1]
            if float(gap_slice.min()) >= word_peak * 0.35 and float(gap_slice.mean()) >= word_peak * 0.45:
                continuous_voice = True

        if continuous_voice:
            cur["end"] = nxt["start"]
        else:
            # Có nhịp nghỉ thật -> chỉ nới nhẹ đuôi nguyên âm theo RMS thực tế (tối đa +0.08s..0.60s nếu đang ngân), KHÔNG nối ép sang từ kế!
            tail_cap = min(nxt["start"] - 0.03, cur["end"] + (0.12 if has_punct_pause else 0.55))
            sustained = _find_sustain_end(rms_env, frame_sec, cur["end"], tail_cap, word_peak, ratio=0.32)
            # Bù tối thiểu +0.045s (nếu đủ chỗ) để chữ không bị nháy quá cụt
            min_natural = min(nxt["start"] - 0.03, cur["end"] + 0.045)
            cur["end"] = max(sustained, min_natural)

    # 3. Chữ cuối câu: theo độ ngân thật với ngưỡng chặt & trần tối đa 1.85s để không tràn vào nhạc dạo
    last = aligned[-1]
    last_peak = _slice_peak(last["start"], last["end"])
    sustain_cap = min(max_line_end, last["start"] + 1.85)
    if sustain_cap > last["end"] + 0.03:
        sustained_last = _find_sustain_end(rms_env, frame_sec, last["end"], sustain_cap, last_peak, ratio=0.28)
        min_natural_last = min(sustain_cap, last["end"] + 0.06)
        last["end"] = max(sustained_last, min_natural_last)

    return aligned


def _load_clean_vocal_waveform(audio_path: Path, sr: int):
    """Tải sóng âm 16kHz; nếu không có vocals.mp3 (bài Official Instrumental có original.mp3 + instrumental.mp3)
    thì tự thực hiện Spectral Subtraction nhẹ trong ~0.6s để lọc sạch giọng hát trước khi đưa vào MMS_FA."""
    import librosa
    import numpy as np

    y, _ = librosa.load(str(audio_path), sr=sr, mono=True)
    if audio_path.name.lower() == "vocals.mp3":
        return y

    inst_path = audio_path.parent / "instrumental.mp3"
    if inst_path.exists() and inst_path.stat().st_size > 10_000 and inst_path.resolve() != audio_path.resolve():
        try:
            emit("Đang tách nhẹ giọng hát từ Official Inst + Original để căn lời chính xác hơn...")
            y_inst, _ = librosa.load(str(inst_path), sr=sr, mono=True)
            n = min(len(y), len(y_inst))
            if n > sr * 5:
                stft_orig = librosa.stft(y[:n], n_fft=1024, hop_length=256)
                stft_inst = librosa.stft(y_inst[:n], n_fft=1024, hop_length=256)
                mag_o = np.abs(stft_orig)
                mag_i = np.abs(stft_inst)
                # Wiener-like soft vocal mask giúp giữ nguyên nguyên âm/phụ âm và triệt nền nhạc
                mask = np.clip((mag_o - 0.85 * mag_i) / (mag_o + 1e-8), 0.05, 1.0)
                stft_voc = stft_orig * mask
                y_voc = librosa.istft(stft_voc, hop_length=256, length=n)
                return y_voc.astype(np.float32)
        except Exception as sub_err:
            print(f"[Spectral Vocal Extract Fallback]: {sub_err}", file=sys.stderr)
    return y


def _proportional_fallback(words: list[tuple[str, str, bool]], start_sec: float, end_sec: float) -> list[dict]:
    dur = max(0.25, end_sec - start_sec)
    weights = [max(1, len(tok)) for _, tok, _ in words]
    total_w = float(sum(weights))
    cur = start_sec
    out: list[dict] = []
    for (disp, _, has_sp), w in zip(words, weights):
        seg = dur * (w / total_w)
        nxt = min(end_sec, cur + seg)
        out.append({"text": disp, "space": has_sp, "start": cur, "end": max(cur + 0.05, nxt)})
        cur = nxt
    return out


def _align_window_ctc(
    model,
    tokenizer,
    aligner,
    device,
    waveform_16k,
    sr: int,
    win_start: float,
    win_end: float,
    words: list[tuple[str, str, bool]],
    fallback_start: float,
    fallback_end: float,
) -> list[dict]:
    import torch

    s_idx = max(0, int(round(win_start * sr)))
    e_idx = min(len(waveform_16k), int(round(win_end * sr)))
    if e_idx - s_idx < int(0.18 * sr):
        return _proportional_fallback(words, fallback_start, fallback_end)

    chunk = waveform_16k[s_idx:e_idx]
    chunk_dur = len(chunk) / float(sr)

    # Bọc "*" hai đầu để CTC hấp thụ phần nhạc/giọng thừa ở rìa khung cửa sổ
    transcript = ["*"] + [tok for _, tok, _ in words] + ["*"]
    tokens = tokenizer(transcript)
    flat_len = sum(len(t) for t in tokens)

    tensor = torch.from_numpy(chunk).float().unsqueeze(0).to(device)
    with torch.inference_mode():
        emission, _ = model(tensor)
    em_2d = emission[0].detach().cpu()

    num_frames = int(em_2d.shape[0])
    if num_frames <= flat_len + 2:
        # Thử bỏ wildcard nếu câu quá ngắn
        transcript_plain = [tok for _, tok, _ in words]
        tokens_plain = tokenizer(transcript_plain)
        if num_frames <= sum(len(t) for t in tokens_plain):
            return _proportional_fallback(words, fallback_start, fallback_end)
        word_spans = aligner(em_2d, tokens_plain)
    else:
        full_spans = aligner(em_2d, tokens)
        word_spans = full_spans[1:-1]

    if len(word_spans) != len(words):
        return _proportional_fallback(words, fallback_start, fallback_end)

    ratio = chunk_dur / float(num_frames)
    aligned: list[dict] = []
    for (disp, tok, has_sp), spans in zip(words, word_spans):
        if not spans:
            prev_end = aligned[-1]["end"] if aligned else fallback_start
            aligned.append({
                "text": disp,
                "space": has_sp,
                "start": prev_end,
                "end": prev_end + 0.12,
                "score": 0.0,
                "tok_len": len(tok),
            })
            continue
        w_start = win_start + spans[0].start * ratio
        w_end = win_start + spans[-1].end * ratio
        w_end = max(w_start + 0.07, w_end)
        raw_scores = [float(getattr(s, "score", 1.0)) for s in spans]
        norm_scores = [math.exp(sc) if sc < 0.0 else sc for sc in raw_scores]
        avg_score = sum(norm_scores) / max(1, len(norm_scores))
        aligned.append({
            "text": disp,
            "space": has_sp,
            "start": w_start,
            "end": w_end,
            "score": avg_score,
            "tok_len": len(tok),
        })

    # Chuẩn hóa thứ tự tăng dần & kẹp nhẹ trong ranh giới an toàn
    for i in range(len(aligned)):
        if i > 0 and aligned[i]["start"] < aligned[i - 1]["end"]:
            # Cho phép chồng nhẹ <= 0.03s hoặc nối sát
            mid = (aligned[i - 1]["end"] + aligned[i]["start"]) / 2.0
            aligned[i - 1]["end"] = max(aligned[i - 1]["start"] + 0.06, mid)
            aligned[i]["start"] = aligned[i - 1]["end"]
            if aligned[i]["end"] <= aligned[i]["start"]:
                aligned[i]["end"] = aligned[i]["start"] + 0.08
    return aligned


def build_ttml(aligned_lines: list[dict], total_dur: float) -> str:
    dur_attr = _fmt_ttml_time(total_dur)
    parts = [
        '<?xml version="1.0" encoding="utf-8"?>',
        '<tt xmlns="http://www.w3.org/ns/ttml" '
        'xmlns:ttm="http://www.w3.org/ns/ttml#metadata" '
        'xmlns:itunes="http://music.apple.com/lyric-ttml-internal" '
        'itunes:timing="Word">',
        "  <head>",
        "    <metadata>",
        '      <ttm:agent type="person" xml:id="v1"/>',
        "    </metadata>",
        "  </head>",
        f'  <body dur="{dur_attr}">',
        f'    <div begin="{_fmt_ttml_time(aligned_lines[0]["start"] if aligned_lines else 0.0)}" end="{dur_attr}">',
    ]

    for idx, line in enumerate(aligned_lines, start=1):
        l_start = _fmt_ttml_time(line["start"])
        l_end = _fmt_ttml_time(line["end"])
        words = line.get("words") or []
        if words:
            spans_html = []
            for w in words:
                ws = _fmt_ttml_time(w["start"])
                we = _fmt_ttml_time(w["end"])
                txt = xml_escape(w["text"])
                trail = " " if w.get("space") else ""
                spans_html.append(f'<span begin="{ws}" end="{we}">{txt}</span>{trail}')
            inner = "".join(spans_html).rstrip()
            parts.append(f'      <p begin="{l_start}" end="{l_end}" ttm:agent="v1" itunes:key="L{idx}">{inner}</p>')
        else:
            txt = xml_escape(line.get("text") or "")
            parts.append(f'      <p begin="{l_start}" end="{l_end}" ttm:agent="v1" itunes:key="L{idx}">{txt}</p>')

    parts.extend([
        "    </div>",
        "  </body>",
        "</tt>",
    ])
    return "\n".join(parts) + "\n"


def main() -> int:
    if len(sys.argv) < 4:
        print("Usage: python -m server.align_worker <audio_path> <lyrics_in> <ttml_out> [torch_cache_dir]", file=sys.stderr)
        return 2

    audio_path = Path(sys.argv[1]).resolve()
    lyrics_in = Path(sys.argv[2]).resolve()
    ttml_out = Path(sys.argv[3]).resolve()
    torch_cache_dir = Path(sys.argv[4]).resolve() if len(sys.argv) >= 5 else (audio_path.parent.parent.parent / "models_cache" / "torch_cache")
    torch_cache_dir.mkdir(parents=True, exist_ok=True)

    cur_path = os.environ.get("PATH", "")
    extra_bins = [p for p in ("/opt/homebrew/bin", "/usr/local/bin") if p not in cur_path.split(":")]
    if extra_bins:
        os.environ["PATH"] = ":".join(extra_bins) + (":" + cur_path if cur_path else "")

    os.environ["TORCH_HOME"] = str(torch_cache_dir)
    os.environ.setdefault("PYTORCH_ENABLE_MPS_FALLBACK", "1")

    raw_lyrics = lyrics_in.read_text(encoding="utf-8")
    lines, has_ts = parse_input_lyrics(raw_lyrics)
    if not lines:
        print("Không tìm thấy nội dung lời bài hát hợp lệ để căn chỉnh.", file=sys.stderr)
        return 3

    try:
        import librosa
        import torch
        from torchaudio.pipelines import MMS_FA as bundle
    except ImportError as exc:
        print(f"Thiếu thư viện căn lời AI ({exc}). Cần cài torchaudio & librosa.", file=sys.stderr)
        return 4

    emit("Đang tải sóng âm giọng hát (16kHz)...")
    sr = int(bundle.sample_rate)
    waveform = _load_clean_vocal_waveform(audio_path, sr)
    total_dur = len(waveform) / float(sr)
    if total_dur < 1.0:
        print("File âm thanh quá ngắn hoặc bị lỗi.", file=sys.stderr)
        return 5
    rms_env, rms_frame_sec = _compute_vocal_rms_envelope(waveform, sr)

    # Dùng MPS trên Apple Silicon nếu có, ngược lại chạy CPU
    if hasattr(torch.backends, "mps") and torch.backends.mps.is_available():
        device = torch.device("mps")
        hw = "Apple Silicon GPU (MPS)"
    else:
        device = torch.device("cpu")
        hw = "CPU"

    cached_hub = torch_cache_dir / "hub" / "checkpoints"
    has_cached_ckpt = cached_hub.exists() and any(cached_hub.glob("*.pt"))
    if has_cached_ckpt:
        emit(f"Đang nạp model MMS_FA trên {hw}...")
    else:
        emit("Đang tải model AI căn lời MMS_FA lần đầu (~1.18GB, tự lưu cache)...")

    model = bundle.get_model(with_star=True).to(device)
    tokenizer = bundle.get_tokenizer()
    aligner = bundle.get_aligner()

    aligned_lines: list[dict] = []

    if has_ts:
        total_lines = len(lines)
        emit(f"Đang căn từng chữ cho {total_lines} câu hát trên {hw}...")
        for idx, item in enumerate(lines):
            l_start = float(item["start"] or 0.0)
            next_start = float(lines[idx + 1]["start"]) if idx + 1 < total_lines else total_dur
            raw_end = float(item["end"]) if item.get("end") is not None else min(total_dur, max(l_start + 0.5, next_start))
            text = item["text"]

            if idx % 8 == 0 or idx == total_lines - 1:
                pct = int(round(((idx + 1) / total_lines) * 100))
                emit(f"Đang căn khớp từng chữ ({idx + 1}/{total_lines} câu • {pct}%)...")

            words = tokenize_line_words(text)
            if not words or _META_LINE_RE.match(text):
                aligned_lines.append({"start": l_start, "end": max(l_start + 0.4, raw_end), "text": text, "words": []})
                continue

            # Hướng A: Cửa sổ tỷ lệ theo số từ + cắt biên giọng hát thật (VAD-lite) để không tràn vào nhạc dạo/giang tấu!
            win_start = max(0.0, l_start - 0.25)
            word_budget = max(3.5, min(11.0, len(words) * 0.85 + 1.8))
            raw_max_end = min(total_dur, min(next_start + 0.25, l_start + word_budget))
            if item.get("end") is not None:
                raw_max_end = min(total_dur, max(raw_max_end, raw_end + 0.25))
            vad_end = _estimate_line_vocal_end(rms_env, rms_frame_sec, l_start, raw_max_end, len(words))
            win_end = min(total_dur, max(l_start + 1.1, vad_end))

            try:
                aligned_words = _align_window_ctc(
                    model, tokenizer, aligner, device,
                    waveform, sr, win_start, win_end,
                    words, l_start, min(win_end, max(l_start + 0.5, next_start)),
                )
            except Exception as line_err:
                print(f"[Align Line {idx} Fallback]: {line_err}", file=sys.stderr)
                aligned_words = _proportional_fallback(words, l_start, min(win_end, max(l_start + 0.5, next_start)))

            # Kẹp trần cuối câu theo biên giọng hát thực tế & không lấn câu kế
            cap_end = min(total_dur, win_end)
            if idx + 1 < total_lines:
                cap_end = min(cap_end, max(aligned_words[0]["start"] + 0.25, next_start - 0.03))
            for w in aligned_words:
                if w["end"] > cap_end:
                    w["end"] = cap_end
                if w["start"] >= w["end"]:
                    w["start"] = max(0.0, w["end"] - 0.07)

            # Hướng C (sửa từ score thấp theo neo) -> Hướng B (làm mượt thông minh theo RMS)
            aligned_words = _repair_low_confidence_words(aligned_words, l_start, cap_end)
            aligned_words = _smooth_aligned_line(aligned_words, rms_env, rms_frame_sec, cap_end)

            aligned_lines.append({
                "start": aligned_words[0]["start"],
                "end": aligned_words[-1]["end"],
                "text": text,
                "words": aligned_words,
            })
    else:
        # Chế độ lời thuần chưa có mốc thời gian: căn toàn bài
        emit(f"Đang căn toàn bài ({len(lines)} câu chưa có mốc giờ) trên {hw}...")
        all_words: list[tuple[int, tuple[str, str, bool]]] = []
        for l_idx, item in enumerate(lines):
            for w in tokenize_line_words(item["text"]):
                all_words.append((l_idx, w))

        if not all_words:
            print("Không có từ hợp lệ để căn chỉnh.", file=sys.stderr)
            return 6

        flat_words = [w for _, w in all_words]
        # Nếu bài dài hơn 5 phút, chuyển sang CPU cho emission để tránh vượt giới hạn MPS
        run_dev = torch.device("cpu") if total_dur > 300 else device
        if run_dev != device:
            model = model.to(run_dev)
        aligned_flat = _align_window_ctc(
            model, tokenizer, aligner, run_dev,
            waveform, sr, 0.0, total_dur,
            flat_words, 0.0, total_dur,
        )
        per_line: dict[int, list[dict]] = {}
        for (l_idx, _), w_obj in zip(all_words, aligned_flat):
            per_line.setdefault(l_idx, []).append(w_obj)
        for l_idx, item in enumerate(lines):
            w_list = per_line.get(l_idx) or []
            if w_list:
                next_l_words = per_line.get(l_idx + 1) or []
                cap_end = (next_l_words[0]["start"] - 0.03) if next_l_words else total_dur
                w_list = _smooth_aligned_line(w_list, rms_env, rms_frame_sec, max(w_list[-1]["end"], cap_end))
                aligned_lines.append({
                    "start": w_list[0]["start"],
                    "end": w_list[-1]["end"],
                    "text": item["text"],
                    "words": w_list,
                })

    ttml_str = build_ttml(aligned_lines, total_dur)
    ttml_out.write_text(ttml_str, encoding="utf-8")
    emit(f"Hoàn tất! Đã căn khớp {len(aligned_lines)} câu thành Word-by-Word.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
