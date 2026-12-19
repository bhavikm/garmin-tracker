"""Shared, offline daily/weekly evidence calculations for both archive formats."""

import json
import math
import os
import sqlite3
import statistics
from datetime import UTC, date, datetime, time, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

PROJECT = Path(__file__).resolve().parent


def configured_zone(
    project=PROJECT, environ=os.environ, localtime=Path("/etc/localtime"), *, root=None
):
    """Return the owner's calendar timezone.

    Order: ``GARMIN_TIMEZONE`` in the environment, then ``data/personal/settings.env``, then
    ``.env``, then the system timezone, then UTC. Calendar dates and report windows use it.
    """
    name = environ.get("GARMIN_TIMEZONE", "").strip()
    archive = root or project / "data/personal"
    receipt = archive / "sync-status.json"
    if not name and receipt.is_file() and not (archive / "settings.env").exists():
        name = json.loads(receipt.read_text()).get("timezone")
    for settings in (archive / "settings.env", project / ".env"):
        if name or not settings.is_file():
            continue
        for line in settings.read_text().splitlines():
            if line.startswith("GARMIN_TIMEZONE="):
                name = line.split("=", 1)[1].strip().strip("\"'")
                break
    if not name:
        try:
            name = str(localtime.resolve()).split("zoneinfo/", 1)[1]
        except (IndexError, OSError):
            name = "UTC"
    try:
        return ZoneInfo(name)
    except (ZoneInfoNotFoundError, ValueError):
        return ZoneInfo("UTC")


TZ = configured_zone()
METRICS = (
    "steps",
    "resting_hr_bpm",
    "stress",
    "sleep_hours",
    "sleep_score",
    "overnight_hrv_ms",
    "body_battery_high",
    "body_battery_low",
    "waking_respiration",
    "sleep_respiration",
)


def read_db(path):
    db = sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True)
    db.execute("PRAGMA query_only=ON")
    db.execute("PRAGMA trusted_schema=OFF")
    return db


def timestamp(value):
    if not value:
        return None
    result = datetime.fromisoformat(value)
    return result.replace(tzinfo=UTC) if result.tzinfo is None else result


def number(value, minimum=0, maximum=None):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    if not math.isfinite(value) or value < minimum or (maximum is not None and value > maximum):
        return None
    return value


def bounds(period, today, *, include_sunday=False):
    if period == "daily":
        end = today - timedelta(days=1)
        return end, end
    days_back = 0 if include_sunday and today.weekday() == 6 else today.weekday() + 1
    end = today - timedelta(days=days_back)
    return end - timedelta(days=6), end


def date_range(start, end):
    return [(start + timedelta(days=i)).isoformat() for i in range((end - start).days + 1)]


