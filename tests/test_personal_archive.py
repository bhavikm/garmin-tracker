import hashlib
import json
import sqlite3
from datetime import UTC, datetime
from pathlib import Path
from zoneinfo import ZoneInfo

import pytest

from personal_report import evidence
from personal_transfer import SCHEMA, copy_archive


def archive_at(root):
    root.mkdir()
    db = sqlite3.connect(root / "archive.sqlite")
    db.executescript(SCHEMA.read_text())
    raw = json.dumps({"totalSteps": 0, "avgWakingRespirationValue": 12}).encode()
    sha = hashlib.sha256(raw).hexdigest()
    key = "v1/json/" + sha
    path = root / "objects" / key
    path.parent.mkdir(parents=True)
    path.write_bytes(raw)
    db.execute("INSERT INTO originals VALUES (?,?,?)", (key, sha, len(raw)))
    db.execute("INSERT INTO revisions VALUES ('daily','2026-10-24',?)", (key,))
    db.execute(
        "INSERT INTO samples VALUES ('daily','2026-10-24','2026-10-25T07:00:00Z',?,'{}')", (key,)
    )
    db.commit()
    db.close()
    return path


def test_portable_restore_and_offline_report(tmp_path):
    archive = tmp_path / "source"
    archive_at(archive)
    (archive / "settings.env").write_text("GARMIN_PERSONAL_API_KEY=synthetic")
    backup = tmp_path / "restore"
    copy_archive(archive, backup)
    assert not (backup / "settings.env").exists()
    with pytest.raises(ValueError, match="new destination"):
        copy_archive(archive, backup)
    result = evidence(
        backup, "daily", datetime(2026, 10, 26, 1, tzinfo=UTC), ZoneInfo("America/Los_Angeles")
    )
    day = result["target_days"][0]
    assert day["day"] == "2026-10-24" and day["steps"] == 0
    assert day["overnight_hrv_ms"] is None and day["telemetry"]["stress"] is None
    assert result["freshness"]["source"] == "personal_api"


def test_corrupt_backup_never_exposes_partial_target(tmp_path):
    archive = tmp_path / "source"
    file = archive_at(archive)
    file.write_bytes(b"corrupt")
    dest = tmp_path / "restore"
    with pytest.raises(ValueError, match="checksum"):
        copy_archive(archive, dest)
    assert not dest.exists()


def test_restore_cloud_import_guard_and_readback(tmp_path, monkeypatch):
    import personal_transfer as transfer

    archive = tmp_path / "source"
    archive_at(archive)
    config = tmp_path / "destination.json"
    config.write_text('{"triggers":{"crons":[]}}')
    target = sqlite3.connect(":memory:")
    target.executescript(SCHEMA.read_text())

    def control(_config, *args, capture=False):
        if "--command" in args:
            row = target.execute(args[args.index("--command") + 1]).fetchone()
            return json.dumps([{"results": [{"n": row[0]}]}])
        if "--file" in args:
            target.executescript(Path(args[args.index("--file") + 1]).read_text())
        else:
            Path(args[args.index("--output") + 1]).write_text(
                "\n".join(line for line in target.iterdump() if line.startswith("INSERT INTO"))
            )
        return ""

    monkeypatch.setattr(transfer, "wrangler", control)
    monkeypatch.setattr(transfer, "transfer_objects", lambda *args: None)
    transfer.restore_cloud(archive, config)
    assert target.execute("SELECT count(*) FROM samples").fetchone()[0] == 1
    with pytest.raises(ValueError, match="must be empty"):
        transfer.restore_cloud(archive, config)
    target.close()


