#!/usr/bin/env python3
"""
Batch-translate foreign lyrics lines inside TTML to Vietnamese using Gemini API,
matching Apple Music / BetterLyrics sidecar format:
  <iTunesMetadata xmlns="http://music.apple.com/lyric-ttml-internal">
    <translations>
      <translation xml:lang="vi" type="subtitle">
        <text for="L4">...</text>
      </translation>
    </translations>
  </iTunesMetadata>

Features:
- Default scope: `mixed-vi` (Vietnamese songs with English/foreign lines mixed in).
  Also supports `foreign` (en/kr/jp/cn) and `all`.
- Keeps 100% of original word-by-word timing spans untouched.
- Handles `itunes:key`, `lrc:key`, `<iTunesMetadata>`, `<sourceMetadata>`, and plain `<head>`.
- Sends full song lyrics as context, but asks Gemini to return JSON ONLY for `target_ids`
  to save output tokens and keep translations natural yet faithful to each line.
- Safe atomic writes (`tmp` + `os.replace`), resume-friendly (skips already translated songs),
  retry/backoff on 429/503, and `--dry-run` preview mode.
- Does NOT touch production HF data unless `--sync-hf` is explicitly passed.

Usage:
  ./venv/bin/python scripts/translate_lyrics_vi.py --dry-run --limit 10
  GEMINI_API_KEY=... ./venv/bin/python scripts/translate_lyrics_vi.py --limit 5
  ./venv/bin/python scripts/translate_lyrics_vi.py --scope foreign --limit 20
"""

from __future__ import annotations

import argparse
import html
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET
from pathlib import Path
from typing import Dict, List, Optional, Tuple

ROOT = Path(__file__).resolve().parent.parent
CACHE_DIR = Path(os.environ.get("KARAOKE_CACHE_DIR", str(ROOT / "songs_cache")))

SYSTEM_PROMPT = """Bạn là biên dịch viên lời bài hát chuyên nghiệp cho màn hình karaoke (phong cách phụ đề Apple Music / BetterLyrics).

Nhiệm vụ: Dịch các dòng tiếng nước ngoài được chỉ định sang tiếng Việt.

Nguyên tắc bắt buộc:
1. Thoát nghĩa tự nhiên, mượt, hợp nhịp điệu & cảm xúc bài hát (như cách người Việt trẻ nói/hát), tránh dịch word-by-word cứng nhắc.
2. VẪN phải bám sát ý nghĩa và hình ảnh của ĐÚNG câu hiện tại — không tự bịa thêm ý mới, không gộp hay đẩy ý sang câu trước/sau.
3. Giữ đúng xưng hô nhất quán theo ngữ cảnh toàn bài (anh/em, tôi/bạn, tụi mình/mày/tao...). Có thể dùng khẩu ngữ tinh tế khi hợp bài rap/pop (vd: "bung hết cỡ", "quẩy tới nóc", "chẳng luật lệ gì").
4. Chỉ dịch những `id` có trong `target_ids`. Các dòng khác chỉ dùng để hiểu ngữ cảnh — KHÔNG trả về.
5. Nếu câu gốc có đoạn bè/ad-lib trong ngoặc hoặc thẻ <span ttm:role="x-bg">...</span>, giữ nguyên cấu trúc thẻ và dịch ngắn gọn phần trong ngoặc.
6. Tên riêng, thương hiệu, hoặc tiếng lóng quá đặc thù (ok, baby, yeah, skrrt...) có thể giữ hoặc Việt hóa thật tự nhiên.
7. Mỗi câu dịch nên gọn, dễ đọc lướt khi hát karaoke (độ dài tương đương hoặc ngắn hơn câu gốc một chút).

Định dạng trả về: CHỈ trả về JSON hợp lệ dạng object:
{
  "L4": "câu dịch tiếng Việt",
  "L5": "câu dịch chính <span ttm:role=\\"x-bg\\">(bè ngắn gọn)</span>"
}
Không giải thích, không thêm markdown thừa."""

