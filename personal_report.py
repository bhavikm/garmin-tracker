"""Build local-only report evidence from a Personal API archive."""

import argparse
import hashlib
import json
import os
import re
import sqlite3
import tempfile
import time
from contextlib import closing
from datetime import UTC, datetime, timedelta
from pathlib import Path

from archive_io import encode, local_lock, private_write
from report_metrics import configured_zone, number, packet, read_db
from weekly_charts import write_charts

PROJECT = Path(__file__).resolve().parent


def usable_summary(raw):
    daily = raw or {}
    return any(
        number(daily.get(field), minimum, maximum) is not None
        for field, minimum, maximum in (
            ("totalSteps", 0, None),
            ("restingHeartRate", 1, None),
            ("averageStressLevel", 0, 100),
            ("bodyBatteryHighestValue", 0, 100),
            ("bodyBatteryLowestValue", 0, 100),
            ("avgWakingRespirationValue", 1, None),
            ("moderateIntensityMinutes", 0, None),
            ("vigorousIntensityMinutes", 0, None),
        )
    )


def prune_report_cache(directory, current):
    """Keep seven recent snapshots, a one-day reader grace period and the active analysis."""
    active = (PROJECT / "data/local-personal/analysis.sqlite").resolve()
    cutoff = time.time() - 86400
    candidates = []
    for path in directory.glob("*.sqlite"):
        if not re.fullmatch(r"[0-9a-f]{64}\.sqlite", path.name) or path.is_symlink():
            continue
        try:
            candidates.append((path.stat().st_mtime, path))
        except FileNotFoundError:
            continue
    for modified, path in sorted(candidates, reverse=True)[7:]:
        if modified < cutoff and path != current and path.resolve() != active:
            path.unlink(missing_ok=True)


def read_model(root, now, zone):
    """Build a verified, queryable read model without changing archived originals."""
    from personal_transfer import OBJECT, digest

    path = root / "archive.sqlite"
    signature = hashlib.sha256()
    with closing(read_db(path)) as archive, closing(sqlite3.connect(":memory:")) as db:
        archive.execute("BEGIN")
        db.execute(
            "CREATE TABLE records(kind,record_key,payload,fetched_at,PRIMARY KEY(kind,record_key))"
        )

        def original(key):
            if not OBJECT.fullmatch(key):
                raise ValueError("Invalid object reference")
            expected = archive.execute(
                "SELECT sha256,bytes FROM originals WHERE object=?", (key,)
            ).fetchone()
            file = root / "objects" / key
            if not expected or not file.resolve().is_relative_to((root / "objects").resolve()):
                raise ValueError("Missing or invalid original")
            if file.stat().st_size != expected[1] or digest(file) != expected[0]:
                raise ValueError("Report input checksum mismatch")
            return file

        legacy = archive.execute(
            "SELECT object FROM samples WHERE kind='legacy_archive' AND key='archive'"
        ).fetchone()
        history = None
        if legacy:
            manifest = json.loads(original(legacy[0]).read_bytes())
            signature.update(legacy[0].encode())
            with closing(read_db(original(manifest["database"]))) as source:
                db.executemany(
                    "INSERT INTO records VALUES(?,?,?,?)",
                    source.execute("SELECT kind,record_key,payload,fetched_at FROM records"),
                )
            history = manifest.get("history")
        today = now.astimezone(zone).date()
        recent = (today - timedelta(days=1)).isoformat()
        last = last_fetch = watch = None
        for kind, day, object_key, fetched in archive.execute(
            "SELECT kind,key,object,fetched FROM samples "
            "WHERE kind IN ('daily','sleep','hrv','heart_rate','activities') ORDER BY key,kind"
        ):
            raw = json.loads(original(object_key).read_bytes())
            signature.update(encode([kind, day, object_key, fetched]).encode())
            records = [(kind, day, raw)]
            if kind == "sleep":
                records = [(kind, day, {"dailySleepDTO": raw})]
            elif kind == "daily":
                last_fetch = max(last_fetch or "", fetched)
                synced = (raw or {}).get("lastSyncTimestampGMT")
                if isinstance(synced, str):
                    watch = max(watch or "", synced)
                if recent <= day <= today.isoformat() and usable_summary(raw):
                    last = max(last or "", fetched)
                records.append(
                    (
                        "respiration",
                        day,
                        {"avgWakingRespirationValue": (raw or {}).get("avgWakingRespirationValue")},
                    )
                )
            elif kind == "activities":
                # Remove stale legacy activity details when the new complete list changed.
                db.execute(
                    "DELETE FROM records WHERE kind='activity' AND substr(json_extract(payload,'$.startTimeLocal'),1,10)=?",
                    (day,),
                )
                records = [("activity_list", day, raw)]
                records.extend(("activity", str(a["activityId"]), a) for a in raw)
            db.executemany(
                "INSERT OR REPLACE INTO records VALUES(?,?,?,?)",
                [
                    (
                        k,
                        d,
                        encode(
                            {**v, "_source": "garmin_personal_api"} if isinstance(v, dict) else v
                        ),
                        fetched,
                    )
                    for k, d, v in records
                ],
            )
        db.commit()
        receipt_path = root / "sync-status.json"
        receipt = json.loads(receipt_path.read_text()) if receipt_path.exists() else {}
        remote_failures = receipt.get("collection_failures", [])
        local_failures = [
            {"kind": k, "error": e}
            for k, e in archive.execute(
                "SELECT DISTINCT kind,error FROM jobs WHERE error IS NOT NULL"
            )
        ]
        failures = [{"source": "cloud", **failure} for failure in remote_failures] + [
            {"source": "local", **failure} for failure in local_failures
        ]
        target = root / "report-cache" / (signature.hexdigest() + ".sqlite")
        target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        # Rebuild from verified originals; never trust a modified derived cache.
        with tempfile.TemporaryDirectory(dir=target.parent) as staging:
            temporary = Path(staging) / "report.sqlite"
            with closing(sqlite3.connect(temporary)) as output:
                db.backup(output)
            temporary.chmod(0o600)
            with local_lock(target.parent, blocking=True):
                temporary.replace(target)
                prune_report_cache(target.parent, target)
    return {
        "database": str(target.resolve()),
        "checked_at": receipt.get("checked_r2_at"),
        "local_checked_at": now.isoformat(),
        "history": history,
        "manifest": {
            "snapshot": "personal-v1",
            "sha256": signature.hexdigest(),
            "last_success_at": last,
            "last_daily_fetch_at": last_fetch,
            "last_watch_sync_at": watch,
            "remote_failures": remote_failures,
            "report": {"failures": failures},
        },
    }


