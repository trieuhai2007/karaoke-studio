from __future__ import annotations

import json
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

try:
    from pypinyin import Style as _PinyinStyle
    from pypinyin import lazy_pinyin as _lazy_pinyin
except Exception:
    _lazy_pinyin = None
    _PinyinStyle = None

_KO_INIT = ["g", "kk", "n", "d", "tt", "r", "m", "b", "pp", "s", "ss", "", "j", "jj", "ch", "k", "t", "p", "h"]
_KO_MED = ["a", "ae", "ya", "yae", "eo", "e", "yeo", "ye", "o", "wa", "wae", "oe", "yo", "u", "wo", "we", "wi", "yu", "eu", "ui", "i"]
_KO_FIN = ["", "k", "k", "k", "n", "n", "n", "t", "l", "l", "l", "l", "l", "l", "l", "l", "m", "p", "p", "t", "t", "ng", "t", "t", "k", "t", "p", "t"]

_META_LINE_RE = re.compile(
    r"^(?:(?:sáng tác|nhạc sĩ|tác giả|trình bày|ca sĩ|lyricist|composer|producer|arranger|arranged by|written by|performed by|music by|vocal|lyrics)\s*[:：\-]|[\[(（]?\s*(?:intro|music|instrumental|interlude|outro|nhạc dạo|giang tấu)\s*[\])）]?)$",
    re.IGNORECASE,
)
_LRC_TS_RE = re.compile(r"\[(\d{1,3}):(\d{1,2}(?:[.,]\d{1,3})?)\]")
_ENH_WORD_RE = re.compile(r"<\d{1,3}:\d{1,2}(?:[.,]\d{1,3})?>")
_KANA_RE = re.compile(r"[\u3040-\u30FF]")
_HANZI_RE = re.compile(r"[\u4E00-\u9FFF]")
_CJK_NO_SPACE_RE = re.compile(r"[\u3040-\u30FF\u4E00-\u9FFF]")
_HANGUL_RE = re.compile(r"[\uAC00-\uD7A3]")
_VALID_CTC_RE = re.compile(r"[^a-z']")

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

TUNESTUDIO_REPO = "tuneperfect/tunestudio-aligner"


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


_VI_STOP_CODA_RE = re.compile(r"(?:ch|[ptc])[,.;!?…—–\"'”’)\]]*$", re.IGNORECASE)
_VI_DIACRITIC_RE = re.compile(
    r"[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]",
    re.IGNORECASE,
)
_DIGIT_WORDS = ["khong", "mot", "hai", "ba", "bon", "nam", "sau", "bay", "tam", "chin"]


def _vi_number_to_ctc(token: str) -> str:
    """Đọc số nguyên tiếng Việt tự nhiên hơn cho CTC (vd: 10->muoi, 25->haimuoilam, 100->mottram)."""
    if not token.isdigit():
        return "".join(_DIGIT_WORDS[int(c)] if c.isdigit() else c for c in token)
    if len(token) == 1:
        return "o" if token == "0" else _DIGIT_WORDS[int(token)]
    n = int(token)
    if n == 10:
        return "muoi"
    if 11 <= n <= 19:
        u = n % 10
        return "muoi" + ("lam" if u == 5 else _DIGIT_WORDS[u])
    if 20 <= n <= 99:
        t, u = divmod(n, 10)
        head = _DIGIT_WORDS[t] + "muoi"
        if u == 0:
            return head
        if u == 1:
            return head + "mot"
        if u == 5:
            return head + "lam"
        return head + _DIGIT_WORDS[u]
    if 100 <= n <= 999:
        h, rem = divmod(n, 100)
        head = _DIGIT_WORDS[h] + "tram"
        if rem == 0:
            return head
        if rem < 10:
            return head + "linh" + _DIGIT_WORDS[rem]
        return head + _vi_number_to_ctc(str(rem))
    return "".join(_DIGIT_WORDS[int(c)] for c in token)


def _is_vi_stop_coda(text: str) -> bool:
    """Từ tiếng Việt kết thúc bằng phụ âm tắc (-p, -t, -c, -ch) -> ngắt gọn, không kéo đuôi dài."""
    clean = (text or "").strip().lower()
    if not clean:
        return False
    return bool(_VI_STOP_CODA_RE.search(clean))


def _normalize_word_for_ctc(word: str, is_chinese_ctx: bool = False) -> str:
    s = (word or "").strip()
    if not s:
        return ""
    has_vi_mark = bool(_VI_DIACRITIC_RE.search(s))
    if _HANGUL_RE.search(s):
        s = _romanize_korean(s)
    elif is_chinese_ctx and _HANZI_RE.search(s) and not _KANA_RE.search(s) and _lazy_pinyin is not None:
        try:
            s = "".join(_lazy_pinyin(s, style=_PinyinStyle.NORMAL))
        except Exception:
            pass
    elif _kks is not None and _CJK_NO_SPACE_RE.search(s):
        try:
            s = "".join(item.get("hepburn", item.get("orig", "")) for item in _kks.convert(s))
        except Exception:
            pass
    s = s.replace("đ", "d").replace("Đ", "d").replace("’", "'").replace("`", "'")
    s = unicodedata.normalize("NFD", s)
    s = "".join(ch for ch in s if unicodedata.category(ch) != "Mn")
    s = s.lower()
    if any(ch.isdigit() for ch in s):
        s = re.sub(r"\d+", lambda m: _vi_number_to_ctc(m.group(0)), s)
    s = _VALID_CTC_RE.sub("", s)
    s = s.strip("'")
    # G2P Việt hóa nhẹ cho TuneStudio: `ph` -> `f` (khớp âm /f/ thực tế, đã đo tăng độ chuẩn)
    if has_vi_mark or s.startswith("ph"):
        s = s.replace("ph", "f")
    return s


# Giữ alias cũ phòng script ngoài import
_normalize_word_for_mms = _normalize_word_for_ctc


def tokenize_line_words(text: str, is_chinese_ctx: bool = False) -> list[tuple[str, str, bool]]:
    """Tách 1 dòng lời thành danh sách (display_text, ctc_token, add_trailing_space)."""
    clean = re.sub(r"\s+", " ", (text or "").strip())
    if not clean:
        return []

    has_hanzi = bool(_HANZI_RE.search(clean))
    has_kana = bool(_KANA_RE.search(clean))
    chinese_mode = is_chinese_ctx or (has_hanzi and not has_kana)

    raw_items: list[tuple[str, bool]] = []
    if _CJK_NO_SPACE_RE.search(clean) and " " not in clean:
        if chinese_mode:
            # Tiếng Trung: tách từng chữ Hán (mỗi chữ = 1 âm tiết)
            raw_items = [(ch, False) for ch in clean if ch.strip()]
        elif _kks is not None:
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
        norm = _normalize_word_for_ctc(disp, is_chinese_ctx=chinese_mode)
        if not norm:
            if result:
                prev_disp, prev_norm, prev_sp = result[-1]
                sep = " " if prev_sp else ""
                result[-1] = (f"{prev_disp}{sep}{disp}", prev_norm, has_space)
            else:
                result.append((disp, "*", has_space))
        else:
            result.append((disp, norm, has_space))
    return result


_BG_PARENS_RE = re.compile(r"\([^)]*\)|（[^）]*）|\[[^\]]*\]")


_COMMON_TTML_NAMESPACES = {
    "ttm": "http://www.w3.org/ns/ttml#metadata",
    "itunes": "http://music.apple.com/lyric-ttml-internal",
    "ttp": "http://www.w3.org/ns/ttml#parameter",
    "tts": "http://www.w3.org/ns/ttml#styling",
    "lrc": "http://lrc.red/lyric-ttml-internal",
    "amll": "http://www.example.com/ns/amll",
    "composer": "https://composer.boidu.dev/ttml",
}


