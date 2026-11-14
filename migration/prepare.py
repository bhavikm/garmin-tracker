"""Prepare a local historical dashboard from verified R2 originals; never upload."""

import argparse
import hashlib
import json
import logging
import os
import re
import sys
from datetime import UTC, datetime
from pathlib import Path

from dotenv import load_dotenv

from archive_io import encode, local_lock, private_write
from migration.analysis import PROJECT, refresh
from migration.dashboard_data import build_payload
from migration.dashboard_detail import CACHE_VERSION, build_hourly, cache_path, hourly_history
from migration.storage import R2


def sha256(content):
    return hashlib.sha256(content).hexdigest()


def restore_hourly(store, metadata, root):
    """Reuse a verified historical cache; decode an export only once."""
    history = metadata.get("history")
    if not history:
        return
    digest = history.get("archive_sha256", "")
    if not re.fullmatch(r"[a-f0-9]{64}", digest):
        raise ValueError("Invalid historical archive digest")
    key = f"dashboard/hourly/v{CACHE_VERSION}/{digest}.json"
    path = cache_path(metadata, root)
    remote, _ = store.get(key)
    if remote is not None:
        cached = json.loads(remote)
        if not isinstance(cached.get("hours"), list) or not isinstance(cached.get("files"), int):
            raise ValueError("Invalid hourly history cache")
        private_write(path, remote)
        return
    if not path.exists():
        original_key = f"imports/{digest}/original.zip"
        if history.get("original") != original_key:
            raise ValueError("Unexpected historical original key")
        original, _ = store.get(original_key)
        if original is None or sha256(original) != digest:
            raise ValueError("Historical original checksum mismatch")
        original_path = root / "imports" / f"{digest}.zip"
        private_write(original_path, original)
        del original
        build_hourly(metadata, root, original_path.parent)


def prepare(store, root, now):
    metadata = refresh(store, root, now)
    restore_hourly(store, metadata, root)
    payload = build_payload(metadata, now)
    history = hourly_history(metadata, root)
    hours = {(r["day"], r["hour"]): r for r in history["hours"]}
    hours.update({(r["day"], r["hour"]): r for r in payload.get("hourly", [])})
    payload["hourly"] = list(hours.values())
    payload["hourly_history"] = {
        "files": history["files"],
        "errors": history["errors"],
        "available": False,  # Hosted viewers never trigger FIT decoding.
    }
    payload["delivery"] = {"mode": "cloud", "published_at": now.isoformat(), "version": 1}
    payload["freshness"].update(cache_only=False, refresh_error=None)
    content = encode(payload).encode()
    private_write(root / "dashboard.json", content)
    return metadata, content


def main():
    os.umask(0o077)
    logging.disable(logging.CRITICAL)
    load_dotenv(PROJECT / ".env")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("build",))
    parser.add_argument("--root", type=Path, default=PROJECT / "data" / "cloud-dashboard")
    args = parser.parse_args()
    with local_lock(args.root):
        now = datetime.now(UTC)
        store = R2()
        _, content = prepare(store, args.root, now)
        print(encode({"dashboard_file": str(args.root / "dashboard.json"), "bytes": len(content)}))
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as exc:  # noqa: BLE001 - upstream errors may contain credentials
        print(
            f"Dashboard preparation failed: {type(exc).__name__}. Original archive unchanged.",
            file=sys.stderr,
        )
        raise SystemExit(1) from None
