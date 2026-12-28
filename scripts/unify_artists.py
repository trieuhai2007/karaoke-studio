#!/usr/bin/env python3
"""Unify duplicate artist spellings, casings, collaboration separators (&, x, feat., ft., /), and channel suffixes.

Preserves genuine '&' bands (e.g. 'Earth, Wind & Fire', 'Simon & Garfunkel', 'Hall & Oates', 'Mumford & Sons').
Examples:
  - 'ANH TRAI "SAY HI" & CONGB' -> 'ANH TRAI "SAY HI", CONGB'
  - 'Justin Bieber, Daniel Caesar, GIVĒON, Daniel Caesar & Giveon' -> 'Justin Bieber, Daniel Caesar, GIVĒON'
  - 'Vu Cat Tuong', 'VŨ CÁT TƯỜNG', 'Vũ Cát Tường' -> 'Vũ Cát Tường'
  - 'Hồ Quang Hiếu TV', 'Hồ Quang Hiếu' -> 'Hồ Quang Hiếu'
  - 'OnlyC Production', 'Only C' -> 'Only C'
"""
from __future__ import annotations

import argparse
import json
import re
import unicodedata
from collections import Counter, defaultdict
from pathlib import Path

CACHE_DIR = Path(__file__).resolve().parent.parent / "songs_cache"

# Genuine duo/band names containing '&' or ',' that must NOT be split.
PROTECTED_BANDS: tuple[str, ...] = (
    "Earth, Wind & Fire",
    "Kool & The Gang",
    "Simon & Garfunkel",
    "Hall & Oates",
    "Above & Beyond",
    "Mumford & Sons",
    "Brooks & Dunn",
    "Tegan & Sara",
    "Cigarettes After Sex",
    "Angus & Julia Stone",
    "Oh Wonder",
    "Belle & Sebastian",
    "Florence + The Machine",
    "Daryl Hall & John Oates",
)

_BAND_PLACEHOLDERS = {b.lower(): f"__BAND_{i}__" for i, b in enumerate(PROTECTED_BANDS)}
_PLACEHOLDER_TO_BAND = {v: b for i, b in enumerate(PROTECTED_BANDS) for v in (f"__BAND_{i}__",)}

_COLLAB_SPLIT_RE = re.compile(
    r"\s*(?:,|;|/|\s&\s|\s+x\s+|\s+(?:feat\.?|ft\.?|with|cùng với)\s+)\s*",
    flags=re.I,
)

# Exact normalized artist-key aliases (same real-world performer).
# Safe: exact key match only, so 'jackharlow' / 'afrojack' / 'michaeljackson' are NEVER touched!
ARTIST_ALIASES: dict[str, str] = {
    "jack": "Jack - J97",
    "j97": "Jack - J97",
    "jackj97": "Jack - J97",
    "justateemusic": "JustaTee",
    "justatee": "JustaTee",
    "rptmck": "MCK",
    "mck": "MCK",
    "soobinhoangson": "SOOBIN",
    "soobin": "SOOBIN",
    "denvau": "Đen",
    "den": "Đen",
    "hngle": "HNGLE",
    "hungle": "HNGLE",
}


def _write_json_atomic(path: Path, data: dict) -> None:
    tmp = path.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(path)


def split_artists(raw: str) -> list[str]:
    s = unicodedata.normalize("NFC", raw or "").strip()
    if not s:
        return []
    for band, tok in _BAND_PLACEHOLDERS.items():
        s = re.sub(re.escape(band), tok, s, flags=re.I)
    parts = [p.strip() for p in _COLLAB_SPLIT_RE.split(s) if p.strip()]
    out: list[str] = []
    for p in parts:
        out.append(_PLACEHOLDER_TO_BAND.get(p, p))
    return out


