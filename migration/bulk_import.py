"""Import a Garmin account export as an independent, immutable history supplement."""

import argparse
import bisect
import collections
import gzip
import hashlib
import io
import json
import logging
import os
import sqlite3
from datetime import UTC, date, datetime, timedelta
from pathlib import Path, PurePosixPath
from zipfile import ZipFile

from dotenv import load_dotenv
from garmin_fit_sdk import Decoder, Stream

from archive_io import encode, local_lock, private_write
from migration.archive import Archive
from migration.storage import R2

PROJECT = Path(__file__).resolve().parents[1]
SCHEMA = """
CREATE TABLE export_documents (path TEXT PRIMARY KEY, sha256 TEXT, payload TEXT);
CREATE TABLE export_files (
 path TEXT PRIMARY KEY, sha256 TEXT, bytes INTEGER, message_counts TEXT, decode_error TEXT);
CREATE TABLE export_fit_summaries (
 file_sha256 TEXT, message_type TEXT, message_index INTEGER, payload TEXT,
 PRIMARY KEY(file_sha256,message_type,message_index));
CREATE TABLE export_provenance (
 kind TEXT, record_key TEXT, source_path TEXT, source_timestamp TEXT,
 PRIMARY KEY(kind,record_key));
"""
EXTRA_TABLES = ("export_documents", "export_files", "export_fit_summaries", "export_provenance")


def digest(content):
    return hashlib.sha256(content).hexdigest()


def utc(value):
    dt = datetime.fromisoformat(value)
    return dt.replace(tzinfo=UTC) if dt.tzinfo is None else dt.astimezone(UTC)


def daily_payload(row):
    result = dict(row)
    # Export restingHeartRate is the rolling value; currentDay matches Connect's daily API.
    result["restingHeartRate"] = row.get("currentDayRestingHeartRate")
    total = next(
        (
            x
            for x in (row.get("allDayStress") or {}).get("aggregatorList", [])
            if x.get("type") == "TOTAL"
        ),
        {},
    )
    result["averageStressLevel"] = total.get("averageStressLevel")
    for stat in (row.get("bodyBattery") or {}).get("bodyBatteryStatList", []):
        field = {"HIGHEST": "bodyBatteryHighestValue", "LOWEST": "bodyBatteryLowestValue"}.get(
            stat.get("bodyBatteryStatType")
        )
        if field:
            result[field] = stat.get("statsValue")
    # Source period coverage is different from when the archive became downloadable.
    end = row.get("wellnessEndTimeLocal")
    expected = datetime.combine(
        date.fromisoformat(row["calendarDate"]) + timedelta(days=1), datetime.min.time()
    )
    result["_export_partial"] = not end or datetime.fromisoformat(end) < expected
    result["_export_coverage"] = {
        "period_end_local": end,
        "duration_ms": row.get("durationInMilliseconds"),
        "stress_valid_minutes": total.get("stressIntensityCount"),
        "stress_total_minutes": total.get("totalStressCount"),
        "stress_off_wrist_minutes": total.get("stressOffWristCount"),
    }
    return result


def sleep_payload(row):
    values = [row.get(k) for k in ("deepSleepSeconds", "lightSleepSeconds", "remSleepSeconds")]
    # Older devices lack REM. Require both deep and light; missing stages are not guessed.
    seconds = (
        sum(v for v in values if isinstance(v, (int, float)) and v >= 0)
        if all(isinstance(v, (int, float)) and v >= 0 for v in values[:2])
        else None
    )
    return {
        "dailySleepDTO": {
            **row,
            "sleepTimeSeconds": seconds,
            "sleepScores": {
                "overall": {"value": (row.get("sleepScores") or {}).get("overallScore")}
            },
        }
    }


def activity_payload(row):
    def instant(key):
        value = row.get(key)
        return (
            datetime.fromtimestamp(value / 1000, UTC).replace(tzinfo=None).isoformat(" ")
            if isinstance(value, (int, float))
            else None
        )

    return {
        "activityId": row["activityId"],
        "activityName": row.get("name"),
        "activityType": {"typeKey": row.get("activityType")},
        "startTimeGMT": instant("startTimeGmt"),
        "startTimeLocal": instant("startTimeLocal"),
        # Export uses centimetres and milliseconds; verified against overlapping API activity.
        "distance": row["distance"] / 100 if row.get("distance") is not None else None,
        "duration": row["duration"] / 1000 if row.get("duration") is not None else None,
        "averageHR": row.get("avgHr"),
        "_export_original": row,
    }


