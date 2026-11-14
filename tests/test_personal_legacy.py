import hashlib
import json
import sqlite3
from contextlib import closing
from datetime import UTC, datetime
from zoneinfo import ZoneInfo

import pytest

from migration.convert import import_legacy
from personal_report import evidence
from personal_transfer import copy_archive, digest


def bundle(root):
    root.mkdir()
    (root / "offline-dashboard").mkdir()
    db_path = root / "source.sqlite"
    raw = b"original legacy response"
    sha = hashlib.sha256(raw).hexdigest()
    raw_key = f"raw/{sha[:2]}/{sha}.json.gz"
    (root / raw_key).parent.mkdir(parents=True)
    (root / raw_key).write_bytes(raw)
    with closing(sqlite3.connect(db_path)) as db:
        db.execute("CREATE TABLE records(kind,record_key,payload,fetched_at,raw_key)")
        db.execute("CREATE TABLE fit_files(raw_key)")
        db.execute(
            "INSERT INTO records VALUES(?,?,?,?,?)",
            (
                "daily",
                "2026-10-24",
                json.dumps(
                    {"totalSteps": 0, "_source": "garmin_account_export", "_export_partial": True}
                ),
                "2026-10-25T01:00:00Z",
                raw_key,
            ),
        )
        db.commit()
    files = {
        "snapshots/old.sqlite.gz": b"checkpoint",
        "imports/original.zip": b"export",
        "imports/history.sqlite.gz": b"history",
    }
    for name, data in files.items():
        (root / name).parent.mkdir(exist_ok=True)
        (root / name).write_bytes(data)
    manifest = {"last_success_at": "2026-10-25T01:00:00Z", "history": ["snapshots/old.sqlite.gz"]}
    history = {
        "original": "imports/original.zip",
        "snapshot": "imports/history.sqlite.gz",
        "archive_sha256": digest(root / "imports/original.zip"),
        "sha256": digest(root / "imports/history.sqlite.gz"),
    }
    (root / "state").mkdir()
    (root / "state/latest.json").write_text(json.dumps(manifest))
    (root / "imports/latest.json").write_text(json.dumps(history))
    meta = {
        "database": str(db_path),
        "database_sha256": digest(db_path),
        "manifest": manifest,
        "history": history,
    }
    (root / "offline-dashboard/current.json").write_text(json.dumps(meta))
    dashboard = {
        "days": [{"day": "2026-10-24", "steps": 0, "partial_metrics": ["steps"]}],
        "range": {"start": "2026-10-24", "end": "2026-10-24"},
        "activities": [],
        "fitness": [],
        "hourly": [],
    }
    (root / "offline-dashboard/dashboard.json").write_text(json.dumps(dashboard))
    return raw_key


def test_legacy_import_restores_originals_and_preserves_report_provenance(tmp_path):
    source = tmp_path / "legacy"
    raw = bundle(source)
    dest = tmp_path / "personal"
    assert import_legacy(source, dest)["days"] == 1
    backup = tmp_path / "backup"
    copy_archive(dest, backup)
    with closing(sqlite3.connect(backup / "archive.sqlite")) as db:
        key = db.execute("SELECT object FROM samples WHERE kind='legacy_archive'").fetchone()[0]
        manifest = json.loads((backup / "objects" / key).read_bytes())
        assert (backup / "objects" / manifest["files"][raw]).read_bytes() == (
            source / raw
        ).read_bytes()
    result = evidence(
        backup, "daily", datetime(2026, 10, 25, 1, tzinfo=UTC), ZoneInfo("Australia/Melbourne")
    )
    row = result["target_days"][0]
    assert row["steps"] == 0 and row["overnight_hrv_ms"] is None
    assert row["record_sources"]["daily"] == "garmin_account_export"
    assert "daily" in row["collected_before_day_end"]
    assert result["freshness"]["recent_daily_summary_fetched_at"] is None
    assert result["freshness"]["checked_r2_at"] is None
    with closing(sqlite3.connect(result["freshness"]["database"])) as db:
        assert db.execute("SELECT count(*) FROM records").fetchone()[0] == 1


def test_legacy_import_rejects_corrupt_original_before_publishing(tmp_path):
    source = tmp_path / "legacy"
    raw = bundle(source)
    (source / raw).write_bytes(b"corrupt")
    destination = tmp_path / "personal"
    with pytest.raises(ValueError, match="checksum"):
        import_legacy(source, destination)
    assert not destination.exists()


def test_personal_records_override_legacy_without_erasing_originals(tmp_path):
    source = tmp_path / "legacy"
    bundle(source)
    dest = tmp_path / "personal"
    import_legacy(source, dest)
    raw = json.dumps({"totalSteps": 123, "avgWakingRespirationValue": None}).encode()
    sha = hashlib.sha256(raw).hexdigest()
    key = "v1/json/" + sha
    (dest / "objects" / key).write_bytes(raw)
    with closing(sqlite3.connect(dest / "archive.sqlite")) as db:
        db.execute("INSERT INTO originals VALUES(?,?,?)", (key, sha, len(raw)))
        db.execute(
            "INSERT INTO samples VALUES(?,?,?,?,?)",
            ("daily", "2026-10-24", "2026-10-25T02:00:00Z", key, "{}"),
        )
        db.commit()
    result = evidence(
        dest, "daily", datetime(2026, 10, 25, 3, tzinfo=UTC), ZoneInfo("Australia/Melbourne")
    )
    row = result["target_days"][0]
    assert row["steps"] == 123
    assert row["record_sources"]["daily"] == "garmin_personal_api"
    assert "daily" not in row["collected_before_day_end"]
    assert row["waking_respiration"] is None
    assert row["telemetry"]["respiration"] is None
    assert (source / "source.sqlite").exists()
