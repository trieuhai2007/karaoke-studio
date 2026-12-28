"""Công cụ quản trị kho nhạc chuyên nghiệp (PC Only) cho trang /admin."""
from __future__ import annotations

import json
import re
import unicodedata
from collections import defaultdict
from pathlib import Path

from server.config import CACHE_DIR
from server.ytmusic import is_vietnamese_song

_CAT_HANGUL_RE = re.compile(r"[\uAC00-\uD7A3]")
_CAT_KANA_RE = re.compile(r"[\u3040-\u30FF]")
_CAT_HANZI_RE = re.compile(r"[\u3400-\u4DBF\u4E00-\u9FFF]")
_ENHANCED_LRC_RE = re.compile(r"<\d+:\d+(?:\.\d+)?>")
_XML_TAG_RE = re.compile(r"<[^>]+>")
_LRC_TS_RE = re.compile(r"\[\d+:\d+(?:\.\d+)?\]")
_VI_UNIQUE_RE = re.compile(
    r"[ăâđêôơưĂÂĐÊÔƠƯằắẳẵặẰẮẲẴẶầấẩẫậẦẤẨẪẬềếểễệỀẾỂỄỆồốổỗộỒỐỔỖỘờớởỡợỜỚỞỠỢừứửữựỪỨỬỮỰỳỷỹỵỲỶỸỴỉĩịỈĨỊủũụỦŨỤảãạẢÃẠẻẽẹẺẼẸỏõọỎÕỌ]"
)
_KPOP_ARTIST_RE = re.compile(
    r"(?i)(?:^|[\s,&/·•(\-])("
    r"newjeans|blackpink|jennie|ros[eé]|jisoo|lisa|bts|jung\s*kook|jimin|suga|agust\s*d|j-hope|bangtantv|mave|"
    r"twice|ive|aespa|le\s*sserafim|babymonster|itzy|bigbang|g-dragon|taeyang|enhypen|ateez|"
    r"nct(?:\s*(?:127|dream|u|wish))?|stray\s*kids|seventeen|exo|red\s*velvet|illit|kiss\s*of\s*life|"
    r"fromis_9|apink|aoa|rescene|kiiikiii|cortis|xg|\(g\)i-dle|gidle|i-dle|nmixx|tomorrow\s*x\s*together|"
    r"shinee|taeyeon|psy|2ne1|girls['’]?\s*generation|snsd|mamamoo|stayc|zerobaseone|zb1|riize|tws|"
    r"boynextdoor|treasure|monsta\s*x|got7|day6|akmu|bol4|bibi|zico|bestie|allday\s*project|lngshot|"
    r"meovv|hearts2hearts|izna|triples|plave|oh\s*my\s*girl|gfriend|viviz|loona|artms|chuu|yena|"
    r"chungha|sunmi|hyuna|somi|jeon\s*somi|hwasa|baekhyun|kai|d\.o\.|chanyeol|seulgi|wendy|joy|irene|"
    r"nayeon|jihyo|tzuyu|chaeyoung|mina|sana|momo|yuqi|minnie|soyeon|miyeon|shuhua|wonyoung|yujin|"
    r"karina|winter|ningning|giselle|chaewon|sakura|yunjin|kazuha|eunchae|heize|crush|dean|dpr\s*ian|"
    r"jay\s*park|epik\s*high|winner|ikon|btob|vixx|infinite|super\s*junior|tvxq|"
    r"wonder\s*girls|kara|sistar|t-ara|exid|4minute|miss\s*a|f\(x\)|momoland|everglow|dreamcatcher|"
    r"kep1er|billlie|weeekly|purple\s*kiss|lightsum|tri\.be|fifty\s*fifty|qwer|katseye|kickflip|close\s*your\s*eyes"
    r")(?:$|[\s,&/·•)\-:])"
)
_VALID_CATEGORIES = {"vi", "jp", "kr", "cn", "en"}

_MESSY_TITLE_RE = re.compile(
    r"(?i)(?:\bofficial\b|\bmusic\s*video\b|\bmusic\s*clip\b|\bmv\b|\byoutube\b|\blyrics?\b|\bkaraoke\b|\bvisualizer\b|\bhd\b|\b4k\b|\btopic\b|\bvevo\b|【[^】]*】|\[[^\]]*\]|［[^］]*］|『[^』]*』|\s-\s)"
)


def _strip_lyrics_markup(raw: str) -> str:
    if not raw:
        return ""
    s = _XML_TAG_RE.sub(" ", raw)
    s = _LRC_TS_RE.sub(" ", s)
    return unicodedata.normalize("NFC", s)


