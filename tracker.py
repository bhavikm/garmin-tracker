"""Read-only Garmin collection. Private local files; optional R2 checkpointing."""

import argparse
import contextlib
import fcntl
import getpass
import gzip
import hashlib
import io
import json
import logging
import os
import sqlite3
import sys
import time
import uuid
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from zipfile import ZipFile, is_zipfile
from zoneinfo import ZoneInfo

import boto3
from botocore.config import Config
from botocore.exceptions import ClientError
from cryptography.fernet import Fernet
from dotenv import load_dotenv
from garmin_fit_sdk import Decoder, Stream
from garminconnect import Garmin

DAILY = {
    "daily": "get_stats",
    "sleep": "get_sleep_data",
    "heart_rate": "get_heart_rates",
    "stress": "get_stress_data",
    "body_battery": "get_body_battery",
    "hrv": "get_hrv_data",
    "respiration": "get_respiration_data",
    "spo2": "get_spo2_data",
    "training": "get_training_status",
}


def now():
    return datetime.now(UTC).isoformat()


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
    tmp = path.with_name(path.name + ".tmp")
    with tmp.open("wb") as f:
        os.chmod(tmp, 0o600)
        f.write(content)
        f.flush()
        os.fsync(f.fileno())
    tmp.replace(path)


class Archive:
    def __init__(self, root):
        self.root = Path(root)
        self.root.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.db = sqlite3.connect(self.root / "analysis.sqlite")
        self.db.execute("PRAGMA foreign_keys=ON")
        self.db.executescript("""
            CREATE TABLE IF NOT EXISTS records (
                kind TEXT, record_key TEXT, payload TEXT NOT NULL,
                raw_key TEXT NOT NULL, fetched_at TEXT NOT NULL,
                PRIMARY KEY (kind,record_key));
            CREATE TABLE IF NOT EXISTS fit_files (
                sha256 TEXT PRIMARY KEY, source_name TEXT, raw_key TEXT, imported_at TEXT);
            CREATE TABLE IF NOT EXISTS fit_messages (
                file_sha256 TEXT REFERENCES fit_files(sha256), message_type TEXT,
                message_index INTEGER, payload TEXT NOT NULL,
                PRIMARY KEY (file_sha256,message_type,message_index));
            CREATE TABLE IF NOT EXISTS completed (
                kind TEXT, day TEXT, checked_at TEXT, PRIMARY KEY(kind,day));
            CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS runs (
                run_id TEXT PRIMARY KEY, started_at TEXT, finished_at TEXT, report TEXT);
            CREATE VIEW IF NOT EXISTS daily_summary AS
                SELECT record_key AS day,
                json_extract(payload,'$.totalSteps') AS steps,
                json_extract(payload,'$.restingHeartRate') AS resting_heart_rate_bpm,
                json_extract(payload,'$.totalKilocalories') AS total_kcal,
                json_extract(payload,'$.averageStressLevel') AS average_stress,
                fetched_at FROM records WHERE kind='daily';
            CREATE VIEW IF NOT EXISTS sleep_summary AS
                SELECT record_key AS day,
                json_extract(payload,'$.dailySleepDTO.sleepTimeSeconds') AS sleep_seconds,
                json_extract(payload,'$.dailySleepDTO.sleepScores.overall.value') AS sleep_score,
                fetched_at FROM records WHERE kind='sleep';
            CREATE VIEW IF NOT EXISTS activities AS
                SELECT record_key AS activity_id,
                json_extract(payload,'$.activityName') AS name,
                json_extract(payload,'$.activityType.typeKey') AS sport,
                json_extract(payload,'$.startTimeGMT') AS start_gmt,
                json_extract(payload,'$.startTimeLocal') AS start_local,
                json_extract(payload,'$.distance') AS distance_m,
                json_extract(payload,'$.duration') AS duration_seconds,
                json_extract(payload,'$.averageHR') AS average_hr_bpm,
                payload FROM records WHERE kind='activity';
        """)
        os.chmod(self.root / "analysis.sqlite", 0o600)

    def blob(self, content, suffix):
        digest = hashlib.sha256(content).hexdigest()
        key = f"raw/{digest[:2]}/{digest}.{suffix}"
        path = self.root / key
        if not path.exists():
            private_write(path, content)
        return key

    def record(self, kind, key, value):
        payload = encode(value)
        raw_key = self.blob(gzip.compress(payload.encode(), mtime=0), "json.gz")
        with self.db:
            self.db.execute(
                "INSERT OR REPLACE INTO records VALUES (?,?,?,?,?)",
                (kind, str(key), payload, raw_key, now()),
            )

    def fit(self, content, source_name):
        digest = hashlib.sha256(content).hexdigest()
        if self.db.execute("SELECT 1 FROM fit_files WHERE sha256=?", (digest,)).fetchone():
            return 0
        raw_key = self.blob(content, "fit")
        messages, errors = Decoder(Stream.from_byte_array(bytearray(content))).read()
        if errors:
            raise ValueError("FIT decoding failed; original retained for inspection")
        with self.db:
            self.db.execute(
                "INSERT INTO fit_files VALUES (?,?,?,?)", (digest, source_name, raw_key, now())
            )
            for kind, rows in messages.items():
                self.db.executemany(
                    "INSERT INTO fit_messages VALUES (?,?,?,?)",
                    ((digest, str(kind), i, encode(row)) for i, row in enumerate(rows)),
                )
        return sum(map(len, messages.values()))

    def import_bytes(self, content, source_name, depth=0):
        """Decode FIT/ZIP in memory; never extract paths supplied by an archive."""
        if depth > 3 or len(content) > 256 * 1024 * 1024:
            raise ValueError("Import exceeds safety limit; split the archive first")
        if is_zipfile(io.BytesIO(content)):
            self.blob(content, "zip")
            total = 0
            with ZipFile(io.BytesIO(content)) as z:
                if sum(x.file_size for x in z.infolist()) > 512 * 1024 * 1024:
                    raise ValueError("ZIP expands beyond 512 MiB; split the archive first")
                for item in z.infolist():
                    if item.is_dir():
                        continue
                    if item.filename.lower().endswith((".fit", ".zip")):
                        total += self.import_bytes(z.read(item), item.filename, depth + 1)
            return total
        if source_name.lower().endswith(".fit"):
            return self.fit(content, source_name)
        raise ValueError("Expected a FIT file or ZIP containing FIT files")

    def complete(self, kind, day):
        with self.db:
            self.db.execute("INSERT OR REPLACE INTO completed VALUES (?,?,?)", (kind, day, now()))

    def setting(self, key, value=None):
        if value is not None:
            with self.db:
                self.db.execute("INSERT OR REPLACE INTO settings VALUES (?,?)", (key, value))
        row = self.db.execute("SELECT value FROM settings WHERE key=?", (key,)).fetchone()
        return row[0] if row else None

    def snapshot(self):
        path = self.root / "snapshot.sqlite"
        with sqlite3.connect(path) as dest:
            self.db.backup(dest)
        result = gzip.compress(path.read_bytes(), mtime=0)
        path.unlink()
        return result


