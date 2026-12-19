# AI Handoff — Karaoke Studio Changes

This file tells the next AI what changed, why, and how to work safely in this repo.
Read this before you edit code.

## Project in one minute

- Karaoke Studio is a FastAPI app (`app.py`, `server/`) with a vanilla JS frontend (`static/`).
- It downloads YouTube audio, separates vocals, fetches lyrics, and plays karaoke in the browser.
- Cloud mode (`CLOUD_MODE=1`) runs on Render free (`render.yaml`, `Dockerfile.render`, 512 MB RAM, no torch).
- Local mode uses `songs_cache/` for song folders. Each song folder has `meta.json`, `instrumental.mp3`, `vocals.mp3`, `original.mp3`, and thumbnails.
- The user usually asks for concise, simple English (ASD-STE100 style) in replies.

## Hard rules

- Keep tests isolated from the real `songs_cache/`. `tests/conftest.py` sets `KARAOKE_CACHE_DIR` to a temp folder before imports. Never point tests at real songs.
- Ask before changing production data or deleting user data.
- Do not commit, push, or deploy unless the user asks.
- `ROADMAP_CLOUD.md` shows as deleted (`D ROADMAP_CLOUD.md`) before this work. Keep it out of commits unless the user asks.
- Do not kill the user's existing server on port 8000. Use another port for smoke tests.
- KuGou lyrics stay enabled only for Chinese songs (`is_chinese_song`) in the committed lyrics flow.
- Frontend files are classic scripts (not ES modules). Load order in `static/index.html`:
  `amll-bundle.js`, `client-sep.js`, `library.js`, `app.js`, `i18n.js`.

## Earlier optimization work (already committed and deployed)

Commits on `main` before the current working tree:

1. `8d07a4a` (includes `218078b`) — lyrics: BetterLyrics API, preserve original lyrics, guard refetch, re-enable KuGou for Chinese songs.
2. `5f99cde` — `server/library_index.py`: cached `/api/library` song index, validates song folders and `meta.json` mtime/size on each request, version counter.
3. `d2beff0` — recalculate total library size immediately when song folders change; background size refresh uses a 5-minute TTL.
4. `e3743ab` — `static/app.js`/`index.html`/`styles.css`: library renders in 80-row chunks on scroll, 120 ms debounced search, cached search/sort keys, shared `Intl.Collator`, lazy images, sticky load-more line.
5. `765e5c0` — `/api/search` reuses cached library index data, precomputes normalized search fields once per index version, checks `vocals.mp3` only for matched songs, and runs online search concurrently with index validation. Result order, duplicates, and counts stay the same.

## Current working-tree changes (items 3–7, not committed yet)

### 3. Logging and pytest suite

- `server/logging_setup.py` — `setup_logging()` configures root logging to stdout with timestamp/level/module format. Level comes from `LOG_LEVEL` (default `INFO`). Noisy HTTP/HF loggers are set to `WARNING`. `app.py` calls `setup_logging()` at import and uses `log = get_logger("app")`.
- Replaced `print(...)` calls with `logging` logger calls in `app.py` and `server/*.py` (except `align_worker.py` and `local_sep_worker.py`, which keep `print` because they stream `PROGRESS:` lines to the parent process).
- Added logging to silent `except Exception` blocks in `server/library_index.py`, `server/playlists.py`, `server/rooms.py`, `server/cloud_sync.py`, `server/config.py`.
- `tests/` — small pytest suite using a temp cache. `tests/conftest.py` sets env vars before imports. Tests cover library index cache/invalidation, paged/filter queries, job persistence/timings, playlists, rooms, auth PIN helpers, `/api/library` HTTP routes, `/api/healthz`, and logging setup.
- `requirements-dev.txt` adds `pytest>=8.0` on top of `requirements.txt` (not added to production `requirements.txt`).
- Run tests: `./venv/bin/python -m pytest -q` (13 tests).

### 4. Library scaling

