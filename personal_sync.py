"""Incrementally merge Personal API measurements and immutable originals in either direction."""

import argparse
import hashlib
import json
import os
import re
import shutil
import sqlite3
import sys
import tempfile
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack, closing
from datetime import UTC, datetime
from pathlib import Path

from archive_io import encode, private_write
from personal_transfer import OBJECT, SCHEMA, digest, export_index, transfer_objects, wrangler
from setup_personal import DEFAULT_SCHEDULE_TIME, NODE, schedule, schedule_time


def object_path(root, key):
    if not OBJECT.fullmatch(key):
        raise ValueError("Unexpected archive object key")
    directory = root / "objects"
    path = directory / key
    if not path.resolve().is_relative_to(directory.resolve()):
        raise ValueError("Object path escapes archive")
    return path


def statements(delta):
    for (owner,) in delta.execute("SELECT quote(value) FROM settings WHERE key='owner_sha256'"):
        yield (
            f"INSERT INTO settings VALUES('owner_sha256',{owner}) "
            "ON CONFLICT(key) DO UPDATE SET value=NULL WHERE value<>excluded.value;"
        )
    # Quote values with SQLite itself. Input strings may contain quotes or line breaks.
    for key, sha, size in delta.execute(
        "SELECT quote(object),quote(sha256),quote(bytes) FROM originals"
    ):
        yield (
            f"INSERT INTO originals SELECT {key},{sha},{size} WHERE NOT EXISTS "
            f"(SELECT 1 FROM originals WHERE object={key} AND sha256={sha} AND bytes={size});"
        )
    for row in delta.execute("SELECT quote(kind),quote(key),quote(object) FROM revisions"):
        yield f"INSERT OR IGNORE INTO revisions VALUES({','.join(row)});"
    for row in delta.execute(
        "SELECT quote(kind),quote(key),quote(fetched),quote(object),quote(display) FROM samples"
    ):
        yield (
            f"INSERT INTO samples VALUES({','.join(row)}) ON CONFLICT(kind,key) DO UPDATE SET "
            "fetched=excluded.fetched,object=excluded.object,display=excluded.display "
            "WHERE (excluded.fetched,excluded.object,excluded.display) > "
            "(samples.fetched,samples.object,samples.display);"
        )


def validate_config(config):
    cfg = json.loads(config.read_text())
    # Require explicit bindings. A machine's current Wrangler account is never a destination.
    if not (
        re.fullmatch("[a-f0-9]{32}", cfg.get("account_id", ""))
        and any(
            x.get("binding") == "DB" and x.get("database_id") for x in cfg.get("d1_databases", [])
        )
        and any(
            x.get("binding") == "ARCHIVE" and x.get("bucket_name")
            for x in cfg.get("r2_buckets", [])
        )
    ):
        raise ValueError(
            "Specify an installation config with explicit account, DB and ARCHIVE bindings"
        )
    return cfg


def sync_objects(direction, config, work):
    key_id = os.getenv("GARMIN_SYNC_R2_ACCESS_KEY_ID")
    secret = os.getenv("GARMIN_SYNC_R2_SECRET_ACCESS_KEY")
    if not (key_id or secret):
        return transfer_objects(direction, config, work)
    if not (key_id and secret):
        raise ValueError("Both Garmin sync R2 credentials are required")
    try:
        import boto3
        from botocore.exceptions import ClientError
    except ImportError:
        raise SystemExit("Install boto3 in this Python environment for direct R2 sync.") from None
    cfg = json.loads(config.read_text())
    bucket = next(b["bucket_name"] for b in cfg["r2_buckets"] if b["binding"] == "ARCHIVE")
    client = boto3.client(
        "s3",
        endpoint_url=f"https://{cfg['account_id']}.r2.cloudflarestorage.com",
        region_name="auto",
        aws_access_key_id=key_id,
        aws_secret_access_key=secret,
    )
    with closing(sqlite3.connect(work / "archive.sqlite")) as db:
        objects = db.execute("SELECT object,sha256,bytes FROM originals").fetchall()

    def transfer(item):
        key, sha, size = item

        path = object_path(work, key)
        if direction == "put":
            # Conditional PUT prevents retries or overlapping syncs from replacing original bytes.
            with path.open("rb") as content:
                try:
                    client.put_object(
                        Bucket=bucket,
                        Key=key,
                        Body=content,
                        ContentLength=size,
                        IfNoneMatch="*",
                    )
                except ClientError as exc:
                    if exc.response["ResponseMetadata"]["HTTPStatusCode"] != 412:
                        raise
        response = client.get_object(Bucket=bucket, Key=key)
        with closing(response["Body"]) as body:
            if response["ContentLength"] != size:
                raise ValueError("Remote original size mismatch")
            if direction == "get":
                path.parent.mkdir(parents=True, exist_ok=True)
                with path.open("xb") as output:
                    shutil.copyfileobj(body, output)
            elif hashlib.file_digest(body, "sha256").hexdigest() != sha:
                raise ValueError("Uploaded original checksum mismatch")

    # Different immutable objects are independent; publish the index only after all finish.
    with ThreadPoolExecutor(max_workers=8) as pool:
        for _ in pool.map(transfer, objects):
            pass