def daily_rows(db, start, end, zone=TZ):
    records = {}
    for kind, day, payload, fetched in db.execute(
        "SELECT kind,record_key,payload,fetched_at FROM records WHERE record_key BETWEEN ? AND ?",
        (start.isoformat(), end.isoformat()),
    ):
        records.setdefault(day, {})[kind] = (json.loads(payload), fetched)
    result = []
    for day in date_range(start, end):
        data = records.get(day, {})

        def payload(kind, data=data):
            value = data.get(kind, (None, None))[0]
            return value if isinstance(value, dict) else {}

        daily, sleep, hrv = payload("daily"), payload("sleep"), payload("hrv")
        dto = sleep.get("dailySleepDTO") or {}
        hrv_summary = hrv.get("hrvSummary") or {}
        respiration = payload("respiration")
        day_end = datetime.combine(date.fromisoformat(day) + timedelta(days=1), time(), zone)
        partial = [
            kind
            for kind, (_, fetched) in data.items()
            if timestamp(fetched) is None or timestamp(fetched) < day_end
        ]
        partial.extend(
            kind
            for kind, (value, _) in data.items()
            if isinstance(value, dict) and value.get("_export_partial") and kind not in partial
        )
        seconds = number(dto.get("sleepTimeSeconds"), minimum=1)
        score = (dto.get("sleepScores") or {}).get("overall") or {}
        sleep_respiration = number(respiration.get("avgSleepRespirationValue"), minimum=1)
        sleep_respiration_source = "respiration"
        if sleep_respiration is None:
            sleep_respiration = number(dto.get("averageRespirationValue"), minimum=1)
            if sleep_respiration is None:
                sleep_respiration = number(dto.get("averageRespiration"), minimum=1)
            sleep_respiration_source = "sleep"
        row = {
            "day": day,
            "steps": number(daily.get("totalSteps")),
            "resting_hr_bpm": number(daily.get("restingHeartRate"), minimum=1),
            "stress": number(daily.get("averageStressLevel"), maximum=100),
            "sleep_hours": seconds / 3600 if seconds is not None else None,
            "sleep_score": number(score.get("value"), maximum=100),
            "overnight_hrv_ms": number(hrv_summary.get("lastNightAvg"), minimum=1),
            "body_battery_high": number(daily.get("bodyBatteryHighestValue"), maximum=100),
            "body_battery_low": number(daily.get("bodyBatteryLowestValue"), maximum=100),
            "waking_respiration": number(respiration.get("avgWakingRespirationValue"), minimum=1),
            "sleep_respiration": sleep_respiration,
            "metric_source_kinds": {"sleep_respiration": sleep_respiration_source},
            "garmin_hrv_status": hrv_summary.get("status"),
            "garmin_hrv_baseline": hrv_summary.get("baseline"),
            "source_last_watch_sync_utc": daily.get("lastSyncTimestampGMT"),
            "fetched_at": {kind: fetched for kind, (_, fetched) in data.items()},
            "collected_before_day_end": sorted(partial),
            "missing_metrics": [],
            "telemetry": {},
            "record_sources": {
                kind: value.get("_source", "garmin_api")
                if isinstance(value, dict)
                else "garmin_api"
                for kind, (value, _) in data.items()
            },
            "export_coverage": daily.get("_export_coverage"),
        }
        for kind, field in (
            ("heart_rate", "heartRateValues"),
            ("stress", "stressValuesArray"),
            ("respiration", "respirationValuesArray"),
        ):
            series = payload(kind).get(field) or []
            valid = sum(
                number(v[1], minimum=0 if kind == "stress" else 1) is not None
                for v in series
                if isinstance(v, list) and len(v) > 1
            )
            row["telemetry"][kind] = {"rows": len(series), "usable": valid}
        row["missing_metrics"] = [key for key in METRICS if row[key] is None]
        row["activity_list_fetched"] = "activity_list" in data
        row["activity_count"] = (
            len(data["activity_list"][0])
            if isinstance(data.get("activity_list", (None,))[0], list)
            else None
        )
        result.append(row)
    return result


def stats(rows, key):
    values = [r[key] for r in rows if r[key] is not None]
    if not values:
        return {"n": 0, "mean": None, "median": None, "min": None, "max": None}
    return {
        "n": len(values),
        "mean": statistics.mean(values),
        "median": statistics.median(values),
        "min": min(values),
        "max": max(values),
    }