VI_DIACRITIC_RE = re.compile(
    r"[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]",
    re.I,
)
LATIN_WORD_RE = re.compile(r"[a-zA-Z]{2,}")
CJK_HANGUL_RE = re.compile(r"[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]")
P_TAG_RE = re.compile(r"<p\b([^>]*)>(.*?)</p>", re.S)
BG_SPAN_RE = re.compile(r"<span\b[^>]*role=[\"']x-bg[\"'][^>]*>(.*?)</span>", re.S | re.I)
TAG_STRIP_RE = re.compile(r"<[^>]+>")
KEY_ATTR_RE = re.compile(r'\b(?:itunes|lrc):key=["\']([^"\']+)["\']')
LANG_VI_TRANS_RE = re.compile(
    r'<translation\b[^>]*xml:lang=["\']vi["\'][^>]*>.*?</translation>',
    re.S | re.I,
)
TRANS_BLOCK_RE = re.compile(r"<translations\b[^>]*>.*?</translations>|<translations\s*/>", re.S | re.I)
ITUNES_META_RE = re.compile(r"(<iTunesMetadata\b[^>]*>)(.*?)(</iTunesMetadata>)", re.S | re.I)
SOURCE_META_RE = re.compile(r"(<sourceMetadata\b[^>]*>)(.*?)(</sourceMetadata>)", re.S | re.I)
HEAD_META_RE = re.compile(r"(<head\b[^>]*>.*?<metadata\b[^>]*>)(.*?)(</metadata>.*?</head>)", re.S | re.I)
HEAD_ONLY_RE = re.compile(r"(<head\b[^>]*>)(.*?)(</head>)", re.S | re.I)
TT_OPEN_RE = re.compile(r"<tt\b([^>]*)>", re.S | re.I)

ENGLISH_STOPWORDS = {
    "the", "and", "you", "your", "me", "my", "we", "our", "they", "them", "she", "he",
    "it", "is", "are", "was", "were", "be", "been", "not", "no", "don't", "dont",
    "can't", "cant", "won't", "wont", "just", "like", "love", "know", "want", "need",
    "feel", "make", "take", "come", "go", "with", "for", "from", "that", "this",
    "what", "when", "where", "why", "how", "all", "one", "out", "now", "here", "there",
    "baby", "yeah", "oh", "so", "too", "but", "if", "in", "on", "to", "of", "at", "up",
}


def load_dotenv_key(name: str) -> str:
    val = os.environ.get(name, "").strip()
    if val:
        return val
    env_file = ROOT / ".env"
    if not env_file.exists():
        return ""
    for line in env_file.read_text(encoding="utf-8", errors="ignore").splitlines():
        s = line.strip()
        if not s or s.startswith("#") or "=" not in s:
            continue
        k, v = s.split("=", 1)
        if k.strip() == name:
            return v.strip().strip('"').strip("'")
    return ""


def _clean_text(fragment: str) -> str:
    txt = TAG_STRIP_RE.sub(" ", fragment)
    txt = html.unescape(txt)
    return re.sub(r"\s+", " ", txt).strip()


def _format_line_with_bg(inner_xml: str) -> str:
    bg_parts = [_clean_text(m.group(1)) for m in BG_SPAN_RE.finditer(inner_xml)]
    main_xml = BG_SPAN_RE.sub(" ", inner_xml)
    main_txt = _clean_text(main_xml)
    bg_txt = " ".join(p for p in bg_parts if p).strip()
    if bg_txt and main_txt:
        return f'{main_txt} <span ttm:role="x-bg">{bg_txt}</span>'
    if bg_txt:
        return f'<span ttm:role="x-bg">{bg_txt}</span>'
    return main_txt


def _has_existing_vi_translation(ttml: str) -> bool:
    return bool(LANG_VI_TRANS_RE.search(ttml))


def _is_foreign_line(text: str, category: str) -> bool:
    plain = _clean_text(text)
    if not plain or plain in ("♪", "♫", "🎵", "..."):
        return False
    # If song itself is non-Vietnamese, translate every real lyric line
    if category in ("en", "kr", "jp", "cn"):
        return bool(LATIN_WORD_RE.search(plain) or CJK_HANGUL_RE.search(plain))
    # For Vietnamese songs (mixed-vi): detect English / CJK / Hangul lines cleanly
    if CJK_HANGUL_RE.search(plain):
        return True
    if VI_DIACRITIC_RE.search(plain):
        return False
    words = [w.lower() for w in LATIN_WORD_RE.findall(plain)]
    if len(words) < 3:
        return False
    # Skip pure vocalizations ("yeah yeah yeah", "oh oh oh")
    non_fillers = [w for w in words if w not in {"yeah", "yea", "oh", "ooh", "ah", "aah", "eh", "uh", "ha", "hah", "haha", "la", "na", "hey", "woo", "wow", "skrrt", "ayy", "aye", "brr", "hm", "hmm", "mm", "mmm", "da", "do", "du", "ba", "pa", "tu", "ya", "yo"}]
    if len(non_fillers) < 2:
        return False
    # Higher confidence if at least 1 common English word is present or >=4 non-filler words
    if any(w in ENGLISH_STOPWORDS for w in words) or len(non_fillers) >= 4:
        return True
    return False