def _parse_ttml_xml_safe(xml_text: str):
    """Parse TTML an toàn, tự bổ sung xmlns còn thiếu (vd lrc.red dùng itunes:key mà quên khai báo xmlns:itunes)."""
    try:
        return ET.fromstring(xml_text)
    except ET.ParseError:
        m = re.search(r"<tt\b([^>]*)>", xml_text, flags=re.IGNORECASE)
        if m:
            attrs = m.group(1)
            inject: list[str] = []
            for pfx, uri in _COMMON_TTML_NAMESPACES.items():
                if f"{pfx}:" in xml_text and not re.search(rf"\bxmlns:{re.escape(pfx)}\s*=", attrs):
                    inject.append(f' xmlns:{pfx}="{uri}"')
            if inject:
                patched = xml_text[: m.end() - 1] + "".join(inject) + xml_text[m.end() - 1 :]
                try:
                    return ET.fromstring(patched)
                except ET.ParseError:
                    pass
        # Cuối cùng: gỡ các prefix không khai báo trong tên thuộc tính để không bao giờ rớt sang plain-text
        stripped = re.sub(r"\s+[A-Za-z_][\w.-]*:([A-Za-z_][\w.-]*=)", r" \1", xml_text)
        return ET.fromstring(stripped)


def _strip_bg_parentheses(text: str) -> str:
    """Loại bỏ các đoạn hát nền / bè nằm trong ngoặc (...), （...）, [...] để AI chỉ căn main lyrics."""
    cleaned = _BG_PARENS_RE.sub(" ", str(text or ""))
    # Dọn dấu ngoặc lẻ còn sót nếu có ngoặc lồng
    cleaned = re.sub(r"[()（）\[\]]", " ", cleaned)
    return re.sub(r"\s+", " ", cleaned).strip(" ,;-–—")


def parse_input_lyrics(raw_text: str) -> tuple[list[dict], bool]:
    """Đọc TTML, LRC (line hoặc enhanced) hoặc plain text -> (lines, has_valid_timestamps).
    Tự động bỏ hát nền trong ngoặc (...) và span x-bg để AI tập trung căn lời chính."""
    s = (raw_text or "").lstrip("\ufeff").strip()
    if not s:
        return [], False

    def _validate_timestamps(items: list[dict]) -> bool:
        """Phát hiện LRC giả gắn [00:00.00] cho toàn bộ dòng -> tự động chuyển sang căn toàn bài."""
        ts_vals = [round(float(x["start"]), 2) for x in items if x.get("start") is not None]
        if len(ts_vals) < 2:
            return False
        non_zero_distinct = {t for t in ts_vals if t >= 0.5}
        if len(non_zero_distinct) < max(2, int(len(items) * 0.30)):
            return False
        if (max(ts_vals) - min(ts_vals)) < 3.0:
            return False
        return True

    # 1. TTML XML
    if re.search(r"<\s*(?:\?xml|tt\b)", s, re.IGNORECASE):
        parsed_ok = False
        try:
            root = _parse_ttml_xml_safe(s)
            parsed_ok = True
            lines: list[dict] = []
            for p in root.iter():
                if not (p.tag.endswith("}p") or p.tag == "p"):
                    continue
                # Thu thập cả text trực tiếp trong <p> và trong các <span>, bỏ qua dịch nghĩa / phiên âm / giọng bè (x-bg)
                kept: list[str] = []
                if p.text:
                    kept.append(p.text)
                for child in p:
                    tag_l = child.tag.lower()
                    if tag_l.endswith("}span") or tag_l == "span":
                        role = child.attrib.get("{http://www.w3.org/ns/ttml#metadata}role", "") or child.attrib.get("role", "")
                        if role not in ("x-translation", "x-roman", "x-bg"):
                            kept.append("".join(child.itertext()))
                    else:
                        kept.append("".join(child.itertext()))
                    if child.tail:
                        kept.append(child.tail)
                txt = _strip_bg_parentheses("".join(kept))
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
                has_ts = _validate_timestamps(lines)
                if has_ts:
                    lines.sort(key=lambda x: x["start"] if x["start"] is not None else 0.0)
                return lines, has_ts
        except Exception:
            pass
        # Regex fallback nếu XML vẫn lỗi cú pháp nặng (vd ký tự & chưa escape) -> tuyệt đối không rơi về 1 dòng XML thô!
        if not parsed_ok:
            import html as _html
            fb_lines: list[dict] = []
            for pm in re.finditer(r"<p\b([^>]*)>(.*?)</p>", s, flags=re.IGNORECASE | re.DOTALL):
                p_attrs, p_body = pm.group(1), pm.group(2)
                p_body = re.sub(r"<span\b[^>]*role=[\"'](?:x-translation|x-roman|x-bg)[\"'][^>]*>.*?</span>", " ", p_body, flags=re.IGNORECASE | re.DOTALL)
                txt = _strip_bg_parentheses(_html.unescape(re.sub(r"<[^>]+>", " ", p_body)))
                if not txt:
                    continue
                bm = re.search(r'\bbegin=["\']([^"\']+)["\']', p_attrs, flags=re.IGNORECASE)
                em = re.search(r'\bend=["\']([^"\']+)["\']', p_attrs, flags=re.IGNORECASE)
                fb_lines.append({
                    "start": _parse_ttml_time(bm.group(1)) if bm else None,
                    "end": _parse_ttml_time(em.group(1)) if em else None,
                    "text": txt,
                })
            if fb_lines:
                has_ts = _validate_timestamps(fb_lines)
                if has_ts:
                    fb_lines.sort(key=lambda x: x["start"] if x["start"] is not None else 0.0)
                return fb_lines, has_ts
        # Không rơi xuống plain-text nếu đây là XML TTML hợp lệ nhưng không còn dòng hát chính nào
        if parsed_ok:
            return [], False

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
            body = _strip_bg_parentheses(body)
            if not body:
                continue
            for m in matches:
                mm = int(m.group(1))
                ss = float(m.group(2).replace(",", "."))
                timed_lines.append({"start": mm * 60.0 + ss, "end": None, "text": body})
        elif not (line.startswith("[") and line.endswith("]")):
            cleaned_plain = _strip_bg_parentheses(line)
            if cleaned_plain:
                plain_lines.append({"start": None, "end": None, "text": cleaned_plain})

    if timed_lines:
        has_ts = _validate_timestamps(timed_lines)
        if has_ts:
            timed_lines.sort(key=lambda x: x["start"])
            return timed_lines, True
        # LRC giả [00:00.00]: giữ đúng thứ tự gốc của các câu hát!
        return [{"start": None, "end": None, "text": x["text"]} for x in timed_lines], False
    return plain_lines, False


def _load_clean_vocal_waveform(audio_path: Path, sr: int = 16000):
    """Tải sóng âm 16kHz + lọc thông cao 80Hz triệt tiếng trống/bass lọt nền; tự tách nhẹ giọng cho bài Official Inst."""
    import librosa
    import numpy as np
    import scipy.signal as spsig

    y, _ = librosa.load(str(audio_path), sr=sr, mono=True)
    if audio_path.name.lower() != "vocals.mp3":
        inst_path = audio_path.parent / "instrumental.mp3"
        if inst_path.exists() and inst_path.stat().st_size > 10_000 and inst_path.resolve() != audio_path.resolve():
            try:
                emit("Đang tách nhẹ giọng hát từ Official Inst + Original để căn lời chuẩn hơn...")
                y_inst, _ = librosa.load(str(inst_path), sr=sr, mono=True)
                n = min(len(y), len(y_inst))
                if n > sr * 5:
                    stft_orig = librosa.stft(y[:n], n_fft=1024, hop_length=256)
                    stft_inst = librosa.stft(y_inst[:n], n_fft=1024, hop_length=256)
                    mag_o = np.abs(stft_orig)
                    mag_i = np.abs(stft_inst)
                    mask = np.clip((mag_o - 0.85 * mag_i) / (mag_o + 1e-8), 0.05, 1.0)
                    y = librosa.istft(stft_orig * mask, hop_length=256, length=n).astype(np.float32)
            except Exception as sub_err:
                print(f"[Spectral Vocal Extract Fallback]: {sub_err}", file=sys.stderr)

    if len(y) > sr:
        try:
            sos = spsig.butter(2, 80.0, btype="highpass", fs=sr, output="sos")
            y = spsig.sosfiltfilt(sos, y).astype(np.float32)
        except Exception:
            y = y.astype(np.float32)
    else:
        y = y.astype(np.float32)
    return y


def _compute_vocal_rms_envelope(waveform_16k, sr: int, hop_length: int = 160):
    """Đường bao năng lượng giọng hát (10ms/khung) để xác định điểm dứt ngân & nhịp thở."""
    import numpy as np
    if len(waveform_16k) < hop_length:
        return np.zeros(1, dtype=np.float32), hop_length / float(sr)
    n_frames = len(waveform_16k) // hop_length
    trimmed = waveform_16k[: n_frames * hop_length].reshape(n_frames, hop_length)
    rms = np.sqrt(np.mean(trimmed * trimmed, axis=1) + 1e-10)
    if len(rms) >= 3:
        kernel = np.array([0.25, 0.5, 0.25], dtype=np.float32)
        rms = np.convolve(rms, kernel, mode="same")
    return rms, hop_length / float(sr)


