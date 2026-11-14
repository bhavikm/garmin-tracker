"""Historical SQLite schema and content-preserving FIT/ZIP import."""

import gzip
import hashlib
import io
import os
import sqlite3
from datetime import UTC, datetime
from pathlib import Path
from zipfile import ZipFile, is_zipfile

from garmin_fit_sdk import Decoder, Stream

from archive_io import encode, private_write


def now():
    return datetime.now(UTC).isoformat()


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