def _category_from_genre(genre: str) -> str:
    g = (genre or "").strip().lower()
    if not g:
        return ""
    if any(k in g for k in ("k-pop", "kpop", "korean", "trot", "k-hiphop", "k-rap", "k-r&b")):
        return "kr"
    if any(k in g for k in ("j-pop", "jpop", "japanese", "anime", "enka", "j-rock", "city pop")):
        return "jp"
    if any(k in g for k in ("v-pop", "vpop", "vietnamese", "nhạc việt", "nhac viet", "nhạc trẻ", "bolero", "vinahouse")):
        return "vi"
    if any(k in g for k in ("c-pop", "cpop", "mandopop", "cantopop", "chinese", "guofeng")):
        return "cn"
    return ""


def detect_song_category(
    title: str,
    artist: str,
    lrc_sample: str = "",
    saved_category: str = "",
    genre: str = "",
    album: str = "",
) -> str:
    """Phân loại ngôn ngữ/thể loại chính xác (vi / kr / jp / cn / en):
    - Tôn trọng thể loại chủ shop đã chỉnh thủ công (saved_category) nếu có.
    - Ưu tiên metadata `genre` từ iTunes/Spotify (V-Pop, K-Pop, J-Pop, Mandopop...).
    - Gỡ sạch thẻ XML TTML trước khi quét lời & chuẩn hóa Unicode NFC.
    - Kiểm tra chữ tiếng Việt trên tên bài/ca sĩ/album TRƯỚC chữ Hán lẻ trong lời để tránh phân loại nhầm."""
    sc = (saved_category or "").strip().lower()
    if sc in _VALID_CATEGORIES:
        return sc

    by_genre = _category_from_genre(genre)
    if by_genre:
        return by_genre

    # Loại bỏ '(cùng với ...)' / '(feat. ...)' khỏi title & album trước khi dò ký tự đặc trưng
    t_no_feat, a_with_feat = extract_featured_artists(title or "", artist or "")
    al_no_feat = re.sub(r"(?i)[\(\[]\s*(?:feat\.?|ft\.?|cùng với)\s+[^\)\]]+[\)\]]", "", album or "").strip()
    t_nfc = unicodedata.normalize("NFC", t_no_feat)
    a_nfc = unicodedata.normalize("NFC", a_with_feat)
    al_nfc = unicodedata.normalize("NFC", al_no_feat)
    ta_sample = f"{t_nfc} {a_nfc}"
    head_sample = f"{t_nfc} {a_nfc} {al_nfc}"
    plain_lyrics = _strip_lyrics_markup(lrc_sample)

    # 1) Chữ Hangul/Kana trên title hoặc artist (độ tin cậy cao nhất)
    if _CAT_HANGUL_RE.search(ta_sample):
        return "kr"
    if _CAT_KANA_RE.search(ta_sample):
        return "jp"

    # 2) Tiếng Việt rõ ràng ở title / artist / album (trước _KPOP_ARTIST_RE để Kai Đinh, Wendy Thảo không bị dính "kai"/"wendy"!)
    vi_hits_head = len(_VI_UNIQUE_RE.findall(head_sample))
    if vi_hits_head >= 1 or is_vietnamese_song(t_nfc, a_nfc):
        return "vi"

    # 3) Nhận diện K-Pop hát tiếng Anh TRƯỚC chữ Kana/Hán trong tên album (VD: ROSÉ APT. album karaoke Nhật, BTS Love Yourself 結)
    if _KPOP_ARTIST_RE.search(a_nfc):
        return "kr"

    if _CAT_HANGUL_RE.search(al_nfc):
        return "kr"
    if _CAT_KANA_RE.search(al_nfc):
        return "jp"

    if _CAT_HANZI_RE.search(head_sample):
        # Phân biệt Kanji Nhật và Hán Trung bằng Kana trong lời
        if _CAT_KANA_RE.search(plain_lyrics):
            return "jp"
        return "cn"

    # 4) Fallback theo nội dung lời (kiểm tra tiếng Việt >= 4 trước để 2 chữ Hangul/Kana lẻ không ghi đè!)
    if len(_VI_UNIQUE_RE.findall(plain_lyrics)) >= 4 or is_vietnamese_song(plain_lyrics[:1200], ""):
        return "vi"
    if len(_CAT_HANGUL_RE.findall(plain_lyrics)) >= 2:
        return "kr"
    if len(_CAT_KANA_RE.findall(plain_lyrics)) >= 2:
        return "jp"
    if len(_CAT_HANZI_RE.findall(plain_lyrics)) >= 3:
        return "cn"

    return "en"


