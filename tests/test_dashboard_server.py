"""Local HTTP boundary checks using synthetic data only."""

import contextlib
import json
import re
import threading
from http.client import HTTPConnection

import pytest

from migration import dashboard


class FakeState:
    refresh_error = "R2 refresh failed"

    def __init__(self):
        self.refreshes = 0
        self.hourly_preparations = 0

    def prepare_hourly(self):
        self.hourly_preparations += 1

    def payload(self):
        return {"days": [{"day": "2026-10-01", "steps": None}]}

    def refresh_cache(self):
        self.refreshes += 1
        return True


@pytest.fixture
def server():
    with dashboard.DashboardServer(0, FakeState()) as server:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        yield server
        server.shutdown()
        thread.join()


def request(server, method, path, headers=None):
    with contextlib.closing(HTTPConnection(*server.server_address)) as conn:
        conn.request(method, path, headers=headers or {})
        response = conn.getresponse()
        return response.status, dict(response.getheaders()), response.read()


def test_local_data_and_health(server):
    status, headers, body = request(server, "GET", "/api/data")
    assert status == 200
    assert json.loads(body)["days"][0]["steps"] is None
    assert headers["Cache-Control"] == "no-store"
    assert "Access-Control-Allow-Origin" not in headers
    assert "frame-ancestors 'none'" in headers["Content-Security-Policy"]
    assert request(server, "GET", "/api/health")[0] == 200


def test_html_assets_resolve_with_browser_mime_types(server):
    status, _, html = request(server, "GET", "/")
    assert status == 200
    assets = re.findall(rb'(?:src|href)="([^\"]+\.(?:js|css))"', html)
    assert assets == [
        b"/style.css",
        b"/summary.js",
        b"/insights.js",
        b"/research.js",
        b"/research-ui.js",
        b"/app.js",
    ]
    for asset in assets:
        path = asset.decode()
        status, headers, _ = request(server, "GET", path)
        assert status == 200
        expected = "text/javascript" if path.endswith(".js") else "text/css"
        assert headers["Content-Type"].startswith(expected)


@pytest.mark.parametrize(
    "headers",
    [
        {"Host": "attacker.example"},
        {"Origin": "https://attacker.example"},
        {"Origin": "null"},
        {"Sec-Fetch-Site": "cross-site"},
    ],
)
def test_external_origins_cannot_read_or_refresh(server, headers):
    assert request(server, "GET", "/api/data", headers)[0] == 403
    assert request(server, "POST", "/api/refresh", headers)[0] == 403
    assert request(server, "POST", "/api/hourly", headers)[0] == 403
    assert server.state.refreshes == 0
    assert server.state.hourly_preparations == 0


def test_hourly_preparation_requires_local_request_header(server, monkeypatch):
    assert request(server, "POST", "/api/hourly")[0] == 403
    headers = {"X-Dashboard-Request": "1"}
    assert request(server, "POST", "/api/hourly", headers)[0] == 200
    assert server.state.hourly_preparations == 1

    def fail():
        raise ValueError("private archive path")

    monkeypatch.setattr(server.state, "prepare_hourly", fail)
    status, _, body = request(server, "POST", "/api/hourly", headers)
    assert status == 503
    assert b"private archive path" not in body


def test_refresh_needs_custom_header(server):
    assert request(server, "POST", "/api/refresh")[0] == 403
    headers = {"X-Dashboard-Request": "1"}
    assert request(server, "POST", "/api/refresh", headers)[0] == 200
    assert server.state.refreshes == 1


@pytest.mark.parametrize("path", ["/.env", "/data/local/current.json", "/../tracker.py"])
def test_only_whitelisted_files_served(server, path):
    assert request(server, "GET", path)[0] == 404


def test_missing_cache_is_actionable_and_redacted(server, monkeypatch):
    def fail():
        raise ValueError("secret from upstream")

    monkeypatch.setattr(server.state, "payload", fail)
    status, _, body = request(server, "GET", "/api/data")
    assert status == 503
    assert b"secret" not in body
    assert b"Refresh" in body


def test_refresh_failure_retains_cache_and_redacts_exception(tmp_path, monkeypatch):
    root = tmp_path / "local"
    root.mkdir()
    (root / "current.json").write_text('{"checked_at":"old"}')
    state = dashboard.DashboardState(root)

    def fail():
        raise RuntimeError("sensitive credential")

    monkeypatch.setattr(dashboard, "R2", fail)
    assert not state.refresh_cache()
    assert json.loads((root / "current.json").read_text())["checked_at"] == "old"
    assert "sensitive" not in state.refresh_error
    monkeypatch.setattr(dashboard, "build_payload", lambda _: {"freshness": {}, "warnings": []})
    result = state.payload()
    assert "failed" in result["freshness"]["refresh_error"]
    assert result["warnings"]
