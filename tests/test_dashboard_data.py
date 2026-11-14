import json
import sqlite3
from datetime import UTC, datetime

import pytest

from migration.analysis import METRICS
from migration.dashboard_data import METRIC_DEFINITIONS, build_payload

NOW = datetime(2026, 10, 5, 15, tzinfo=UTC)  # Already 6 October in Melbourne (AEDT).
COMPLETE = "2026-10-06T03:00:00+00:00"


@pytest.fixture
def cache(tmp_path):
    path = tmp_path / "private.sqlite"
    db = sqlite3.connect(path)
    db.execute(
        "CREATE TABLE records (kind TEXT, record_key TEXT, payload TEXT, fetched_at TEXT, "
        "PRIMARY KEY (kind,record_key))"
    )

    def add(kind, key, value, fetched=COMPLETE):
        with db:
            db.execute(
                "INSERT INTO records VALUES (?,?,?,?)", (kind, key, json.dumps(value), fetched)
            )

    metadata = {
        "database": str(path),
        "checked_at": NOW.isoformat(),
        "manifest": {"last_success_at": NOW.isoformat(), "report": {"failures": []}},
    }
    yield add, metadata
    db.close()


def test_calendar_gaps_and_melbourne_today(cache):
    add, metadata = cache
    add("daily", "2026-10-02", {"totalSteps": 1234})
    add("sleep", "2026-10-04", {"dailySleepDTO": {"sleepTimeSeconds": 27000}})
    add("unrelated", "2000-01-01", {"secret": "not a health date"})
    add("daily", "invalid", {"totalSteps": 456})
    payload = build_payload(metadata, NOW)
    assert payload["today"] == "2026-10-06"
    assert payload["timezone"] == "Australia/Melbourne"
    assert payload["range"] == {"start": "2026-10-02", "end": "2026-10-04"}
    assert [row["day"] for row in payload["days"]] == ["2026-10-02", "2026-10-03", "2026-10-04"]
    gap = payload["days"][1]
    assert all(gap[key] is None for key in METRICS)
    assert gap["partial_metrics"] == []
    assert gap["sources"] == {}
    assert payload["days"][2]["sleep_hours"] == 7.5


def test_extra_metrics_preserve_zeros_and_sleep_respiration_provenance(cache):
    add, metadata = cache
    add(
        "daily",
        "2026-10-05",
        {
            "moderateIntensityMinutes": 0,
            "vigorousIntensityMinutes": 12,
            "_source": "garmin_account_export",
            "_export_coverage": {"stress_valid_minutes": 800, "stress_off_wrist_minutes": 250},
            "allDayStress": {"aggregatorList": [{"type": "AWAKE", "averageStressLevel": 0}]},
        },
    )
    add(
        "sleep",
        "2026-10-05",
        {
            "_source": "garmin_account_export",
            "_export_partial": True,
            "dailySleepDTO": {
                "averageRespiration": 14.7,
                "avgSleepStress": 0,
                "sleepStartTimestampLocal": "2026-10-05T00:30:00",
                "sleepEndTimestampLocal": "2026-10-05T07:20:00",
            },
        },
    )
    row = build_payload(metadata, NOW)["days"][0]
    assert row["moderate_minutes"] == row["awake_stress"] == row["sleep_stress"] == 0
    assert row["intensity_minutes"] == 24
    assert row["bedtime_hour"] == 24.5
    assert row["wake_hour"] == pytest.approx(7 + 1 / 3)
    assert row["sleep_respiration"] == 14.7
    assert row["sources"]["sleep_respiration"] == "export"
    assert "sleep_respiration" in row["partial_metrics"]
    assert row["quality"]["awake_stress"] == "limited"


def test_sparse_fitness_uses_estimate_date_not_collection_date(cache):
    add, metadata = cache
    estimate = {"mostRecentVO2Max": {"generic": {"calendarDate": "2026-09-20", "vo2MaxValue": 40}}}
    add("training", "2026-10-04", estimate)
    add("training", "2026-10-05", estimate)
    add("daily", "2026-10-05", {"totalSteps": 1, "moderateIntensityMinutes": 5})
    payload = build_payload(metadata, NOW)
    assert payload["range"]["start"] == "2026-09-20"
    assert payload["fitness"] == [{"day": "2026-09-20", "value": 40, "source": "api"}]
    assert sum(r["vo2_max"] is not None for r in payload["days"]) == 1
    assert payload["days"][-1]["intensity_minutes"] is None


