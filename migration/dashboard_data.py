"""Small, read-only dashboard projection of the validated local analysis cache."""

import contextlib
import json
from datetime import UTC, date, datetime
from pathlib import Path

from migration.dashboard_metrics import (
    EXTRA_METRICS,
    api_hourly,
    enrich_rows,
    fitness_updates,
    session_index,
    swim_detail,
)
from report_metrics import METRICS, TZ, daily_rows, number, read_db, timestamp

METRIC_DEFINITIONS = (
    ("steps", "Steps", "steps", "Movement", 0, "daily"),
    ("resting_hr_bpm", "Resting heart rate", "bpm", "Heart", 0, "daily"),
    ("stress", "Stress", "score", "Stress", 0, "daily"),
    ("sleep_hours", "Sleep duration", "h", "Sleep", 1, "sleep"),
    ("sleep_score", "Sleep score", "score", "Sleep", 0, "sleep"),
    ("overnight_hrv_ms", "Overnight HRV", "ms", "Recovery", 0, "hrv"),
    ("body_battery_high", "Body Battery high", "score", "Recovery", 0, "daily"),
    ("body_battery_low", "Body Battery low", "score", "Recovery", 0, "daily"),
    ("waking_respiration", "Waking respiration", "br/min", "Respiration", 1, "respiration"),
    ("sleep_respiration", "Sleep respiration", "br/min", "Respiration", 1, "respiration"),
) + EXTRA_METRICS
# Only streams used by the dashboard can establish its daily health date range.
HEALTH_KINDS = ("daily", "sleep", "hrv", "respiration", "heart_rate", "stress", "activity_list")


def _calendar_day(value):
    if not isinstance(value, str) or len(value) != 10:
        return None
    try:
        parsed = date.fromisoformat(value)
    except ValueError:
        return None
    return parsed if parsed.isoformat() == value else None


def _instant(value):
    if not isinstance(value, str):
        return None
    try:
        return timestamp(value)
    except ValueError:
        return None


def _source(value):
    return "export" if value == "garmin_account_export" else "api"


def _text(value):
    return value if isinstance(value, str) else None


def _activities(db):
    activities = []
    sessions = session_index(db)
    for key, text in db.execute("SELECT record_key,payload FROM records WHERE kind='activity'"):
        value = json.loads(text)
        if not isinstance(value, dict):
            continue
        local_start = value.get("startTimeLocal")
        day = _calendar_day(local_start[:10] if isinstance(local_start, str) else None)
        if day is None:
            continue
        sport = value.get("activityType")
        distance, duration = number(value.get("distance")), number(value.get("duration"))
        activities.append(
            {
                "id": str(key),
                "day": day.isoformat(),
                "name": _text(value.get("activityName")),
                "sport": _text(sport.get("typeKey")) if isinstance(sport, dict) else None,
                "distance_km": distance / 1000 if distance is not None else None,
                "duration_minutes": duration / 60 if duration is not None else None,
                "average_hr_bpm": number(value.get("averageHR"), minimum=1),
                "source": _source(value.get("_source")),
                "swim": swim_detail(value, sessions),
            }
        )
    return sorted(activities, key=lambda row: (row["day"], row["id"]), reverse=True)


