import gzip
import hashlib
import io
import json
from datetime import UTC, date, datetime
from zipfile import ZipFile

import pytest

from migration.analysis import daily_rows, read_db, refresh
from migration.archive import Archive
from migration.bulk_import import (
    activity_payload,
    build,
    daily_payload,
    match_hrv_day,
    members,
    publish,
    sleep_payload,
)


def make_export(path):
    with ZipFile(path, "w") as z:
        z.writestr(
            "DI_CONNECT/UDSFile_test.json",
            json.dumps(
                [
                    {
                        "calendarDate": "2026-10-01",
                        "totalSteps": 1000,
                        "restingHeartRate": 58,
                        "currentDayRestingHeartRate": 61,
                        "wellnessEndTimeLocal": "2026-10-02T00:00:00.0",
                    },
                    {
                        "calendarDate": "2026-10-02",
                        "totalSteps": 2000,
                        "wellnessEndTimeLocal": "2026-10-02T14:00:00.0",
                    },
                ]
            ),
        )
        z.writestr(
            "DI_CONNECT/example_sleepData.json",
            json.dumps(
                [
                    {
                        "calendarDate": "2026-10-01",
                        "deepSleepSeconds": 3600,
                        "lightSleepSeconds": 18000,
                        "remSleepSeconds": 3600,
                        "sleepScores": {"overallScore": 80},
                    }
                ]
            ),
        )


def test_mapping_units_missingness_and_source_coverage():
    mapped = daily_payload(
        {
            "calendarDate": "2026-10-01",
            "restingHeartRate": 58,
            "currentDayRestingHeartRate": 61,
            "wellnessEndTimeLocal": "2026-10-02T00:00:00.0",
        }
    )
    assert mapped["restingHeartRate"] == 61
    assert mapped["averageStressLevel"] is None
    assert mapped["_export_partial"] is False
    assert daily_payload({"calendarDate": "2026-10-01"})["restingHeartRate"] is None
    assert sleep_payload({"deepSleepSeconds": 3600})["dailySleepDTO"]["sleepTimeSeconds"] is None
    activity = activity_payload(
        {"activityId": 1, "duration": 1482212.0, "distance": 40000, "startTimeLocal": 1790282577000}
    )
    assert activity["duration"] == 1482.212
    assert activity["distance"] == 400
    assert activity["startTimeLocal"] == "2026-09-24 20:42:57"


def test_nested_zip_path_validation():
    b = io.BytesIO()
    with ZipFile(b, "w") as z:
        z.writestr("../outside.json", "{}")
    with ZipFile(b) as z, pytest.raises(ValueError, match="Unsafe"):
        list(members(z))


def test_hrv_date_requires_a_unique_recent_sleep_end():
    sleeps = [(100000, "2026-01-01"), (186400, "2026-01-02")]
    times = [r[0] for r in sleeps]
    assert match_hrv_day(sleeps, times, 104000) == "2026-01-01"
    assert match_hrv_day(sleeps, times, 99999) is None
    assert match_hrv_day(sleeps, times, 130000) is None
    assert match_hrv_day([(100, "day1"), (200, "day2")], [100, 200], 300) is None


def test_import_and_refresh_keep_new_api_and_history_across_updates(tmp_path):
    export = tmp_path / "export.zip"
    history_root = tmp_path / "history"
    make_export(export)
    first = build(export, history_root, "2026-10-06T02:20:45+00:00")
    assert build(export, history_root, "2026-10-06T02:20:45+00:00") == first
    history = gzip.compress((history_root / "history.sqlite").read_bytes())
    sha = hashlib.sha256(history).hexdigest()
    key = f"imports/{first['archive_sha256']}/{sha}.sqlite.gz"
    history_manifest = {"snapshot": key, "sha256": sha}
    api = Archive(tmp_path / "api")
    api.record("daily", "2026-10-01", {"totalSteps": 9000})
    api_blob = api.snapshot()
    manifest = {
        "snapshot": "snapshots/test.sqlite.gz",
        "sha256": hashlib.sha256(api_blob).hexdigest(),
    }

    class Store:
        def get(self, name):
            return {
                "state/latest.json": json.dumps(manifest).encode(),
                "imports/latest.json": json.dumps(history_manifest).encode(),
                "snapshots/test.sqlite.gz": api_blob,
                key: history,
            }[name], "etag"

    store = Store()
    cache = tmp_path / "cache"
    now = datetime(2026, 10, 6, tzinfo=UTC)
    result = refresh(store, cache, now)
    assert result["history_rebuilt"]
    assert not refresh(store, cache, now)["history_rebuilt"]
    with read_db(cache / "analysis.sqlite") as db:
        rows = daily_rows(db, date(2026, 10, 1), date(2026, 10, 2))
        assert rows[0]["steps"] == 9000  # Live record wins, including its missing fields.
        assert rows[0]["sleep_hours"] == 7
        assert rows[1]["steps"] == 2000
        assert "daily" in rows[1]["collected_before_day_end"]
        assert db.execute("SELECT count(*) FROM export_documents").fetchone()[0] == 2
    api.record("daily", "2026-10-03", {"totalSteps": 3000})
    api_blob = api.snapshot()
    manifest["sha256"] = hashlib.sha256(api_blob).hexdigest()
    refresh(store, cache, now)
    with read_db(cache / "analysis.sqlite") as db:
        assert db.execute("SELECT count(*) FROM records WHERE kind='daily'").fetchone()[0] == 3
    before = (cache / "current.json").read_bytes()
    before_pointer = (cache / "analysis.sqlite").readlink()
    history_manifest["sha256"] = "0" * 64
    with pytest.raises(ValueError, match="History snapshot checksum"):
        refresh(store, cache, now)
    assert (cache / "current.json").read_bytes() == before
    assert (cache / "analysis.sqlite").readlink() == before_pointer
    api.db.close()


def test_publish_is_separate_from_live_collector_and_checks_readback(tmp_path):
    export, root = tmp_path / "export.zip", tmp_path / "history"
    make_export(export)
    build(export, root, "2026-10-06T02:20:45+00:00")

    class Store:
        def __init__(self):
            self.objects = {"state/latest.json": b"live checkpoint", "auth/token": b"unchanged"}
            self.corrupt = True

        def get(self, key):
            value = self.objects.get(key)
            if key.endswith("original.zip") and self.corrupt:
                return b"broken", "etag"
            return value, "etag" if value is not None else None

        def put(self, key, value, **conditions):
            assert key.startswith("imports/")
            if key == "imports/latest.json":
                assert conditions == {"IfNoneMatch": "*"}
            self.objects[key] = value

    store = Store()
    with pytest.raises(ValueError, match="read-back"):
        publish(store, export, root)
    assert "imports/latest.json" not in store.objects
    store.corrupt = False
    publish(store, export, root)
    assert store.objects["state/latest.json"] == b"live checkpoint"
    assert store.objects["auth/token"] == b"unchanged"
