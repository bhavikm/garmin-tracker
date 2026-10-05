import gzip
import hashlib
import io
import json
import sqlite3
from datetime import date
from zipfile import ZipFile

import pytest
from botocore.exceptions import ClientError
from cryptography.fernet import Fernet, InvalidToken

from tracker import (
    DAILY,
    R2,
    Archive,
    collect,
    encode,
    planned_days,
    private_write,
    token_path,
    upload_tokens,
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
    def __init__(self):
        self.objects = {}
        self.client = self
        self.bucket = "test"
        self.reject_snapshot = False

    def get(self, key):
        content = self.objects.get(key)
        return content, hashlib.sha256(content).hexdigest() if content is not None else None

    def put(self, key, content, **conditions):
        _, etag = self.get(key)
        if conditions.get("IfNoneMatch") == "*" and etag is not None:
            raise ClientError({"Error": {"Code": "PreconditionFailed"}}, "PutObject")
        if "IfMatch" in conditions and conditions["IfMatch"] != etag:
            raise ClientError({"Error": {"Code": "PreconditionFailed"}}, "PutObject")
        if self.reject_snapshot and key.startswith("snapshots/"):
            raise ConnectionError("upload interrupted")
        self.objects[key] = content

    def delete_object(self, Bucket, Key):
        del self.objects[Key]


def report(n, failed=False):
    return {"run_id": str(n), "finished_at": str(n), "failures": ["failed"] if failed else []}


def test_cloud_restore_and_failed_publish_preserve_last_snapshot(archive, tmp_path):
    cloud = MemoryR2()
    archive.record("daily", "2026-10-04", {"totalSteps": 123})
    cloud.publish(archive, report(1))
    previous, etag = cloud.restore(tmp_path / "restore")
    with sqlite3.connect(tmp_path / "restore" / "analysis.sqlite") as db:
        assert db.execute("SELECT steps FROM daily_summary").fetchone() == (123,)
    before = cloud.objects["state/latest.json"]
    cloud.reject_snapshot = True
    with pytest.raises(ConnectionError):
        cloud.publish(archive, report(2), previous, etag)
    assert cloud.objects["state/latest.json"] == before


def test_stale_writer_cannot_replace_newer_manifest(archive):
    cloud = MemoryR2()
    cloud.publish(archive, report(1))
    raw, etag = cloud.get("state/latest.json")
    old = json.loads(raw)
    cloud.publish(archive, report(2), old, etag)
    with pytest.raises(ClientError):
        cloud.publish(archive, report(3), old, etag)
    assert json.loads(cloud.get("state/latest.json")[0])["report"]["run_id"] == "2"


def test_snapshot_retention_and_last_success(archive):
    cloud = MemoryR2()
    for i in range(10):
        raw, etag = cloud.get("state/latest.json")
        cloud.publish(archive, report(i, failed=(i == 9)), json.loads(raw) if raw else None, etag)
    manifest = json.loads(cloud.get("state/latest.json")[0])
    assert len(manifest["history"]) == 7
    assert len([k for k in cloud.objects if k.startswith("snapshots/")]) == 7
    assert manifest["last_success_at"] == "8"


def test_corrupt_snapshot_not_installed(archive, tmp_path):
    cloud = MemoryR2()
    cloud.publish(archive, report(1))
    cloud.objects["snapshots/1.sqlite.gz"] = b"corrupt"
    with pytest.raises(RuntimeError, match="checksum"):
        cloud.restore(tmp_path / "restore")
    assert not (tmp_path / "restore" / "analysis.sqlite").exists()


def test_tokens_encrypted_separately_and_can_rotate(tmp_path, monkeypatch):
    key = Fernet.generate_key()
    monkeypatch.setenv("TOKEN_ENCRYPTION_KEY", key.decode())
    cloud = MemoryR2()
    private_write(token_path(tmp_path), b'{"refresh_token":"private-session"}')
    upload_tokens(cloud, tmp_path)
    encrypted = cloud.get("auth/garmin_tokens.enc")[0]
    assert b"private-session" not in encrypted
    assert Fernet(key).decrypt(encrypted) == token_path(tmp_path).read_bytes()
    with pytest.raises(InvalidToken):
        Fernet(Fernet.generate_key()).decrypt(encrypted)
    private_write(token_path(tmp_path), b'{"refresh_token":"rotated"}')
    upload_tokens(cloud, tmp_path)
    assert b"rotated" in Fernet(key).decrypt(cloud.get("auth/garmin_tokens.enc")[0])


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