def _detect_category(title: str, artist: str, lrc_sample: str = "", saved_category: str = "") -> str:
    return detect_song_category(title, artist, lrc_sample=lrc_sample, saved_category=saved_category)


def _norm_dup_key(text: str) -> str:
    s = unicodedata.normalize("NFKC", text or "").lower()
    # Loại rác ngoặc vuông/tròn trước khi gom nhóm trùng
    s = re.sub(r"[\(\[\{（【「『].*?[\)\]\}）】」』]", " ", s)
    s = re.sub(
        r"(?i)\b(?:official|mv|music\s*video|music\s*clip|lyric|lyrics|audio|hd|4k|visualizer|karaoke|ver\.?|version|full|youtube|topic|vevo)\b",
        " ",
        s,
    )
    s = re.sub(r"[^\w\u00C0-\u024F\u1E00-\u1EFF\u3040-\u30FF\u3400-\u9FFF\uAC00-\uD7A3]+", "", s)
    return s.strip()


_FEAT_BRACKET_RE = re.compile(
    r"[\(\[【]\s*(?:feat\.?|ft\.?|featuring|cùng\s+với|hợp\s+tác(?:\s+với)?|with)\s+([^)\]】]+?)\s*[\)\]】]",
    flags=re.I,
)
_FEAT_TAIL_RE = re.compile(
    r"\s+(?:feat\.?|ft\.?|featuring|cùng\s+với)\s+([^\(\[【\|]+)$",
    flags=re.I,
)


def extract_featured_artists(title: str, artist: str) -> tuple[str, str]:
    """Tách phần '(feat. ...)' / '(cùng với ...)' / '[ft. ...]' khỏi tên bài và ghép gọn vào ca sĩ (không trùng)."""
    t = unicodedata.normalize("NFKC", title or "").strip()
    a = unicodedata.normalize("NFKC", artist or "").strip()
    feats: list[str] = []

    def _collect(match: re.Match) -> str:
        raw_feat = re.sub(r"\s+", " ", match.group(1) or "").strip(" ,;-–—")
        if raw_feat:
            feats.append(raw_feat)
        return " "

    t = _FEAT_BRACKET_RE.sub(_collect, t)
    t = _FEAT_TAIL_RE.sub(_collect, t)
    t = re.sub(r"\s+", " ", t).strip(" -–—|/")

    if feats:
        a_lower = a.lower()
        existing_parts = {p.strip().lower() for p in re.split(r"[,&/]|(?:\b(?:feat\.?|ft\.?|x)\b)", a, flags=re.I) if p.strip()}
        for f_raw in feats:
            # Tách từng nghệ sĩ nếu có dấu phẩy
            for piece in re.split(r"\s*,\s*", f_raw):
                p_clean = piece.strip(" ,;-–—")
                if not p_clean:
                    continue
                if p_clean.lower() in existing_parts or (a_lower and p_clean.lower() in a_lower):
                    continue
                a = f"{a}, {p_clean}" if a else p_clean
                a_lower = a.lower()
                existing_parts.add(p_clean.lower())
    return (t or (title or "").strip()), a


