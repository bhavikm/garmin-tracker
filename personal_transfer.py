"""Transfer an official-API archive between a local folder and an isolated Cloudflare install.

Sources are read consistently. Restore only into a fresh destination with collection stopped.
A local archive can itself serve as a backup. Transfer never includes the installation's key.
"""

import argparse
import hashlib
import json
import os
import re
import shutil
import sqlite3
import subprocess
import tempfile
from contextlib import closing
from pathlib import Path

from setup_personal import PERSONAL, WRANGLER

TABLES = ("originals", "revisions", "samples", "jobs", "settings")
OBJECT = re.compile(r"v1/(?:json/[a-f0-9]{64}|files/\d+/[a-f0-9-]{36})")
SCHEMA = PERSONAL / "migrations/0001_archive.sql"


def wrangler(config, *args, capture=False):
    cfg = json.loads(config.read_text())
    if not re.fullmatch("[0-9a-f]{32}", cfg.get("account_id", "")):
        raise ValueError("An explicit account_id is required in the selected config")
    return subprocess.run(
        [str(WRANGLER), *args, "--config", str(config.resolve())],
        check=True,
        text=True,
        stdout=subprocess.PIPE if capture else subprocess.DEVNULL,
        env={**os.environ, "CLOUDFLARE_ACCOUNT_ID": cfg["account_id"]},
    ).stdout


def transfer_objects(direction, config, root):
    subprocess.run(
        [
            "node",
            str(PERSONAL / "transfer-objects.js"),
            direction,
            str(config.resolve()),
            str(root.resolve()),
        ],
        check=True,
    )


def digest(path):
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def verify(db, root):
    if db.execute("PRAGMA quick_check").fetchone()[0] != "ok":
        raise ValueError("Invalid archive database")
    missing = db.execute(
        "SELECT object FROM (SELECT object FROM samples UNION SELECT object FROM revisions) "
        "EXCEPT SELECT object FROM originals LIMIT 1"
    ).fetchone()
    if missing:
        raise ValueError("Archive index references an unknown original")
    for key, sha, size in db.execute("SELECT object,sha256,bytes FROM originals"):
        if not OBJECT.fullmatch(key) or not re.fullmatch("[0-9a-f]{64}", sha):
            raise ValueError("Invalid archive key")
        path = root / "objects" / key
        if not path.resolve().is_relative_to((root / "objects").resolve()):
            raise ValueError("Object path escapes archive")
        if path.stat().st_size != size or digest(path) != sha:
            raise ValueError("Archive checksum mismatch")


def export_index(config, db, dump):
    wrangler(
        config,
        "d1",
        "export",
        "DB",
        "--remote",
        "--output",
        str(dump),
        "--no-schema",
        "--table",
        *TABLES,
    )
    db.executescript(SCHEMA.read_text())
    # The SQL comes directly from the selected D1 database into this private directory.
    db.executescript(dump.read_text())


def copy_archive(source, destination, *, cloud_source=None):
    if destination.exists():
        raise ValueError("Choose a new destination directory")
    destination.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=destination.parent) as work:
        snapshot = Path(work) / "archive"
        snapshot.mkdir()
        with closing(sqlite3.connect(snapshot / "archive.sqlite")) as db:
            if cloud_source:
                dump = Path(work) / "cloud.sql"
                export_index(cloud_source, db, dump)
            else:
                with closing(
                    sqlite3.connect(
                        (source / "archive.sqlite").resolve().as_uri() + "?mode=ro", uri=True
                    )
                ) as src:
                    src.backup(db)
            db.execute("UPDATE jobs SET lease=NULL,available=0 WHERE lease IS NOT NULL")
            db.commit()
            if cloud_source:
                transfer_objects("get", cloud_source, snapshot)
            else:
                for (key,) in db.execute("SELECT object FROM originals"):
                    if not OBJECT.fullmatch(key):
                        raise ValueError("Invalid archive key")
                    path = snapshot / "objects" / key
                    path.parent.mkdir(parents=True, exist_ok=True)
                    original = source / "objects" / key
                    if not original.resolve().is_relative_to((source / "objects").resolve()):
                        raise ValueError("Source path escapes archive")
                    shutil.copyfile(original, path)
            verify(db, snapshot)
        snapshot.rename(destination)


def restore_cloud(source, config):
    cfg = json.loads(config.read_text())
    if cfg.get("triggers", {}).get("crons"):
        raise ValueError("Deploy the target with an empty cron schedule before restoring")
    query = "SELECT " + "+".join("(SELECT COUNT(*) FROM " + t + ")" for t in TABLES) + " AS n"
    rows = json.loads(
        wrangler(
            config, "d1", "execute", "DB", "--remote", "--json", "--command", query, capture=True
        )
    )
    if rows[0]["results"][0]["n"]:
        raise ValueError("Target archive must be empty")
    with tempfile.TemporaryDirectory() as work:
        snapshot = Path(work) / "backup"
        copy_archive(source, snapshot)
        with closing(sqlite3.connect(snapshot / "archive.sqlite")) as db:
            transfer_objects("put", config, snapshot)
            # The guard also runs during the atomic D1 file import, fencing a concurrent bootstrap.
            dump = Path(work) / "restore.sql"
            with dump.open("w") as sql:
                sql.write("CREATE TABLE transfer_guard(n INTEGER CHECK(n=0));\n")
                sql.write("INSERT INTO transfer_guard " + query + ";\n")
                for line in db.iterdump():
                    if any(line.startswith('INSERT INTO "' + t + '"') for t in TABLES):
                        sql.write(line + "\n")
                sql.write("DROP TABLE transfer_guard;\n")
            wrangler(config, "d1", "execute", "DB", "--remote", "--file", str(dump), "--yes")
            check = Path(work) / "read-back.sqlite"
            with closing(sqlite3.connect(check)) as actual:
                export_index(config, actual, Path(work) / "read-back.sql")
            db.execute("ATTACH DATABASE ? AS restored", (str(check),))
            for table in TABLES:
                for a, b in [("main", "restored"), ("restored", "main")]:
                    diff = db.execute(
                        f"SELECT * FROM {a}.{table} EXCEPT SELECT * FROM {b}.{table} LIMIT 1"
                    ).fetchone()
                    if diff is not None:
                        raise ValueError("Restored D1 index differs from backup")


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("destination", type=Path)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument(
        "--from-cloud", action="store_true", help="Source is a Wrangler installation config"
    )
    mode.add_argument(
        "--to-cloud", action="store_true", help="Destination is a fresh isolated Cloudflare config"
    )
    args = parser.parse_args()
    if args.to_cloud:
        restore_cloud(args.source, args.destination)
    else:
        copy_archive(
            args.source, args.destination, cloud_source=args.source if args.from_cloud else None
        )
    print("Archive transfer verified.")


if __name__ == "__main__":
    main()
