"""Build local-only report evidence from a Personal API archive."""

import argparse
import hashlib
import json
import os
import sqlite3
from contextlib import closing
from datetime import UTC, datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

from archive_io import encode, private_write
from report_metrics import packet, read_db

PROJECT = Path(__file__).resolve().parent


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
        recent = (now.astimezone(zone).date() - timedelta(days=1)).isoformat()
        last = archive.execute(
            "SELECT max(fetched) FROM samples WHERE kind='daily' AND key>=?", (recent,)
        ).fetchone()[0]
        receipt_path = root / "sync-status.json"
        receipt = json.loads(receipt_path.read_text()) if receipt_path.exists() else {}
        failures = receipt.get(
            "collection_failures",
            [
                {"kind": k, "error": e}
                for k, e in archive.execute(
                    "SELECT DISTINCT kind,error FROM jobs WHERE error IS NOT NULL"
                )
            ],
        )
        target = root / "report-cache" / (signature.hexdigest() + ".sqlite")
        target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        # Rebuild from verified originals; never trust a modified derived cache.
        temporary = target.with_suffix(".next.sqlite")
        temporary.unlink(missing_ok=True)
        with closing(sqlite3.connect(temporary)) as output:
            db.backup(output)
        temporary.chmod(0o600)
        temporary.replace(target)
    return {
        "database": str(target.resolve()),
        "checked_at": receipt.get("checked_r2_at"),
        "local_checked_at": now.isoformat(),
        "history": history,
        "manifest": {
            "snapshot": "personal-v1",
            "sha256": signature.hexdigest(),
            "last_success_at": last,
            "report": {"failures": failures},
        },
    }


def evidence(root, period, now, zone, metadata=None):
    metadata = metadata or read_model(root, now, zone)
    with closing(read_db(Path(metadata["database"]))) as db:
        result = packet(db, metadata, period, now, zone)
    result["freshness"].update(
        {
            "source": "personal_api",
            "local_archive_checked_at": now.isoformat(),
            "recent_daily_summary_fetched_at": metadata["manifest"]["last_success_at"],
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
    # Only the timezone is needed by the offline reader.
    zone_name = os.getenv("GARMIN_TIMEZONE")
    for settings in [PROJECT / "data/personal/settings.env", PROJECT / ".env"]:
        if zone_name or not settings.exists():
            continue
        zone_name = next(
            (
                line.split("=", 1)[1].strip().strip("\"'")
                for line in settings.read_text().splitlines()
                if line.startswith("GARMIN_TIMEZONE=")
            ),
            None,
        )
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("period", choices=("daily", "weekly"))
    parser.add_argument(
        "--root", type=Path, default=os.getenv("GARMIN_PERSONAL_DIR", PROJECT / "data/personal")
    )
    args = parser.parse_args()
    now = datetime.now(UTC)
    zone = ZoneInfo(zone_name or "UTC")
    result = evidence(args.root, args.period, now, zone)
    dest = (
        args.root / "reports" / args.period / f"{result['target_end']}-{now:%Y%m%dT%H%M%S%fZ}.json"
    )
    private_write(dest, (encode(result) + "\n").encode())
    print(dest)