def dates(start, end):
    for n in range((end - start).days + 1):
        yield (start + timedelta(days=n)).isoformat()


def planned_days(archive, kind, start, today, batch_days):
    recent_start = max(start, today - timedelta(days=6))
    recent = list(dates(recent_start, today))
    done = {r[0] for r in archive.db.execute("SELECT day FROM completed WHERE kind=?", (kind,))}
    missing = []
    for day in dates(start, recent_start - timedelta(days=1)):
        if day not in done:
            missing.append(day)
            if len(missing) >= batch_days:
                break
    return recent + missing


def collect(archive, client, start, today, batch_days=7, delay=1.0):
    run_id = uuid.uuid4().hex
    started = now()
    counts = {}
    failures = []
    streams = {**DAILY, "activities": None}
    # Each endpoint/date commits independently. A failed endpoint stays eligible for retry.
    for kind, method in streams.items():
        counts[kind] = 0
        for day in planned_days(archive, kind, start, today, batch_days):
            try:
                time.sleep(delay)
                if kind == "activities":
                    rows = client.get_activities_by_date(day, day)
                    if not isinstance(rows, list):
                        raise ValueError("Unexpected activity-list response")
                    for row in rows:
                        aid = str(row["activityId"])
                        archive.record("activity", aid, row)
                        # Fetch originals once; summaries are refreshed for recent activities.
                        if not archive.db.execute(
                            "SELECT 1 FROM records WHERE kind='activity_file' AND record_key=?",
                            (aid,),
                        ).fetchone():
                            time.sleep(delay)
                            content = client.download_activity(
                                aid, dl_fmt=Garmin.ActivityDownloadFormat.ORIGINAL
                            )
                            raw_key = archive.blob(content, "activity")
                            archive.import_bytes(content, f"{aid}.fit")
                            archive.record("activity_file", aid, {"raw_key": raw_key})
                    archive.record("activity_list", day, rows)
                else:
                    value = getattr(client, method)(day)
                    if value is not None and not isinstance(value, (dict, list)):
                        raise ValueError("Unexpected health response")
                    archive.record(kind, day, value)
                archive.complete(kind, day)
                counts[kind] += 1
            except Exception as exc:  # noqa: BLE001 - isolate an endpoint and redact its errors
                # Exceptions may contain account URLs or payloads: log only class and date.
                failures.append({"kind": kind, "day": day, "error": type(exc).__name__})
                print(f"Failed {kind} {day}: {type(exc).__name__}", file=sys.stderr)
                if (
                    "Authentication" in type(exc).__name__
                    or "TooManyRequests" in type(exc).__name__
                ):
                    break
        if failures and any(
            token in failures[-1]["error"] for token in ("Authentication", "TooManyRequests")
        ):
            break
    report = {
        "run_id": run_id,
        "started_at": started,
        "finished_at": now(),
        "completed_days": counts,
        "failures": failures,
    }
    with archive.db:
        archive.db.execute(
            "INSERT INTO runs VALUES (?,?,?,?)",
            (run_id, started, report["finished_at"], encode(report)),
        )
    return report


