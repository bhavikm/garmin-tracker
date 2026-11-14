"""Additional read-only metric projections; no source records are altered."""

import json
import statistics
from collections import defaultdict
from datetime import UTC, date, datetime, timedelta

from report_metrics import TZ, number, timestamp

EXTRA_METRICS = (
    ("bedtime_hour", "Bedtime", "clock", "Sleep", 1, "sleep"),
    ("wake_hour", "Wake time", "clock", "Sleep", 1, "sleep"),
    ("moderate_minutes", "Moderate activity", "min", "Movement", 0, "daily"),
    ("vigorous_minutes", "Vigorous activity", "min", "Movement", 0, "daily"),
    ("intensity_minutes", "Weighted intensity", "min", "Movement", 0, "daily"),
    ("awake_stress", "Awake stress", "score", "Stress", 0, "daily"),
    ("sleep_stress", "Sleep stress", "score", "Sleep", 1, "sleep"),
    ("vo2_max", "Estimated VO₂ max", "ml/kg/min", "Fitness", 1, "training"),
)


def instant(value):
    try:
        if isinstance(value, (int, float)) and not isinstance(value, bool):
            return datetime.fromtimestamp(value / 1000, UTC)
        return timestamp(value) if isinstance(value, str) else None
    except (ValueError, OverflowError, OSError):
        return None


def has_table(db, name):
    return bool(
        db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (name,)).fetchone()
    )


def clock_hours(daily, sleep, key):
    """Use explicit source local time, or its recorded UTC offset; never guess travel time."""
    local = instant(sleep.get(f"sleep{key}TimestampLocal"))
    if local is None:
        utc = instant(sleep.get(f"sleep{key}TimestampGMT"))
        end_local = instant(daily.get("wellnessEndTimeLocal"))
        end_utc = instant(daily.get("wellnessEndTimeGmt"))
        if utc is None or end_local is None or end_utc is None:
            return None
        offset = end_local - end_utc
        if not -12 <= offset.total_seconds() / 3600 <= 14:
            return None
        local = utc + offset
    value = local.hour + local.minute / 60
    # Unwrap around noon so 23:30 and 00:30 average to midnight, not noon.
    return value + 24 if key == "Start" and value < 12 else value


def fitness_updates(db):
    """Only dated estimates, never carry the last training response forward as new data."""
    updates = {}

    def add(row, source, fetched=None):
        if not isinstance(row, dict):
            return
        day = str(row.get("calendarDate", ""))[:10]
        try:
            if date.fromisoformat(day).isoformat() != day:
                return
        except ValueError:
            return
        value = number(
            row.get("vo2MaxValue", row.get("vo2MaxPreciseValue")), minimum=1, maximum=100
        )
        if value is None:
            return
        order = str(row.get("updateTimestamp", row.get("timestamp", fetched or "")))
        old = updates.get(day)
        if old and (
            old["source"] == "api"
            and source != "api"
            or old["source"] == source
            and old["order"] > order
        ):
            return
        updates[day] = {
            "day": day,
            "value": value,
            "source": source,
            "order": order,
            "fetched": fetched,
        }

    if has_table(db, "export_documents"):
        for (raw,) in db.execute(
            "SELECT payload FROM export_documents WHERE path LIKE '%MetricsMaxMetData_%'"
        ):
            value = json.loads(raw)
            for row in value if isinstance(value, list) else []:
                add(row, "export")
    for raw, fetched in db.execute("SELECT payload,fetched_at FROM records WHERE kind='training'"):
        payload = json.loads(raw)
        root = (payload.get("mostRecentVO2Max") or {}) if isinstance(payload, dict) else {}
        generic = root.get("generic") if isinstance(root, dict) else None
        for row in generic if isinstance(generic, list) else [generic]:
            add(row, "api", fetched)
    return sorted(updates.values(), key=lambda r: r["day"])