def extract_ttml_lines(ttml: str, category: str) -> Tuple[List[Dict[str, str]], List[str], str]:
    """
    Returns (lines, target_ids, possibly_keyed_ttml).
    Adds `itunes:key="L{n}"` ONLY to `<p>` elements that lack both `itunes:key` and `lrc:key`
    and are selected as targets.
    """
    lines: List[Dict[str, str]] = []
    target_ids: List[str] = []
    used_keys = set(KEY_ATTR_RE.findall(ttml))
    counter = 1

    def next_key() -> str:
        nonlocal counter
        while f"L{counter}" in used_keys:
            counter += 1
        k = f"L{counter}"
        used_keys.add(k)
        counter += 1
        return k

    def repl(match: re.Match) -> str:
        attrs, inner = match.group(1), match.group(2)
        formatted = _format_line_with_bg(inner)
        plain = _clean_text(inner)
        if not plain or plain in ("♪", "♫"):
            return match.group(0)

        km = KEY_ATTR_RE.search(attrs)
        key = km.group(1) if km else ""
        is_target = _is_foreign_line(formatted, category)

        if not key:
            key = next_key()
            if is_target:
                attrs = f'{attrs} itunes:key="{key}"'

        lines.append({"id": key, "text": formatted})
        if is_target:
            target_ids.append(key)
        return f"<p{attrs}>{inner}</p>"

    updated_ttml = P_TAG_RE.sub(repl, ttml)
    return lines, target_ids, updated_ttml


def _escape_translation_value(val: str) -> str:
    """Escape XML safely while preserving `<span ttm:role="x-bg">...</span>`."""
    m = BG_SPAN_RE.search(val)
    if not m:
        return html.escape(_clean_text(val), quote=False)
    main = _clean_text(BG_SPAN_RE.sub(" ", val))
    bg = _clean_text(m.group(1))
    main_esc = html.escape(main, quote=False)
    bg_esc = html.escape(bg, quote=False)
    if main_esc and bg_esc:
        return f'{main_esc} <span ttm:role="x-bg">{bg_esc}</span>'
    if bg_esc:
        return f'<span ttm:role="x-bg">{bg_esc}</span>'
    return main_esc


