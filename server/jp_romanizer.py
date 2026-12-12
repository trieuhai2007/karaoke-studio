"""Hệ thống Romaji tiếng Nhật 2 tầng (Gói 1 — Ưu tiên lấy sẵn Romaji chính chủ):
  1. Ưu tiên tuyệt đối: Lấy Romaji do người thật biên tập từ Lyrical Nonsense (UtaTime Global API)
     — bắt chuẩn cả Gikun / Ateji (VD: 運命->sadame, 本気->maji, 明日->asu/ashita, 廻廻奇譚->kaikai kitan)
     rồi khớp từng dòng với lời TTML/LRC của bài hát.
  2. Dự phòng chất lượng cao: Phân tích ngữ pháp tiếng Nhật theo CẢ CÂU bằng `cutlet` (MeCab + UniDic)
     — đúng trợ từ (は->wa, へ->e), đúng Kanji đa âm theo ngữ cảnh, tách từ dễ đọc.
"""
from __future__ import annotations

import html
import re
import unicodedata
import xml.etree.ElementTree as ET
from difflib import SequenceMatcher

import requests

_KANA_RE = re.compile(r"[\u3040-\u30ff]")
_JP_CHAR_RE = re.compile(r"[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff]")
_TTML_NS = "http://www.w3.org/ns/ttml"
_TTM_NS = "http://www.w3.org/ns/ttml#metadata"
_LRC_LINE_RE = re.compile(r"^\[(\d+):(\d+(?:\.\d+)?)\](.*)$")
_ENHANCED_WORD_RE = re.compile(r"<\d+:\d+(?:\.\d+)?>")

_CUTLET_INSTANCE = None
_CUTLET_TRIED = False

_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
        "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
    ),
    "Accept-Language": "en-US,en;q=0.9,ja;q=0.8",
}


def _get_cutlet():
    global _CUTLET_INSTANCE, _CUTLET_TRIED
    if _CUTLET_TRIED:
        return _CUTLET_INSTANCE
    _CUTLET_TRIED = True
    try:
        import cutlet

        k = cutlet.Cutlet()
        k.use_foreign_spelling = False
        _CUTLET_INSTANCE = k
    except Exception:
        _CUTLET_INSTANCE = None
    return _CUTLET_INSTANCE


def romanize_japanese_line_cutlet(text: str) -> str:
    """Chuyển 1 câu tiếng Nhật đầy đủ sang Romaji bằng MeCab+UniDic (cutlet), fallback pykakasi."""
    raw = (text or "").strip()
    if not raw or not _JP_CHAR_RE.search(raw):
        return ""
    k = _get_cutlet()
    if k is not None:
        try:
            rom = k.romaji(raw)
            rom = re.sub(r"\s+", " ", rom).strip()
            # Chuẩn hóa chữ cái đầu tự nhiên hơn (không viết hoa bừa giữa câu)
            if rom:
                return rom
        except Exception:
            pass
    # Fallback pykakasi nếu chưa cài cutlet
    try:
        import pykakasi

        kks = pykakasi.kakasi()
        res = kks.convert(raw)
        return re.sub(r"\s+", " ", " ".join(it.get("hepburn", "") for it in res if it.get("hepburn"))).strip()
    except Exception:
        return ""


def _norm_jp_match(text: str) -> str:
    """Chuẩn hóa câu tiếng Nhật để khớp chính xác câu Original trên Lyrical Nonsense với TTML/LRC."""
    s = unicodedata.normalize("NFKC", text or "").lower()
    s = re.sub(r"[\s\u3000♪♫\(\)\[\]（）「」『』【】、。.,!?！？…・〜~～\-—―'\"`’‘“”]+", "", s)
    return s


