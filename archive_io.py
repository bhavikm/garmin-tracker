"""Stable archive encoding and private atomic file writes."""

import contextlib
import json
import os
import tempfile
from datetime import date, datetime
from pathlib import Path


def encode(value):
    def normalize(v):
        if isinstance(v, dict):
            return {str(k): normalize(item) for k, item in v.items()}
        if isinstance(v, (list, tuple)):
            return [normalize(item) for item in v]
        return v

    def convert(v):
        if isinstance(v, (datetime, date)):
            return v.isoformat()
        if isinstance(v, bytes):
            return {"hex": v.hex()}
        raise TypeError(type(v).__name__)

    return json.dumps(normalize(value), default=convert, sort_keys=True, separators=(",", ":"))


def private_write(path, content):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    with tempfile.TemporaryDirectory(dir=path.parent) as staging:
        tmp = Path(staging) / "content"
        with tmp.open("xb") as f:
            os.chmod(tmp, 0o600)
            f.write(content)
            f.flush()
            os.fsync(f.fileno())
        tmp.replace(path)


@contextlib.contextmanager
def local_lock(root, *, blocking=False):
    # Only the POSIX analysis/recovery commands use this lock; portable tools can
    # still import encoding and file helpers on other platforms.
    import fcntl

    root = Path(root)
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    with (root / ".lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX if blocking else fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield
