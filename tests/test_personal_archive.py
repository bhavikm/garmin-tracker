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
