"""Refresh an analysis-only local cache from R2 and prepare bounded report evidence."""

import argparse
import contextlib
import gzip
import hashlib
import json
import logging
import os
import re
import sqlite3
import sys
from datetime import UTC, datetime
from pathlib import Path

from dotenv import load_dotenv

from bulk_import import EXTRA_TABLES, SCHEMA
from report_metrics import (
    METRICS,
    TZ,
    bounds,
    daily_rows,
    date_range,
    number,
    packet,
    read_db,
    stats,
    timestamp,
)
from tracker import R2, encode, local_lock, private_write

# Preserve the public helpers used by existing dashboard and analysis callers.
__all__ = [
    "METRICS",
    "PROJECT",
    "TZ",
    "bounds",
    "daily_rows",
    "date_range",
    "number",
    "packet",
    "read_db",
    "refresh",
    "stats",
    "timestamp",
]

PROJECT = Path(__file__).resolve().parent


def validate_db(path):
    with contextlib.closing(read_db(path)) as db:
        if db.execute("PRAGMA quick_check").fetchone()[0] != "ok":
            raise ValueError("Invalid SQLite checkpoint")
        for table in ("records", "completed", "runs", "fit_files", "fit_messages"):
            db.execute(f"SELECT 1 FROM {table} LIMIT 1")


def supplement(store, root, metadata, previous):
    """Combine an optional immutable export with API records taking precedence."""
    content, _ = store.get("imports/latest.json")
    if content is None:
        return metadata
    manifest = json.loads(content)
    key, digest = manifest["snapshot"], manifest["sha256"]
    if not re.fullmatch(r"imports/[a-f0-9]{64}/[a-f0-9]{64}\.sqlite\.gz", key):
        raise ValueError("Unexpected history snapshot key")
    if not re.fullmatch(r"[a-f0-9]{64}", digest):
        raise ValueError("Unexpected history digest")
    identifier = hashlib.sha256((metadata["manifest"]["sha256"] + digest).encode()).hexdigest()
    path = root / "combined" / f"{identifier}.sqlite"
    reusable = (
        path.exists()
        and previous.get("database") == str(path.resolve())
        and previous.get("database_sha256") == hashlib.sha256(path.read_bytes()).hexdigest()
    )
    if not reusable:
        history_path = root / "history.sqlite"
        history_reusable = (
            history_path.exists()
            and previous.get("history", {}).get("sha256") == digest
            and previous.get("history_database_sha256")
            == hashlib.sha256(history_path.read_bytes()).hexdigest()
        )
        if not history_reusable:
            blob, _ = store.get(key)
            if blob is None or hashlib.sha256(blob).hexdigest() != digest:
                raise ValueError("History snapshot checksum mismatch")
            private_write(history_path, gzip.decompress(blob))
        validate_db(history_path)
        temporary = root / "combined.next.sqlite"
        temporary.unlink(missing_ok=True)
        try:
            with (
                contextlib.closing(read_db(Path(metadata["database"]))) as source,
                contextlib.closing(sqlite3.connect(temporary, uri=True)) as db,
                db,
            ):
                source.backup(db)
                db.execute("PRAGMA trusted_schema=OFF")
                db.executescript(SCHEMA)
                db.execute(
                    "ATTACH DATABASE ? AS history",
                    (history_path.resolve().as_uri() + "?mode=ro",),
                )
                db.execute("INSERT OR IGNORE INTO records SELECT * FROM history.records")
                for table in EXTRA_TABLES:
                    db.execute(f"INSERT INTO {table} SELECT * FROM history.{table}")
            os.chmod(temporary, 0o600)
            validate_db(temporary)
            path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            temporary.replace(path)
        finally:
            temporary.unlink(missing_ok=True)
    validate_db(path)
    return {
        **metadata,
        "database": str(path.resolve()),
        "database_sha256": hashlib.sha256(path.read_bytes()).hexdigest(),
        "history": manifest,
        "history_database_sha256": previous.get("history_database_sha256")
        if reusable
        else hashlib.sha256((root / "history.sqlite").read_bytes()).hexdigest(),
        "history_rebuilt": not reusable,
    }