def match_hrv_day(sleep_ends, times, timestamp):
    """FIT summaries are generated after waking; require a unique preceding sleep."""
    pos = bisect.bisect_right(times, timestamp) - 1
    if pos < 0 or timestamp - times[pos] > 6 * 3600:
        return None
    if pos > 0 and timestamp - times[pos - 1] <= 6 * 3600:
        return None
    return sleep_ends[pos][1]


def members(z, parent="", depth=0, budget=None):
    """Bounded nested reads, never extracting paths or executing archive contents."""
    if budget is None:
        budget = [0]
    if depth > 3:
        raise ValueError("Archive nesting exceeds limit")
    for item in z.infolist():
        path = PurePosixPath(item.filename)
        if path.is_absolute() or ".." in path.parts or "\\" in item.filename:
            raise ValueError("Unsafe archive path")
        if item.is_dir():
            continue
        budget[0] += item.file_size
        if item.file_size > 256 * 1024**2 or budget[0] > 2 * 1024**3:
            raise ValueError("Archive expansion exceeds limit")
        content = z.read(item)  # Also validates this member's CRC.
        name = parent + item.filename
        yield name, content
        if item.filename.lower().endswith(".zip"):
            with ZipFile(io.BytesIO(content)) as inner:
                yield from members(inner, name + "!", depth + 1, budget)


def build(path, root, available_at):
    """Rebuild atomically from original bytes. Repeating imports cannot duplicate rows."""
    available_at = utc(available_at).isoformat()
    archive_sha = digest(path.read_bytes())
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    temporary = root / "building.sqlite"
    temporary.unlink(missing_ok=True)
    # Reuse collector schema/views without touching its database or cloud checkpoint.
    schema_root = root / "schema"
    archive = Archive(schema_root)
    archive.db.close()
    (schema_root / "analysis.sqlite").replace(temporary)
    schema_root.rmdir()
    db = sqlite3.connect(temporary)
    db.executescript(SCHEMA)
    sleep_ends = []
    hrv_candidates = []
    counts = collections.Counter()
    seen_fits = set()

    def record(kind, key, payload, source, timestamp=None):
        payload = {**payload, "_source": "garmin_account_export", "_source_path": source}
        db.execute(
            "INSERT OR REPLACE INTO records VALUES (?,?,?,?,?)",
            (kind, str(key), encode(payload), f"imports/{archive_sha}/original.zip", available_at),
        )
        db.execute(
            "INSERT OR REPLACE INTO export_provenance VALUES (?,?,?,?)",
            (kind, str(key), source, timestamp),
        )

    try:
        with ZipFile(path) as z:
            for name, content in members(z):
                sha = digest(content)
                message_counts = {}
                error = None
                if name.lower().endswith(".json"):
                    value = json.loads(content)
                    db.execute(
                        "INSERT INTO export_documents VALUES (?,?,?)", (name, sha, encode(value))
                    )
                    counts["json_documents"] += 1
                    if "/UDSFile_" in name:
                        for row in value:
                            day = row["calendarDate"]
                            record("daily", day, daily_payload(row), name)
                            if row.get("respiration"):
                                resp = dict(row["respiration"])
                                resp["_export_partial"] = daily_payload(row)["_export_partial"]
                                record("respiration", day, resp, name)
                    elif name.endswith("_sleepData.json"):
                        for row in value:
                            record(
                                "sleep",
                                row["calendarDate"],
                                sleep_payload(row),
                                name,
                                row.get("sleepEndTimestampGMT"),
                            )
                            if row.get("sleepEndTimestampGMT"):
                                sleep_ends.append(
                                    (
                                        utc(row["sleepEndTimestampGMT"]).timestamp(),
                                        row["calendarDate"],
                                    )
                                )
                    elif name.endswith("summarizedActivities.json"):
                        for group in value:
                            for row in group["summarizedActivitiesExport"]:
                                record("activity", row["activityId"], activity_payload(row), name)
                elif name.lower().endswith(".fit"):
                    counts["fit_files"] += 1
                    if sha not in seen_fits:
                        seen_fits.add(sha)
                        messages, errors = Decoder(
                            Stream.from_byte_array(bytearray(content))
                        ).read()
                        message_counts = {str(k): len(v) for k, v in messages.items()}
                        if errors:
                            error = "FIT SDK reported decoding errors; original retained"
                            counts["fit_decode_errors"] += 1
                        else:
                            for kind in (
                                "hrv_status_summary_mesgs",
                                "sleep_assessment_mesgs",
                                "session_mesgs",
                            ):
                                for index, row in enumerate(messages.get(kind, [])):
                                    db.execute(
                                        "INSERT INTO export_fit_summaries VALUES (?,?,?,?)",
                                        (sha, kind, index, encode(row)),
                                    )
                                    if kind == "hrv_status_summary_mesgs" and row.get("timestamp"):
                                        hrv_candidates.append((row, name))
                    if counts["fit_files"] % 2000 == 0:
                        db.commit()
                        print(encode({"indexed_fit_files": counts["fit_files"]}), flush=True)
                db.execute(
                    "INSERT INTO export_files VALUES (?,?,?,?,?)",
                    (name, sha, len(content), encode(message_counts), error),
                )

        # Match HRV summaries to the export's sleep end, rather than guessing a travel timezone.
        sleep_ends.sort()
        times = [t for t, _ in sleep_ends]
        for row, name in sorted(hrv_candidates, key=lambda x: x[0]["timestamp"]):
            ts = row["timestamp"].timestamp()
            day = match_hrv_day(sleep_ends, times, ts)
            if day is None:
                counts["hrv_unmatched_summaries"] += 1
                continue
            record(
                "hrv",
                day,
                {
                    "hrvSummary": {
                        "lastNightAvg": row.get("last_night_average"),
                        "weeklyAvg": row.get("weekly_average"),
                        "status": str(row.get("status", "")).upper(),
                        "baseline": {
                            "balancedLow": row.get("baseline_balanced_lower"),
                            "balancedUpper": row.get("baseline_balanced_upper"),
                            "lowUpper": row.get("baseline_low_upper"),
                        },
                    },
                    "_date_mapping": "matched unique preceding export sleep end within 6 hours",
                },
                name,
                row["timestamp"].isoformat(),
            )
        db.commit()
        if db.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
            raise ValueError("Imported database failed integrity check")
        coverage = [
            dict(zip(("kind", "count", "first", "last"), row))
            for row in db.execute(
                "SELECT kind,count(*),min(record_key),max(record_key) FROM records GROUP BY kind"
            )
        ]
        summary = {
            "archive_sha256": archive_sha,
            "archive_bytes": path.stat().st_size,
            "available_at": available_at,
            "counts": dict(counts),
            "coverage": coverage,
            "fit_storage": "Original bytes retained in ZIP; all files indexed; selected summaries decoded. "
            "Detailed time series can be decoded on demand; not expanded into the daily database.",
        }
    finally:
        db.close()
    temporary.replace(root / "history.sqlite")
    private_write(root / "summary.json", (encode(summary) + "\n").encode())
    return summary


