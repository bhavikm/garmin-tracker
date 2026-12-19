import gzip
import hashlib
import json
import sqlite3
from datetime import UTC, date, datetime
from zoneinfo import ZoneInfo

import pytest

from migration.analysis import bounds, packet, read_db, refresh
from migration.archive import Archive


class ReadStore:
    def __init__(self, archive):
        blob = archive.snapshot()
        self.manifest = {
            "snapshot": "snapshots/test.sqlite.gz",
            "sha256": hashlib.sha256(blob).hexdigest(),
            "last_success_at": "2026-10-05T11:00:00+00:00",
            "report": {"failures": []},
        }
        self.blob = blob
        self.reads = []

    def get(self, key):
        self.reads.append(key)
        if key == "state/latest.json":
            return json.dumps(self.manifest).encode(), "etag"
        if key == "imports/latest.json":
            return None, None
        assert key == self.manifest["snapshot"]
        return self.blob, "etag"


@pytest.fixture
def source(tmp_path):
    archive = Archive(tmp_path / "source")
    yield archive
    archive.db.close()


def test_refresh_reuses_valid_snapshot_and_only_reads_data(source, tmp_path):
    source.record("daily", "2026-10-05", {"totalSteps": 6000})
    store = ReadStore(source)
    now = datetime(2026, 10, 6, tzinfo=UTC)
    root = tmp_path / "cache"
    first = refresh(store, root, now)
    second = refresh(store, root, now)
    assert first["downloaded"] is True
    assert second["downloaded"] is False
    assert store.reads == [
        "state/latest.json",
        "snapshots/test.sqlite.gz",
        "imports/latest.json",
        "state/latest.json",
        "imports/latest.json",
    ]
    with read_db(root / "analysis.sqlite") as db:
        assert db.execute("SELECT steps FROM daily_summary").fetchone()[0] == 6000
        with pytest.raises(sqlite3.OperationalError, match="readonly"):
            db.execute("DELETE FROM records")


def test_bad_snapshot_preserves_previous_cache(source, tmp_path):
    store = ReadStore(source)
    root = tmp_path / "cache"
    now = datetime.now(UTC)
    refresh(store, root, now)
    previous = (root / "current.json").read_bytes()
    previous_db = (root / "analysis.sqlite").read_bytes()
    store.manifest["sha256"] = "0" * 64
    with pytest.raises(ValueError, match="checksum"):
        refresh(store, root, now)
    assert (root / "current.json").read_bytes() == previous
    assert (root / "analysis.sqlite").read_bytes() == previous_db
    store.blob = gzip.compress(b"not sqlite")
    store.manifest["sha256"] = hashlib.sha256(store.blob).hexdigest()
    with pytest.raises(sqlite3.DatabaseError):
        refresh(store, root, now)
    assert (root / "current.json").read_bytes() == previous
    assert (root / "analysis.sqlite").read_bytes() == previous_db


def test_cache_corruption_is_repaired(source, tmp_path):
    store = ReadStore(source)
    root = tmp_path / "cache"
    refresh(store, root, datetime.now(UTC))
    (root / "analysis.sqlite").write_bytes(b"broken")
    assert refresh(store, root, datetime.now(UTC))["downloaded"] is True


def test_calendar_windows_across_dst():
    assert bounds("daily", date(2026, 10, 5)) == (date(2026, 10, 4), date(2026, 10, 4))
    expected = (date(2026, 9, 28), date(2026, 10, 4))
    assert bounds("weekly", date(2026, 10, 5)) == expected
    assert bounds("weekly", date(2026, 10, 11)) == expected
    assert bounds("weekly", date(2026, 10, 12)) == (date(2026, 10, 5), date(2026, 10, 11))