class R2:
    def __init__(self):
        account = os.environ["R2_ACCOUNT_ID"]
        self.bucket = os.environ["R2_BUCKET"]
        self.client = boto3.client(
            "s3",
            endpoint_url=f"https://{account}.r2.cloudflarestorage.com",
            aws_access_key_id=os.environ["R2_ACCESS_KEY_ID"],
            aws_secret_access_key=os.environ["R2_SECRET_ACCESS_KEY"],
            region_name="auto",
            config=Config(
                request_checksum_calculation="when_required",
                response_checksum_validation="when_required",
                retries={"max_attempts": 3, "mode": "standard"},
                connect_timeout=20,
                read_timeout=90,
            ),
        )

    def get(self, key):
        try:
            response = self.client.get_object(Bucket=self.bucket, Key=key)
            return response["Body"].read(), response["ETag"]
        except ClientError as exc:
            if exc.response["Error"]["Code"] in ("NoSuchKey", "404"):
                return None, None
            raise

    def put(self, key, content, **kwargs):
        self.client.put_object(Bucket=self.bucket, Key=key, Body=content, **kwargs)

    def restore(self, root):
        content, etag = self.get("state/latest.json")
        if content is None:
            raise RuntimeError("Cloud not initialized; run bootstrap-cloud first")
        manifest = json.loads(content)
        db, _ = self.get(manifest["snapshot"])
        if db is None or hashlib.sha256(db).hexdigest() != manifest["sha256"]:
            raise RuntimeError("Cloud snapshot missing or checksum mismatch")
        private_write(Path(root) / "analysis.sqlite", gzip.decompress(db))
        return manifest, etag

    def publish(self, archive, report, previous=None, etag=None):
        previous = previous or {}
        # Raw originals are durable before a snapshot can reference them.
        for path in sorted((archive.root / "raw").rglob("*")):
            if path.is_file():
                self.put(path.relative_to(archive.root).as_posix(), path.read_bytes())
        payload = archive.snapshot()
        key = f"snapshots/{report['run_id']}.sqlite.gz"
        self.put(key, payload)
        history = [key] + previous.get("history", [])
        manifest = {
            "snapshot": key,
            "sha256": hashlib.sha256(payload).hexdigest(),
            "history": history[:7],
            "report": report,
            "last_success_at": report["finished_at"]
            if not report["failures"]
            else previous.get("last_success_at"),
        }
        # A stale writer cannot replace a newer checkpoint.
        condition = {"IfMatch": etag} if etag else {"IfNoneMatch": "*"}
        self.put("state/latest.json", encode(manifest).encode(), **condition)
        # Only retire snapshots explicitly referenced by our previous manifest.
        for old_key in history[7:]:
            if old_key.startswith("snapshots/") and old_key.endswith(".sqlite.gz"):
                self.client.delete_object(Bucket=self.bucket, Key=old_key)