def refresh(store, root, now):
    """GET only: never touches auth/, Garmin, or any remote write operation."""
    content, _ = store.get("state/latest.json")
    if content is None:
        raise RuntimeError("Cloud archive has no manifest")
    manifest = json.loads(content)
    key, digest = manifest["snapshot"], manifest["sha256"]
    if not re.fullmatch(r"snapshots/[A-Za-z0-9_-]+\.sqlite\.gz", key):
        raise ValueError("Unexpected snapshot key")
    if not re.fullmatch(r"[a-f0-9]{64}", digest):
        raise ValueError("Unexpected snapshot digest")
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    path = root / "snapshots" / f"{digest}.sqlite"
    metadata = root / "current.json"
    previous = json.loads(metadata.read_text()) if metadata.exists() else {}
    reuse = (
        path.exists()
        and previous.get("manifest", {}).get("sha256") == digest
        and previous.get("source_database_sha256", previous.get("database_sha256"))
        == hashlib.sha256(path.read_bytes()).hexdigest()
    )
    if not reuse:
        blob, _ = store.get(key)
        if blob is None or hashlib.sha256(blob).hexdigest() != digest:
            raise ValueError("Cloud snapshot checksum mismatch")
        payload = gzip.decompress(blob)
        temporary = root / "download.sqlite"
        private_write(temporary, payload)
        try:
            validate_db(temporary)
            path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            temporary.replace(path)
        finally:
            temporary.unlink(missing_ok=True)
    validate_db(path)
    result = {
        "checked_at": now.isoformat(),
        "database": str(path.resolve()),
        "database_sha256": hashlib.sha256(path.read_bytes()).hexdigest(),
        "source_database_sha256": hashlib.sha256(path.read_bytes()).hexdigest(),
        "downloaded": not reuse,
        "manifest": manifest,
    }
    result = supplement(store, root, result, previous)
    # Old cache and pointer remain usable if downloading or validating failed.
    private_write(metadata, (encode(result) + "\n").encode())
    link = root / "analysis.sqlite.next"
    link.unlink(missing_ok=True)
    link.symlink_to(Path(result["database"]).relative_to(root))
    link.replace(root / "analysis.sqlite")
    return result


def main():
    os.umask(0o077)
    logging.disable(logging.CRITICAL)
    load_dotenv(PROJECT / ".env")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("refresh", "daily", "weekly"))
    parser.add_argument(
        "--personal-config", type=Path, help="Read from this Personal API cloud archive"
    )
    parser.add_argument("--personal-root", type=Path, default=PROJECT / "data/personal-cloud")
    parser.add_argument("--credentials-file", type=Path, help="Private read-only cloud credentials")
    args = parser.parse_args()
    if args.credentials_file and not args.personal_config:
        parser.error("--credentials-file requires --personal-config")
    if not args.personal_root.resolve().is_relative_to((PROJECT / "data").resolve()):
        parser.error("Analysis cache must remain under data/")
    root = PROJECT / "data" / ("local-personal" if args.personal_config else "local")
    now = datetime.now(UTC)
    with local_lock(root):
        if args.personal_config:
            from personal_report import evidence as personal_evidence
            from personal_report import read_model
            from personal_sync import load_credentials, sync_archive

            if args.credentials_file:
                load_credentials(args.credentials_file)
            counts = sync_archive("pull", args.personal_root, args.personal_config)
            metadata = read_model(args.personal_root, now, TZ)
            metadata["downloaded"] = any(counts.values())
            private_write(root / "current.json", (encode(metadata) + "\n").encode())
            link = root / "analysis.sqlite.next"
            link.unlink(missing_ok=True)
            link.symlink_to(Path(metadata["database"]))
            link.replace(root / "analysis.sqlite")
        else:
            metadata = refresh(R2(), root, now)
        output = {
            "database": str(root / "analysis.sqlite"),
            "downloaded": metadata["downloaded"],
            "cloud_last_success_at": metadata["manifest"].get("last_success_at"),
            "history_included": bool(metadata.get("history")),
            "history_rebuilt": metadata.get("history_rebuilt", False),
        }
        if args.command != "refresh":
            if args.personal_config:
                evidence = personal_evidence(args.personal_root, args.command, now, TZ, metadata)
            else:
                with contextlib.closing(read_db(Path(metadata["database"]))) as db:
                    evidence = packet(db, metadata, args.command, now)
            directory = PROJECT / "data" / "reports" / args.command
            filename = f"{evidence['target_end']}-{now.strftime('%Y%m%dT%H%M%S%fZ')}.json"
            path = directory / filename
            private_write(path, (encode(evidence) + "\n").encode())
            output.update(
                evidence_file=str(path),
                warnings=evidence["warnings"],
                target_start=evidence["target_start"],
                target_end=evidence["target_end"],
            )
        print(encode(output))


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:  # noqa: BLE001 - redact credentials from upstream errors
        print(
            f"Local refresh/report failed: {type(exc).__name__}. Previous cache retained; "
            "do not describe it as fresh. No secrets logged.",
            file=sys.stderr,
        )
        raise SystemExit(1) from None