def evidence(root, period, now, zone, metadata=None, *, include_sunday=False):
    metadata = metadata or read_model(root, now, zone)
    with closing(read_db(Path(metadata["database"]))) as db:
        result = packet(db, metadata, period, now, zone, include_sunday=include_sunday)
    result["freshness"].update(
        {
            "source": "personal_api",
            "local_archive_checked_at": now.isoformat(),
            "recent_daily_summary_fetched_at": metadata["manifest"]["last_success_at"],
            "last_daily_fetch_at": metadata["manifest"]["last_daily_fetch_at"],
            "last_watch_sync_at": metadata["manifest"]["last_watch_sync_at"],
            "cloud_failures": metadata["manifest"]["remote_failures"],
            "collection_failures": metadata["manifest"]["report"]["failures"],
            "report_inputs_sha256": metadata["manifest"]["sha256"],
        }
    )
    result["warnings"] = [
        w.replace("cloud sync", "recent daily summary collection").replace(
            "cloud checkpoint", "Personal API archive"
        )
        for w in result["warnings"]
    ]
    for row in result["target_days"] + result["baseline_days"]:
        for kind in ("stress", "respiration"):
            if row["record_sources"].get(kind) in (None, "garmin_personal_api"):
                row["telemetry"][kind] = None
    result["warnings"].append(
        "Personal API summaries do not provide all-day stress and breathing sample coverage; preserved legacy telemetry remains separate."
    )
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("period", choices=("daily", "weekly"))
    parser.add_argument(
        "--root", type=Path, default=os.getenv("GARMIN_PERSONAL_DIR", PROJECT / "data/personal")
    )
    args = parser.parse_args()
    now = datetime.now(UTC)
    zone = configured_zone(root=args.root)
    result = evidence(args.root, args.period, now, zone)
    dest = (
        args.root / "reports" / args.period / f"{result['target_end']}-{now:%Y%m%dT%H%M%S%fZ}.json"
    )
    private_write(dest, (encode(result) + "\n").encode())
    write_charts(dest, result)
    print(dest)