@pytest.mark.parametrize("platform", ["darwin", "linux"])
def test_daily_scheduler_installs_one_calendar_trigger(tmp_path, monkeypatch, platform):
    import plistlib
    import subprocess

    import setup_personal as setup

    monkeypatch.setattr(setup.sys, "platform", platform)
    monkeypatch.setattr(setup.Path, "home", lambda: tmp_path)
    monkeypatch.setattr(setup, "NODE", "/usr/bin/node")
    monkeypatch.setattr(
        setup.subprocess, "run", lambda *args, **kw: subprocess.CompletedProcess([], 1)
    )
    commands = []
    monkeypatch.setattr(setup, "run", commands.append)
    setup.schedule()
    label = "org.garmin-personal.sync"
    if platform == "darwin":
        path = tmp_path / "Library/LaunchAgents" / (label + ".plist")
        job = plistlib.loads(path.read_bytes())
        assert job["StartCalendarInterval"] == {"Hour": 4, "Minute": 0}
        assert "RunAtLoad" not in job and "StartInterval" not in job
        assert job["ProgramArguments"][-1] == "daily-sync"
        assert commands[0][1] == "bootstrap"
    else:
        directory = tmp_path / ".config/systemd/user"
        assert "OnCalendar=*-*-* 04:00:00" in (directory / (label + ".timer")).read_text()
        assert '"daily-sync"' in (directory / (label + ".service")).read_text()
        assert commands[-1][-1] == label + ".timer"

    commands.clear()
    monkeypatch.setattr(
        setup.subprocess, "run", lambda *a, **kw: subprocess.CompletedProcess([], 0)
    )
    setup.schedule("23:57")
    if platform == "darwin":
        assert plistlib.loads(path.read_bytes())["StartCalendarInterval"] == {
            "Hour": 23,
            "Minute": 57,
        }
        assert [cmd[1] for cmd in commands] == ["bootout", "bootstrap"]
    else:
        assert "OnCalendar=*-*-* 23:57:00" in (directory / (label + ".timer")).read_text()
        assert commands[-1] == ["systemctl", "--user", "restart", label + ".timer"]


@pytest.mark.parametrize("clock", ["00:00", "04:00", "23:59"])
def test_schedule_time_accepts_valid_clock(clock):
    from setup_personal import schedule_time

    assert schedule_time(clock) == clock


@pytest.mark.parametrize("clock", ["24:00", "12:60", "4am", "", "12:30:00"])
def test_schedule_time_rejects_invalid_clock(clock):
    import argparse

    from setup_personal import schedule_time

    with pytest.raises(argparse.ArgumentTypeError):
        schedule_time(clock)


def test_incremental_push_pull_and_retry(tmp_path, monkeypatch):
    import shutil
    from contextlib import closing

    import personal_sync as sync

    local, remote = tmp_path / "local", tmp_path / "remote"
    original = archive_at(local)
    remote.mkdir()
    config = tmp_path / "cloud.json"
    config.write_text(
        json.dumps(
            {
                "account_id": "a" * 32,
                "d1_databases": [{"binding": "DB", "database_id": "test"}],
                "r2_buckets": [{"binding": "ARCHIVE", "bucket_name": "test"}],
            }
        )
    )
    with closing(sqlite3.connect(remote / "archive.sqlite")) as db:
        db.executescript(SCHEMA.read_text())
        db.execute("INSERT INTO settings VALUES('recent','cloud-only')")
        db.commit()

    def export(_config, db, _dump):
        with closing(sqlite3.connect(remote / "archive.sqlite")) as cloud:
            cloud.backup(db)

    transfers = []

    def transfer(direction, _config, stage):
        with closing(sqlite3.connect(stage / "archive.sqlite")) as db:
            for (key,) in db.execute("SELECT object FROM originals"):
                source, dest = (stage, remote) if direction == "put" else (remote, stage)
                target = dest / "objects" / key
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(source / "objects" / key, target)
                transfers.append(direction)

    def execute(_config, *args):
        sql = Path(args[args.index("--file") + 1]).read_text()
        with closing(sqlite3.connect(remote / "archive.sqlite")) as db:
            db.executescript("BEGIN;" + sql + "COMMIT;")

    monkeypatch.setattr(sync, "export_index", export)
    monkeypatch.setattr(sync, "transfer_objects", transfer)
    monkeypatch.setattr(sync, "wrangler", execute)
    assert sync.sync_archive("push", local, config) == {
        "originals": 1,
        "samples": 1,
        "revisions": 1,
    }
    assert not any(sync.sync_archive("push", local, config).values())
    with closing(sqlite3.connect(remote / "archive.sqlite")) as db:
        db.execute(
            "UPDATE samples SET fetched='2026-10-26T00:00:00Z',display=?",
            ('{"note":"owner\'s value"}',),
        )
        db.commit()
    assert not any(sync.sync_archive("push", local, config).values())
    assert sync.sync_archive("pull", local, config)["samples"] == 1
    assert transfers == ["put"]
    fresh = tmp_path / "fresh"

    def interrupt(*args):
        transfer(*args)
        raise OSError("interrupted")

    monkeypatch.setattr(sync, "transfer_objects", interrupt)
    with pytest.raises(OSError, match="interrupted"):
        sync.sync_archive("pull", fresh, config)
    with closing(sqlite3.connect(fresh / "archive.sqlite")) as db:
        assert db.execute("SELECT count(*) FROM samples").fetchone() == (0,)
    monkeypatch.setattr(sync, "transfer_objects", transfer)
    assert sync.sync_archive("pull", fresh, config)["originals"] == 1
    assert (fresh / original.relative_to(local)).read_bytes() == original.read_bytes()
    with closing(sqlite3.connect(fresh / "archive.sqlite")) as db:
        assert db.execute("SELECT display FROM samples").fetchone() == (
            '{"note":"owner\'s value"}',
        )
        assert db.execute("SELECT count(*) FROM settings").fetchone() == (0,)
    assert not any(sync.sync_archive("pull", fresh, config).values())