def _find_sustain_end(
    rms_env,
    frame_sec: float,
    min_end_sec: float,
    max_end_sec: float,
    word_peak_rms: float,
    ratio: float = 0.26,
) -> float:
    """Tìm thời điểm giọng hát thực sự dứt ngân theo ngưỡng RMS thích nghi."""
    if max_end_sec <= min_end_sec + 0.02 or word_peak_rms <= 1e-6:
        return min_end_sec
    thresh = max(0.012, word_peak_rms * ratio)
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
            if silent_streak >= 7:  # 70ms lặng rõ -> ngắt gọn
                break
    return max(min_end_sec, min(max_end_sec, (last_active + 1) * frame_sec))


# ==================== TUNESTUDIO SINGING ALIGNER (PYTORCH + BOUNDARY HEAD) ====================

def _build_tunestudio_architecture():
    import torch
    import torchaudio.models as M

    with torch.device("meta"):
        m = M.wav2vec2_model(
            extractor_mode="layer_norm",
            extractor_conv_layer_config=[
                (512, 10, 5), (512, 3, 2), (512, 3, 2), (512, 3, 2),
                (512, 3, 2), (512, 2, 2), (512, 2, 2),
            ],
            extractor_conv_bias=True,
            encoder_embed_dim=1024,
            encoder_projection_dropout=0.0,
            encoder_pos_conv_kernel=128,
            encoder_pos_conv_groups=16,
            encoder_num_layers=24,
            encoder_num_heads=16,
            encoder_attention_dropout=0.0,
            encoder_ff_interm_features=4096,
            encoder_ff_interm_dropout=0.0,
            encoder_dropout=0.0,
            encoder_layer_norm_first=True,
            encoder_layer_drop=0.0,
            aux_num_out=31,
        )
        torch.nn.utils.parametrize.remove_parametrizations(
            m.encoder.transformer.pos_conv_embed.conv, "weight"
        )
    return m


def _convert_tunestudio_onnx_to_fp16(onnx_path: Path, pt_out: Path) -> None:
    """Trích xuất chính xác 100% 422 tensor trọng số từ aligner.onnx sang aligner_fp16.pt (~602 MB) để chạy GPU MPS/CUDA."""
    import onnx
    import torch
    from onnx import numpy_helper

    emit("Đang tối ưu hóa trọng số TuneStudio sang định dạng GPU FP16 (chỉ chạy 1 lần)...")
    m = onnx.load(str(onnx_path))
    init_map = {t.name: numpy_helper.to_array(t).copy() for t in m.graph.initializer}
    producer = {out: node for node in m.graph.node for out in node.output}

    hf = dict(init_map)
    for node in m.graph.node:
        if node.op_type == "Add" and len(node.input) == 2:
            a, b = node.input
            bn = a if a in init_map else (b if b in init_map else None)
            oth = b if bn == a else a
            if bn and bn.endswith(".bias") and oth in producer and producer[oth].op_type == "MatMul":
                wi = [inp for inp in producer[oth].input if inp in init_map]
                if wi:
                    hf[bn[:-5] + ".weight"] = init_map[wi[0]].T.copy()
        elif node.op_type == "Conv":
            wi = [inp for inp in node.input if inp in init_map]
            if len(wi) == 2 and wi[1].endswith(".bias") and wi[0].startswith("onnx::"):
                hf[wi[1][:-5] + ".weight"] = init_map[wi[0]].copy()

    sd: dict[str, torch.Tensor] = {}
    for i in range(7):
        for suf in ("conv.weight", "conv.bias", "layer_norm.weight", "layer_norm.bias"):
            sd[f"feature_extractor.conv_layers.{i}.{suf}"] = torch.from_numpy(
                hf[f"model.wav2vec2.feature_extractor.conv_layers.{i}.{suf}"]
            ).half()

    direct_pairs = [
        ("encoder.feature_projection.layer_norm.weight", "model.wav2vec2.feature_projection.layer_norm.weight"),
        ("encoder.feature_projection.layer_norm.bias", "model.wav2vec2.feature_projection.layer_norm.bias"),
        ("encoder.feature_projection.projection.weight", "model.wav2vec2.feature_projection.projection.weight"),
        ("encoder.feature_projection.projection.bias", "model.wav2vec2.feature_projection.projection.bias"),
        ("encoder.transformer.pos_conv_embed.conv.weight", "model.wav2vec2.encoder.pos_conv_embed.conv.weight"),
        ("encoder.transformer.pos_conv_embed.conv.bias", "model.wav2vec2.encoder.pos_conv_embed.conv.bias"),
        ("encoder.transformer.layer_norm.weight", "model.wav2vec2.encoder.layer_norm.weight"),
        ("encoder.transformer.layer_norm.bias", "model.wav2vec2.encoder.layer_norm.bias"),
        ("aux.weight", "model.lm_head.weight"),
        ("aux.bias", "model.lm_head.bias"),
    ]
    for dst_k, src_k in direct_pairs:
        sd[dst_k] = torch.from_numpy(hf[src_k]).half()

    layer_subs = (
        "attention.k_proj", "attention.v_proj", "attention.q_proj", "attention.out_proj",
        "layer_norm", "feed_forward.intermediate_dense", "feed_forward.output_dense", "final_layer_norm",
    )
    for i in range(24):
        for sub in layer_subs:
            for wb in ("weight", "bias"):
                sd[f"encoder.transformer.layers.{i}.{sub}.{wb}"] = torch.from_numpy(
                    hf[f"model.wav2vec2.encoder.layers.{i}.{sub}.{wb}"]
                ).half()

    tmp_pt = pt_out.with_suffix(".pt.tmp")
    torch.save(sd, str(tmp_pt))
    tmp_pt.replace(pt_out)


def _ensure_tunestudio_files(model_dir: Path) -> tuple[Path, Path | None, Path]:
    """Đảm bảo có aligner_fp16.pt + vocab.json (+ boundary.onnx nếu sẵn sàng)."""
    model_dir.mkdir(parents=True, exist_ok=True)
    pt_path = model_dir / "aligner_fp16.pt"
    vocab_path = model_dir / "vocab.json"
    boundary_path = model_dir / "boundary.onnx"
    onnx_path = model_dir / "aligner.onnx"

    if not vocab_path.exists() or not boundary_path.exists() or (not pt_path.exists() and not onnx_path.exists()):
        from huggingface_hub import hf_hub_download
        if not vocab_path.exists():
            hf_hub_download(TUNESTUDIO_REPO, "vocab.json", local_dir=str(model_dir))
        if not boundary_path.exists():
            hf_hub_download(TUNESTUDIO_REPO, "boundary.onnx", local_dir=str(model_dir))
        if not pt_path.exists() and not onnx_path.exists():
            emit("Đang tải model chuyên hát TuneStudio Singing AI lần đầu (~1.2GB, tự tối ưu gọn còn 600MB)...")
            hf_hub_download(TUNESTUDIO_REPO, "aligner.onnx", local_dir=str(model_dir))

    if not pt_path.exists() and onnx_path.exists():
        _convert_tunestudio_onnx_to_fp16(onnx_path, pt_path)
        try:
            onnx_path.unlink(missing_ok=True)
        except Exception:
            pass

    return pt_path, (boundary_path if boundary_path.exists() else None), vocab_path


