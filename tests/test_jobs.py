import json

from server.jobs import JobStore


def test_job_store_tracks_stage_timings_and_persists(tmp_path):
    path = tmp_path / ".jobs_status.json"
    store = JobStore(path)

    store["vid1"] = {"status": "starting", "message": "start", "data": {"ttml": "<tt/>"}}
    store["vid1"] = {"status": "downloading", "message": "download"}
    store["vid1"] = {"status": "downloading", "message": "retry 1"}
    store["vid1"] = {"status": "done", "message": "done", "data": {"ttml": "<tt/>"}}

    rec = store["vid1"]
    assert rec["status"] == "done"
    assert "starting" in rec["stage_timings"]
    assert "downloading" in rec["stage_timings"]
    assert rec["started_at"] <= rec["updated_at"]
    assert rec["finished_at"] >= rec["started_at"]
    assert isinstance(rec["total_ms"], int) and rec["total_ms"] >= 0
    # Runtime keeps data, but the file must not include heavy data fields.
    assert rec["data"] == {"ttml": "<tt/>"}
    saved = json.loads(path.read_text(encoding="utf-8"))
    assert "data" not in saved["vid1"]
    assert saved["vid1"]["status"] == "done"

    # A new store loads the persisted state.
    reloaded = JobStore(path)
    assert reloaded["vid1"]["status"] == "done"
    assert reloaded["vid1"]["stage_timings"] == rec["stage_timings"]


def test_active_job_becomes_interrupted_after_restart(tmp_path):
    path = tmp_path / ".jobs_status.json"
    store = JobStore(path)
    store["vid2"] = {"status": "separating", "message": "working"}

    reloaded = JobStore(path)
    rec = reloaded["vid2"]
    assert rec["status"] == "error"
    assert rec["interrupted"] is True
    assert rec["previous_status"] == "separating"
    assert "gián đoạn" in rec["message"]


def test_new_job_cycle_resets_previous_timings(tmp_path):
    path = tmp_path / ".jobs_status.json"
    store = JobStore(path)
    store["vid3"] = {"status": "starting", "message": "start"}
    store["vid3"] = {"status": "done", "message": "done"}
    first_timings = dict(store["vid3"]["stage_timings"])

    store["vid3"] = {"status": "starting", "message": "start again"}
    rec = store["vid3"]
    assert rec["stage_timings"] == {}
    assert rec["started_at"] <= rec["updated_at"]
    assert "finished_at" not in rec
    assert first_timings  # previous cycle did record timings


def test_pop_removes_job_from_disk(tmp_path):
    path = tmp_path / ".jobs_status.json"
    store = JobStore(path)
    store["vid4"] = {"status": "done", "message": "done"}
    store.pop("vid4")
    assert "vid4" not in JobStore(path)