def clean_song_title_pro(title: str, artist: str) -> tuple[str, str]:
    """Làm sạch rác YouTube trong tên bài & ca sĩ (an toàn, giữ nguyên tên gốc nếu làm sạch ra rỗng).
    Tự chuyển '(feat. ...)' / '(cùng với ...)' từ tên bài xuống danh sách ca sĩ."""
    t = unicodedata.normalize("NFKC", title or "").strip()
    a = unicodedata.normalize("NFKC", artist or "").strip()

    # Tách feat. / cùng với xuống ca sĩ TRƯỚC khi gỡ các ngoặc rác khác
    t, a = extract_featured_artists(t, a)

    # Gỡ ngoặc rỗng [] ［］ ()
    t = re.sub(r"\[\s*\]|［\s*］|\(\s*\)", " ", t)
    # Gỡ tag rác kiểu [Official MV], (Music Video), 【Ado】...
    t = re.sub(r"【[^】]*】", " ", t)
    t = re.sub(
        r"[\(\[]\s*[^)\]]*(?:official|mv|music\s*video|music\s*clip|lyric|audio|visualizer|hd|4k|youtube|ver\.?|full)[^)\]]*[\)\]]",
        " ",
        t,
        flags=re.I,
    )
    t = re.sub(
        r"(?i)(?:-|–|—|\|)?\s*\b(?:official\s*(?:music\s*video|video|audio|mv|lyric\s*video)?|music\s*clip|m/v|mv|youtube|hd|4k|visualizer)\b",
        " ",
        t,
    )
    # Gỡ dấu ngoặc kiểu 『炎』 / 「怪物」 nếu bao quanh tên bài
    m_jp = re.search(r"[『「]([^』」]{1,40})[』」]", t)
    if m_jp and len(t) > len(m_jp.group(1)) + 3:
        # VD: "LiSA 『炎』" -> title="炎", nếu artist trống hoặc chứa LiSA thì giữ artist gọn
        prefix = t[: m_jp.start()].strip(" -–—/・")
        if prefix and (not a or prefix.lower() in a.lower() or "youtube" in a.lower()):
            a = prefix
        t = m_jp.group(1).strip()

    # Dọn tên ca sĩ rác: " - Topic", "Official", "YouTube", "VEVO"
    a = re.sub(r"(?i)\s*-\s*topic\b", "", a)
    a = re.sub(r"(?i)\b(?:official\s*channel|official|youtube|vevo)\b", " ", a)
    a = re.sub(r"\s+", " ", a).strip(" -–—|/,")
    t = re.sub(r"\s+", " ", t).strip(" -–—|/")

    # Nếu title có dạng "Artist - Song" và phần đầu trùng artist -> giữ phần Song
    if " - " in t:
        p1, p2 = [p.strip() for p in t.split(" - ", 1)]
        if p1 and p2:
            if a and (p1.lower() in a.lower() or a.lower() in p1.lower()):
                t = p2
            elif not a or a.lower() == "youtube":
                a, t = p1, p2

    return (t or title.strip()), (a or artist.strip() or "YouTube")


def _classify_lyrics(data: dict) -> str:
    ttml = str(data.get("ttml") or "").strip()
    lrc = str(data.get("lrc") or "").strip()
    if ttml and ("<span" in ttml.lower() or "itunes:timing=\"word\"" in ttml.lower()):
        return "word"
    if lrc and _ENHANCED_LRC_RE.search(lrc):
        return "word"
    if ttml or lrc:
        return "line"
    return "none"