def test_api_hourly_uses_recorded_local_offset_and_deduplicates_samples(cache):
    add, metadata = cache
    start = datetime(2026, 10, 4, 13, tzinfo=UTC).timestamp() * 1000
    samples = [[start + i * 60000, i] for i in range(20)]
    add(
        "stress",
        "2026-10-05",
        {
            "startTimestampGMT": "2026-10-04T13:00:00",
            "startTimestampLocal": "2026-10-05T00:00:00",
            "stressValuesArray": samples + samples + [[start + 3600000, -1]],
        },
    )
    assert build_payload(metadata, NOW)["hourly"] == [
        {
            "day": "2026-10-05",
            "hour": 0,
            "value": 9.5,
            "n": 20,
            "source": "api",
            "partial": False,
        }
    ]


def test_partial_flags_follow_each_metric_source(cache):
    add, metadata = cache
    add(
        "daily",
        "2026-10-05",
        {"totalSteps": 0, "averageStressLevel": 5, "lastSyncTimestampGMT": "2026-10-05T06:00:00"},
        "2026-10-05T09:00:00+00:00",
    )
    add("sleep", "2026-10-05", {"dailySleepDTO": {"sleepTimeSeconds": 28800}})
    add(
        "hrv",
        "2026-10-05",
        {
            "hrvSummary": {"lastNightAvg": 41},
            "_source": "garmin_account_export",
            "_export_partial": True,
        },
    )
    add(
        "respiration",
        "2026-10-05",
        {
            "avgWakingRespirationValue": 14,
            "avgSleepRespirationValue": 12,
            "_source": "garmin_account_export",
        },
    )
    row = build_payload(metadata, NOW)["days"][0]
    assert row["partial_metrics"] == ["steps", "stress", "overnight_hrv_ms"]
    assert row["sources"] == {
        "steps": "api",
        "stress": "api",
        "sleep_hours": "api",
        "overnight_hrv_ms": "export",
        "waking_respiration": "export",
        "sleep_respiration": "export",
    }
    assert row["watch_sync_at"] == "2026-10-05T06:00:00+00:00"


def test_real_zeros_preserved_and_invalid_numbers_are_missing(cache):
    add, metadata = cache
    add(
        "daily",
        "2026-10-05",
        {
            "totalSteps": 0,
            "averageStressLevel": 0,
            "restingHeartRate": 0,
            "bodyBatteryLowestValue": 0,
            "bodyBatteryHighestValue": 101,
        },
    )
    add(
        "sleep",
        "2026-10-05",
        {
            "dailySleepDTO": {"sleepTimeSeconds": 0, "sleepScores": {"overall": {"value": -1}}},
        },
    )
    add("hrv", "2026-10-05", {"hrvSummary": {"lastNightAvg": float("nan")}})
    add(
        "respiration",
        "2026-10-05",
        {
            "avgWakingRespirationValue": "14",
            "avgSleepRespirationValue": False,
        },
    )
    row = build_payload(metadata, NOW)["days"][0]
    assert [row[key] for key in ("steps", "stress", "body_battery_low")] == [0, 0, 0]
    assert all(row[key] is None for key in set(METRICS) - {"steps", "stress", "body_battery_low"})
    json.dumps(row, allow_nan=False)


def test_activities_are_normalized_once_and_extend_calendar_range(cache):
    add, metadata = cache
    activity = {
        "activityName": "Evening walk",
        "startTimeLocal": "2026-09-30 20:42:57",
        "activityType": {"typeKey": "walking"},
        "distance": 2500,
        "duration": 1800,
        "averageHR": 101,
        "_source": "garmin_account_export",
    }
    add("activity", "123", activity)
    add("activity_list", "2026-09-30", [activity])
    add("activity_list", "not-a-day", [])
    add("activity", "bad", {"startTimeLocal": "2026-02-30 12:00:00"})
    add("daily", "2026-10-02", {"totalSteps": 25})
    payload = build_payload(metadata, NOW)
    assert payload["range"] == {"start": "2026-09-30", "end": "2026-10-02"}
    assert payload["activities"] == [
        {
            "id": "123",
            "day": "2026-09-30",
            "name": "Evening walk",
            "sport": "walking",
            "distance_km": 2.5,
            "duration_minutes": 30,
            "average_hr_bpm": 101,
            "source": "export",
            "swim": None,
        }
    ]