def _extract_song_emissions_tunestudio(
    waveform_16k,
    sr: int,
    model_dir: Path,
    device,
    hw_label: str,
):
    """Chạy TuneStudio Singing Aligner 1 lần duy nhất cho toàn bài bằng cửa sổ trượt 24s (+2s ngữ cảnh mỗi biên)."""
    import numpy as np
    import torch
    import torch.nn.functional as TF

    pt_path, boundary_path, vocab_path = _ensure_tunestudio_files(model_dir)
    vocab = json.loads(vocab_path.read_text(encoding="utf-8"))

    emit(f"Đang nạp model chuyên hát TuneStudio Singing AI trên {hw_label}...")
    model = _build_tunestudio_architecture()
    sd = torch.load(str(pt_path), map_location="cpu", weights_only=True)
    # Chạy FP16 trên CUDA & Apple Silicon MPS (nhanh hơn ~2x, nhẹ RAM gấp đôi, logit khớp 99.9%)
    use_half = device.type in ("cuda", "mps")
    model.load_state_dict(
        {k: (v.half() if use_half else v.float()) for k, v in sd.items()},
        strict=True,
        assign=True,
    )
    model.to(device).eval()

    win_sec = 30.0 if device.type in ("cuda", "mps") else 18.0
    win_samples = int(win_sec * sr)
    ctx_samples = int(2.0 * sr)
    fixed_seg_samples = win_samples + 2 * ctx_samples
    total_samples = len(waveform_16k)
    num_windows = max(1, math.ceil(total_samples / float(win_samples)))

    logits_chunks: list[np.ndarray] = []
    hidden_chunks: list[np.ndarray] = []

    with torch.inference_mode():
        for w_idx, start in enumerate(range(0, total_samples, win_samples)):
            end = min(total_samples, start + win_samples)
            win_len = end - start
            if win_len < 640:
                break
            pct = int(round(((w_idx + 1) / num_windows) * 75))
            emit(f"Đang phân tích giọng hát toàn bài ({w_idx + 1}/{num_windows} đoạn • {pct}%) trên {hw_label}...")

            left_pad = max(0, ctx_samples - start)
            src_l = max(0, start - ctx_samples)
            src_r = min(total_samples, end + ctx_samples)
            seg = waveform_16k[src_l:src_r]
            right_pad = max(0, (end + ctx_samples) - total_samples)
            if device.type == "mps":
                # Cố định kích thước tensor trên MPS để Metal tái sử dụng shader (không biên dịch lại ở đoạn cuối)
                right_pad = max(right_pad, fixed_seg_samples - (left_pad + len(seg)))
            if left_pad > 0 or right_pad > 0:
                seg = np.pad(seg, (left_pad, right_pad), mode="constant")

            x = torch.from_numpy(seg.astype(np.float32)).unsqueeze(0).to(device)
            if use_half:
                x = x.half()
            feats, _ = model.feature_extractor(x, None)
            hid = model.encoder(feats, None)
            lg = model.aux(hid)
            logits = lg[0].float().cpu().numpy()
            hidden = hid[0].float().cpu().numpy()

            total_seg = seg.shape[0]
            nf = logits.shape[0]
            f0 = int(round((ctx_samples / total_seg) * nf))
            f1 = int(round(((ctx_samples + win_len) / total_seg) * nf))
            f1 = max(f0 + 1, min(nf, f1))
            logits_chunks.append(logits[f0:f1])
            hidden_chunks.append(hidden[f0:f1])

    del model
    if device.type == "cuda":
        torch.cuda.empty_cache()

    full_logits = np.concatenate(logits_chunks, axis=0)
    full_hidden = np.concatenate(hidden_chunks, axis=0)

    log_probs = TF.log_softmax(torch.from_numpy(full_logits), dim=-1)
    star_id = int(log_probs.shape[-1])  # 31
    emissions = torch.cat([log_probs, torch.zeros((log_probs.shape[0], 1), dtype=log_probs.dtype)], dim=-1)
    blank_id = int(vocab.get("<blank>", 0))
    frame_sec = (total_samples / float(sr)) / float(emissions.shape[0])

    # Chạy đầu nhận diện ranh giới âm tiết BiGRU (boundary.onnx — chỉ mất ~0.05s)
    boundary_probs = None
    if boundary_path is not None:
        try:
            import onnxruntime as ort
            b_sess = ort.InferenceSession(str(boundary_path), providers=["CPUExecutionProvider"])
            b_in = b_sess.get_inputs()[0].name
            boundary_probs = b_sess.run(None, {b_in: full_hidden[None, :, :].astype(np.float32)})[0][0]
        except Exception as b_err:
            print(f"[Boundary Head Warning]: {b_err}", file=sys.stderr)

    return emissions, boundary_probs, frame_sec, vocab, blank_id, star_id, "TuneStudio Singing AI"


def _extract_song_emissions_mms_fallback(
    waveform_16k,
    sr: int,
    torch_cache_dir: Path,
    device,
    hw_label: str,
):
    """Dự phòng tự động khi mất mạng: dùng torchaudio MMS_FA với cùng kiến trúc cửa sổ trượt toàn bài."""
    import numpy as np
    import torch
    from torchaudio.pipelines import MMS_FA as bundle

    os.environ["TORCH_HOME"] = str(torch_cache_dir)
    emit(f"Đang dùng model dự phòng MMS_FA trên {hw_label}...")
    model = bundle.get_model(with_star=True).to(device)
    vocab = dict(bundle.get_dict())
    blank_id = int(vocab.get("-", 0))
    star_id = int(vocab.get("*", 28))

    win_sec = 24.0
    win_samples = int(win_sec * sr)
    ctx_samples = int(2.0 * sr)
    total_samples = len(waveform_16k)
    chunks = []
    with torch.inference_mode():
        for start in range(0, total_samples, win_samples):
            end = min(total_samples, start + win_samples)
            win_len = end - start
            if win_len < 640:
                break
            left_pad = max(0, ctx_samples - start)
            src_l = max(0, start - ctx_samples)
            src_r = min(total_samples, end + ctx_samples)
            right_pad = max(0, (end + ctx_samples) - total_samples)
            seg = waveform_16k[src_l:src_r]
            if left_pad > 0 or right_pad > 0:
                seg = np.pad(seg, (left_pad, right_pad), mode="constant")
            em, _ = model(torch.from_numpy(seg.astype(np.float32)).unsqueeze(0).to(device))
            em_np = em[0].detach().cpu().numpy()
            nf = em_np.shape[0]
            f0 = int(round((ctx_samples / seg.shape[0]) * nf))
            f1 = int(round(((ctx_samples + win_len) / seg.shape[0]) * nf))
            chunks.append(em_np[f0 : max(f0 + 1, min(nf, f1))])

    emissions = torch.from_numpy(np.concatenate(chunks, axis=0))
    frame_sec = (total_samples / float(sr)) / float(emissions.shape[0])
    return emissions, None, frame_sec, vocab, blank_id, star_id, "MMS_FA (Fallback)"


# ==================== HYBRID GLOBAL + SECTION-ANCHORED CTC ALIGNMENT ====================

def _proportional_fallback(words: list[tuple[str, str, bool]], start_sec: float, end_sec: float) -> list[dict]:
    dur = max(0.25, end_sec - start_sec)
    weights = [max(1, len(tok)) for _, tok, _ in words]
    total_w = float(sum(weights))
    cur = start_sec
    out: list[dict] = []
    for (disp, tok, has_sp), w in zip(words, weights):
        seg = dur * (w / total_w)
        nxt = min(end_sec, cur + seg)
        out.append({
            "text": disp,
            "space": has_sp,
            "start": cur,
            "end": max(cur + 0.05, nxt),
            "score": 0.1,
            "tok_len": len(tok),
        })
        cur = nxt
    return out


def _align_lines_on_emission_slice(
    em_slice,
    slice_start_sec: float,
    frame_sec: float,
    vocab: dict[str, int],
    blank_id: int,
    star_id: int,
    tokenized_lines: list[tuple[int, list[tuple[str, str, bool]]]],
) -> dict[int, list[dict]]:
    """Chạy forced_align trên lát cắt emission đã tính sẵn (~1–10ms/đoạn) với wildcard <*> giữa từng dòng."""
    import torch
    import torchaudio.functional as TAF

    if em_slice.shape[0] < 4 or not tokenized_lines:
        return {}

    flat_tokens: list[int] = [star_id]
    word_entries: list[tuple[int, int, str, bool, int]] = []  # (orig_line_idx, pos, disp, has_sp, tok_len)

    for l_idx, w_list in tokenized_lines:
        for disp, norm, has_sp in w_list:
            ids = [vocab[ch] for ch in norm if ch in vocab]
            if not ids:
                ids = [star_id]
            word_entries.append((l_idx, len(flat_tokens), disp, has_sp, len(ids)))
            flat_tokens.extend(ids)
        flat_tokens.append(star_id)

    num_frames = int(em_slice.shape[0])
    # Nếu cửa sổ quá hẹp so với số token -> bỏ bớt wildcard để đủ frame
    if num_frames <= len(flat_tokens) + 1:
        flat_tokens = []
        word_entries = []
        for l_idx, w_list in tokenized_lines:
            for disp, norm, has_sp in w_list:
                ids = [vocab[ch] for ch in norm if ch in vocab] or [star_id]
                word_entries.append((l_idx, len(flat_tokens), disp, has_sp, len(ids)))
                flat_tokens.extend(ids)
        if num_frames <= len(flat_tokens):
            return {}

    targets = torch.tensor([flat_tokens], dtype=torch.int32)
    aligned_tokens, scores = TAF.forced_align(em_slice.unsqueeze(0), targets, blank=blank_id)
    spans = TAF.merge_tokens(aligned_tokens[0], scores.exp()[0], blank=blank_id)

    per_line: dict[int, list[dict]] = {}
    for l_idx, pos, disp, has_sp, tlen in word_entries:
        ws_list = spans[pos : pos + tlen]
        if not ws_list:
            continue
        ws = slice_start_sec + ws_list[0].start * frame_sec
        we = max(ws + 0.06, slice_start_sec + ws_list[-1].end * frame_sec)
        sc = sum(float(s.score) for s in ws_list) / max(1, len(ws_list))
        per_line.setdefault(l_idx, []).append({
            "text": disp,
            "space": has_sp,
            "start": ws,
            "end": we,
            "score": sc,
            "tok_len": tlen,
        })
    return per_line


