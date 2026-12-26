import numpy as np

from server.local_sep_worker import _run_umxhq_mask_stft
from server.separator import (
    CLIENT_ONNX_MODELS,
    DEFAULT_LOCAL_MODEL,
    LOCAL_MODELS,
    UMXHQ_MODEL_ID,
    _resolve_model_for_mode,
    get_client_onnx_model_info,
)


def test_umxhq_replaces_uvr_mdxnet_kara_2():
    ids = [m["id"] for m in LOCAL_MODELS]
    assert "UVR_MDXNET_KARA_2.onnx" not in ids
    assert UMXHQ_MODEL_ID in ids
    assert DEFAULT_LOCAL_MODEL == UMXHQ_MODEL_ID
    assert CLIENT_ONNX_MODELS["backing"] == UMXHQ_MODEL_ID
    assert _resolve_model_for_mode("UVR_MDXNET_KARA_2.onnx", "backing") == UMXHQ_MODEL_ID
    assert _resolve_model_for_mode("htdemucs", "backing") == UMXHQ_MODEL_ID

    info = get_client_onnx_model_info("backing")
    assert info["model_id"] == UMXHQ_MODEL_ID
    assert info["mdx_params"]["arch"] == "umxhq"
    assert info["mdx_params"]["n_fft"] == 4096
    assert info["mdx_params"]["dim_f"] == 2049


def test_umxhq_mask_stft_preserves_mix_reconstruction():
    rng = np.random.default_rng(42)
    mix = (rng.standard_normal((2, 44100 * 2)) * 0.25).astype(np.float32)

    # Dummy model predicts 40% of mix magnitude as vocals
    def fake_infer(inp):
        assert inp.ndim == 4
        assert inp.shape[0] == 1 and inp.shape[1] == 2 and inp.shape[2] == 2049
        return (inp * 0.4).astype(np.float32)

    inst, voc = _run_umxhq_mask_stft(mix, fake_infer, chunk_frames=64, overlap_frames=16)
    assert inst.shape == mix.shape
    assert voc.shape == mix.shape
    assert np.isfinite(inst).all() and np.isfinite(voc).all()
    # Ratio mask + (1 - ratio) mask must reconstruct the original stereo mix
    err = np.max(np.abs((inst + voc) - mix))
    assert err < 1e-4


def test_hybrid_shared_library_status_fallback(monkeypatch):
    from fastapi.testclient import TestClient
    import app as app_mod

    fake_song = {
        "video_id": "abc123XYZ99",
        "title": "Shared Hit",
        "artist": "Shared Artist",
        "instrumental_url": "https://karaoke-media-gateway.karaohyeah.workers.dev/media/abc123XYZ99/instrumental.mp3?exp=1&sig=x",
        "vocals_url": "https://karaoke-media-gateway.karaohyeah.workers.dev/media/abc123XYZ99/vocals.mp3?exp=1&sig=y",
        "source": "shared_cloud",
    }
    monkeypatch.setattr(app_mod, "_fetch_shared_library_song", lambda vid: fake_song if vid == "abc123XYZ99" else None)

    client = TestClient(app_mod.app)
    r = client.get("/api/status/abc123XYZ99")
    assert r.status_code == 200
    body = r.json()
    assert body["status"] == "done"
    assert body["data"]["source"] == "shared_cloud"
    assert body["data"]["title"] == "Shared Hit"


def test_youtube_auth_status_and_browser_cookies():
    from fastapi.testclient import TestClient
    import app as app_mod

    client = TestClient(app_mod.app)

    r0 = client.get("/api/system/youtube-auth-status")
    assert r0.status_code == 200
    assert r0.json()["cookies_browser"] == ""

    r_ok = client.post("/api/system/cookies-browser", json={"browser": "chrome"})
    assert r_ok.status_code == 200
    assert r_ok.json()["cookies_browser"] == "chrome"

    r1 = client.get("/api/system/youtube-auth-status")
    assert r1.status_code == 200
    body1 = r1.json()
    assert body1["connected"] is True
    assert body1["cookies_browser"] == "chrome"

    r_bad = client.post("/api/system/cookies-browser", json={"browser": "opera"})
    assert r_bad.status_code == 400

    r_clear = client.post("/api/system/cookies-browser", json={"browser": ""})
    assert r_clear.status_code == 200
    assert r_clear.json()["cookies_browser"] == ""
