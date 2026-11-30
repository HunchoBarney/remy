"""Logging: tool names, outcomes and connection states only. A filter scrubs
anything token-shaped from every record as a second line of defence, and any
long base64url run, which covers a device key's public point and a proof's
signature (devicekey.py never logs either)."""

from __future__ import annotations

import logging
import sys
import logging.handlers
import os
import re
from pathlib import Path

_SECRET = re.compile(r"jv1_[A-Za-z0-9_-]+|(?i:bearer)\s+\S+|[A-Za-z0-9_-]{80,}")


class RedactingFormatter(logging.Formatter):
    """Scrubs the whole formatted line, tracebacks included."""

    def format(self, record: logging.LogRecord) -> str:
        return _SECRET.sub("[redacted]", super().format(record))


def log_dir() -> Path:
    return Path(os.environ.get("LOCALAPPDATA", Path.home())) / "Remy" / "logs"


def setup(level: int = logging.INFO, to_file: bool = True, *, directory: Path | None = None) -> None:
    # pythonw (the installed Remy.exe) has no stderr.
    handlers: list[logging.Handler] = [logging.StreamHandler()] if sys.stderr else []
    if to_file:
        directory = log_dir() if directory is None else directory
        directory.mkdir(parents=True, exist_ok=True)
        handlers.append(logging.handlers.RotatingFileHandler(directory / "node.log", maxBytes=1_000_000,
                                                             backupCount=3, encoding="utf-8"))
    formatter = RedactingFormatter("%(asctime)s %(levelname)s %(name)s %(message)s")
    root = logging.getLogger()
    root.setLevel(level)
    for handler in handlers:
        handler.setFormatter(formatter)
        root.addHandler(handler)
    for noisy in ("websockets", "comtypes", "PIL", "aioice", "aiortc"):
        logging.getLogger(noisy).setLevel(logging.WARNING)