def test_activity_list_coverage_preserves_empty_missing_and_partial(cache):
    add, metadata = cache
    add("activity_list", "2026-10-01", [])
    add("activity_list", "2026-10-02", {}, "2026-10-02T00:00:00+00:00")
    add("activity_list", "2026-10-03", [{"activityId": 1}], "2026-10-03T00:00:00+00:00")
    add("daily", "2026-10-04", {"totalSteps": 0})
    payload = build_payload(metadata, NOW)
    assert payload["range"] == {"start": "2026-10-01", "end": "2026-10-04"}
    rows = payload["days"]
    assert [row["activity_list_fetched"] for row in rows] == [True, False, True, False]
    assert [row["activity_list_count"] for row in rows] == [0, None, 1, None]
    assert [row["activity_list_partial"] for row in rows] == [False, True, True, False]
    assert not payload["activities"]  # List metadata must not invent normalized activities.


def test_activity_zero_distance_and_duration_are_not_missing(cache):
    add, metadata = cache
    add(
        "activity",
        "321",
        {
            "startTimeLocal": "2026-10-05 12:00:00",
            "distance": 0,
            "duration": 0,
            "averageHR": 0,
        },
    )
    row = build_payload(metadata, NOW)["activities"][0]
    assert row["distance_km"] == row["duration_minutes"] == 0
    assert row["average_hr_bpm"] is None
    assert row["source"] == "api"
    assert row["name"] is row["sport"] is None


def test_stale_failures_and_safe_metadata_projection(cache):
    add, metadata = cache
    add(
        "daily",
        "2026-10-05",
        {
            "totalSteps": 5000,
            "_source_path": "/private/account.json",
            "token": "sensitive-sentinel",
        },
    )
    metadata["manifest"].update(
        {
            "last_success_at": "2026-10-01T15:00:00+00:00",
            "snapshot": "private-snapshot-sentinel",
            "report": {"failures": [{"error": "credential-sentinel"}]},
        }
    )
    payload = build_payload(metadata, NOW)
    assert payload["freshness"] == {
        "checked_at": NOW.isoformat(),
        "cloud_last_success_at": "2026-10-01T15:00:00+00:00",
        "cloud_success_age_hours": 96,
        "stale": True,
        "collection_failures": 1,
    }
    text = json.dumps(payload)
    for private in (metadata["database"], "/private", "sentinel", "token"):
        assert private not in text
    assert any("collection failures" in warning for warning in payload["warnings"])


def test_telemetry_counts_are_preserved_without_raw_samples(cache):
    add, metadata = cache
    add("heart_rate", "2026-10-05", {"heartRateValues": [[1, 65], [2, -1], [3, 0]]})
    add("stress", "2026-10-05", {"stressValuesArray": [[1, 0], [2, 25], [3, -1]]})
    row = build_payload(metadata, NOW)["days"][0]
    assert row["telemetry"]["heart_rate"] == {"rows": 3, "usable": 1}
    assert row["telemetry"]["stress"] == {"rows": 3, "usable": 2}
    assert row["telemetry"]["respiration"] == {"rows": 0, "usable": 0}
    assert row["partial_metrics"] == []


def test_empty_cache_and_unknown_freshness_are_explicit(cache):
    _, metadata = cache
    metadata["manifest"] = {}
    metadata["checked_at"] = "invalid"
    payload = build_payload(metadata, NOW)
    assert payload["range"] == {"start": None, "end": None}
    assert payload["days"] == payload["activities"] == []
    assert payload["freshness"]["stale"] is True
    assert payload["freshness"]["cloud_success_age_hours"] is None
    assert payload["freshness"]["checked_at"] is None
    assert any("No supported dated" in warning for warning in payload["warnings"])


def test_freshness_threshold_is_strictly_more_than_36_hours(cache):
    _, metadata = cache
    metadata["manifest"]["last_success_at"] = "2026-10-04T03:00:00+00:00"
    assert build_payload(metadata, NOW)["freshness"]["stale"] is False
    metadata["manifest"]["last_success_at"] = "2026-10-04T02:59:59+00:00"
    assert build_payload(metadata, NOW)["freshness"]["stale"] is True


def test_database_is_unchanged_and_metric_contract_is_complete(cache):
    add, metadata = cache
    add("daily", "2026-10-05", {"totalSteps": 5000})
    from pathlib import Path

    path = Path(metadata["database"])
    original = path.read_bytes()
    payload = build_payload(metadata, NOW)
    assert path.read_bytes() == original
    assert [metric["key"] for metric in payload["metrics"]] == [m[0] for m in METRIC_DEFINITIONS]
    assert all(
        set(metric) == {"key", "label", "unit", "category", "decimals", "source_kind"}
        for metric in payload["metrics"]
    )