def inject_vi_translation_ttml(ttml: str, translations: Dict[str, str], ordered_ids: List[str]) -> str:
    """Inject `<translation xml:lang="vi" type="subtitle">` into TTML without touching timings."""
    text_nodes = []
    for key in ordered_ids:
        raw_val = translations.get(key)
        if not raw_val or not str(raw_val).strip():
            continue
        escaped = _escape_translation_value(str(raw_val))
        if escaped:
            text_nodes.append(f'            <text for="{html.escape(key, quote=True)}">{escaped}</text>')

    if not text_nodes:
        return ttml

    new_trans_el = (
        '<translation xml:lang="vi" type="subtitle">\n'
        + "\n".join(text_nodes)
        + "\n          </translation>"
    )

    # Ensure `xmlns:itunes` exists if we added `itunes:key`
    tt_m = TT_OPEN_RE.search(ttml)
    if tt_m and "itunes:key=" in ttml and "xmlns:itunes=" not in tt_m.group(1):
        ttml = (
            ttml[: tt_m.start()]
            + f'<tt{tt_m.group(1)} xmlns:itunes="http://music.apple.com/lyric-ttml-internal">'
            + ttml[tt_m.end() :]
        )

    def _replace_inside_meta(meta_inner: str) -> str:
        # Replace existing vi translation inside <translations>...</translations>
        if LANG_VI_TRANS_RE.search(meta_inner):
            return LANG_VI_TRANS_RE.sub(new_trans_el, meta_inner, count=1)
        tm = TRANS_BLOCK_RE.search(meta_inner)
        if tm:
            blk = tm.group(0)
            if blk.endswith("/>"):
                new_blk = f"<translations>\n          {new_trans_el}\n        </translations>"
            else:
                new_blk = blk[:-len("</translations>")] + f"          {new_trans_el}\n        </translations>"
            return meta_inner[: tm.start()] + new_blk + meta_inner[tm.end() :]
        return f"<translations>\n          {new_trans_el}\n        </translations>" + meta_inner

    if ITUNES_META_RE.search(ttml):
        ttml = ITUNES_META_RE.sub(
            lambda m: m.group(1) + _replace_inside_meta(m.group(2)) + m.group(3),
            ttml,
            count=1,
        )
    elif SOURCE_META_RE.search(ttml):
        ttml = SOURCE_META_RE.sub(
            lambda m: m.group(1) + _replace_inside_meta(m.group(2)) + m.group(3),
            ttml,
            count=1,
        )
    elif HEAD_META_RE.search(ttml):
        block = (
            '<iTunesMetadata xmlns="http://music.apple.com/lyric-ttml-internal">'
            f"<translations>\n          {new_trans_el}\n        </translations>"
            "</iTunesMetadata>"
        )
        ttml = HEAD_META_RE.sub(lambda m: m.group(1) + m.group(2) + block + m.group(3), ttml, count=1)
    elif HEAD_ONLY_RE.search(ttml):
        block = (
            "<metadata>"
            '<iTunesMetadata xmlns="http://music.apple.com/lyric-ttml-internal">'
            f"<translations>\n          {new_trans_el}\n        </translations>"
            "</iTunesMetadata>"
            "</metadata>"
        )
        ttml = HEAD_ONLY_RE.sub(lambda m: m.group(1) + m.group(2) + block + m.group(3), ttml, count=1)
    else:
        head_block = (
            "<head><metadata>"
            '<iTunesMetadata xmlns="http://music.apple.com/lyric-ttml-internal">'
            f"<translations>\n          {new_trans_el}\n        </translations>"
            "</iTunesMetadata>"
            "</metadata></head>"
        )
        ttml = TT_OPEN_RE.sub(lambda m: m.group(0) + head_block, ttml, count=1)

    # Validate final XML before returning
    ET.fromstring(ttml)
    return ttml


def call_gemini(
    api_key: str,
    model: str,
    title: str,
    artist: str,
    lines: List[Dict[str, str]],
    target_ids: List[str],
    context_lines: int = 2,
    retries: int = 3,
) -> Tuple[Dict[str, str], int]:
    """Returns (translations_dict, total_tokens_used)."""
    url = f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent?key={api_key}"

    # Compact context: keep only target lines + neighboring N lines for tone/pronouns
    if context_lines >= 0 and len(lines) > len(target_ids) + 6:
        tset = set(target_ids)
        keep_idx = set()
        for idx, item in enumerate(lines):
            if item["id"] in tset:
                for j in range(max(0, idx - context_lines), min(len(lines), idx + context_lines + 1)):
                    keep_idx.add(j)
        send_lines = [lines[i] for i in sorted(keep_idx)]
    else:
        send_lines = lines

    max_out = min(4096, max(256, len(target_ids) * 65))
    payload_data = {
        "song": f"{title} — {artist}",
        "target_ids": target_ids,
        "lines": send_lines,
    }
    body = {
        "systemInstruction": {"parts": [{"text": SYSTEM_PROMPT}]},
        "contents": [{"role": "user", "parts": [{"text": json.dumps(payload_data, ensure_ascii=False)}]}],
        "generationConfig": {
            "temperature": 0.45,
            "maxOutputTokens": max_out,
            "responseMimeType": "application/json",
        },
    }
    raw_body = json.dumps(body, ensure_ascii=False).encode("utf-8")

    for attempt in range(1, retries + 1):
        req = urllib.request.Request(
            url,
            data=raw_body,
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=60) as resp:
                data = json.loads(resp.read().decode("utf-8"))
            usage = data.get("usageMetadata") or {}
            tokens_used = int(usage.get("totalTokenCount") or (usage.get("promptTokenCount", 0) + usage.get("candidatesTokenCount", 0)))
            text = data["candidates"][0]["content"]["parts"][0]["text"].strip()
            if text.startswith("```"):
                text = re.sub(r"^```(?:json)?\s*|\s*```$", "", text, flags=re.S).strip()
            parsed = json.loads(text)
            if not isinstance(parsed, dict):
                raise ValueError("Gemini returned non-object JSON")
            out = {k: str(v).strip() for k, v in parsed.items() if k in target_ids and str(v).strip()}
            return out, tokens_used
        except urllib.error.HTTPError as e:
            err_txt = ""
            try:
                err_txt = e.read().decode("utf-8", errors="ignore")[:320]
            except Exception:
                pass
            low = err_txt.lower()
            if e.code == 429 and ("per day" in low or "perday" in low or "daily" in low):
                raise RuntimeError(f"QUOTA_DAILY: {err_txt}") from e
            if e.code in (429, 500, 503) and attempt < retries:
                wait = 8 * attempt
                print(f"    [retry {attempt}/{retries}] HTTP {e.code}, chờ {wait}s...")
                time.sleep(wait)
                continue
            raise RuntimeError(f"HTTP {e.code}: {err_txt}") from e
        except Exception as e:
            if attempt < retries:
                wait = 3 * attempt
                print(f"    [retry {attempt}/{retries}] {e}, chờ {wait}s...")
                time.sleep(wait)
                continue
            raise