@pytest.mark.parametrize("direction", ["push", "pull"])
def test_archive_sync_schedule_keeps_direction_paths_and_private_credentials(
    tmp_path, monkeypatch, direction
):
    import sys

    import personal_sync as sync

    root = tmp_path / "local"
    archive_at(root)
    config = tmp_path / "cfg.json"
    config.write_text(
        json.dumps(
            {
                "account_id": "a" * 32,
                "d1_databases": [{"binding": "DB", "database_id": "x"}],
                "r2_buckets": [{"binding": "ARCHIVE", "bucket_name": "test"}],
            }
        )
    )
    credentials = tmp_path / "private.json"
    credentials.write_text('{"CLOUDFLARE_API_TOKEN":"synthetic-only"}')
    credentials.chmod(0o600)
    monkeypatch.setenv("CLOUDFLARE_API_TOKEN", "")
    monkeypatch.setattr(sync, "NODE", "/usr/bin/node")
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "personal_sync.py",
            direction,
            "--local",
            str(root),
            "--config",
            str(config),
            "--schedule",
            "--schedule-time",
            "05:45",
            "--credentials-file",
            str(credentials),
        ],
    )
    saved = []
    monkeypatch.setattr(sync, "schedule", lambda at, **kw: saved.append((at, kw)))
    sync.main()
    at, job = saved[0]
    assert at == "05:45" and direction in job["label"]
    assert job["argv"][-7:] == [
        direction,
        "--local",
        str(root),
        "--config",
        str(config),
        "--credentials-file",
        str(credentials),
    ]
    assert "synthetic-only" not in " ".join(job["argv"])


def test_bucket_scoped_sync_roundtrip(tmp_path, monkeypatch):
    import io

    import personal_sync as sync

    boto3 = pytest.importorskip("boto3")
    store = {}

    class S3:
        def put_object(self, *, Bucket, Key, Body, ContentLength, IfNoneMatch):
            assert IfNoneMatch == "*" and Bucket == "garmin-fixture"
            store[Key] = Body.read()
            assert len(store[Key]) == ContentLength

        def get_object(self, *, Bucket, Key):
            assert Bucket == "garmin-fixture"
            data = store[Key]
            return {"Body": io.BytesIO(data), "ContentLength": len(data)}

    monkeypatch.setenv("GARMIN_SYNC_R2_ACCESS_KEY_ID", "fixture")
    monkeypatch.setenv("GARMIN_SYNC_R2_SECRET_ACCESS_KEY", "fixture")
    monkeypatch.setattr(boto3, "client", lambda *args, **kwargs: S3())
    config = tmp_path / "cfg.json"
    config.write_text(
        json.dumps(
            {
                "account_id": "a" * 32,
                "r2_buckets": [{"binding": "ARCHIVE", "bucket_name": "garmin-fixture"}],
            }
        )
    )
    stage = tmp_path / "stage"
    path = archive_at(stage)
    expected = path.read_bytes()
    sync.sync_objects("put", config, stage)
    path.unlink()
    sync.sync_objects("get", config, stage)
    assert path.read_bytes() == expected