def extract_lyric_lines_for_roman(ttml: str = "", lrc: str = "") -> list[str]:
    """Trích đúng thứ tự danh sách dòng lời (khớp 1-1 với thứ tự dòng mà trình phát AMLL hiển thị)."""
    lines: list[str] = []
    if ttml and "<p" in ttml:
        try:
            root = ET.fromstring(ttml)
            for p in root.iter(f"{{{_TTML_NS}}}p"):
                # Bỏ qua x-roman / x-translation / x-bg khi ghép text chính của dòng
                parts: list[str] = []
                if p.text:
                    parts.append(p.text)
                for child in list(p):
                    role = child.attrib.get(f"{{{_TTM_NS}}}role", "")
                    if role not in ("x-bg", "x-roman", "x-translation"):
                        parts.append("".join(child.itertext()))
                    if child.tail:
                        parts.append(child.tail)
                txt = re.sub(r"\s+", " ", "".join(parts)).strip()
                if txt:
                    lines.append(txt)
        except Exception:
            lines = []
    if not lines and lrc:
        for raw in lrc.splitlines():
            m = _LRC_LINE_RE.match(raw.strip())
            if not m:
                continue
            body = _ENHANCED_WORD_RE.sub("", m.group(3)).strip()
            if body:
                lines.append(body)
    return lines


def is_japanese_song_lines(lines: list[str]) -> bool:
    """Trả về True nếu bài hát thực sự có lời tiếng Nhật (chứa Hiragana/Katakana)."""
    kana_lines = sum(1 for ln in lines if _KANA_RE.search(ln or ""))
    return kana_lines >= 3


def _clean_search_query(title: str, artist: str) -> list[str]:
    """Tạo 2–3 truy vấn tìm kiếm sạch cho UtaTime/Lyrical Nonsense (loại rác YouTube/MV/bracket)."""
    t = unicodedata.normalize("NFKC", title or "")
    a = unicodedata.normalize("NFKC", artist or "")
    # Bỏ các đoạn rác kiểu -MUSiC CLiP, (Official Video), YouTube, 【Ado】, [...]
    t_clean = re.sub(r"【[^】]*】|\[[^\]]*\]|\([^)]*(?:official|music|video|ver\.?|from|movie|mv|clip)[^)]*\)", " ", t, flags=re.I)
    t_clean = re.sub(r"(?i)\b(?:music\s*clip|official|youtube|mv|movie\s*ver\.?|japanese\s*ver\.?)\b", " ", t_clean)
    t_clean = re.sub(r"[『』「」\"“”]", " ", t_clean)
    # Nếu tiêu đề dạng "Artist - Song" hoặc "Song - English Title"
    a_clean = re.sub(r"(?i)\b(?:official|youtube|topic|vevo|music|universal|japan)\b", " ", a)
    a_clean = re.sub(r"[/,・+]+", " ", a_clean)
    t_clean = re.sub(r"\s+", " ", t_clean).strip(" -–—")
    a_clean = re.sub(r"\s+", " ", a_clean).strip(" -–—")

    # Tách phần chính (ưu tiên phần có tiếng Nhật nếu tiêu đề/nghệ sĩ có dạng "新時代 - New Genesis" hoặc bị đảo title/artist)
    t_parts = [p.strip() for p in re.split(r"\s+[-–—/]\s+", t_clean) if p.strip()]
    a_parts = [p.strip() for p in re.split(r"\s+[-–—/]\s+", a_clean) if p.strip()]
    jp_t = next((p for p in t_parts if _JP_CHAR_RE.search(p)), "")
    jp_a = next((p for p in a_parts if _JP_CHAR_RE.search(p)), "")

    a_short = " ".join(a_clean.split()[:3])
    queries: list[str] = []
    if jp_t and a_short:
        queries.append(f"{jp_t} {a_short}")
    if t_clean and a_short:
        queries.append(f"{t_clean} {a_short}")
    if jp_a and t_clean and jp_a != t_clean:
        queries.append(f"{jp_a} {t_clean.split()[0]}")
    if jp_t:
        queries.append(jp_t)
    if jp_a:
        queries.append(jp_a)
    if t_clean:
        queries.append(t_clean)
    # Loại trùng giữ thứ tự
    out: list[str] = []
    seen = set()
    for q in queries:
        ql = q.lower().strip()
        if ql and ql not in seen:
            seen.add(ql)
            out.append(q.strip())
    return out[:4]