def token_path(root):
    return Path(root) / "auth" / "garmin_tokens.json"


def cipher():
    return Fernet(os.environ["TOKEN_ENCRYPTION_KEY"].encode())


def upload_tokens(store, root):
    store.put("auth/garmin_tokens.enc", cipher().encrypt(token_path(root).read_bytes()))


def login(root, interactive=False):
    if interactive:
        if not sys.stdin.isatty():
            raise RuntimeError("Login requires your interactive terminal")
        client = Garmin(
            input("Garmin email: ").strip(),
            getpass.getpass("Garmin password: "),
            prompt_mfa=lambda: getpass.getpass("Garmin MFA code: "),
        )
    else:
        if not token_path(root).exists():
            raise RuntimeError("Run login in your terminal first")
        client = Garmin(retry_attempts=3)
    client.login(str(token_path(root).parent))
    return client


@contextlib.contextmanager
def local_lock(root):
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    with (root / ".lock").open("a") as f:
        fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield


def main():
    os.umask(0o077)
    load_dotenv()
    logging.disable(logging.CRITICAL)  # Third-party debug logs can contain credentials/data.
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data-dir", type=Path, default=Path(os.getenv("DATA_DIR", "data")))
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("login", help="Interactive Garmin login; password is never saved")
    sub.add_parser(
        "push-session", help="Replace encrypted cloud session after re-login; cron must be idle"
    )
    importer = sub.add_parser("import-fit", help="Import a wellness/activity FIT or ZIP locally")
    importer.add_argument("path", type=Path)
    for name in ("sync", "cloud-sync"):
        cmd = sub.add_parser(name)
        cmd.add_argument("--start-date", type=date.fromisoformat)
        cmd.add_argument("--batch-days", type=int, default=7)
    sub.add_parser(
        "bootstrap-cloud", help="Publish local archive and encrypted session to empty R2"
    )
    sub.add_parser("pull", help="Download the latest cloud database into a fresh local directory")
    sub.add_parser("status")
    args = parser.parse_args()
    root = args.data_dir.resolve()
    if hasattr(args, "batch_days") and args.batch_days < 1:
        parser.error("--batch-days must be positive")
    with local_lock(root):
        if args.command == "login":
            login(root, interactive=True)
            print("Garmin session saved privately. Password was not stored.")
            return 0
        if args.command == "push-session":
            store = R2()
            existing, _ = store.get("state/latest.json")
            if existing is None:
                raise RuntimeError("Initialize the cloud archive before replacing its session")
            upload_tokens(store, root)
            print("Encrypted cloud session updated. No analysis data changed.")
            return 0
        if args.command == "pull":
            if (root / "analysis.sqlite").exists():
                raise RuntimeError("Use a fresh --data-dir to avoid overwriting local work")
            manifest, _ = R2().restore(root)
            print(
                encode(
                    {
                        "snapshot": manifest["snapshot"],
                        "last_success_at": manifest["last_success_at"],
                    }
                )
            )
            return 0
        store = None
        previous, etag = None, None
        if args.command == "cloud-sync":
            # The Render cron must be the sole cloud writer, including token refresh.
            if os.getenv("RENDER") != "true":
                raise RuntimeError("cloud-sync is reserved for the single Render cron service")
            store = R2()
            previous, etag = store.restore(root)
            encrypted, _ = store.get("auth/garmin_tokens.enc")
            if encrypted is None:
                raise RuntimeError("Missing encrypted Garmin session")
            private_write(token_path(root), cipher().decrypt(encrypted))
        archive = Archive(root)
        try:
            if args.command == "import-fit":
                count = archive.import_bytes(args.path.read_bytes(), args.path.name)
                print(encode({"new_fit_messages": count}))
            elif args.command == "status":
                print(
                    encode(
                        {
                            "fit_files": archive.db.execute(
                                "SELECT count(*) FROM fit_files"
                            ).fetchone()[0],
                            "fit_messages": archive.db.execute(
                                "SELECT count(*) FROM fit_messages"
                            ).fetchone()[0],
                            "records_by_kind": dict(
                                archive.db.execute(
                                    "SELECT kind,count(*) FROM records GROUP BY kind"
                                )
                            ),
                            "history_start": archive.setting("history_start"),
                            "last_run": archive.db.execute(
                                "SELECT report FROM runs ORDER BY started_at DESC LIMIT 1"
                            ).fetchone(),
                        }
                    )
                )
            elif args.command == "bootstrap-cloud":
                store = R2()
                existing, _ = store.get("state/latest.json")
                if existing is not None:
                    raise RuntimeError("Cloud already initialized; refusing to overwrite")
                upload_tokens(store, root)
                report = {
                    "run_id": uuid.uuid4().hex,
                    "finished_at": now(),
                    "failures": [{"kind": "bootstrap", "error": "DailySyncNotYetVerified"}],
                }
                store.publish(archive, report)
                print("Cloud bootstrap completed. A live daily sync is still required.")
            else:
                today = datetime.now(
                    ZoneInfo(os.getenv("GARMIN_TIMEZONE", "Australia/Melbourne"))
                ).date()
                previous_start = archive.setting("history_start")
                requested = args.start_date or (
                    date.fromisoformat(previous_start)
                    if previous_start
                    else today - timedelta(days=6)
                )
                if requested > today:
                    raise ValueError("Start date cannot be in the future")
                start = (
                    min(requested, date.fromisoformat(previous_start))
                    if previous_start
                    else requested
                )
                archive.setting("history_start", start.isoformat())
                try:
                    client = login(root)
                    report = collect(archive, client, start, today, args.batch_days)
                finally:
                    # Persist refreshes even if collection fails. This cannot be a static env secret.
                    if store and token_path(root).exists():
                        upload_tokens(store, root)
                if store:
                    store.publish(archive, report, previous, etag)
                print(encode(report))
                return 1 if report["failures"] else 0
        finally:
            archive.db.close()
        return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as exc:  # noqa: BLE001 - never expose credentials from upstream errors
        # Deliberately avoid printing third-party exception bodies (tokens/account data).
        print(
            f"Stopped: {type(exc).__name__}. Check configuration and login; no secrets logged.",
            file=sys.stderr,
        )
        raise SystemExit(1) from None
