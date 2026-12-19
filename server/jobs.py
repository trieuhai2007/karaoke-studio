from __future__ import annotations

import copy
import json
import logging
import threading
import time
from pathlib import Path

logger = logging.getLogger(__name__)

ACTIVE_JOB_STATES = {
    "starting",
    "downloading",
    "fetching_lyrics",
    "queued",
    "uploading",
    "separating",
    "saving",
}
TERMINAL_JOB_STATES = {"done", "error", "cancelled"}
_MAX_PERSISTED_JOBS = 150
_HEAVY_FIELDS = ("data",)


class JobStore(dict):
    """In-memory jobs_status dict that saves to disk and tracks per-stage timings.

    Existing code keeps using ``jobs_status[vid] = {"status": ..., "message": ...}``.
    On each assignment the store:
    - adds started_at / updated_at / finished_at (wall clock seconds),
    - records stage_timings (milliseconds spent in each status),
    - strips heavy fields such as ``data`` before writing the JSON file.
    Active jobs found in the file after a restart are marked as interrupted errors.
    """

    def __init__(self, path: Path | str):
        super().__init__()
        self._path = Path(path)
        self._lock = threading.RLock()
        self._stage_started: dict[str, float] = {}
        self._stage_status: dict[str, str] = {}
        self._last_persist_at = 0.0
        self.load()

    # ---------- persistence ----------

    def _sanitized_snapshot_locked(self) -> dict:
        records = []
        for vid, rec in dict.items(self):
            if not isinstance(rec, dict):
                continue
            records.append((float(rec.get("updated_at") or 0.0), vid, rec))
        records.sort(key=lambda item: item[0], reverse=True)
        out: dict = {}
        for _updated, vid, rec in records[:_MAX_PERSISTED_JOBS]:
            clean = {k: v for k, v in rec.items() if k not in _HEAVY_FIELDS}
            out[vid] = clean
        return out

    def _persist_locked(self) -> None:
        try:
            self._path.parent.mkdir(parents=True, exist_ok=True)
            tmp = self._path.with_suffix(self._path.suffix + ".tmp")
            tmp.write_text(
                json.dumps(self._sanitized_snapshot_locked(), ensure_ascii=False),
                encoding="utf-8",
            )
            tmp.replace(self._path)
            self._last_persist_at = time.time()
        except Exception as exc:
            logger.debug("cannot save job state %s: %s", self._path, exc)

    def load(self) -> None:
        with self._lock:
            dict.clear(self)
            self._stage_started.clear()
            self._stage_status.clear()
            if not self._path.exists():
                return
            try:
                raw = json.loads(self._path.read_text(encoding="utf-8"))
            except Exception as exc:
                logger.warning("cannot read job state %s: %s", self._path, exc)
                return
            if not isinstance(raw, dict):
                return
            now = time.time()
            changed = False
            for vid, rec in raw.items():
                if not isinstance(vid, str) or not isinstance(rec, dict):
                    continue
                item = copy.deepcopy(rec)
                status = str(item.get("status") or "")
                if status in ACTIVE_JOB_STATES:
                    # The process stopped while this job was running; it will not resume.
                    item["previous_status"] = status
                    item["status"] = "error"
                    item["interrupted"] = True
                    item["message"] = "Tác vụ bị gián đoạn khi máy chủ khởi động lại."
                    item["updated_at"] = round(now, 3)
                    status = "error"
                    changed = True
                item.setdefault("updated_at", round(now, 3))
                item.setdefault("stage_timings", {})
                if status in TERMINAL_JOB_STATES and not item.get("finished_at"):
                    item["finished_at"] = item["updated_at"]
                dict.__setitem__(self, vid, item)
                self._stage_status[vid] = status
                self._stage_started[vid] = now
            if changed:
                self._persist_locked()

    # ---------- dict API ----------

    def __setitem__(self, video_id: str, payload: dict) -> None:
        if not isinstance(payload, dict):
            raise TypeError("job status payload must be a dict")
        now = time.time()
        with self._lock:
            prev = dict.get(self, video_id) or {}
            prev_status = self._stage_status.get(video_id)
            if prev_status is None:
                prev_status = str(prev.get("status") or "")
            prev_started = self._stage_started.get(video_id, now)
            new_status = str(payload.get("status") or "")
            timings = dict(prev.get("stage_timings") or {})
            started_at = prev.get("started_at") or now

            new_cycle = (video_id not in self) or (
                prev_status in TERMINAL_JOB_STATES and new_status in ACTIVE_JOB_STATES
            )
            if new_cycle:
                timings = {}
                started_at = now
                self._stage_started[video_id] = now
                self._stage_status[video_id] = new_status
            elif new_status != prev_status:
                if prev_status:
                    elapsed_ms = max(0, int((now - prev_started) * 1000))
                    timings[prev_status] = int(timings.get(prev_status, 0)) + elapsed_ms
                self._stage_started[video_id] = now
                self._stage_status[video_id] = new_status
            elif video_id not in self._stage_started:
                self._stage_started[video_id] = now
                self._stage_status[video_id] = new_status

            item = copy.deepcopy(payload)
            item["stage_timings"] = timings
            item["started_at"] = round(float(started_at), 3)
            item["updated_at"] = round(now, 3)
            if new_status in TERMINAL_JOB_STATES:
                item["finished_at"] = round(now, 3)
                item["total_ms"] = max(0, int((now - float(started_at)) * 1000))
                logger.info(
                    "job %s finished: status=%s total_ms=%s stage_timings=%s",
                    video_id,
                    new_status,
                    item["total_ms"],
                    timings,
                )
            else:
                item.pop("finished_at", None)
                item.pop("total_ms", None)

            dict.__setitem__(self, video_id, item)
            # Progress messages can arrive often; throttle same-stage disk writes.
            should_persist = (
                new_cycle
                or new_status != prev_status
                or new_status in TERMINAL_JOB_STATES
                or (now - self._last_persist_at) >= 2.0
            )
            if should_persist:
                self._persist_locked()

    def __delitem__(self, video_id: str) -> None:
        with self._lock:
            dict.__delitem__(self, video_id)
            self._stage_started.pop(video_id, None)
            self._stage_status.pop(video_id, None)
            self._persist_locked()

    def pop(self, video_id: str, *args):
        with self._lock:
            existed = video_id in self
            value = dict.pop(self, video_id, *args)
            if existed:
                self._stage_started.pop(video_id, None)
                self._stage_status.pop(video_id, None)
                self._persist_locked()
            return value

    def clear(self) -> None:
        with self._lock:
            dict.clear(self)
            self._stage_started.clear()
            self._stage_status.clear()
            self._persist_locked()

    def update(self, *args, **kwargs) -> None:  # type: ignore[override]
        items = dict(*args, **kwargs)
        for key, value in items.items():
            self[key] = value