def enrich_rows(db, rows):
    raw = {
        (k, d): json.loads(p)
        for k, d, p in db.execute(
            "SELECT kind,record_key,payload FROM records WHERE kind IN ('daily','sleep')"
        )
    }
    updates = fitness_updates(db)
    by_day = {r["day"]: r for r in updates}
    precision_start = None
    changes = []
    last_battery = None
    for row in rows:
        day = row["day"]
        daily = raw.get(("daily", day), {})
        sleep = raw.get(("sleep", day), {}).get("dailySleepDTO") or {}
        moderate = number(daily.get("moderateIntensityMinutes"))
        vigorous = number(daily.get("vigorousIntensityMinutes"))
        awake = next(
            (
                v
                for v in (daily.get("allDayStress") or {}).get("aggregatorList", [])
                if v.get("type") == "AWAKE"
            ),
            {},
        )
        row.update(
            bedtime_hour=clock_hours(daily, sleep, "Start"),
            wake_hour=clock_hours(daily, sleep, "End"),
            moderate_minutes=moderate,
            vigorous_minutes=vigorous,
            intensity_minutes=moderate + 2 * vigorous
            if moderate is not None and vigorous is not None
            else None,
            awake_stress=number(awake.get("averageStressLevel"), maximum=100),
            sleep_stress=number(sleep.get("avgSleepStress"), maximum=100),
            vo2_max=by_day.get(day, {}).get("value"),
        )
        if row["vo2_max"] is not None:
            update = by_day[day]
            row["record_sources"]["training"] = (
                "garmin_account_export" if update["source"] == "export" else "garmin_api"
            )
            fetched = instant(update["fetched"])
            # Conservative date completion matches the main analysis normalizer.
            end = datetime.fromisoformat(day).replace(tzinfo=TZ) + timedelta(days=1)
            if (
                fetched is not None
                and fetched < end
                and "training" not in row["collected_before_day_end"]
            ):
                row["collected_before_day_end"].append("training")
        coverage = row.get("export_coverage") or {}
        off = number(coverage.get("stress_off_wrist_minutes"))
        valid = number(coverage.get("stress_valid_minutes"))
        wear = "unknown"
        if off is not None and valid is not None:
            wear = "limited" if off > 240 or valid < 600 else "observed"
        row["wear"] = {"state": wear, "off_wrist_minutes": off, "valid_stress_minutes": valid}
        row["sleep_quality"] = (
            "limited"
            if str(sleep.get("sleepWindowConfirmationType", "")).upper()
            in {"UNCONFIRMED", "OFF_WRIST"}
            else "unknown"
        )
        battery = number(
            (daily.get("bodyBattery") or {}).get(
                "bodyBatteryVersion", daily.get("bodyBatteryVersion")
            )
        )
        row["methods"] = {}
        if battery is not None:
            for key in ("body_battery_high", "body_battery_low"):
                row["methods"][key] = f"Body Battery v{battery:g}"
            if last_battery is not None and battery != last_battery:
                changes.append(
                    {
                        "day": day,
                        "metrics": ["body_battery_high", "body_battery_low"],
                        "label": f"Body Battery changed to version {battery:g}",
                    }
                )
            last_battery = battery
        resp = number(sleep.get("averageRespiration"), minimum=1)
        if resp is not None and resp % 1 and precision_start is None:
            precision_start = day
    if precision_start:
        changes.append(
            {
                "day": precision_start,
                "metrics": ["sleep_respiration"],
                "label": "Historical sleep respiration begins reporting decimal precision",
            }
        )
        for row in rows:
            row["methods"]["sleep_respiration"] = (
                "Decimal-era respiration"
                if row["day"] >= precision_start
                else "Integer-era respiration"
            )
    return updates, changes


def session_index(db):
    sessions = defaultdict(list)
    seen = set()
    for table in ("export_fit_summaries", "fit_messages"):
        if not has_table(db, table):
            continue
        for (raw,) in db.execute(f"SELECT payload FROM {table} WHERE message_type='session_mesgs'"):
            s = json.loads(raw)
            start = instant(s.get("start_time"))
            if start is None:
                continue
            identity = (
                start.isoformat(),
                s.get("sport"),
                s.get("sub_sport"),
                s.get("total_distance"),
                s.get("active_time"),
                s.get("total_timer_time"),
                s.get("total_elapsed_time"),
                s.get("pool_length"),
                s.get("avg_swolf"),
            )
            if identity in seen:
                continue
            seen.add(identity)
            sessions[int(start.timestamp())].append(s)
    return sessions


def swim_detail(activity, sessions):
    start = instant(activity.get("startTimeGMT"))
    if start is None or (activity.get("activityType") or {}).get("typeKey") != "lap_swimming":
        return None
    matches = [
        s for s in sessions.get(int(start.timestamp()), []) if s.get("sub_sport") == "lap_swimming"
    ]
    if len(matches) != 1:
        return None
    s = matches[0]
    distance, active = number(s.get("total_distance"), minimum=1), number(s.get("active_time"))
    timer, elapsed = number(s.get("total_timer_time")), number(s.get("total_elapsed_time"))
    if active is not None and any(v is not None and active > v + 1 for v in (timer, elapsed)):
        active = None
    return {
        "active_minutes": active / 60 if active is not None else None,
        "timer_minutes": timer / 60 if timer is not None else None,
        "elapsed_minutes": elapsed / 60 if elapsed is not None else None,
        "rest_minutes": (elapsed - active) / 60
        if active is not None and elapsed is not None and elapsed >= active
        else None,
        "active_pace_seconds_100m": active / distance * 100
        if active is not None and distance
        else None,
        "pool_length_m": number(s.get("pool_length"), minimum=1),
        "swolf": number(s.get("avg_swolf"), minimum=1),
        "source": "fit",
    }


def api_hourly(db):
    hours = []
    for day, raw, fetched in db.execute(
        "SELECT record_key,payload,fetched_at FROM records WHERE kind='stress'"
    ):
        p = json.loads(raw)
        if not isinstance(p, dict):
            continue
        local, utc = instant(p.get("startTimestampLocal")), instant(p.get("startTimestampGMT"))
        if local is None or utc is None:
            continue
        if not -12 <= (local - utc).total_seconds() / 3600 <= 14:
            continue
        groups = defaultdict(dict)
        for value in p.get("stressValuesArray") or []:
            if not isinstance(value, list) or len(value) < 2:
                continue
            ts, stress = instant(value[0]), number(value[1], maximum=100)
            if ts is not None and stress is not None:
                localtime = ts + (local - utc)
                if localtime.date().isoformat() == day:
                    groups[localtime.hour][ts] = stress
        end = datetime.fromisoformat(day).replace(tzinfo=TZ) + timedelta(days=1)
        partial = instant(fetched) is None or instant(fetched) < end
        for hour, values in groups.items():
            if len(values) >= 20:
                hours.append(
                    {
                        "day": day,
                        "hour": hour,
                        "value": statistics.median(values.values()),
                        "n": len(values),
                        "source": "api",
                        "partial": partial,
                    }
                )
    return hours