def atomic_write_json(path: Path, data: dict) -> None:
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp, path)


def main() -> int:
    parser = argparse.ArgumentParser(description="Dịch lời nước ngoài trong TTML sang tiếng Việt bằng Gemini API")
    parser.add_argument("--scope", choices=["mixed-vi", "foreign", "all"], default="mixed-vi",
                        help="mixed-vi: bài Việt chêm Anh (mặc định) | foreign: en/kr/jp/cn | all: cả hai")
    parser.add_argument("--video-id", default="", help="Chỉ dịch 1 bài theo video_id")
    parser.add_argument("--limit", type=int, default=0, help="Giới hạn số bài chạy (0 = không giới hạn)")
    parser.add_argument("--model", default="gemini-3.5-flash-lite", help="Tên Gemini model (mặc định: gemini-3.5-flash-lite)")
    parser.add_argument("--rpm", type=float, default=12.0, help="Giới hạn request/phút để né lỗi 429 (mặc định: 12)")
    parser.add_argument("--sleep", type=float, default=0.0, help="Nghỉ thêm giữa các request (giây, nếu > 0 sẽ dùng max với RPM)")
    parser.add_argument("--context-lines", type=int, default=2, help="Số dòng ngữ cảnh trước/sau mỗi câu cần dịch (-1 = gửi cả bài)")
    parser.add_argument("--max-tokens", type=int, default=0, help="Ngân sách tổng token tối đa cho lần chạy này (0 = không giới hạn)")
    parser.add_argument("--min-lines", type=int, default=2, help="Số dòng ngoại ngữ tối thiểu để dịch bài mixed-vi")
    parser.add_argument("--force", action="store_true", help="Ghi đè cả bài đã có <translation xml:lang='vi'>")
    parser.add_argument("--dry-run", action="store_true", help="Chỉ xem trước danh sách bài & câu mẫu, không gọi API")
    parser.add_argument("--sync-hf", action="store_true", help="Upload meta.json đã sửa lên Hugging Face Dataset")
    args = parser.parse_args()

    api_key = ""
    if not args.dry_run:
        api_key = load_dotenv_key("GEMINI_API_KEY")
        if not api_key:
            print("❌ Thiếu GEMINI_API_KEY (hãy export GEMINI_API_KEY=... hoặc thêm vào .env).")
            return 1

    if not CACHE_DIR.exists():
        print(f"❌ Không tìm thấy thư mục cache: {CACHE_DIR}")
        return 1

    candidates = []
    for meta_path in sorted(CACHE_DIR.glob("*/meta.json")):
        vid = meta_path.parent.name
        if args.video_id and vid != args.video_id:
            continue
        try:
            meta = json.loads(meta_path.read_text(encoding="utf-8"))
        except Exception:
            continue
        ttml = meta.get("ttml") or ""
        if not ttml:
            continue
        cat = (meta.get("category") or "").lower()
        if args.scope == "mixed-vi" and cat != "vi":
            continue
        if args.scope == "foreign" and cat not in ("en", "kr", "jp", "cn"):
            continue
        if args.scope == "all" and cat not in ("vi", "en", "kr", "jp", "cn"):
            continue
        if not args.force and _has_existing_vi_translation(ttml):
            continue

        lines, target_ids, keyed_ttml = extract_ttml_lines(ttml, cat)
        min_req = args.min_lines if cat == "vi" else 1
        if len(target_ids) < min_req:
            continue
        candidates.append((meta_path, vid, meta, lines, target_ids, keyed_ttml))

    if args.limit > 0:
        candidates = candidates[: args.limit]

    print(f"📋 Scope={args.scope} | Tìm thấy {len(candidates)} bài cần dịch (dry_run={args.dry_run}, model={args.model})")
    if not candidates:
        return 0

    if args.dry_run:
        for i, (_, vid, meta, lines, target_ids, _) in enumerate(candidates, 1):
            line_map = {x["id"]: x["text"] for x in lines}
            sample = line_map.get(target_ids[0], "")
            print(f"  {i:3d}. [{meta.get('category')}] {meta.get('title')} — {meta.get('artist')} ({vid}) | {len(target_ids)} dòng | vd: {target_ids[0]}={sample[:80]}")
        return 0

    ok_count = 0
    err_count = 0
    total_tokens = 0
    updated_vids: List[str] = []
    min_interval = max(args.sleep, (60.0 / args.rpm) if args.rpm > 0 else 0.0)

    for i, (meta_path, vid, meta, lines, target_ids, keyed_ttml) in enumerate(candidates, 1):
        if args.max_tokens > 0 and total_tokens >= args.max_tokens:
            print(f"\n🛑 Đã chạm giới hạn --max-tokens ({total_tokens:,} / {args.max_tokens:,}). Dừng an toàn — chạy lại sau để dịch tiếp!")
            break
        t0 = time.monotonic()
        title = meta.get("title") or vid
        artist = meta.get("artist") or ""
        print(f"[{i}/{len(candidates)}] {title} — {artist} ({len(target_ids)} dòng cần dịch)...")
        try:
            translations, used_tok = call_gemini(
                api_key, args.model, title, artist, lines, target_ids, context_lines=args.context_lines
            )
            total_tokens += used_tok
            if not translations:
                print(f"    ⚠️ Gemini không trả về câu dịch nào, bỏ qua ({used_tok} tok).")
                continue
            new_ttml = inject_vi_translation_ttml(keyed_ttml, translations, target_ids)
            meta["ttml"] = new_ttml
            meta["translated_by"] = args.model
            atomic_write_json(meta_path, meta)
            ok_count += 1
            updated_vids.append(vid)
            first_k = next(iter(translations))
            print(f"    ✅ Đã lưu {len(translations)}/{len(target_ids)} dòng | {used_tok} tok (tổng {total_tokens:,}) | vd {first_k}: {translations[first_k][:65]}")
        except Exception as e:
            err_msg = str(e)
            if "QUOTA_DAILY" in err_msg:
                print(f"\n🛑 Đã hết quota ngày của free tier! Đã lưu an toàn {ok_count} bài ({total_tokens:,} token). Mai chạy lại lệnh cũ là dịch tiếp ngay!")
                break
            err_count += 1
            print(f"    ❌ Lỗi: {err_msg}")

        if i < len(candidates) and min_interval > 0:
            rem = min_interval - (time.monotonic() - t0)
            if rem > 0:
                time.sleep(rem)

    print(f"\n🏁 Xong! Thành công: {ok_count}, Lỗi: {err_count}, Tổng token đã dùng: {total_tokens:,}")

    if args.sync_hf and updated_vids:
        hf_token = load_dotenv_key("HF_TOKEN")
        hf_repo = load_dotenv_key("HF_DATASET_REPO")
        if not hf_token or not hf_repo:
            print("⚠️ Thiếu HF_TOKEN hoặc HF_DATASET_REPO — bỏ qua sync HF.")
        else:
            from huggingface_hub import HfApi
            api = HfApi(token=hf_token)
            print(f"☁️ Đang đồng bộ {len(updated_vids)} file meta.json lên {hf_repo}...")
            for vid in updated_vids:
                p = CACHE_DIR / vid / "meta.json"
                if p.exists():
                    api.upload_file(
                        path_or_fileobj=str(p),
                        path_in_repo=f"songs/{vid}/meta.json",
                        repo_id=hf_repo,
                        repo_type="dataset",
                    )
            print("✅ Đã đồng bộ xong lên Hugging Face!")

    return 0 if err_count == 0 else 2


if __name__ == "__main__":
    raise SystemExit(main())
