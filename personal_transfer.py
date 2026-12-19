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
import urllib.error
import urllib.request
from contextlib import closing
from datetime import UTC, date, datetime, timedelta
from pathlib import Path

from setup_personal import PERSONAL, WRANGLER

TABLES = ("originals", "revisions", "samples", "jobs", "settings")
OBJECT = re.compile(r"v1/(?:(?:json|legacy)/[a-f0-9]{64}|files/\d+/[a-f0-9-]{36})")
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
    if os.getenv("GARMIN_SYNC_R2_ACCESS_KEY_ID") or os.getenv("GARMIN_SYNC_R2_SECRET_ACCESS_KEY"):
        from personal_sync import sync_objects

        return sync_objects(direction, config, root)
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


def health_check(root, zone=None, now=None):
    """Read one archive snapshot, reporting damage without touching collection state."""
    from report_metrics import configured_zone, read_db, timestamp

    receipt = root / "sync-status.json"
    remote = json.loads(receipt.read_text()) if receipt.exists() else {}
    if zone is None:
        zone = configured_zone(root=root)
    now = now or datetime.now(UTC)
    today = now.astimezone(zone).date()
    errors = {"missing": 0, "corrupt": 0, "invalid": 0}
    with closing(read_db(root / "archive.sqlite")) as db:
        db.execute("BEGIN")
        if db.execute("PRAGMA quick_check").fetchone()[0] != "ok":
            raise ValueError("Invalid archive database")
        dangling = db.execute(
            "SELECT count(*) FROM (SELECT object FROM samples UNION SELECT object FROM revisions "
            "EXCEPT SELECT object FROM originals)"
        ).fetchone()[0]
        checked = 0
        objects = (root / "objects").resolve()
        for key, sha, size in db.execute("SELECT object,sha256,bytes FROM originals"):
            checked += 1
            path = objects / key
            if not OBJECT.fullmatch(key) or not path.resolve().is_relative_to(objects):
                errors["invalid"] += 1
                continue
            try:
                if not size or path.stat().st_size != size or digest(path) != sha:
                    errors["corrupt"] += 1
            except FileNotFoundError:
                errors["missing"] += 1
        partial, empty = set(), set()
        coverage = {}
        streams = {"daily", "sleep", "hrv", "heart_rate", "spo2", "activities"}
        for kind, key, fetched, display in db.execute(
            "SELECT kind,key,fetched,display FROM samples WHERE kind IN "
            "('daily','sleep','hrv','heart_rate','spo2','activities')"
        ):
            day = date.fromisoformat(key)
            coverage.setdefault(day, set()).add(kind)
            if day < today and timestamp(fetched).astimezone(zone).date() <= day:
                partial.add(key)
            if kind == "daily" and day < today:
                try:
                    values = json.loads(display)
                except json.JSONDecodeError:
                    values = None
                if not isinstance(values, dict) or not any(
                    type(v) in (float, int) for k, v in values.items() if k != "watch_sync_at"
                ):
                    empty.add(key)
        missing, incomplete = [], []
        if coverage:
            day = min(coverage)
            while day < today:
                if day not in coverage:
                    missing.append(day.isoformat())
                elif coverage[day] != streams:
                    incomplete.append(day.isoformat())
                day += timedelta(days=1)
        pending, failed, expired = db.execute(
            "SELECT count(*) FILTER (WHERE done=0), count(error), "
            "count(*) FILTER (WHERE done=0 AND lease IS NOT NULL AND available<=?) FROM jobs",
            (int(now.timestamp() * 1000),),
        ).fetchone()

    def dates(values):
        return {"count": len(values), "latest": sorted(values)[-10:]}

    return {
        "integrity_ok": not (dangling or any(errors.values())),
        "objects_checked": checked,
        "objects": errors,
        "dangling_references": dangling,
        "pending_jobs": pending,
        "failed_jobs": failed,
        "expired_leases": expired,
        "cloud_failures_at_last_pull": len(remote.get("collection_failures", [])),
        "cloud_checked_at": remote.get("checked_r2_at"),
        "timezone": str(zone),
        "personal_api_days": len(coverage),
        "missing_dates": dates(missing),
        "incomplete_streams": dates(incomplete),
        "collected_before_day_end": dates(partial),
        "empty_daily_summaries": dates(empty),
    }


