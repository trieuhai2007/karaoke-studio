import atexit
import os
import shutil
import tempfile

# Isolate every test from the real songs_cache folder.
_TMP_CACHE = tempfile.mkdtemp(prefix="karaoke_tests_")
os.environ["KARAOKE_CACHE_DIR"] = _TMP_CACHE
os.environ["CLOUD_MODE"] = "0"
os.environ["HF_TOKEN"] = ""
os.environ["HF_DATASET_REPO"] = ""
os.environ["SHARED_GATEWAY_URL"] = ""
os.environ["MVSEP_API_KEY"] = ""
os.environ["DISCORD_WEBHOOK_URL"] = ""
os.environ["LOG_LEVEL"] = "WARNING"
atexit.register(lambda: shutil.rmtree(_TMP_CACHE, ignore_errors=True))