def _search_lyrical_nonsense_urls(title: str, artist: str) -> list[str]:
    """Tìm URL bài hát trên Lyrical Nonsense qua UtaTime Global Search API (nhanh ~0.3s, không Cloudflare)."""
    found: list[str] = []
    seen = set()
    for q in _clean_search_query(title, artist):
        try:
            r = requests.get(
                "https://www.utatime.com/music-api/site/v1/search",
                params={"q": q, "site": "global"},
                headers=_HEADERS,
                timeout=6,
            )
            if not r.ok:
                continue
            html_str = (r.json().get("html") or "") if r.headers.get("content-type", "").startswith("application/json") else r.text
            # Chỉ lấy link thuộc nhóm Songs (/global/lyrics/<artist>/<song>/) trên utatime.com hoặc lyrical-nonsense.com
            links = re.findall(
                r"https?://(?:www\.)?(?:utatime|lyrical-nonsense)\.com/global/lyrics/[a-z0-9\-]+/[a-z0-9\-]+/",
                html_str,
            )
            for url in links:
                if url not in seen:
                    seen.add(url)
                    found.append(url)
            if len(found) >= 5:
                break
        except Exception:
            continue
    return found[:5]


def _parse_lyrical_nonsense_page(url: str) -> list[tuple[str, str]]:
    """Tải trang Lyrical Nonsense và trích cặp (original_kanji_line, romaji_line) theo đúng số dòng."""
    try:
        r = requests.get(url, headers=_HEADERS, timeout=8)
        if not r.ok or "id=\"Romaji\"" not in r.text:
            return []
        body = r.text
    except Exception:
        return []

    def _extract_section(sec_id: str, strip_rt: bool) -> dict[str, str]:
        idx = body.find(f'id="{sec_id}"')
        if idx < 0:
            return {}
        # Cắt trọn tab hiện tại đến tab kế tiếp (Original / English / Romaji / <section>)
        # Tránh cắt nhầm vào <div> quảng cáo lồng bên trong olyrictext!
        tail = body[idx + 20 : idx + 150_000]
        m_next = re.search(
            r'<div[^>]+class="[^"]*\bcontents\b[^"]*"|<div[^>]+id="(?:Original|Romaji|English|Kanji|Translation|Info|Video|Comments)"|<section\b',
            tail,
            re.I,
        )
        chunk = body[idx : idx + 20 + m_next.start()] if m_next else body[idx : idx + 100_000]
        if strip_rt:
            # Bỏ thẻ <rt>...</rt> (furigana) để giữ đúng mặt chữ Kanji gốc dùng cho so khớp
            chunk = re.sub(r"<rt[^>]*>.*?</rt>", "", chunk, flags=re.S | re.I)
            chunk = re.sub(r"<rp[^>]*>.*?</rp>", "", chunk, flags=re.S | re.I)
        pairs: dict[str, str] = {}
        for lm in re.finditer(
            r'<span[^>]*class="line-number"[^>]*>\s*(\d+)\.?\s*</span>\s*<span[^>]*class="line-text"[^>]*>(.*?)</span>',
            chunk,
            re.S | re.I,
        ):
            lnum = lm.group(1)
            raw_t = re.sub(r"<br\s*/?>", " ", lm.group(2), flags=re.I)
            clean_t = html.unescape(re.sub(r"<[^>]+>", "", raw_t))
            clean_t = re.sub(r"\s+", " ", clean_t).strip()
            if clean_t:
                pairs[lnum] = clean_t
        return pairs

    orig_map = _extract_section("Original", strip_rt=True)
    rom_map = _extract_section("Romaji", strip_rt=False)
    if not orig_map or not rom_map:
        return []

    paired: list[tuple[str, str]] = []
    for lnum in sorted(orig_map.keys(), key=lambda x: int(x)):
        if lnum in rom_map:
            paired.append((orig_map[lnum], rom_map[lnum]))
    return paired