def build_payload(metadata, now=None):
    """Return display values only; never include credentials, paths, or raw records.

    The caller is responsible for refreshing the cache and disclosing refresh errors.
    This function opens the selected validated database in SQLite read-only mode.
    """
    now = now or datetime.now(UTC)
    if now.tzinfo is None:
        now = now.replace(tzinfo=UTC)
    definitions = [
        dict(zip(("key", "label", "unit", "category", "decimals", "source_kind"), values))
        for values in METRIC_DEFINITIONS
    ]
    with contextlib.closing(read_db(Path(metadata["database"]))) as db:
        placeholders = ",".join("?" for _ in HEALTH_KINDS)
        dates = {
            day
            for (key,) in db.execute(
                f"SELECT DISTINCT record_key FROM records WHERE kind IN ({placeholders})",
                HEALTH_KINDS,
            )
            if (day := _calendar_day(key)) is not None
        }
        activities = _activities(db)
        dates.update(date.fromisoformat(row["day"]) for row in activities)
        dates.update(date.fromisoformat(row["day"]) for row in fitness_updates(db))
        start, end = (min(dates), max(dates)) if dates else (None, None)
        rows = daily_rows(db, start, end) if dates else []
        fitness, changes = enrich_rows(db, rows)
        hourly = api_hourly(db)

    days = []
    for row in rows:
        partial = set(row["collected_before_day_end"])
        sync = _instant(row["source_last_watch_sync_utc"])
        days.append(
            {
                "day": row["day"],
                **{metric["key"]: row[metric["key"]] for metric in definitions},
                "partial_metrics": [
                    metric["key"]
                    for metric in definitions
                    if row.get("metric_source_kinds", {}).get(metric["key"], metric["source_kind"])
                    in partial
                    and row[metric["key"]] is not None
                ],
                "sources": {
                    metric["key"]: _source(
                        row["record_sources"].get(
                            row.get("metric_source_kinds", {}).get(
                                metric["key"], metric["source_kind"]
                            )
                        )
                    )
                    for metric in definitions
                    if row[metric["key"]] is not None
                },
                "telemetry": row["telemetry"],
                "wear": row["wear"],
                "sleep_quality": row["sleep_quality"],
                "methods": row["methods"],
                "quality": {
                    metric["key"]: (
                        row["wear"]["state"]
                        if metric["source_kind"] == "daily"
                        else row["sleep_quality"]
                        if row.get("metric_source_kinds", {}).get(
                            metric["key"], metric["source_kind"]
                        )
                        in {"sleep", "hrv"}
                        else "unknown"
                    )
                    for metric in definitions
                    if row[metric["key"]] is not None
                },
                "watch_sync_at": sync.isoformat() if sync else None,
                "activity_list_fetched": row["activity_list_fetched"]
                and row["activity_count"] is not None,
                "activity_list_count": row["activity_count"],
                "activity_list_partial": "activity_list" in partial,
            }
        )

    manifest = metadata.get("manifest") or {}
    report = manifest.get("report") or {}
    failures = report.get("failures") or []
    failure_count = len(failures) if isinstance(failures, (list, dict, tuple)) else 0
    checked = _instant(metadata.get("checked_at"))
    last_success = _instant(manifest.get("last_success_at"))
    age = (now - last_success).total_seconds() / 3600 if last_success else None
    stale = age is None or age > 36
    warnings = []
    if stale:
        warnings.append("No successful cloud collection within 36 hours; cached data may be stale.")
    if failure_count:
        warnings.append(
            "The latest cloud checkpoint has collection failures; coverage may be incomplete."
        )
    if not days:
        warnings.append(
            "No supported dated health or activity records are available in this cache."
        )
    elif any(row[key] is None for row in days for key in METRICS):
        warnings.append("Some dates or metrics are missing. Missing values are not zeros.")
    if any(row["partial_metrics"] for row in days):
        warnings.append(
            "Some values were collected before day-end or cover a partial export period. "
            "Collection after day-end does not prove continuous sensor wear."
        )
    if any("export" in row["sources"].values() for row in days):
        warnings.append(
            "Historical export summaries may have no expanded telemetry; absent telemetry "
            "does not mean zero sensor wear. Export availability is not a watch-sync time."
        )
    if any(row["sources"].get("overnight_hrv_ms") == "export" for row in days):
        warnings.append(
            "Historical export HRV dates were inferred from nearby sleep records; "
            "they are less authoritative than explicit Garmin calendar dates."
        )
    return {
        "timezone": str(TZ),
        "today": now.astimezone(TZ).date().isoformat(),
        "range": {
            "start": start.isoformat() if start else None,
            "end": end.isoformat() if end else None,
        },
        "metrics": definitions,
        "days": days,
        "activities": activities,
        "fitness": [{"day": r["day"], "value": r["value"], "source": r["source"]} for r in fitness],
        "method_changes": changes,
        "hourly": hourly,
        "freshness": {
            "checked_at": checked.isoformat() if checked else None,
            "cloud_last_success_at": last_success.isoformat() if last_success else None,
            "cloud_success_age_hours": age,
            "stale": stale,
            "collection_failures": failure_count,
        },
        "warnings": warnings,
    }