- Backend (`server/library_index.py` + `app.py`): `GET /api/library` keeps the old full payload when called with no params. Add `limit` (1–2000), `offset`, `q`, and `category` for a filtered/paged response: `{songs, total, offset, limit, has_more, total_size_mb}`. Search ignores Vietnamese accents (`query_library_payload`).
- Frontend (`static/library.js`, `static/app.js`): one shared in-flight `fetchLibraryCached()` promise serves the home badge, random play, autoplay, and library panel. It clears when the request settles, so later callers fetch fresh data. `invalidateLibraryCache()` is called after mutations (delete, import, audit, cloud sync, favorite, edit, normalize, reseparate, review, recover).

### 5. First-play wait on cloud

- `/cache/{video_id}/{filename}` in `app.py` now logs download/fetch time, records `cache_fetch_stats` for cold fetches from Hugging Face (count/total/last ms, cached hits are not counted), and starts `vocals.mp3`/`original.mp3` prewarm in parallel when `instrumental.mp3` must be fetched from Hugging Face. `/api/healthz` exposes `cache_fetch_last_ms`, `cache_fetch_avg_ms`, `cache_fetch_last_file` to measure cold first play.
- On cloud startup, `_prewarm_recent_audio_async()` waits 15 s, reads the last history entry, and prefetches its audio files with `ensure_song_audio_local(include_vocals=False)`, then the guide track. It works even when the local cache is empty after a restart.
- Optional keep-alive loop (`_start_keep_alive_loop`) pings `{KEEP_ALIVE_URL or RENDER_EXTERNAL_URL}/api/healthz` every `KEEP_ALIVE_INTERVAL_SEC` (default 600 s) in cloud mode. This only runs while the service is awake; an external cron is still needed to wake a sleeping Render free service.
- `KEEP_ALIVE_URL` and `KEEP_ALIVE_INTERVAL_SEC` were added to `.env.example` and `server/config.py`.

### 6. Job state persistence and per-stage timings

- `server/jobs.py` adds `JobStore(dict)`. `jobs_status` in `server/config.py` is now `JobStore(CACHE_DIR / ".jobs_status.json")`.
- Existing code still writes `jobs_status[vid] = {...}`. The store adds:
  - `started_at`, `updated_at`, `finished_at`, `total_ms`;
  - `stage_timings` = accumulated milliseconds per status (e.g. `starting`, `downloading`, `separating`, `saving`);
  - atomic JSON persistence, heavy `data` field stripped, max 150 most recent jobs;
  - throttled disk writes for same-stage progress updates (max once every 2 s);
  - on restart, active jobs in the file become `status: "error"` with `interrupted: true`, `previous_status`, and an interrupted message.
- Terminal status changes log `total_ms` and stage timings.

### 7. Frontend cleanup

- Extracted the library panel block from `static/app.js` into `static/library.js` (~540 lines): favorite actions, `openLibrary`, library fetch/render/chunk/search, playlist tabs helpers, `showPanel`/`closePanel`, import/audit/normalize/edit/delete library actions.
- `static/app.js` is now ~7,280 lines. Shared `fetchLibraryCached()`/`invalidateLibraryCache()` live in `library.js`. Script tags and cache-busting query were updated in `static/index.html`.
- Added English translations and regex rules to `static/i18n.js` for library labels, empty states, mode tags, toasts, category counts, and the load-more line.

## Checks to run

```bash
./venv/bin/python -m py_compile app.py server/*.py
./venv/bin/python -m pytest -q
node --check static/library.js && node --check static/app.js && node --check static/i18n.js
```

For a local smoke test, use a temp `KARAOKE_CACHE_DIR` and a port other than 8000, with `HF_TOKEN= HF_DATASET_REPO= CLOUD_MODE=0 MVSEP_API_KEY= ./venv/bin/python -m uvicorn app:app --host 127.0.0.1 --port 8765`.

## Known limits and follow-ups

- The frontend still downloads the full `/api/library` list once and filters/sorts client-side. The new paged endpoint is ready for the frontend if libraries grow to many thousands of songs.
- Item 1 (lock down destructive API routes via `is_pin_required()` in `server/auth.py`) and item 2 (playlist/history durability) from the review were not requested and were not changed.
- `on_event("startup")` in `app.py` shows a FastAPI deprecation warning; switching to lifespan was not part of this work.