def _estimate_global_lrc_offset(
    global_per_line: dict[int, list[dict]],
    lines: list[dict],
) -> tuple[float, float]:
    """Tự động đo độ lệch tổng thể giữa mốc LRC và giọng hát thực tế (ví dụ MV có intro dài hơn +5s hoặc LRC lệch -1.5s).
    Trả về (global_dt, agreement_ratio).
    """
    import numpy as np

    diffs: list[float] = []
    for idx, item in enumerate(lines):
        if item.get("start") is None:
            continue
        wl = global_per_line.get(idx)
        if not wl:
            continue
        avg_sc = sum(w.get("score", 0.0) for w in wl) / len(wl)
        if avg_sc >= 0.25:
            diffs.append(wl[0]["start"] - float(item["start"]))

    if len(diffs) < 3:
        return 0.0, 0.0

    arr = np.array(diffs, dtype=np.float64)
    # Tìm cụm mode ổn định nhất (tránh nhiễu nếu điệp khúc bị nhảy cục bộ)
    best_dt = float(np.median(arr))
    best_inliers = 0
    for cand in arr:
        inliers = int(np.sum(np.abs(arr - cand) <= 0.75))
        if inliers > best_inliers:
            best_inliers = inliers
            best_dt = float(np.median(arr[np.abs(arr - cand) <= 0.75]))

    agreement = best_inliers / float(len(arr))
    # Chỉ chấp nhận bù offset nếu ít nhất 35% câu hát đồng thuận chặt quanh best_dt
    if agreement < 0.35 or abs(best_dt) > 45.0:
        return 0.0, agreement
    return best_dt, agreement


def _extract_boundary_peaks(boundary_probs, frame_sec: float, min_prob: float = 0.35) -> list[tuple[float, float]]:
    if boundary_probs is None or len(boundary_probs) < 3:
        return []
    peaks: list[tuple[float, float]] = []
    for t in range(1, len(boundary_probs) - 1):
        p = float(boundary_probs[t])
        if p >= min_prob and p >= float(boundary_probs[t - 1]) and p >= float(boundary_probs[t + 1]):
            peaks.append((t * frame_sec, p))
    return peaks


def _find_voiced_bounds(rms_env, rms_frame_sec: float, t0: float, t1: float, rel_thresh: float = 0.22) -> tuple[float, float] | None:
    """Tìm ranh giới có giọng hát thật (RMS > ngưỡng) trong [t0, t1] để cứu các câu bị CTC sập score=0."""
    f0 = max(0, int(round(t0 / rms_frame_sec)))
    f1 = min(len(rms_env), int(round(t1 / rms_frame_sec)))
    if f1 <= f0 + 2:
        return None
    seg = rms_env[f0:f1]
    peak = float(seg.max())
    if peak < 0.015:
        return None
    thr = peak * rel_thresh
    voiced = [i for i in range(len(seg)) if float(seg[i]) >= thr]
    if len(voiced) < 2:
        return None
    return (f0 + voiced[0]) * rms_frame_sec, (f0 + voiced[-1] + 1) * rms_frame_sec