def _match_official_romaji_to_lines(song_lines: list[str], paired: list[tuple[str, str]]) -> tuple[list[str], float]:
    """Khớp từng câu trong song_lines vào cặp (original, romaji) từ Lyrical Nonsense.
    Trả về (danh_sach_romaji_khop_tung_dong, ty_le_khop_0_den_1)."""
    if not song_lines or not paired:
        return [], 0.0

    # Chuẩn bị bảng tra cứu nhanh (gồm cả từng dòng đơn và ghép 2 dòng liền kề khi TTML gộp câu)
    exact_map: dict[str, str] = {}
    norm_pairs: list[tuple[str, str]] = []
    for idx_p, (orig, rom) in enumerate(paired):
        n_orig = _norm_jp_match(orig)
        if n_orig:
            exact_map.setdefault(n_orig, rom)
            norm_pairs.append((n_orig, rom))
        if idx_p + 1 < len(paired):
            n_comb = _norm_jp_match(orig + paired[idx_p + 1][0])
            rom_comb = f"{rom} {paired[idx_p + 1][1]}".strip()
            if n_comb and len(n_comb) <= 80:
                exact_map.setdefault(n_comb, rom_comb)
                norm_pairs.append((n_comb, rom_comb))

    matched_rom: list[str] = [""] * len(song_lines)
    jp_line_cnt = 0
    matched_cnt = 0

    for i, ln in enumerate(song_lines):
        if not _JP_CHAR_RE.search(ln or ""):
            continue
        jp_line_cnt += 1
        n_ln = _norm_jp_match(ln)
        if not n_ln:
            continue

        # 1. Khớp chính xác 100%
        if n_ln in exact_map:
            matched_rom[i] = exact_map[n_ln]
            matched_cnt += 1
            continue

        # 2. Khớp mờ (sai khác 1–2 chữ Kanji/Kana hoặc dấu câu)
        best_ratio = 0.0
        best_rom = ""
        for n_orig, rom in norm_pairs:
            # Lọc nhanh theo độ dài để chạy siêu nhanh
            len_ratio = min(len(n_ln), len(n_orig)) / max(1, max(len(n_ln), len(n_orig)))
            if len_ratio < 0.65:
                continue
            ratio = SequenceMatcher(None, n_ln, n_orig).ratio()
            if ratio > best_ratio:
                best_ratio = ratio
                best_rom = rom
        if best_ratio >= 0.74 and best_rom:
            matched_rom[i] = best_rom
            matched_cnt += 1

    hit_rate = matched_cnt / max(1, jp_line_cnt)
    return matched_rom, hit_rate


def fetch_or_build_japanese_romanization(
    title: str,
    artist: str,
    *,
    ttml: str = "",
    lrc: str = "",
    try_online: bool = True,
) -> dict:
    """Ưu tiên lấy sẵn Romaji chính chủ từ Lyrical Nonsense, fallback từng dòng chưa khớp sang MeCab (Cutlet).

    Returns:
        {
          "roman_lines": [...],          # Danh sách Romaji cùng độ dài với số dòng lời trong bài
          "roman_source": "lyrical_nonsense" | "cutlet" | "",
          "matched_rate": float,         # Tỷ lệ dòng lấy được từ nguồn chính chủ (0..1)
          "source_url": str,
        }
    """
    lines = extract_lyric_lines_for_roman(ttml=ttml, lrc=lrc)
    if not lines or not is_japanese_song_lines(lines):
        return {"roman_lines": [], "roman_source": "", "matched_rate": 0.0, "source_url": ""}

    best_rom: list[str] = []
    best_rate = 0.0
    best_url = ""

    if try_online:
        urls = _search_lyrical_nonsense_urls(title, artist)
        for u in urls:
            paired = _parse_lyrical_nonsense_page(u)
            if not paired:
                continue
            rom_list, rate = _match_official_romaji_to_lines(lines, paired)
            if rate > best_rate:
                best_rate = rate
                best_rom = rom_list
                best_url = u
            if best_rate >= 0.85:
                break

    # Nếu nguồn chính chủ khớp >= 45% số dòng tiếng Nhật -> dùng chính chủ + vá các dòng còn thiếu bằng Cutlet!
    if best_rate >= 0.45 and best_rom:
        final_lines: list[str] = []
        for i, ln in enumerate(lines):
            if best_rom[i]:
                final_lines.append(best_rom[i])
            elif _JP_CHAR_RE.search(ln):
                final_lines.append(romanize_japanese_line_cutlet(ln))
            else:
                final_lines.append("")
        return {
            "roman_lines": final_lines,
            "roman_source": "lyrical_nonsense",
            "matched_rate": round(best_rate, 3),
            "source_url": best_url,
        }

    # Fallback: dùng Cutlet (MeCab + UniDic) trên từng câu đầy đủ
    cutlet_lines = [romanize_japanese_line_cutlet(ln) if _JP_CHAR_RE.search(ln) else "" for ln in lines]
    return {
        "roman_lines": cutlet_lines,
        "roman_source": "cutlet",
        "matched_rate": 0.0,
        "source_url": "",
    }
