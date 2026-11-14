"""Historical preparation reads only synthetic storage and writes local output."""

import json
from datetime import UTC, datetime

import pytest

from migration import prepare as publisher

NOW = datetime(2026, 10, 23, tzinfo=UTC)


class Store:
    def __init__(self):
        self.data = {}

    def get(self, key):
        return self.data.get(key), None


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
    _, body = publisher.prepare(store, tmp_path, NOW)
    payload = json.loads(body)
    assert payload["hourly"][0]["value"] == 9
    assert payload["hourly_history"] == {"files": 5, "errors": 0, "available": False}
    assert payload["days"] == [{"steps": None}, {"steps": 0}]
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
