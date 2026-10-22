"""Prepare and explicitly publish private dashboard data; never write Codex reports."""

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

from dashboard_data import build_payload
from dashboard_detail import CACHE_VERSION, build_hourly, cache_path, hourly_history
from local_analysis import PROJECT, refresh
from tracker import R2, encode, local_lock, private_write

LATEST = "dashboard/latest.json"
SNAPSHOT = re.compile(r"dashboard/snapshots/[a-f0-9]{64}\.json")


def sha256(content):
    return hashlib.sha256(content).hexdigest()


def restore_hourly(store, metadata, root):
    """Reuse derived history across ephemeral cron runs; decode an export only once."""
    history = metadata.get("history")
    if not history:
        return None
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
        return None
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
    return key, path.read_bytes()


def prepare(store, root, now):
    metadata = refresh(store, root, now)
    hourly_upload = restore_hourly(store, metadata, root)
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
    return metadata, content, hourly_upload


def verify_source(store, metadata):
    """Do not publish a prepared view after either source manifest has moved."""
    for key, expected in (
        ("state/latest.json", metadata["manifest"]),
        ("imports/latest.json", metadata.get("history")),
    ):
        content, _ = store.get(key)
        current = json.loads(content) if content is not None else None
        if current != expected:
            raise RuntimeError("Archive changed during dashboard preparation; retry next run")


def verified_put(store, key, content):
    store.put(key, content, ContentType="application/json", CacheControl="private, no-store")
    downloaded, _ = store.get(key)
    if downloaded is None or sha256(downloaded) != sha256(content):
        raise RuntimeError("Dashboard upload read-back verification failed")


def publish(store, root, now):
    previous_bytes, etag = store.get(LATEST)
    previous = json.loads(previous_bytes) if previous_bytes else {}
    metadata, content, hourly_upload = prepare(store, root, now)
    verify_source(store, metadata)
    if hourly_upload:
        verified_put(store, *hourly_upload)
    digest = sha256(content)
    key = f"dashboard/snapshots/{digest}.json"
    verified_put(store, key, content)
    retained = [key] + [
        k for k in previous.get("history", []) if k != key and SNAPSHOT.fullmatch(k)
    ]
    manifest = {
        "version": 1,
        "snapshot": key,
        "sha256": digest,
        "published_at": now.isoformat(),
        "source_sha256": metadata["manifest"]["sha256"],
        "history_sha256": metadata.get("history", {}).get("sha256"),
        "history": retained[:7],
    }
    verify_source(store, metadata)
    store.put(
        LATEST,
        encode(manifest).encode(),
        ContentType="application/json",
        CacheControl="private, no-store",
        **({"IfMatch": etag} if etag else {"IfNoneMatch": "*"}),
    )
    # Retire only this publisher's explicitly tracked, obsolete dashboard versions.
    # Never touch collection snapshots, originals, authentication, or reports.
    for old in retained[7:]:
        try:
            store.client.delete_object(Bucket=store.bucket, Key=old)
        except Exception:  # noqa: BLE001 - publication succeeded; cleanup is best effort
            print(
                "Dashboard published; older snapshot cleanup failed. Extra snapshots may remain.",
                file=sys.stderr,
            )
            break
    return manifest


def main():
    os.umask(0o077)
    logging.disable(logging.CRITICAL)
    load_dotenv(PROJECT / ".env")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("build", "publish"))
    parser.add_argument("--root", type=Path, default=PROJECT / "data" / "cloud-dashboard")
    args = parser.parse_args()
    with local_lock(args.root):
        now = datetime.now(UTC)
        store = R2()
        if args.command == "publish":
            result = publish(store, args.root, now)
            print(encode({"published_at": result["published_at"], "sha256": result["sha256"]}))
        else:
            _, content, _ = prepare(store, args.root, now)
            print(
                encode({"dashboard_file": str(args.root / "dashboard.json"), "bytes": len(content)})
            )
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as exc:  # noqa: BLE001 - upstream errors may contain credentials
        print(
            f"Dashboard preparation failed: {type(exc).__name__}. Previous publication retained.",
            file=sys.stderr,
        )
        raise SystemExit(1) from None