def export_index(config, db, dump):
    if os.getenv("CLOUDFLARE_API_TOKEN"):
        return query_index(config, db)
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


def query_index(config, db):
    """One SELECT reads a consistent snapshot with D1 Read permission only.

    Cloudflare's export endpoint requires stronger permissions. The query endpoint
    allows this bounded snapshot without a login, credential refresh, or cloud write.
    It fails explicitly if the archive exceeds the API's result-size limit.
    """
    cfg = json.loads(config.read_text())
    account = cfg.get("account_id", "")
    database = next(b.get("database_id", "") for b in cfg["d1_databases"] if b["binding"] == "DB")
    if not re.fullmatch(r"[a-f0-9]{32}", account) or not re.fullmatch(r"[a-f0-9-]{36}", database):
        raise ValueError("Explicit account and database IDs are required")
    db.executescript(SCHEMA.read_text())
    columns = {
        table: [row[1] for row in db.execute(f"PRAGMA table_info({table})")] for table in TABLES
    }
    counts = ",".join(f"(SELECT count(*) FROM {table})" for table in TABLES)
    # D1 allows at most five terms in a compound SELECT. Carry the snapshot
    # counts on each row instead of adding a sixth sentinel SELECT.
    parts = [
        f"SELECT '{table}' AS table_name,json_array({','.join(names)}) AS data,"
        f"json_array({counts}) AS expected FROM {table}"
        for table, names in columns.items()
    ]
    request = urllib.request.Request(
        f"https://api.cloudflare.com/client/v4/accounts/{account}/d1/database/{database}/query",
        data=json.dumps({"sql": " UNION ALL ".join(parts)}).encode(),
        headers={
            "Authorization": "Bearer " + os.environ["CLOUDFLARE_API_TOKEN"],
            "Content-Type": "application/json",
        },
    )
    try:
        with urllib.request.urlopen(request, timeout=120) as response:
            result = json.load(response)
    except urllib.error.HTTPError as exc:
        raise RuntimeError(
            f"Read-only D1 snapshot failed (HTTP {exc.code}); check D1 Read permission and query-size limits"
        ) from None
    if (
        not result.get("success")
        or len(result.get("result", [])) != 1
        or not result["result"][0].get("success")
    ):
        raise RuntimeError("Read-only D1 snapshot failed; no cache was published")
    expected, found = [0] * len(TABLES), dict.fromkeys(TABLES, 0)
    with db:
        for row in result["result"][0]["results"]:
            table, values = row["table_name"], json.loads(row["data"])
            counts = json.loads(row["expected"])
            if any(found.values()) and counts != expected:
                raise ValueError("Inconsistent D1 snapshot counts")
            expected = counts
            if (
                table not in columns
                or not isinstance(values, list)
                or len(values) != len(columns[table])
            ):
                raise ValueError("Unexpected D1 snapshot row")
            db.execute(f"INSERT INTO {table} VALUES({','.join('?' for _ in values)})", values)
            found[table] += 1
        if expected != list(found.values()):
            raise ValueError("Incomplete D1 snapshot; no cache was published")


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
    parser.add_argument("destination", type=Path, nargs="?")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument(
        "--check",
        action="store_true",
        help="Audit a local archive without writes or network access",
    )
    mode.add_argument(
        "--from-cloud", action="store_true", help="Source is a Wrangler installation config"
    )
    mode.add_argument(
        "--to-cloud", action="store_true", help="Destination is a fresh isolated Cloudflare config"
    )
    args = parser.parse_args()
    if args.check:
        if args.destination:
            parser.error("--check only takes a source directory")
        report = health_check(args.source)
        print(json.dumps(report, indent=2))
        raise SystemExit(0 if report["integrity_ok"] else 1)
    if not args.destination:
        parser.error("a destination is required for transfers")
    if args.to_cloud:
        restore_cloud(args.source, args.destination)
    else:
        copy_archive(
            args.source, args.destination, cloud_source=args.source if args.from_cloud else None
        )
    print("Archive transfer verified.")


if __name__ == "__main__":
    main()