def test_sunday_review_keeps_partial_sunday_separate_from_comparisons(source):
    for day in range(5, 12):
        source.record("daily", f"2026-10-{day:02}", {"totalSteps": 100 if day == 11 else 5000})
    source.db.execute("UPDATE records SET fetched_at='2026-10-11T01:00:00+00:00'")
    source.db.commit()
    metadata = {
        "checked_at": "2026-10-11T08:00:00+00:00",
        "database": "test",
        "manifest": ReadStore(source).manifest,
    }
    result = packet(
        source.db,
        metadata,
        "weekly",
        datetime(2026, 10, 11, 8, tzinfo=UTC),
        ZoneInfo("Australia/Melbourne"),
        include_sunday=True,
    )
    assert (result["target_start"], result["target_end"]) == ("2026-10-05", "2026-10-11")
    assert (result["baseline_start"], result["baseline_end"]) == ("2026-09-07", "2026-10-04")
    assert result["target_days"][-1]["steps"] == 100
    assert result["comparisons"]["steps"]["observed"]["n"] == 7
    completed = result["comparisons"]["steps"]["collected_after_day_end"]
    assert completed["n"] == 6
    assert completed["mean"] == 5000
    assert bounds("weekly", date(2026, 10, 12), include_sunday=True) == (
        date(2026, 10, 5),
        date(2026, 10, 11),
    )


def test_report_uses_yesterday_not_today_and_excludes_partial_baselines(source):
    for day in range(27, 31):
        source.record("daily", f"2026-09-{day}", {"totalSteps": 1000})
    for day in range(1, 7):
        source.record("daily", f"2026-10-{day:02}", {"totalSteps": 3000 if day == 5 else 1000})
    source.db.execute("UPDATE records SET fetched_at='2026-10-06T01:00:00+00:00'")
    source.db.commit()
    metadata = {
        "checked_at": "2026-10-06T02:00:00+00:00",
        "database": "test",
        "manifest": ReadStore(source).manifest,
    }
    result = packet(source.db, metadata, "daily", datetime(2026, 10, 6, 2, tzinfo=UTC))
    assert [r["day"] for r in result["target_days"]] == ["2026-10-05"]
    comparison = result["comparisons"]["steps"]
    assert comparison["prior_28_days"]["n"] == 8
    assert comparison["difference_from_baseline_median"] == 2000
    assert result["comparisons"]["sleep_hours"]["observed"]["n"] == 0
    assert result["comparisons"]["sleep_hours"]["observed"]["mean"] is None
    source.db.execute(
        "UPDATE records SET fetched_at='2026-09-27T01:00:00+00:00' "
        "WHERE record_key BETWEEN '2026-09-27' AND '2026-09-30'"
    )
    result = packet(source.db, metadata, "daily", datetime(2026, 10, 6, 2, tzinfo=UTC))
    assert result["comparisons"]["steps"]["comparison_available"] is False


def test_partial_target_and_stale_cloud_are_explicit(source):
    source.record("daily", "2026-10-05", {"totalSteps": 0, "averageStressLevel": -1})
    source.db.execute("UPDATE records SET fetched_at='2026-10-05T08:00:00+00:00'")
    source.db.commit()
    metadata = {
        "checked_at": "2026-10-06T02:00:00+00:00",
        "database": "test",
        "manifest": ReadStore(source).manifest,
    }
    metadata["manifest"]["last_success_at"] = "2026-10-01T00:00:00+00:00"
    result = packet(source.db, metadata, "daily", datetime(2026, 10, 6, 2, tzinfo=UTC))
    row = result["target_days"][0]
    assert row["steps"] == 0  # Genuine zero preserved; marker -1 is missing.
    assert row["stress"] is None
    assert row["activity_count"] is None  # No response is different from an empty list.
    assert row["collected_before_day_end"] == ["daily"]
    assert result["comparisons"]["steps"]["collected_after_day_end"]["n"] == 0
    assert any("36 hours" in warning for warning in result["warnings"])


def test_sleep_respiration_fallback_uses_sleep_partial_status_for_reports(source):
    for day in range(1, 10):
        source.record(
            "sleep",
            f"2026-10-{day:02}",
            {
                "_source": "garmin_account_export",
                "_export_partial": day in {1, 9},
                "dailySleepDTO": {"averageRespiration": 14 if day < 9 else 16},
            },
        )
    source.db.execute("UPDATE records SET fetched_at='2026-10-10T01:00:00+00:00'")
    source.db.commit()
    metadata = {
        "checked_at": "2026-10-10T02:00:00+00:00",
        "database": "test",
        "manifest": ReadStore(source).manifest,
    }
    result = packet(source.db, metadata, "daily", datetime(2026, 10, 10, 2, tzinfo=UTC))
    c = result["comparisons"]["sleep_respiration"]
    assert c["observed"]["mean"] == 16
    assert c["collected_after_day_end"]["n"] == 0
    assert c["prior_28_days"]["n"] == 7
    assert c["difference_from_baseline_median"] is None
