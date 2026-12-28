#!/usr/bin/env python3
"""Unify duplicate artist spellings, casings, and channel suffixes across songs_cache/*/meta.json.

Examples:
  - 'Vu Cat Tuong', 'VŨ CÁT TƯỜNG', 'Vũ Cát Tường' -> 'Vũ Cát Tường'
  - 'Hồ Quang Hiếu TV', 'Hồ Quang Hiếu' -> 'Hồ Quang Hiếu'
  - 'OnlyC Production', 'Only C' -> 'Only C'
  - 'DatG Music', 'Đạt G' -> 'Đạt G'
  - 'BÍCH PHƯƠNG', 'Bich Phuong', 'Bích Phương' -> 'Bích Phương'
  - Keeps intentionally stylized stage names like 'OSAD', 'MONO', 'JSOL', 'MIN', 'tlinh', 'EM XINH "SAY HI"'.
"""
from __future__ import annotations

import argparse
import json
import re
import unicodedata
from collections import Counter, defaultdict
from pathlib import Path

CACHE_DIR = Path(__file__).resolve().parent.parent / "songs_cache"


def _write_json_atomic(path: Path, data: dict) -> None:
    tmp = path.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(path)


def clean_artist_token(raw: str) -> str:
    s = unicodedata.normalize("NFC", raw or "").strip()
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
    parser = argparse.ArgumentParser(description="Unify duplicate artist names in songs_cache/*/meta.json")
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
        parts = [p.strip() for p in re.split(r"\s*,\s*", raw) if p.strip()]
        for p in parts:
            cl = clean_artist_token(p)
            k = artist_key(cl)
            if k:
                variants[k][cl] += 1
        rows.append((mf, data, raw, parts))

    canonical = {k: _pick_canonical(cnt) for k, cnt in variants.items()}

    merged_count = sum(1 for cnt in variants.values() if len(cnt) > 1)
    updated_files = 0
    for mf, data, raw, parts in rows:
        dedup_parts: list[str] = []
        seen_keys: set[str] = set()
        for p in parts:
            cl = clean_artist_token(p)
            k = artist_key(cl)
            name = canonical.get(k, cl)
            if k and k in seen_keys:
                continue
            if k:
                seen_keys.add(k)
            dedup_parts.append(name)
        new_raw = ", ".join(dedup_parts)
        if new_raw != raw:
            updated_files += 1
            if not args.dry_run:
                data["artist"] = new_raw
                _write_json_atomic(mf, data)

    print(f"MERGED_GROUPS={merged_count} | UPDATED_FILES={updated_files} | dry_run={args.dry_run}")


if __name__ == "__main__":
    main()
