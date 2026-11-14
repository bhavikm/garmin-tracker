import gzip
import hashlib
import io
import json
import sqlite3
from zipfile import ZipFile

import pytest

from archive_io import encode
from migration import recover
from migration.archive import Archive
from migration.storage import R2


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


@pytest.mark.parametrize("command", ["login", "sync"])
def test_collection_commands_rejected_before_archive_access(command, monkeypatch, tmp_path):
    root = tmp_path / "unused"
    monkeypatch.setattr(recover, "load_dotenv", lambda *_: None)
    monkeypatch.setattr("sys.argv", ["migration.recover", "--data-dir", str(root), command])
    with pytest.raises(SystemExit) as exc:
        recover.main()
    assert exc.value.code == 2
    assert not root.exists()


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