def scan_admin_library() -> dict:
    """Quét toàn bộ kho nhạc chi tiết cho Trang Quản Trị /admin (PC Only)."""
    from server.library import inspect_song_artwork

    songs: list[dict] = []
    garbage_dirs: list[dict] = []

    if CACHE_DIR.exists():
        for entry in sorted(CACHE_DIR.iterdir(), key=lambda p: p.name.lower()):
            if not entry.is_dir() or entry.name.startswith(".") or entry.name == "_thumbs":
                continue

            # Tính dung lượng thư mục
            total_bytes = 0
            file_names: list[str] = []
            try:
                for f in entry.iterdir():
                    if f.is_file():
                        file_names.append(f.name)
                        try:
                            total_bytes += f.stat().st_size
                        except OSError:
                            pass
            except OSError:
                continue

            meta_file = entry / "meta.json"
            if not meta_file.exists():
                garbage_dirs.append({
                    "video_id": entry.name,
                    "reason": "Thiếu meta.json",
                    "files": file_names[:8],
                    "size_mb": round(total_bytes / (1024 * 1024), 2),
                })
                continue

            try:
                data = json.loads(meta_file.read_text(encoding="utf-8"))
                if not isinstance(data, dict):
                    raise ValueError("meta.json không phải JSON object")
            except Exception as exc:
                garbage_dirs.append({
                    "video_id": entry.name,
                    "reason": f"meta.json lỗi ({str(exc)[:60]})",
                    "files": file_names[:8],
                    "size_mb": round(total_bytes / (1024 * 1024), 2),
                })
                continue

            vid = str(data.get("video_id") or entry.name)
            title = str(data.get("title") or vid)
            artist = str(data.get("artist") or "YouTube")
            lrc_raw = str(data.get("ttml") or data.get("lrc") or "")
            lyrics_type = _classify_lyrics(data)
            play_cnt = int(data.get("play_count") or 0)
            is_approved = bool(data["approved"]) if "approved" in data else (play_cnt > 0)
            cat = _detect_category(title, artist, lrc_raw, saved_category=str(data.get("category") or ""))
            has_local_inst = (entry / "instrumental.mp3").exists()
            has_inst_url = bool(data.get("instrumental_url"))
            has_vocals = (entry / "vocals.mp3").exists() or bool(data.get("vocals_url"))
            has_original = (entry / "original.mp3").exists() or bool(data.get("original_url"))
            roman_lines = data.get("roman_lines") if isinstance(data.get("roman_lines"), list) else []
            roman_source = str(data.get("roman_source") or "")
            rap_sections = data.get("rap_sections") if isinstance(data.get("rap_sections"), list) else []
            messy = bool(_MESSY_TITLE_RE.search(title) or _MESSY_TITLE_RE.search(artist) or len(title) > 58)
            missing_audio = (not has_local_inst) and (not has_inst_url)
            art_info = inspect_song_artwork(entry)
            art_size = f"{art_info['width']}x{art_info['height']}" if art_info["width"] and art_info["height"] else ""
            lv = data.get("lyrics_verify") if isinstance(data.get("lyrics_verify"), dict) else {}
            lv_status = str(lv.get("status") or "")
            lv_score = lv.get("score")
            lv_timing = str(lv.get("timing_issue") or "")

            songs.append({
                "video_id": vid,
                "title": title,
                "artist": artist,
                "duration": int(data.get("duration") or 0),
                "category": cat,
                "lyrics_type": lyrics_type,
                "has_lyrics": lyrics_type != "none",
                "has_local_inst": has_local_inst,
                "missing_audio": missing_audio,
                "has_vocals": has_vocals,
                "has_original": has_original,
                "karaoke_mode": str(data.get("karaoke_mode") or "backing"),
                "separated_by": str(data.get("separated_by") or ""),
                "official_inst_id": str(data.get("official_inst_id") or ""),
                "roman_source": roman_source,
                "roman_count": len(roman_lines),
                "rap_count": len(rap_sections),
                "approved": is_approved,
                "play_count": play_cnt,
                "offset_ms": int(data.get("offset_ms") or 0),
                "pitch": int(data.get("pitch") or 0),
                "messy_title": messy,
                "artwork_status": art_info["status"],
                "artwork_size": art_size,
                "artwork_source": str(data.get("artwork_source") or ""),
                "lyrics_verify_status": lv_status,
                "lyrics_verify_score": float(lv_score) if isinstance(lv_score, (int, float)) else None,
                "lyrics_timing_issue": lv_timing,
                "size_mb": round(total_bytes / (1024 * 1024), 2),
                "updated_at": float(data.get("updated_at") or meta_file.stat().st_mtime),
                "duplicate_group": "",
                "duplicate_count": 0,
            })

    # Phát hiện nhóm trùng bài (theo tên đã chuẩn hóa)
    by_norm_title: dict[str, list[dict]] = defaultdict(list)
    for s in songs:
        nk = _norm_dup_key(s["title"])
        if len(nk) >= 3:
            by_norm_title[nk].append(s)

    dup_idx = 0
    duplicate_song_count = 0
    for nk, group in by_norm_title.items():
        if len(group) >= 2:
            dup_idx += 1
            gid = f"dup_{dup_idx}"
            for item in group:
                item["duplicate_group"] = gid
                item["duplicate_count"] = len(group)
                duplicate_song_count += 1

    # Thống kê nhanh cho thanh sức khỏe kho nhạc
    stats = {
        "total": len(songs),
        "garbage_dirs": len(garbage_dirs),
        "unreviewed": sum(1 for s in songs if not s["approved"]),
        "approved": sum(1 for s in songs if s["approved"]),
        "no_lyrics": sum(1 for s in songs if s["lyrics_type"] == "none"),
        "line_only": sum(1 for s in songs if s["lyrics_type"] == "line"),
        "word_lyrics": sum(1 for s in songs if s["lyrics_type"] == "word"),
        "duplicates": duplicate_song_count,
        "duplicate_groups": dup_idx,
        "messy_titles": sum(1 for s in songs if s["messy_title"]),
        "bad_artwork": sum(1 for s in songs if s["artwork_status"] != "ok"),
        "lyrics_mismatch": sum(
            1 for s in songs if s["lyrics_verify_status"] == "mismatch" or bool(s["lyrics_timing_issue"])
        ),
        "missing_audio": sum(1 for s in songs if s["missing_audio"]),
        "jp_no_official_romaji": sum(
            1 for s in songs if s["category"] == "jp" and s["has_lyrics"] and s["roman_source"] not in ("lyrical_nonsense", "manual")
        ),
        "total_size_mb": round(sum(s["size_mb"] for s in songs) + sum(g["size_mb"] for g in garbage_dirs), 1),
    }

    return {
        "songs": songs,
        "garbage_dirs": garbage_dirs,
        "stats": stats,
    }