def archive_owner(index, root, config=None, staging=None):
    """Check pre-upgrade archives against a small sample of verified daily originals."""
    pinned = index.execute("SELECT value FROM settings WHERE key='owner_sha256'").fetchone()
    if pinned:
        return pinned[0]
    candidates = index.execute(
        "SELECT o.object,o.sha256,o.bytes FROM samples s JOIN originals o USING(object) "
        "WHERE s.kind='daily' AND o.bytes>4 ORDER BY s.key DESC LIMIT 7"
    ).fetchall()
    # A content-addressed copy already on disk avoids another bucket read.
    missing = [row for row in candidates if not object_path(root, row[0]).is_file()]
    if config and missing:
        staging.mkdir(mode=0o700)
        with closing(sqlite3.connect(staging / "archive.sqlite")) as db:
            db.executescript(SCHEMA.read_text())
            db.executemany("INSERT OR IGNORE INTO originals VALUES (?,?,?)", missing)
            db.commit()
        sync_objects("get", config, staging)
    damaged = False
    for key, sha, size in candidates:
        path = object_path(root, key)
        if config and not path.is_file():
            path = object_path(staging, key)
        if not path.is_file() or path.stat().st_size != size or digest(path) != sha:
            damaged = True
            continue
        raw = json.loads(path.read_bytes())
        profile = raw.get("userProfileId") if isinstance(raw, dict) else None
        if re.fullmatch("[0-9]+", str(profile)):
            return hashlib.sha256(f"garmin-profile:{profile}".encode()).hexdigest()
    if damaged:
        raise ValueError("Missing or damaged profile summary. Check the archive before syncing.")
    return None


def sync_archive(direction, root, config):
    cfg = validate_config(config)
    pushing = direction == "push"
    if pushing and not (root / "archive.sqlite").is_file():
        raise ValueError("Local source archive does not exist")
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    # Use the destination filesystem for atomic installation of downloaded objects.
    with tempfile.TemporaryDirectory(dir=root) as tmp, ExitStack() as stack:
        work = Path(tmp)

        def connect(path):
            return stack.enter_context(closing(sqlite3.connect(path, timeout=30, uri=True)))

        cloud_path = work / "cloud.sqlite"
        export_index(config, connect(cloud_path), work / "index.sql")
        local_path = root / "archive.sqlite"
        local = (
            connect(local_path.resolve().as_uri() + "?mode=ro") if pushing else connect(local_path)
        )
        if not pushing:
            local.executescript(SCHEMA.read_text())
        local_snapshot = work / "local.sqlite"
        local.backup(connect(local_snapshot))
        delta = connect(work / "archive.sqlite")
        delta.executescript(SCHEMA.read_text())
        src, dst = (local_snapshot, cloud_path) if pushing else (cloud_path, local_snapshot)
        delta.execute("ATTACH DATABASE ? AS src", (str(src),))
        delta.execute("ATTACH DATABASE ? AS dst", (str(dst),))
        if delta.execute(
            "SELECT 1 FROM src.originals s JOIN dst.originals d USING(object) "
            "WHERE s.sha256!=d.sha256 OR s.bytes!=d.bytes LIMIT 1"
        ).fetchone():
            raise ValueError("Conflicting original in destination")
        local_owner = archive_owner(connect(local_snapshot), root)
        cloud = connect(cloud_path)
        pinned = cloud.execute("SELECT value FROM settings WHERE key='owner_sha256'").fetchone()
        cloud_owner = pinned[0] if pinned else None
        if local_owner and not cloud_owner:
            cloud_owner = archive_owner(cloud, root, config, work / "profile")
        if local_owner and cloud_owner and local_owner != cloud_owner:
            raise ValueError(
                "Garmin account mismatch. Select archives belonging to the same owner."
            )
        owner = local_owner if pushing else cloud_owner
        if owner:
            delta.execute(
                "INSERT INTO settings SELECT 'owner_sha256',? WHERE NOT EXISTS "
                "(SELECT 1 FROM dst.settings WHERE key='owner_sha256')",
                (owner,),
            )
        delta.executescript("""
            INSERT INTO originals SELECT * FROM src.originals EXCEPT SELECT * FROM dst.originals;
            INSERT INTO revisions SELECT * FROM src.revisions EXCEPT SELECT * FROM dst.revisions;
            INSERT INTO samples SELECT s.* FROM src.samples s LEFT JOIN dst.samples d USING(kind,key)
            WHERE s.kind!='file_download' AND (d.kind IS NULL OR
              (s.fetched,s.object,s.display)>(d.fetched,d.object,d.display));
        """)
        if delta.execute(
            "SELECT object FROM (SELECT object FROM samples UNION SELECT object FROM revisions) "
            "EXCEPT SELECT object FROM src.originals LIMIT 1"
        ).fetchone():
            raise ValueError("Source references a missing original")
        counts = {
            t: delta.execute(f"SELECT count(*) FROM {t}").fetchone()[0]
            for t in ("originals", "revisions", "samples")
        }
        if counts["originals"]:
            objects = delta.execute("SELECT object,sha256,bytes FROM originals")
            if pushing:
                # Point the transfer helper at immutable, verified local files.
                for key, sha, size in objects:
                    path = object_path(root, key)
                    if path.stat().st_size != size or digest(path) != sha:
                        raise ValueError("Local original checksum mismatch")
                    target = object_path(work, key)
                    target.parent.mkdir(parents=True, exist_ok=True)
                    os.link(path, target)
                sync_objects("put", config, work)
            else:
                sync_objects("get", config, work)
                for key, sha, size in objects:
                    path = object_path(work, key)
                    if path.stat().st_size != size or digest(path) != sha:
                        raise ValueError("Downloaded original checksum mismatch")
                    target = object_path(root, key)
                    target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
                    try:
                        os.link(path, target)
                    except FileExistsError:
                        if digest(target) != sha:
                            raise ValueError("Local original conflicts with download") from None
        if any(counts.values()) or delta.execute("SELECT 1 FROM settings").fetchone():
            if pushing:
                sql = work / "merge.sql"
                with sql.open("w") as f:
                    for statement in statements(delta):
                        print(statement, file=f)
                wrangler(config, "d1", "execute", "DB", "--remote", "--file", str(sql), "--yes")
            else:
                with local:
                    for statement in statements(delta):
                        local.execute(statement)
        if not pushing:
            receipt = {
                "timezone": cfg.get("vars", {}).get("GARMIN_TIMEZONE"),
                "checked_r2_at": datetime.now(UTC).isoformat(),
                "collection_failures": [
                    {"kind": kind, "error": error}
                    for kind, error in cloud.execute(
                        "SELECT DISTINCT kind,error FROM jobs WHERE error IS NOT NULL"
                    )
                ],
                "transferred": counts,
            }
            private_write(root / "sync-status.json", encode(receipt).encode())
        return counts


