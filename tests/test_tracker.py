import gzip
import hashlib
import io
import json
import sqlite3
from datetime import date
from zipfile import ZipFile

import pytest

import tracker
from tracker import (
    DAILY,
    R2,
    Archive,
    collect,
    encode,
    planned_days,
)


def test_proprietary_fit_numeric_fields_remain_serializable():
    assert json.loads(encode({"timestamp": "value", 22: {"known": 1, 42: 2}})) == {
        "timestamp": "value",
        "22": {"known": 1, "42": 2},
    }


@pytest.fixture
def archive(tmp_path):
    result = Archive(tmp_path / "data")
    yield result
    result.db.close()


def test_revised_day_updates_analysis_preserves_both_originals(archive):
    archive.record("daily", "2026-10-04", {"totalSteps": 100})
    archive.record("daily", "2026-10-04", {"totalSteps": 200})
    archive.record("daily", "2026-10-04", {"totalSteps": 200})
    assert archive.db.execute("SELECT steps FROM daily_summary").fetchone() == (200,)
    blobs = list((archive.root / "raw").rglob("*.json.gz"))
    assert len(blobs) == 2
    assert {json.loads(gzip.decompress(p.read_bytes()))["totalSteps"] for p in blobs} == {100, 200}


def test_backfill_retries_holes_but_always_refreshes_recent(archive):
    archive.complete("daily", "2026-09-01")
    archive.complete("daily", "2026-09-03")
    archive.complete("daily", "2026-10-05")
    planned = planned_days(archive, "daily", date(2026, 9, 1), date(2026, 10, 5), 2)
    assert planned[-2:] == ["2026-09-02", "2026-09-04"]
    assert "2026-10-05" in planned
    assert len(planned) == 9


class FakeGarmin:
    def __init__(self):
        self.fail = True

    def __getattr__(self, name):
        assert name in DAILY.values()

        def endpoint(day):
            if name == "get_sleep_data" and self.fail:
                raise ConnectionError("SECRET must not appear in logs")
            if name == "get_hrv_data":
                return None
            return {"totalSteps": 100}

        return endpoint

    def get_activities_by_date(self, start, end):
        return []


def test_partial_failure_retains_other_streams_and_retries(archive, capsys):
    client = FakeGarmin()
    day = date(2026, 10, 4)
    report = collect(archive, client, day, day, delay=0)
    assert len(report["failures"]) == 1
    assert "SECRET" not in capsys.readouterr().err
    assert not archive.db.execute("SELECT 1 FROM completed WHERE kind='sleep'").fetchone()
    assert archive.db.execute("SELECT payload FROM records WHERE kind='hrv'").fetchone() == (
        "null",
    )
    client.fail = False
    assert not collect(archive, client, day, day, delay=0)["failures"]
    assert archive.db.execute("SELECT count(*) FROM records WHERE kind='daily'").fetchone() == (1,)


def test_rate_limit_stops_collection(archive):
    class GarminConnectTooManyRequestsError(Exception):
        pass

    class Limited(FakeGarmin):
        def __getattr__(self, name):
            def endpoint(day):
                raise GarminConnectTooManyRequestsError()

            return endpoint

    report = collect(archive, Limited(), date(2026, 10, 1), date(2026, 10, 4), delay=0)
    assert len(report["failures"]) == 1
    assert report["completed_days"] == {"daily": 0}


class MemoryR2(R2):
    def __init__(self, objects):
        self.objects = objects

    def get(self, key):
        content = self.objects.get(key)
        return content, hashlib.sha256(content).hexdigest() if content is not None else None


@pytest.fixture
def legacy_checkpoint(archive):
    archive.record("daily", "2026-10-04", {"totalSteps": 123})
    payload = archive.snapshot()
    key = "snapshots/final.sqlite.gz"
    manifest = {"snapshot": key, "sha256": hashlib.sha256(payload).hexdigest()}
    return MemoryR2({"state/latest.json": encode(manifest).encode(), key: payload})


def test_legacy_checkpoint_recovery_preserves_source(legacy_checkpoint, tmp_path):
    before = legacy_checkpoint.objects.copy()
    legacy_checkpoint.restore(tmp_path / "restore")
    with sqlite3.connect(tmp_path / "restore" / "analysis.sqlite") as db:
        assert db.execute("SELECT steps FROM daily_summary").fetchone() == (123,)
    assert legacy_checkpoint.objects == before


@pytest.mark.parametrize("failure", ["corrupt", "missing"])
def test_invalid_snapshot_not_installed(legacy_checkpoint, tmp_path, failure):
    if failure == "corrupt":
        legacy_checkpoint.objects["snapshots/final.sqlite.gz"] = b"corrupt"
    else:
        del legacy_checkpoint.objects["snapshots/final.sqlite.gz"]
    with pytest.raises(RuntimeError, match="checksum"):
        legacy_checkpoint.restore(tmp_path / "restore")
    assert not (tmp_path / "restore" / "analysis.sqlite").exists()


def test_missing_legacy_checkpoint_reports_recovery_error(tmp_path):
    with pytest.raises(RuntimeError, match="Legacy checkpoint state/latest.json is missing"):
        MemoryR2({}).restore(tmp_path / "restore")
    assert not (tmp_path / "restore").exists()


@pytest.mark.parametrize("command", ["cloud-sync", "bootstrap-cloud", "push-session"])
def test_retired_cloud_commands_fail_before_accessing_archive(command, monkeypatch, tmp_path):
    root = tmp_path / "unused"
    monkeypatch.setattr(tracker, "load_dotenv", lambda: None)
    monkeypatch.setattr("sys.argv", ["tracker.py", "--data-dir", str(root), command])
    with pytest.raises(SystemExit) as exc:
        tracker.main()
    assert exc.value.code == 2
    assert not root.exists()


def test_local_sync_remains_local(monkeypatch, tmp_path):
    root = tmp_path / "local"
    client = FakeGarmin()
    client.fail = False
    monkeypatch.setattr(tracker, "load_dotenv", lambda: None)
    monkeypatch.setattr(tracker, "login", lambda _: client)
    monkeypatch.setattr(
        tracker,
        "collect",
        lambda archive, client, start, end, batch: collect(
            archive, client, end, end, batch, delay=0
        ),
    )

    def unexpected_cloud_access():
        pytest.fail("Local sync must not create an R2 client")

    monkeypatch.setattr(tracker, "R2", unexpected_cloud_access)
    monkeypatch.setattr("sys.argv", ["tracker.py", "--data-dir", str(root), "sync"])
    assert tracker.main() == 0
    with sqlite3.connect(root / "analysis.sqlite") as db:
        assert db.execute("SELECT steps FROM daily_summary").fetchone() == (100,)


def test_zip_paths_never_extracted(archive, monkeypatch):
    calls = []
    monkeypatch.setattr(archive, "fit", lambda content, name: calls.append(name) or 1)
    buffer = io.BytesIO()
    with ZipFile(buffer, "w") as z:
        z.writestr("../../outside.fit", b"fake")
    assert archive.import_bytes(buffer.getvalue(), "test.zip") == 1
    assert calls == ["../../outside.fit"]
    assert not (archive.root.parent / "outside.fit").exists()


def test_invalid_fit_preserves_original_without_marking_imported(archive):
    with pytest.raises(ValueError):
        archive.fit(b"not-a-fit", "bad.fit")
    assert archive.db.execute("SELECT count(*) FROM fit_files").fetchone() == (0,)
    assert len(list((archive.root / "raw").rglob("*.fit"))) == 1
