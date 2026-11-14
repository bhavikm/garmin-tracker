"""Synthetic source-normalization checks; no real health data or credentials."""

import hashlib
import io
import json
import sqlite3
from datetime import UTC, datetime, timedelta
from zipfile import ZipFile

import pytest

from migration import dashboard_detail
from migration.dashboard_metrics import clock_hours, swim_detail


def test_clock_handles_midnight_and_refuses_to_guess_missing_timezone():
    daily = {
        "wellnessEndTimeGmt": "2026-10-05T13:00:00",
        "wellnessEndTimeLocal": "2026-10-06T00:00:00",
    }
    sleep = {"sleepStartTimestampGMT": "2026-10-04T13:30:00"}
    assert clock_hours(daily, sleep, "Start") == 24.5
    assert clock_hours({}, sleep, "Start") is None
    assert clock_hours({}, {"sleepStartTimestampLocal": "2026-10-04T23:30:00"}, "Start") == 23.5


def test_swim_active_pace_is_not_timer_pace_and_ambiguous_match_is_missing():
    start = "2026-10-01T02:00:00"
    activity = {"startTimeGMT": start, "activityType": {"typeKey": "lap_swimming"}}
    key = int(datetime.fromisoformat(start).replace(tzinfo=UTC).timestamp())
    session = {
        "sub_sport": "lap_swimming",
        "active_time": 500,
        "total_timer_time": 1300,
        "total_elapsed_time": 1500,
        "total_distance": 400,
        "pool_length": 50,
        "avg_swolf": 43,
    }
    result = swim_detail(activity, {key: [session]})
    assert result["active_pace_seconds_100m"] == 125
    assert result["rest_minutes"] == pytest.approx(1000 / 60)
    assert result["pool_length_m"] == 50
    assert swim_detail(activity, {key: [session, session]}) is None
    assert swim_detail(activity, {key + 1: [session]}) is None
    session["active_time"] = 2000
    assert swim_detail(activity, {key: [session]})["active_pace_seconds_100m"] is None


def test_hourly_cache_deduplicates_preserves_partial_and_keeps_sources_unchanged(
    tmp_path, monkeypatch
):
    imports, root = tmp_path / "imports", tmp_path / "local"
    imports.mkdir()
    root.mkdir()
    nested = io.BytesIO()
    with ZipFile(nested, "w") as z:
        z.writestr("monitor_1.fit", b"synthetic")
        z.writestr("monitor_2.fit", b"synthetic")
    archive = imports / "export.zip"
    with ZipFile(archive, "w") as z:
        z.writestr("nested.zip", nested.getvalue())
    original_zip = archive.read_bytes()
    path = root / "analysis.sqlite"
    with sqlite3.connect(path) as db:
        db.execute("CREATE TABLE export_files(path TEXT, message_counts TEXT)")
        db.executemany(
            "INSERT INTO export_files VALUES (?,?)",
            [(f"nested.zip!monitor_{i}.fit", '{"stress_level_mesgs": 40}') for i in (1, 2)],
        )
        db.execute("CREATE TABLE export_documents(path TEXT, payload TEXT)")
        db.execute(
            "INSERT INTO export_documents VALUES (?,?)",
            (
                "UDSFile_0.json",
                json.dumps(
                    [{"calendarDate": "2026-10-01", "wellnessEndTimeLocal": "2026-10-02T00:00:00"}]
                ),
            ),
        )
    original_db = path.read_bytes()
    ts = datetime(2026, 9, 30, 14, tzinfo=UTC)
    epoch = datetime(1989, 12, 31, tzinfo=UTC)
    messages = {
        "monitoring_info_mesgs": [
            {"timestamp": ts, "local_timestamp": (ts - epoch).total_seconds() + 36000}
        ],
        "stress_level_mesgs": [
            {"stress_level_time": ts + timedelta(days=d, minutes=i), "stress_level_value": i}
            for d in (0, 1)
            for i in range(20)
        ]
        + [{"stress_level_time": ts + timedelta(hours=2), "stress_level_value": -1}],
    }

    class FakeDecoder:
        def __init__(self, _):
            pass

        def read(self):
            return messages, []

    monkeypatch.setattr(dashboard_detail, "Decoder", FakeDecoder)
    metadata = {
        "database": str(path),
        "history": {"archive_sha256": hashlib.sha256(original_zip).hexdigest()},
    }
    dashboard_detail.build_hourly(metadata, root, imports)
    result = dashboard_detail.hourly_history(metadata, root)
    assert result["files"] == 2
    assert [(h["day"], h["n"], h["partial"]) for h in result["hours"]] == [
        ("2026-10-01", 20, False),
        ("2026-10-02", 20, True),
    ]
    assert archive.read_bytes() == original_zip
    assert path.read_bytes() == original_db
    assert "monitor_" not in json.dumps(result)
    assert dashboard_detail.cache_path(metadata, root).stat().st_mode & 0o777 == 0o600
    # A valid cache can be read again without the original archive.
    archive.unlink()
    dashboard_detail.build_hourly(metadata, root, imports)
    with pytest.raises(ValueError):
        dashboard_detail.build_hourly({}, root, imports)
