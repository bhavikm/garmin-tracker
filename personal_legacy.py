"""Import a verified legacy recovery bundle into a new portable Personal API archive.

This is an offline, additive conversion. It never contacts Garmin or changes the source.
Upload the result with personal_sync.py only after inspecting and verifying it locally.
"""

import argparse
import json
import os
import re
import shutil
import sqlite3
import tempfile
from collections import defaultdict
from contextlib import closing
from pathlib import Path

from archive_io import encode, private_write
from personal_transfer import SCHEMA, digest, verify


def checked_path(root, name):
    path = (root / name).resolve(strict=True)
    if not path.is_relative_to(root.resolve()):
        raise ValueError("Legacy path escapes recovery bundle")
    return path


def import_legacy(source, destination):
    if destination.exists():
        raise ValueError("Choose a new destination directory")
    metadata = json.loads((source / "offline-dashboard/current.json").read_text())
    dashboard = json.loads((source / "offline-dashboard/dashboard.json").read_text())
    database = Path(metadata["database"])
    if not database.resolve().is_relative_to(source.resolve()):
        raise ValueError("Legacy database is outside the recovery bundle")
    if digest(database) != metadata["database_sha256"]:
        raise ValueError("Legacy database checksum mismatch")
    fetched = metadata["manifest"]["last_success_at"]
    destination.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=destination.parent) as work:
        root = Path(work) / "archive"
        root.mkdir(mode=0o700)
        with closing(sqlite3.connect(root / "archive.sqlite")) as db:
            db.executescript(SCHEMA.read_text())

            def store(path, *, expected=None, json_object=False):
                sha = digest(path)
                if expected and sha != expected:
                    raise ValueError("Legacy original checksum mismatch")
                key = "v1/" + ("json/" if json_object else "legacy/") + sha
                target = root / "objects" / key
                target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
                if not target.exists():
                    shutil.copyfile(path, target)
                    target.chmod(0o600)
                db.execute(
                    "INSERT OR IGNORE INTO originals VALUES(?,?,?)", (key, sha, path.stat().st_size)
                )
                return key

            def document(kind, key, value, display):
                path = Path(work) / "document.json"
                private_write(path, encode(value).encode())
                obj = store(path, json_object=True)
                db.execute(
                    "INSERT INTO samples VALUES(?,?,?,?,?)",
                    (kind, key, fetched, obj, encode(display)),
                )
                db.execute("INSERT INTO revisions VALUES(?,?,?)", (kind, key, obj))

            files = {}
            for path in sorted((source / "raw").rglob("*")):
                if path.is_file():
                    sha = path.name.split(".")[0]
                    if not re.fullmatch(r"[a-f0-9]{64}", sha):
                        raise ValueError("Invalid legacy raw filename")
                    name = str(path.relative_to(source))
                    files[name] = store(checked_path(source, name), expected=sha)
            for key in metadata["manifest"]["history"]:
                files[key] = store(checked_path(source, key))
            for field, checksum in (("original", "archive_sha256"), ("snapshot", "sha256")):
                key = metadata["history"][field]
                files[key] = store(
                    checked_path(source, key), expected=metadata["history"][checksum]
                )
            for key in ("state/latest.json", "imports/latest.json"):
                files[key] = store(checked_path(source, key))
            database_key = store(database, expected=metadata["database_sha256"])
            with closing(
                sqlite3.connect(database.resolve().as_uri() + "?mode=ro", uri=True)
            ) as legacy:
                if legacy.execute("PRAGMA quick_check").fetchone()[0] != "ok":
                    raise ValueError("Invalid legacy database")
                raw_keys = {
                    r[0]
                    for r in legacy.execute(
                        "SELECT raw_key FROM records WHERE raw_key LIKE 'raw/%' UNION SELECT raw_key FROM fit_files"
                    )
                }
                if not raw_keys <= files.keys():
                    raise ValueError("Legacy recovery is missing referenced originals")
            manifest = {
                "version": 1,
                "database": database_key,
                "files": files,
                "source_manifest": metadata["manifest"],
                "history": metadata["history"],
            }
            display_meta = {
                k: dashboard.get(k)
                for k in ("metrics", "method_changes", "hourly_history", "warnings")
            }
            document("legacy_archive", "archive", manifest, display_meta)
            by_day = {kind: defaultdict(list) for kind in ("activities", "fitness", "hourly")}
            for kind, groups in by_day.items():
                for row in dashboard.get(kind, []):
                    groups[row["day"]].append(row)
            seen = set()
            for day in dashboard["days"]:
                key = day["day"]
                if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", key) or key in seen:
                    raise ValueError("Invalid or duplicate legacy calendar date")
                seen.add(key)
                value = {"day": day, **{k: groups.get(key, []) for k, groups in by_day.items()}}
                document("legacy_day", key, value, value)
            db.commit()
            verify(db, root)
            counts = {
                t: db.execute(f"SELECT count(*) FROM {t}").fetchone()[0]
                for t in ("samples", "originals")
            }
        root.rename(destination)
    return {**counts, "days": len(seen), "range": dashboard["range"], "source_collection": fetched}


if __name__ == "__main__":
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("destination", type=Path)
    args = parser.parse_args()
    print(encode(import_legacy(args.source.resolve(), args.destination.resolve())))
