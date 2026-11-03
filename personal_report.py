"""Build local-only report evidence from a Personal API archive."""

import argparse
import hashlib
import json
import os
import re
import sqlite3
from contextlib import closing
from datetime import UTC, datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

from archive_io import encode, private_write
from report_metrics import bounds, packet, read_db

PROJECT = Path(__file__).resolve().parent


def evidence(root, period, now, zone):
    path = root / "archive.sqlite"
    start, end = bounds(period, now.astimezone(zone).date())
    signature = hashlib.sha256()
    with closing(read_db(path)) as archive, closing(sqlite3.connect(":memory:")) as db:
        archive.execute("BEGIN")
        db.execute("CREATE TABLE records(kind,record_key,payload,fetched_at)")
        rows = archive.execute(
            "SELECT kind,key,object,fetched FROM samples WHERE key BETWEEN ? AND ? "
            "AND kind IN ('daily','sleep','hrv','heart_rate','activities') ORDER BY key,kind",
            ((start - timedelta(days=28)).isoformat(), end.isoformat()),
        )
        for kind, day, object_key, fetched in rows:
            if not re.fullmatch(r"v1/json/[0-9a-f]{64}", object_key):
                raise ValueError("Invalid JSON object reference")
            content = (root / "objects" / object_key).read_bytes()
            if hashlib.sha256(content).hexdigest() != object_key.rsplit("/", 1)[1]:
                raise ValueError("Report input checksum mismatch")
            signature.update(encode([kind, day, object_key, fetched]).encode())
            raw = json.loads(content)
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
                records = [("activity_list", day, raw)]
                records.extend(("activity", str(a["activityId"]), a) for a in raw)
            db.executemany(
                "INSERT INTO records VALUES(?,?,?,?)",
                [(k, d, encode(v), fetched) for k, d, v in records],
            )
        recent = (now.astimezone(zone).date() - timedelta(days=1)).isoformat()
        last = archive.execute(
            "SELECT max(fetched) FROM samples WHERE kind='daily' AND key>=?", (recent,)
        ).fetchone()[0]
        failures = [
            {"kind": k, "error": e}
            for k, e in archive.execute(
                "SELECT DISTINCT kind,error FROM jobs WHERE error IS NOT NULL"
            )
        ]
        result = packet(
            db,
            {
                "manifest": {
                    "snapshot": "personal-v1",
                    "sha256": signature.hexdigest(),
                    "last_success_at": last,
                    "report": {"failures": failures},
                },
                "database": str(path.resolve()),
                "checked_at": now.isoformat(),
            },
            period,
            now,
            zone,
        )
    result["freshness"] = {
        "source": "personal_api",
        "local_archive_checked_at": now.isoformat(),
        "recent_daily_summary_fetched_at": last,
        "collection_failures": failures,
        "report_inputs_sha256": signature.hexdigest(),
    }
    result["warnings"] = [
        w.replace("cloud sync", "recent daily summary collection").replace(
            "cloud checkpoint", "Personal API archive"
        )
        for w in result["warnings"]
    ]
    result["warnings"].append("All-day stress and breathing sample coverage is unavailable.")
    for row in result["target_days"] + result["baseline_days"]:
        row["telemetry"]["stress"] = row["telemetry"]["respiration"] = None
        row["record_sources"] = dict.fromkeys(row["record_sources"], "garmin_personal_api")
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