CREDENTIALS = {
    "CLOUDFLARE_API_TOKEN",
    "GARMIN_SYNC_R2_ACCESS_KEY_ID",
    "GARMIN_SYNC_R2_SECRET_ACCESS_KEY",
    "CLOUDFLARE_ACCESS_CLIENT_ID",
    "CLOUDFLARE_ACCESS_CLIENT_SECRET",
}


def check_credentials(values):
    # HTTP clients quote an invalid header in their error, which would put the token in a log.
    for name in sorted(CREDENTIALS & values.keys()):
        if values[name] and not re.fullmatch(r"[\x21-\x7e]+", values[name]):
            raise ValueError(f"{name} contains a space, line break or unsupported character")


def load_credentials(path):
    path = path.resolve(strict=True)
    if path.stat().st_mode & 0o077:
        raise ValueError("Credentials file must be private (chmod 600)")
    values = json.loads(path.read_text())
    if (
        not isinstance(values, dict)
        or not values
        or any(k not in CREDENTIALS or not isinstance(v, str) or not v for k, v in values.items())
    ):
        raise ValueError("Unexpected credentials-file contents")
    check_credentials(values)
    os.environ.update(values)
    return path


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("direction", choices=("push", "pull"))
    parser.add_argument(
        "--local", type=Path, default=Path(__file__).resolve().parent / "data/personal"
    )
    parser.add_argument(
        "--config", required=True, type=Path, help="Wrangler config for the same owner's archive"
    )
    parser.add_argument(
        "--schedule", action="store_true", help="Register a daily background sync on this computer"
    )
    parser.add_argument("--schedule-time", type=schedule_time, metavar="HH:MM")
    parser.add_argument(
        "--credentials-file",
        type=Path,
        help="Private JSON file with Cloudflare sync credentials for unattended use",
    )
    args = parser.parse_args()
    if args.credentials_file:
        args.credentials_file = load_credentials(args.credentials_file)
    if args.schedule_time and not args.schedule:
        parser.error("--schedule-time requires --schedule")
    root, config = args.local.resolve(), args.config.resolve(strict=True)
    if args.schedule:
        validate_config(config)
        if args.direction == "push" and not (root / "archive.sqlite").is_file():
            parser.error("local source archive does not exist")
        if not NODE:
            parser.error("Node is required for scheduled archive sync")
        identifier = hashlib.sha256(os.fsencode(root) + b"\0" + os.fsencode(config)).hexdigest()[
            :12
        ]
        label = f"org.garmin-personal.{args.direction}.{identifier}"
        argv = [
            "/usr/bin/env",
            "PATH=" + str(Path(NODE).parent) + ":" + os.defpath,
            sys.executable,
            str(Path(__file__).resolve()),
            args.direction,
            "--local",
            str(root),
            "--config",
            str(config),
        ]
        if args.credentials_file:
            argv.extend(["--credentials-file", str(args.credentials_file)])
        schedule(args.schedule_time or DEFAULT_SCHEDULE_TIME, label=label, argv=argv)
        print(f"Installed {label} for {args.schedule_time or DEFAULT_SCHEDULE_TIME} local time.")
    else:
        # Some may come from the environment instead of the file.
        check_credentials(os.environ)
        print(json.dumps(sync_archive(args.direction, root, config)))


if __name__ == "__main__":
    main()
