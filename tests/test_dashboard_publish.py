"""Publication failure boundaries; all storage and measurements are synthetic."""

import json
from datetime import UTC, datetime
from types import SimpleNamespace

import pytest

import cloud_sync
import dashboard_publish as publisher

NOW = datetime(2026, 10, 23, tzinfo=UTC)


class Store:
    bucket = "test-only"

    def __init__(self):
        self.data = {"state/latest.json": b'{"sha256":"source"}'}
        self.writes = []
        self.deletes = []
        self.client = self
        self.corrupt = False
        self.reject_pointer = False

    def get(self, key):
        value = self.data.get(key)
        if self.corrupt and key.startswith("dashboard/snapshots/"):
            value = b"corrupt"
        return value, '"previous-etag"' if value is not None else None

    def put(self, key, content, **kwargs):
        if key == publisher.LATEST and self.reject_pointer:
            raise RuntimeError("Conditional write rejected")
        self.writes.append((key, kwargs))
        self.data[key] = content

    def delete_object(self, Bucket, Key):
        assert Bucket == self.bucket
        self.deletes.append(Key)
        self.data.pop(Key, None)


@pytest.fixture
def prepared(monkeypatch):
    metadata = {"manifest": {"sha256": "source"}}
    body = b'{"days":[{"steps":null},{"steps":0}],"delivery":{"mode":"cloud"}}'
    monkeypatch.setattr(publisher, "prepare", lambda *_: (metadata, body, None))
    return Store(), metadata, body


def test_publication_writes_dashboard_only_and_commits_pointer_last(prepared, tmp_path):
    store, _, body = prepared
    manifest = publisher.publish(store, tmp_path, NOW)
    assert store.data[manifest["snapshot"]] == body
    assert [key for key, _ in store.writes] == [manifest["snapshot"], publisher.LATEST]
    assert store.writes[-1][1]["IfNoneMatch"] == "*"
    assert all(key.startswith("dashboard/") for key, _ in store.writes)
    assert store.data["state/latest.json"] == b'{"sha256":"source"}'


@pytest.mark.parametrize("failure", ["corrupt", "reject_pointer"])
def test_failed_publication_keeps_previous_view_and_never_prunes(prepared, tmp_path, failure):
    store, _, _ = prepared
    old = b'{"history":[],"snapshot":"old"}'
    store.data[publisher.LATEST] = old
    setattr(store, failure, True)
    with pytest.raises(RuntimeError):
        publisher.publish(store, tmp_path, NOW)
    assert store.data[publisher.LATEST] == old
    assert not store.deletes


def test_source_change_prevents_publication(prepared, tmp_path):
    store, _, _ = prepared
    store.data["state/latest.json"] = b'{"sha256":"newer"}'
    with pytest.raises(RuntimeError, match="Archive changed"):
        publisher.publish(store, tmp_path, NOW)
    assert not store.writes


def test_history_arrival_also_prevents_stale_publication(prepared, tmp_path):
    store, _, _ = prepared
    store.data["imports/latest.json"] = b'{"sha256":"new-history"}'
    with pytest.raises(RuntimeError, match="Archive changed"):
        publisher.publish(store, tmp_path, NOW)


def test_retention_only_removes_old_tracked_dashboard_snapshots(prepared, tmp_path):
    store, _, _ = prepared
    old = [f"dashboard/snapshots/{n:064x}.json" for n in range(8)]
    store.data[publisher.LATEST] = json.dumps(
        {"history": old + ["auth/token", "snapshots/live.gz"]}
    ).encode()
    manifest = publisher.publish(store, tmp_path, NOW)
    assert len(manifest["history"]) == 7
    assert store.deletes == old[6:]
    assert store.writes[-1][1]["IfMatch"] == '"previous-etag"'


def test_preparation_reuses_hourly_cache_and_preserves_api_precedence(monkeypatch, tmp_path):
    store = Store()
    digest = "b" * 64
    metadata = {"manifest": {}, "history": {"archive_sha256": digest}}
    key = f"dashboard/hourly/v{publisher.CACHE_VERSION}/{digest}.json"
    store.data[key] = json.dumps(
        {"hours": [{"day": "2026-10-01", "hour": 10, "value": 7}], "files": 5, "errors": 0}
    ).encode()
    monkeypatch.setattr(publisher, "refresh", lambda *_: metadata)
    monkeypatch.setattr(
        publisher,
        "build_payload",
        lambda *_: {
            "days": [{"steps": None}, {"steps": 0}],
            "freshness": {},
            "hourly": [{"day": "2026-10-01", "hour": 10, "value": 9}],
        },
    )
    _, body, upload = publisher.prepare(store, tmp_path, NOW)
    payload = json.loads(body)
    assert upload is None
    assert payload["hourly"][0]["value"] == 9
    assert payload["hourly_history"] == {"files": 5, "errors": 0, "available": False}
    assert payload["days"] == [{"steps": None}, {"steps": 0}]
    assert not store.writes
    assert (tmp_path / "dashboard.json").exists()
    assert not (tmp_path / "reports").exists()


def test_historical_original_is_checksum_verified_before_decode(tmp_path):
    store = Store()
    digest = "c" * 64
    key = f"imports/{digest}/original.zip"
    store.data[key] = b"wrong bytes"
    with pytest.raises(ValueError, match="checksum"):
        publisher.restore_hourly(
            store, {"history": {"archive_sha256": digest, "original": key}}, tmp_path
        )
    assert not store.writes


def test_cron_preserves_collection_failure_and_skips_dashboard(monkeypatch):
    monkeypatch.setenv("RENDER", "true")
    calls = []

    def run(args, **kwargs):
        calls.append(args)
        return SimpleNamespace(returncode=3)

    monkeypatch.setattr(cloud_sync.subprocess, "run", run)
    assert cloud_sync.main() == 3
    assert len(calls) == 1
    assert calls[0][-1] == "cloud-sync"


def test_cron_publishes_only_after_success_and_uses_separate_root(monkeypatch):
    monkeypatch.setenv("RENDER", "true")
    monkeypatch.setenv("DATA_DIR", "/tmp/synthetic-garmin")
    calls = []

    def run(args, **kwargs):
        calls.append(args)
        return SimpleNamespace(returncode=0 if len(calls) == 1 else 5)

    monkeypatch.setattr(cloud_sync.subprocess, "run", run)
    assert cloud_sync.main() == 5
    assert calls[1][-3:] == ["publish", "--root", "/tmp/synthetic-garmin/dashboard"]


def test_cron_cannot_accidentally_run_on_mac(monkeypatch):
    monkeypatch.delenv("RENDER", raising=False)
    assert cloud_sync.main() == 1