def clean_artist_token(raw: str) -> str:
    s = unicodedata.normalize("NFC", raw or "").strip()
    if s in _PLACEHOLDER_TO_BAND.values():
        return s
    s = re.sub(r"(?i)\s*-\s*topic\s*$", "", s).strip()
    prev = None
    while prev != s:
        prev = s
        s = re.sub(
            r"(?i)\s+(?:official|music|channel|vevo|production|productions|entertainment|ent|studio|studios|records|record|audio|media|tv|global|vn|vietnam)\.?$",
            "",
            s,
        ).strip()
        s = re.sub(r"\s*\([^)]*방탄소년단[^)]*\)\s*$", "", s).strip()
    # Special cleanups for non-artist tags accidentally stored in artist field
    if s.lower() == "f1 the album":
        return ""
    return s or unicodedata.normalize("NFC", raw or "").strip()


def artist_key(raw: str) -> str:
    s = clean_artist_token(raw).lower().replace("đ", "d")
    s = unicodedata.normalize("NFKD", s)
    s = "".join(ch for ch in s if not unicodedata.combining(ch))
    return re.sub(r"[^a-z0-9\u3040-\u30ff\u3400-\u9fff\uac00-\ud7a3]+", "", s)


def _has_diacritic(s: str) -> bool:
    s_nfd = unicodedata.normalize("NFD", s)
    return any(unicodedata.combining(ch) for ch in s_nfd) or "đ" in s.lower()


def _is_multi_word_all_upper(s: str) -> bool:
    words = [w for w in re.split(r"\s+", s) if any(ch.isalpha() for ch in w)]
    letters = [ch for ch in s if ch.isalpha()]
    return len(words) >= 2 and len(letters) >= 6 and all(ch.isupper() for ch in letters) and '"' not in s


def _pick_canonical(cnt: Counter[str]) -> str:
    return sorted(
        cnt.items(),
        key=lambda kv: (
            1 if _has_diacritic(kv[0]) else 0,
            0 if _is_multi_word_all_upper(kv[0]) else 1,
            kv[1],
            len(kv[0]),
        ),
        reverse=True,
    )[0][0]


def main() -> None:
    parser = argparse.ArgumentParser(description="Unify duplicate artist names & split & / x / feat. collaborations")
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()

    variants: dict[str, Counter[str]] = defaultdict(Counter)
    rows: list[tuple[Path, dict, str, list[str]]] = []

    for d in sorted(CACHE_DIR.iterdir()):
        if not d.is_dir() or d.name.startswith(("_", ".")):
            continue
        mf = d / "meta.json"
        if not mf.is_file():
            continue
        try:
            data = json.loads(mf.read_text(encoding="utf-8"))
        except Exception:
            continue
        raw = str(data.get("artist") or "").strip()
        if not raw:
            continue
        parts = split_artists(raw)
        for p in parts:
            cl = clean_artist_token(p)
            if not cl:
                continue
            k = artist_key(cl)
            if k:
                variants[k][cl] += 1
        rows.append((mf, data, raw, parts))

    canonical = {k: _pick_canonical(cnt) for k, cnt in variants.items()}
    for ak, av in ARTIST_ALIASES.items():
        canonical[ak] = av

    merged_count = sum(1 for cnt in variants.values() if len(cnt) > 1)
    updated_files = 0
    for mf, data, raw, parts in rows:
        dedup_parts: list[str] = []
        seen_keys: set[str] = set()
        for p in parts:
            cl = clean_artist_token(p)
            if not cl:
                continue
            k = artist_key(cl)
            name = canonical.get(k, cl)
            out_k = artist_key(name)
            if out_k and out_k in seen_keys:
                continue
            if out_k:
                seen_keys.add(out_k)
            dedup_parts.append(name)
        new_raw = ", ".join(dedup_parts)
        if new_raw and new_raw != raw:
            updated_files += 1
            if not args.dry_run:
                data["artist"] = new_raw
                _write_json_atomic(mf, data)

    print(f"MERGED_GROUPS={merged_count} | UPDATED_FILES={updated_files} | dry_run={args.dry_run}")


if __name__ == "__main__":
    main()