def _refine_line_with_boundary_and_rms(
    aligned: list[dict],
    boundary_peaks: list[tuple[float, float]],
    rms_env,
    rms_frame_sec: float,
    max_line_end: float,
    lead_sec: float = 0.032,
) -> list[dict]:
    """Hậu xử lý chuẩn Karaoke Studio v4 (tối ưu riêng cho tiếng Việt — Ballad & Rap Việt):
    1. Cứu cả câu bị sập CTC (all score < 0.10 hoặc dồn cục < 0.11s/từ) theo vùng giọng hát RMS thật.
    2. Chặn lỗi từ đầu câu (pos=0/1, score < 0.08) bị kéo vào khoảng lặng > 0.55s.
    3. Sửa các từ có CTC score thấp bằng đỉnh âm tiết neural (boundary.onnx) với bán kính thích ứng theo tốc độ hát.
    4. Bù trễ thị giác karaoke (-32ms) khớp bias thực nghiệm của TuneStudio trên tiếng Việt.
    5. Kéo ngân thông minh theo phụ âm cuối tiếng Việt (âm tắc -p/-t/-c/-ch cắt gọn; âm mở/mũi ngân theo RMS).
    """
    if not aligned:
        return aligned

    # Câu đã fallback sạch theo LRC (do vocals.mp3 câm/bị tách mất giọng) -> giữ nguyên nhịp mượt, không kéo RMS/boundary!
    if all(w.get("silent_fallback") for w in aligned):
        for w in aligned:
            if w["end"] > max_line_end:
                w["end"] = max_line_end
            if w["start"] >= w["end"]:
                w["start"] = max(0.0, w["end"] - 0.06)
        return aligned

    n = len(aligned)
    mean_sc = sum(float(w.get("score", 0.0)) for w in aligned) / max(1, n)
    line_span = max(0.0, aligned[-1]["end"] - aligned[0]["start"])
    non_last_durs = [max(0.0, aligned[i]["end"] - aligned[i]["start"]) for i in range(max(0, n - 1))]
    max_non_last_dur = max(non_last_durs) if non_last_durs else 0.0

    # 0. Cứu nguyên câu bị sập CTC (score thấp, dồn cục, hoặc 1 chữ nuốt > 55% cả câu khi hát liền)
    stuck_whole_line = (n >= 4 and mean_sc < 0.22 and max_non_last_dur > max(1.20, line_span * 0.55))
    if n >= 3 and (mean_sc < 0.09 or line_span < 0.10 * n or stuck_whole_line):
        vb = _find_voiced_bounds(rms_env, rms_frame_sec, max(0.0, aligned[0]["start"] - 0.55), min(max_line_end, aligned[-1]["end"] + 0.55))
        if vb is not None and (vb[1] - vb[0]) >= max(0.35, 0.12 * n):
            wts = [max(1, int(w.get("tok_len") or len(w["text"]))) for w in aligned]
            tot = float(sum(wts))
            cur_t = vb[0]
            span = vb[1] - vb[0]
            for w, wt in zip(aligned, wts):
                nxt_t = min(vb[1], cur_t + span * (wt / tot))
                w["start"] = cur_t
                w["end"] = max(cur_t + 0.05, nxt_t)
                cur_t = nxt_t

    # 1. Cứu các từ đầu câu (score < 0.08) bị kéo nhảy xa > 0.55s vào khoảng lặng/nhiễu (vd "(Em", "Là", "Giờ")
    if n >= 2:
        first_good = next((i for i in range(n) if float(aligned[i].get("score", 0.0)) >= 0.22), None)
        if first_good is not None and first_good > 0:
            anchor_s = aligned[first_good]["start"]
            est_step = 0.26
            gap_to_anchor = anchor_s - aligned[0]["start"]
            if gap_to_anchor > max(0.95, first_good * 0.65) and all(float(aligned[k].get("score", 0.0)) < 0.12 for k in range(first_good)):
                vb = _find_voiced_bounds(rms_env, rms_frame_sec, max(0.0, anchor_s - max(0.65, first_good * 0.42)), anchor_s)
                est_start = vb[0] if vb is not None else max(0.0, anchor_s - first_good * est_step)
                step = max(0.08, (anchor_s - est_start) / first_good)
                for k in range(first_good):
                    ks = est_start + k * step
                    aligned[k]["start"] = ks
                    aligned[k]["end"] = max(ks + 0.06, ks + step)

    # 2. Cứu các từ CTC score thấp (< 0.38) bằng đỉnh ranh giới âm tiết từ boundary.onnx
    #    Bán kính tìm kiếm thích ứng theo mật độ câu (rap nhanh co gọn -> không nhảy nhầm sang chữ bên cạnh!)
    if boundary_peaks:
        for i, w in enumerate(aligned):
            if float(w.get("score", 1.0)) >= 0.38:
                continue
            orig_s = w["start"]
            local_gaps = []
            if i > 0:
                local_gaps.append(max(0.06, orig_s - aligned[i - 1]["start"]))
            if i + 1 < n:
                local_gaps.append(max(0.06, aligned[i + 1]["start"] - orig_s))
            win_r = min(0.22, min(local_gaps) * 0.46) if local_gaps else 0.20
            win_r = max(0.065, win_r)
            lo = orig_s - win_r
            hi = orig_s + win_r
            min_allowed = (aligned[i - 1]["start"] + 0.05) if i > 0 else 0.0
            max_allowed = (aligned[i + 1]["start"] - 0.04) if i + 1 < n else (max_line_end - 0.05)
            best_t = None
            best_val = -1.0
            for pt, pp in boundary_peaks:
                if pt < lo:
                    continue
                if pt > hi:
                    break
                if pt < min_allowed or pt > max_allowed:
                    continue
                val = pp * math.exp(-abs(pt - orig_s) / 0.11)
                if val > best_val:
                    best_val = val
                    best_t = pt
            if best_t is not None:
                w["start"] = best_t
                if w["end"] < best_t + 0.07:
                    w["end"] = best_t + 0.07

    # 3. Sửa cụm từ hỏng nặng (score < 0.20, hoặc từ giữa câu bị dính kẹt hát liền > 1.8s / > 3x median)
    if n >= 3:
        sorted_durs = sorted(max(0.01, w["end"] - w["start"]) for w in aligned)
        med_dur = sorted_durs[len(sorted_durs) // 2]

        def _is_ok(idx: int) -> bool:
            w = aligned[idx]
            dur = w["end"] - w["start"]
            sc = float(w.get("score", 1.0))
            if sc < 0.20:
                return False
            if idx < n - 1:
                if dur > 1.80:
                    return False
                if sc < 0.35 and dur > max(0.95, med_dur * 2.8):
                    return False
            if dur < 0.025:
                return False
            return True

        ok = [_is_ok(i) for i in range(n)]
        if any(ok) and not all(ok):
            i = 0
            while i < n:
                if ok[i]:
                    i += 1
                    continue
                j = i
                while j < n and not ok[j]:
                    j += 1
                left_b = aligned[i - 1]["end"] if i > 0 else max(0.0, aligned[j]["start"] - 0.26 * (j - i))
                right_b = aligned[j]["start"] if j < n else min(max_line_end, left_b + max(0.4, 0.30 * (j - i)))
                span = right_b - left_b
                if span >= 0.06 * (j - i):
                    wts = [max(1, int(aligned[k].get("tok_len") or len(aligned[k]["text"]))) for k in range(i, j)]
                    tot = float(sum(wts))
                    cur_t = left_b
                    for k, wt in zip(range(i, j), wts):
                        nxt_t = min(right_b, cur_t + span * (wt / tot))
                        aligned[k]["start"] = cur_t
                        aligned[k]["end"] = max(cur_t + 0.05, nxt_t)
                        cur_t = nxt_t
                i = j

    # 4. Bù nhẹ lead karaoke (-32ms) để sáng chữ đúng phách
    for i, w in enumerate(aligned):
        min_s = (aligned[i - 1]["start"] + 0.045) if i > 0 else 0.0
        w["start"] = max(min_s, w["start"] - lead_sec)
        if w["end"] < w["start"] + 0.07:
            w["end"] = w["start"] + 0.07

    def _slice_peak(t0: float, t1: float) -> float:
        f0 = max(0, int(round(t0 / rms_frame_sec)))
        f1 = min(len(rms_env), int(round(max(t0 + 0.05, t1) / rms_frame_sec)))
        return float(rms_env[f0:f1].max()) if f1 > f0 else 0.04

    # 5. Nối mượt thông minh giữa các từ theo đường bao RMS + phụ âm cuối tiếng Việt
    for i in range(n - 1):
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

        if gap <= 0.12:
            cur["end"] = nxt["start"]
            continue

        word_peak = _slice_peak(cur["start"], cur["end"])
        cur_txt = (cur.get("text") or "").strip()
        has_punct = bool(re.search(r"[,.;!?…—–]$", cur_txt))
        is_stop = _is_vi_stop_coda(cur_txt)

        g0 = max(0, int(round(cur["end"] / rms_frame_sec)))
        g1 = min(len(rms_env), int(round(nxt["start"] / rms_frame_sec)))
        continuous_voice = False
        if not has_punct and not is_stop and gap <= 0.50 and g1 > g0 + 2:
            g_slice = rms_env[g0:g1]
            if float(g_slice.min()) >= word_peak * 0.30 and float(g_slice.mean()) >= word_peak * 0.42:
                continuous_voice = True

        if continuous_voice:
            cur["end"] = nxt["start"]
        else:
            max_tail = 0.11 if (is_stop or has_punct) else 0.65
            tail_cap = min(nxt["start"] - 0.03, cur["end"] + max_tail)
            ratio = 0.40 if is_stop else 0.28
            sustained = _find_sustain_end(rms_env, rms_frame_sec, cur["end"], tail_cap, word_peak, ratio=ratio)
            min_nat = min(nxt["start"] - 0.03, cur["end"] + 0.05)
            cur["end"] = max(sustained, min_nat)

    # 6. Chữ cuối câu: âm tắc (-p/-t/-c/-ch) ngắt gọn, âm mở/mũi ngân theo giọng thật (tối đa 2.8s)
    last = aligned[-1]
    last_peak = _slice_peak(last["start"], last["end"])
    last_is_stop = _is_vi_stop_coda(last.get("text") or "")
    sustain_cap = min(max_line_end, last["start"] + (0.65 if last_is_stop else 2.80))
    if sustain_cap > last["end"] + 0.03:
        last_ratio = 0.38 if last_is_stop else 0.25
        sustained_last = _find_sustain_end(rms_env, rms_frame_sec, last["end"], sustain_cap, last_peak, ratio=last_ratio)
        min_nat_last = min(sustain_cap, last["end"] + 0.07)
        last["end"] = max(sustained_last, min_nat_last)

    # Kẹp cứng không vượt quá max_line_end
    for w in aligned:
        if w["end"] > max_line_end:
            w["end"] = max_line_end
        if w["start"] >= w["end"]:
            w["start"] = max(0.0, w["end"] - 0.06)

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


def align_song_core(
    audio_path: Path,
    raw_lyrics: str,
    models_cache_dir: Path,
) -> tuple[str, dict]:
    """Lõi căn lời v3: TuneStudio Singing AI + Boundary Head + Hybrid Global/Section-Anchored Alignment."""
    import torch

    lines, has_ts = parse_input_lyrics(raw_lyrics)
    if not lines:
        raise ValueError("Không tìm thấy nội dung lời bài hát hợp lệ để căn chỉnh.")

    # Phát hiện ngữ cảnh tiếng Trung cho toàn bài (Hanzi mà không có Kana)
    full_text_sample = " ".join(l["text"] for l in lines[:30])
    is_chinese_song = bool(_HANZI_RE.search(full_text_sample)) and not bool(_KANA_RE.search(full_text_sample))

    emit("Đang tải sóng âm giọng hát (16kHz + lọc sạch nền)...")
    sr = 16000
    waveform = _load_clean_vocal_waveform(audio_path, sr=sr)
    total_dur = len(waveform) / float(sr)
    if total_dur < 1.0:
        raise ValueError("File âm thanh quá ngắn hoặc bị lỗi.")
    rms_env, rms_frame_sec = _compute_vocal_rms_envelope(waveform, sr)

    if torch.cuda.is_available():
        device = torch.device("cuda")
        hw_label = f"CUDA GPU ({torch.cuda.get_device_name(0)})"
    elif hasattr(torch.backends, "mps") and torch.backends.mps.is_available():
        device = torch.device("mps")
        hw_label = "Apple Silicon GPU (MPS)"
    else:
        device = torch.device("cpu")
        hw_label = "CPU"

    tunestudio_dir = models_cache_dir / "tunestudio_aligner"
    torch_cache_dir = models_cache_dir / "torch_cache"

    try:
        emissions, boundary_probs, frame_sec, vocab, blank_id, star_id, engine_name = _extract_song_emissions_tunestudio(
            waveform, sr, tunestudio_dir, device, hw_label
        )
    except Exception as ts_err:
        print(f"[TuneStudio Aligner Unavailable -> Fallback MMS_FA]: {ts_err}", file=sys.stderr)
        emissions, boundary_probs, frame_sec, vocab, blank_id, star_id, engine_name = _extract_song_emissions_mms_fallback(
            waveform, sr, torch_cache_dir, device, hw_label
        )

    total_frames = int(emissions.shape[0])
    boundary_peaks = _extract_boundary_peaks(boundary_probs, frame_sec, min_prob=0.35)

    # Tokenize tất cả câu hát hợp lệ (bỏ qua dòng metadata như "Sáng tác: ...")
    tokenized_all: list[tuple[int, list[tuple[str, str, bool]]]] = []
    tokenized_by_idx: dict[int, list[tuple[str, str, bool]]] = {}
    for idx, item in enumerate(lines):
        if _META_LINE_RE.match(item["text"]):
            continue
        wl = tokenize_line_words(item["text"], is_chinese_ctx=is_chinese_song)
        if wl:
            tokenized_all.append((idx, wl))
            tokenized_by_idx[idx] = wl

    if not tokenized_all:
        raise ValueError("Không có từ hợp lệ để căn chỉnh.")

    emit(f"Đang căn khớp từng chữ ({len(tokenized_all)} câu) bằng {engine_name}...")

    # Bước 1: Chạy Global CTC Pass cho toàn bài (chỉ mất ~0.1s trên CPU!)
    global_per_line = _align_lines_on_emission_slice(
        emissions, 0.0, frame_sec, vocab, blank_id, star_id, tokenized_all
    )

    final_per_line: dict[int, list[dict]] = {}
    global_dt = 0.0
    mode_used = "global"

    if not has_ts:
        # Lời thuần hoặc LRC giả [00:00.00] -> dùng thẳng kết quả Global toàn bài!
        final_per_line = global_per_line
    else:
        # Bước 2: Tự đo độ lệch tổng thể giữa mốc LRC gốc và giọng hát thật (bù tự động mọi lệch intro/MV!)
        global_dt, agreement = _estimate_global_lrc_offset(global_per_line, lines)
        mode_used = f"hybrid_anchored (dt={global_dt:+.2f}s, agree={agreement*100:.0f}%)"

        # Bước 3: Căn từng câu chặt theo mốc LRC đã bù global_dt — chống nhảy nhầm giữa các câu điệp khúc lặp,
        #         chống hiệu ứng domino và tự động fallback LRC mượt nếu vocals.mp3 câm (bị tách mất giọng live/đồng ca)!
        import numpy as _np
        rms_p90 = float(_np.percentile(rms_env, 90)) if len(rms_env) else 0.05
        silent_thr = max(0.004, min(0.012, rms_p90 * 0.07))
        silent_fallback_count = 0

        prev_line_end_sec = 0.0
        for pos_i, (idx, wl) in enumerate(tokenized_all):
            exp_s = max(0.0, float(lines[idx]["start"] or 0.0) + global_dt)
            if pos_i + 1 < len(tokenized_all):
                nxt_idx = tokenized_all[pos_i + 1][0]
                raw_next = float(lines[nxt_idx]["start"] or total_dur) + global_dt
                next_exp = max(exp_s + 0.35, raw_next)
            else:
                next_exp = total_dur
            line_budget = max(0.45, next_exp - exp_s)
            has_next = pos_i + 1 < len(tokenized_all)

            # Kiểm tra năng lượng giọng hát thật trong [exp_s, min(next_exp, exp_s + 5.5)]
            rf0 = max(0, int(round(exp_s / rms_frame_sec)))
            rf1 = min(len(rms_env), int(round(min(next_exp, exp_s + 5.5) / rms_frame_sec)))
            line_rms_mean = float(rms_env[rf0:rf1].mean()) if rf1 > rf0 else 0.0
            if line_rms_mean < silent_thr:
                # vocals.mp3 im lặng ở đoạn này (thường do separator cắt mất điệp khúc đồng ca/live/giọng trầm)
                # -> Rải đều từ mượt mà đúng theo mốc LRC thay vì để CTC bám nhiễu kéo kẹt 1st word 2–3s!
                nat_dur = max(1.2, min(line_budget - 0.14 if has_next else 5.0, len(wl) * 0.52))
                if lines[idx].get("end") is not None:
                    exp_e_raw = float(lines[idx]["end"]) + global_dt
                    if exp_e_raw > exp_s + 0.6:
                        nat_dur = min(line_budget - 0.10 if has_next else total_dur - exp_s, exp_e_raw - exp_s)
                fb_end = min(total_dur, (next_exp - 0.12) if has_next else (exp_s + nat_dur))
                fb_end = max(exp_s + 0.35, min(fb_end, exp_s + nat_dur))
                fb_words = _proportional_fallback(wl, exp_s, fb_end)
                for w in fb_words:
                    w["silent_fallback"] = True
                    w["score"] = 0.99
                final_per_line[idx] = fb_words
                prev_line_end_sec = max(prev_line_end_sec, fb_end)
                silent_fallback_count += 1
                continue

            # Cửa sổ chặt: KHÔNG bao giờ tràn sang câu lặp kế tiếp hay bị prev_line_end_sec đẩy vượt mốc hiện tại
            win_start = max(0.0, exp_s - min(0.48, line_budget * 0.35))
            if pos_i > 0:
                win_start = max(win_start, min(exp_s + 0.10, prev_line_end_sec - 0.10))
            if has_next:
                win_end = min(total_dur, next_exp + min(0.24, line_budget * 0.20))
            else:
                word_budget = max(3.5, min(10.0, len(wl) * 1.1 + 2.0))
                win_end = min(total_dur, exp_s + word_budget)
            if lines[idx].get("end") is not None:
                exp_e = float(lines[idx]["end"]) + global_dt
                cap_e = (next_exp + 0.20) if has_next else total_dur
                win_end = min(total_dur, max(win_end, min(cap_e, exp_e + 0.25)))
            if win_end <= win_start + 0.30:
                win_end = min(total_dur, max(win_start + 0.55, (next_exp + 0.15) if has_next else total_dur))

            f0 = max(0, int(math.floor(win_start / frame_sec)))
            f1 = min(total_frames, int(math.ceil(win_end / frame_sec)))
            line_res = _align_lines_on_emission_slice(
                emissions[f0:f1], f0 * frame_sec, frame_sec, vocab, blank_id, star_id, [(idx, wl)]
            )

            cand_line = line_res.get(idx)
            # Chỉ nới nhẹ cửa sổ khi câu DÀI (>= 2.6s), không bao giờ nới tràn sang câu điệp khúc kế cận
            if cand_line and line_budget >= 2.6:
                sc_now = sum(w.get("score", 0.0) for w in cand_line) / max(1, len(cand_line))
                if sc_now < 0.16:
                    w_lo = max(0.0, exp_s - 0.90)
                    w_hi = min(total_dur, next_exp + 0.30) if has_next else min(total_dur, win_end + 1.0)
                    wf0 = max(0, int(math.floor(w_lo / frame_sec)))
                    wf1 = min(total_frames, int(math.ceil(w_hi / frame_sec)))
                    wide_res = _align_lines_on_emission_slice(
                        emissions[wf0:wf1], wf0 * frame_sec, frame_sec, vocab, blank_id, star_id, [(idx, wl)]
                    ).get(idx)
                    if wide_res:
                        sc_wide = sum(w.get("score", 0.0) for w in wide_res) / max(1, len(wide_res))
                        if sc_wide > sc_now + 0.10 and abs(wide_res[0]["start"] - exp_s) <= min(0.75, line_budget * 0.45):
                            cand_line = wide_res

            # Chặn tuyệt đối global pass nhảy sang lần hát lặp khác của cùng 1 câu
            max_glob_drift = min(0.60, max(0.28, line_budget * 0.38))
            cand_glob = global_per_line.get(idx)
            glob_in_bounds = bool(
                cand_glob
                and abs(cand_glob[0]["start"] - exp_s) <= max_glob_drift
                and cand_glob[-1]["end"] <= (next_exp + 0.25 if has_next else total_dur)
            )

            chosen = cand_line
            if not chosen:
                if glob_in_bounds:
                    chosen = cand_glob
                else:
                    chosen = _proportional_fallback(wl, exp_s, max(exp_s + 0.32, min(total_dur, next_exp - 0.03)))
            elif glob_in_bounds:
                sc_line = sum(w.get("score", 0.0) for w in chosen) / max(1, len(chosen))
                sc_glob = sum(w.get("score", 0.0) for w in cand_glob) / max(1, len(cand_glob))
                if sc_glob > sc_line + 0.18:
                    chosen = cand_glob

            # Rào chắn cuối cho từng câu: nếu kết quả vẫn nhảy khỏi khung [exp_s - 0.60, next_exp + 0.25] -> fallback sạch
            if has_next and chosen:
                if (
                    chosen[0]["start"] < exp_s - 0.60
                    or chosen[0]["start"] > next_exp - 0.10
                    or chosen[-1]["end"] > next_exp + 0.30
                ):
                    chosen = _proportional_fallback(wl, exp_s, max(exp_s + 0.32, next_exp - 0.03))

            final_per_line[idx] = chosen
            if chosen:
                # Khóa trần prev_line_end_sec theo next_exp để 1 câu lỗi không bao giờ kéo domino cả bài!
                safe_end = min(chosen[-1]["end"], next_exp + 0.08) if has_next else chosen[-1]["end"]
                prev_line_end_sec = max(prev_line_end_sec, safe_end)

    # Bước 4: Hậu xử lý từng câu (cứu từ score thấp bằng boundary.onnx + bù lead -32ms + RMS sustain mượt)
    emit("Đang tinh chỉnh ranh giới từng âm tiết & độ ngân giọng hát...")
    aligned_lines: list[dict] = []
    n_total = len(lines)

    for idx, item in enumerate(lines):
        wl = final_per_line.get(idx)
        if not wl:
            if item.get("start") is not None:
                st = max(0.0, float(item["start"]) + global_dt)
                en = max(st + 0.5, float(item["end"]) + global_dt) if item.get("end") is not None else min(total_dur, st + 2.0)
                aligned_lines.append({"start": st, "end": en, "text": item["text"], "words": []})
            continue

        # Tìm thời điểm bắt đầu câu kế tiếp để không bao giờ chồng lấn
        next_line_start = total_dur
        for nxt_i in range(idx + 1, n_total):
            n_wl = final_per_line.get(nxt_i)
            if n_wl:
                next_line_start = max(wl[0]["start"] + 0.20, n_wl[0]["start"] - 0.03)
                break

        # Bảo đảm thứ tự thời gian đơn điệu tuyệt đối — không bao giờ xếp chồng hay quay ngược!
        if aligned_lines:
            prev_l = aligned_lines[-1]
            if wl[0]["start"] < prev_l["start"] + 0.12:
                # Nếu vẫn còn câu trùng mốc -> đặt sạch ngay sau câu trước theo độ dài thật của LRC
                new_st = prev_l["end"] + 0.02
                target_en = next_line_start if next_line_start > new_st + 0.25 else min(total_dur, new_st + 0.80)
                if item.get("start") is not None:
                    lrc_s = float(item["start"]) + global_dt
                    if lrc_s > prev_l["start"] + 0.20:
                        new_st = max(new_st, lrc_s)
                        target_en = max(new_st + 0.25, target_en)
                raw_wl = tokenized_by_idx.get(idx)
                if raw_wl:
                    wl = _proportional_fallback(raw_wl, new_st, target_en)
            elif prev_l["end"] > wl[0]["start"] - 0.02:
                prev_l["end"] = max(prev_l["start"] + 0.12, wl[0]["start"] - 0.02)
                if prev_l["words"]:
                    prev_l["words"][-1]["end"] = min(prev_l["words"][-1]["end"], prev_l["end"])

        refined = _refine_line_with_boundary_and_rms(
            wl, boundary_peaks, rms_env, rms_frame_sec, next_line_start, lead_sec=0.032
        )
        # Bảo đảm sau bước hậu xử lý (RMS / cứu câu sập / lead -32ms), câu trước không bao giờ đè lên câu sau!
        if aligned_lines:
            prev_l = aligned_lines[-1]
            min_gap_start = prev_l["start"] + 0.14
            if refined[0]["start"] < min_gap_start:
                shift = min_gap_start - refined[0]["start"]
                for w in refined:
                    w["start"] = min(next_line_start - 0.05, w["start"] + shift)
                    w["end"] = max(w["start"] + 0.05, min(next_line_start, w["end"] + shift))
            if prev_l["end"] > refined[0]["start"] - 0.02:
                prev_l["end"] = max(prev_l["start"] + 0.12, refined[0]["start"] - 0.02)
                if prev_l["words"]:
                    for w in prev_l["words"]:
                        if w["end"] > prev_l["end"]:
                            w["end"] = prev_l["end"]
                        if w["start"] >= w["end"]:
                            w["start"] = max(prev_l["start"], w["end"] - 0.05)
        aligned_lines.append({
            "start": refined[0]["start"],
            "end": refined[-1]["end"],
            "text": item["text"],
            "words": refined,
        })

    if not aligned_lines:
        raise ValueError("AI căn lời không tạo được dòng hợp lệ nào (có thể audio quá ngắn hoặc quá nhiều từ).")
    ttml_str = build_ttml(aligned_lines, total_dur)
    stats = {
        "engine": engine_name,
        "mode": mode_used,
        "lines": len(aligned_lines),
        "global_dt": round(global_dt, 3),
        "has_boundary": bool(boundary_peaks),
        "silent_fallback_lines": locals().get("silent_fallback_count", 0),
    }
    return ttml_str, stats


def main() -> int:
    if hasattr(sys.stdout, "reconfigure"):
        try:
            sys.stdout.reconfigure(encoding="utf-8", errors="replace")
            sys.stderr.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass

    if len(sys.argv) < 4:
        print("Usage: python -m server.align_worker <audio_path> <lyrics_in> <ttml_out> [models_or_torch_cache_dir]", file=sys.stderr)
        return 2

    audio_path = Path(sys.argv[1]).resolve()
    lyrics_in = Path(sys.argv[2]).resolve()
    ttml_out = Path(sys.argv[3]).resolve()
    if len(sys.argv) >= 5:
        arg4 = Path(sys.argv[4]).resolve()
        # Tương thích ngược: nếu caller cũ truyền models_cache/torch_cache thì lấy cha là models_cache
        models_cache_dir = arg4.parent if arg4.name == "torch_cache" else arg4
    else:
        models_cache_dir = audio_path.parent.parent.parent / "models_cache"
    models_cache_dir.mkdir(parents=True, exist_ok=True)

    cur_path = os.environ.get("PATH", "")
    path_parts = cur_path.split(os.pathsep) if cur_path else []
    if os.name != "nt":
        extra_bins = [p for p in ("/opt/homebrew/bin", "/usr/local/bin") if p not in path_parts]
        if extra_bins:
            os.environ["PATH"] = os.pathsep.join(extra_bins + path_parts)
    else:
        local_app = os.environ.get("LOCALAPPDATA", "")
        win_bins = [p for p in (r"C:\ffmpeg\bin", os.path.join(local_app, r"Microsoft\WinGet\Links") if local_app else "") if p and os.path.isdir(p) and p not in path_parts]
        if win_bins:
            os.environ["PATH"] = os.pathsep.join(win_bins + path_parts)

    os.environ.setdefault("PYTORCH_ENABLE_MPS_FALLBACK", "1")

    raw_lyrics = lyrics_in.read_text(encoding="utf-8")
    try:
        ttml_str, stats = align_song_core(audio_path, raw_lyrics, models_cache_dir)
    except Exception as exc:
        print(f"[Align Worker Error]: {exc}", file=sys.stderr)
        return 3

    ttml_out.write_text(ttml_str, encoding="utf-8")
    emit(f"Hoàn tất! Đã căn khớp {stats['lines']} câu bằng {stats['engine']} ({stats['mode']}).")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