def publish(store, path, root):
    """Only writes imports/; never replaces the legacy checkpoint or authentication."""
    summary = json.loads((root / "summary.json").read_text())
    original = path.read_bytes()
    sha = digest(original)
    if sha != summary["archive_sha256"]:
        raise ValueError("Original archive changed since import")
    blob = gzip.compress((root / "history.sqlite").read_bytes(), mtime=0)
    key = f"imports/{sha}/{digest(blob)}.sqlite.gz"
    original_key = f"imports/{sha}/original.zip"
    previous, etag = store.get("imports/latest.json")
    if previous is not None:
        old = json.loads(previous)
        if old.get("archive_sha256") != sha:
            raise ValueError("A different export is already registered; reconcile it explicitly")
    for object_key, body in ((original_key, original), (key, blob)):
        store.put(object_key, body)
        downloaded, _ = store.get(object_key)
        if downloaded is None or digest(downloaded) != digest(body):
            raise ValueError("R2 import read-back verification failed")
    manifest = {**summary, "snapshot": key, "sha256": digest(blob), "original": original_key}
    store.put(
        "imports/latest.json",
        encode(manifest).encode(),
        **({"IfMatch": etag} if etag else {"IfNoneMatch": "*"}),
    )
    return manifest


def main():
    os.umask(0o077)
    logging.disable(logging.CRITICAL)
    load_dotenv(PROJECT / ".env")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("build", "publish"))
    parser.add_argument("path", type=Path)
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("--available-at")
    args = parser.parse_args()
    with local_lock(args.root):
        if args.command == "build":
            if not args.available_at:
                parser.error("build requires --available-at from the export email")
            result = build(args.path, args.root, args.available_at)
        else:
            result = publish(R2(), args.path, args.root)
        print(encode(result))


if __name__ == "__main__":
    main()