def packet(db, metadata, period, now, zone=TZ, *, include_sunday=False):
    start, end = bounds(period, now.astimezone(zone).date(), include_sunday=include_sunday)
    # Baseline never includes the target day/week or an arbitrary distant sample.
    baseline_start, baseline_end = start - timedelta(days=28), start - timedelta(days=1)
    target = daily_rows(db, start, end, zone)
    baseline = daily_rows(db, baseline_start, baseline_end, zone)
    comparisons = {}
    metric_sources = {
        "sleep_hours": "sleep",
        "sleep_score": "sleep",
        "overnight_hrv_ms": "hrv",
        "waking_respiration": "respiration",
        "sleep_respiration": "respiration",
    }
    for key in METRICS:
        source = metric_sources.get(key, "daily")
        # Keep partial values visible, but exclude them from baseline comparisons.
        measured = stats(target, key)
        completed_target = stats(
            [
                r
                for r in target
                if r.get("metric_source_kinds", {}).get(key, source)
                not in r["collected_before_day_end"]
            ],
            key,
        )
        reference = stats(
            [
                r
                for r in baseline
                if r.get("metric_source_kinds", {}).get(key, source)
                not in r["collected_before_day_end"]
            ],
            key,
        )
        enough = reference["n"] >= 7 and completed_target["n"] >= (1 if period == "daily" else 5)
        delta = (completed_target["mean"] - reference["median"]) if enough else None
        comparisons[key] = {
            "observed": measured,
            "collected_after_day_end": completed_target,
            "prior_28_days": reference,
            "comparison_available": enough,
            "difference_from_baseline_median": delta,
            "percent_difference": (
                100 * delta / reference["median"]
                if delta is not None and reference["median"]
                else None
            ),
        }
    activities = []
    for (payload_text,) in db.execute("SELECT payload FROM records WHERE kind='activity'"):
        activity = json.loads(payload_text)
        day = str(activity.get("startTimeLocal", ""))[:10]
        if start.isoformat() <= day <= end.isoformat():
            activities.append(
                {
                    "day": day,
                    "sport": (activity.get("activityType") or {}).get("typeKey"),
                    "distance_m": number(activity.get("distance")),
                    "duration_seconds": number(activity.get("duration")),
                    "average_hr_bpm": number(activity.get("averageHR"), minimum=1),
                }
            )
    manifest = metadata["manifest"]
    last_success = timestamp(manifest.get("last_success_at"))
    age = (now - last_success).total_seconds() / 3600 if last_success else None
    warnings = []
    if age is None or age > 36:
        warnings.append("No successful cloud sync within 36 hours; local data may be stale.")
    if manifest.get("report", {}).get("failures"):
        warnings.append("Latest cloud checkpoint contains collection failures; inspect coverage.")
    if any(row["collected_before_day_end"] for row in target):
        warnings.append("Some target responses were collected before that calendar day ended.")
    if any(row["missing_metrics"] for row in target):
        warnings.append("Some target metrics are missing; missing values are not zeros.")
    if any(not comparison["comparison_available"] for comparison in comparisons.values()):
        warnings.append(
            "Some personal comparisons lack enough complete observations; do not infer anomalies."
        )
    if any("garmin_account_export" in r["record_sources"].values() for r in target + baseline):
        warnings.append(
            "Some records come from the historical account export. Summary-only records "
            "do not establish continuous sensor coverage; absent telemetry is not zero. "
            "Source-period partial flags also exclude incomplete exported days."
        )
    return {
        "period": period,
        "timezone": str(zone),
        "generated_at": now.isoformat(),
        "target_start": start.isoformat(),
        "target_end": end.isoformat(),
        "baseline_start": baseline_start.isoformat(),
        "baseline_end": baseline_end.isoformat(),
        "freshness": {
            "checked_r2_at": metadata["checked_at"],
            "cloud_last_success_at": manifest.get("last_success_at"),
            "cloud_success_age_hours": age,
            "cloud_failures": manifest.get("report", {}).get("failures", []),
            "snapshot": manifest["snapshot"],
            "sha256": manifest["sha256"],
            "database": metadata["database"],
            "historical_export": metadata.get("history"),
        },
        "warnings": warnings,
        "target_days": target,
        "baseline_days": baseline,
        "comparisons": comparisons,
        "activities": activities,
        "interpretation": "Descriptive wearable estimates, not diagnoses. Date coverage and "
        "sensor coverage differ. Before/after-day-end is a collection check, not proof of full wear. "
        "Sleep uses Garmin's calendar date. Do not mix target and baseline periods. "
        "A higher HRV or step count is not automatically better. No alert thresholds are clinical.",
    }
