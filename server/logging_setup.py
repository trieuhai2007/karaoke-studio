from __future__ import annotations

import logging
import os
import sys

_CONFIGURED = False


def setup_logging(level: str | None = None, force: bool = False) -> logging.Logger:
    """Configure Python logging once for the whole app (stdout, timestamp, module name)."""
    global _CONFIGURED
    app_logger = logging.getLogger("karaoke")
    if _CONFIGURED and not force:
        return app_logger

    lvl_name = (level or os.getenv("LOG_LEVEL") or "INFO").strip().upper()
    level_no = getattr(logging, lvl_name, logging.INFO)
    root = logging.getLogger()
    if not root.handlers:
        root.addHandler(logging.StreamHandler(sys.stdout))
    formatter = logging.Formatter(
        "%(asctime)s %(levelname)s [%(name)s] %(message)s",
        datefmt="%Y-%m-%d %H:%M:%S",
    )
    for handler in root.handlers:
        handler.setLevel(level_no)
        handler.setFormatter(formatter)
    root.setLevel(level_no)

    for noisy in ("httpx", "httpcore", "urllib3", "huggingface_hub", "filelock"):
        logging.getLogger(noisy).setLevel(logging.WARNING)

    _CONFIGURED = True
    return app_logger


def get_logger(name: str = "karaoke") -> logging.Logger:
    return logging.getLogger(name)
