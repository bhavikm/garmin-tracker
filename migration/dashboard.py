"""Serve the private Garmin archive dashboard on this computer's loopback interface."""

import argparse
import contextlib
import json
import logging
import os
import threading
from datetime import UTC, datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

from dotenv import load_dotenv

from archive_io import local_lock
from migration.analysis import PROJECT, refresh
from migration.dashboard_data import build_payload
from migration.dashboard_detail import build_hourly, hourly_history
from migration.storage import R2
from report_metrics import TZ

STATIC = PROJECT / "dashboard_static"
ASSETS = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/index.html": ("index.html", "text/html; charset=utf-8"),
    "/app.js": ("app.js", "text/javascript; charset=utf-8"),
    "/summary.js": ("summary.js", "text/javascript; charset=utf-8"),
    "/research.js": ("research.js", "text/javascript; charset=utf-8"),
    "/research-ui.js": ("research-ui.js", "text/javascript; charset=utf-8"),
    "/insights.js": ("insights.js", "text/javascript; charset=utf-8"),
    "/style.css": ("style.css", "text/css; charset=utf-8"),
}


class DashboardState:
    def __init__(self, root, cache_only=False):
        self.root = Path(root)
        self.cache_only = cache_only
        self.refresh_error = None
        self.lock = threading.RLock()

    def refresh_cache(self):
        """Only the existing GET-only refresh path may access the cloud."""
        with self.lock:
            try:
                with local_lock(self.root):
                    refresh(R2(), self.root, datetime.now(UTC))
            except Exception:  # noqa: BLE001 - upstream errors can contain credentials
                self.refresh_error = (
                    "R2 refresh failed. Showing the last saved cache if available; "
                    "check the R2 check time before using these data."
                )
                return False
            self.refresh_error = None
            self.cache_only = False
            return True

    def payload(self):
        with self.lock:
            metadata_path = self.root / "current.json"
            if not metadata_path.exists():
                raise FileNotFoundError("No local archive cache")
            metadata = json.loads(metadata_path.read_text())
            payload = build_payload(metadata)
            history = hourly_history(metadata, self.root)
            hours = {(r["day"], r["hour"]): r for r in history["hours"]}
            hours.update({(r["day"], r["hour"]): r for r in payload.get("hourly", [])})
            payload["hourly"] = list(hours.values())
            payload["hourly_history"] = {
                "files": history["files"],
                "errors": history["errors"],
                "available": bool(metadata.get("history"))
                and any((PROJECT / "data" / "imports").rglob("*.zip")),
            }
            payload["freshness"].update(
                refresh_error=self.refresh_error, cache_only=self.cache_only
            )
            if self.refresh_error:
                payload["warnings"].insert(0, self.refresh_error)
            elif self.cache_only:
                payload["warnings"].insert(
                    0, "Opened in cached mode. R2 has not been checked during this session."
                )
            return payload

    def prepare_hourly(self):
        with self.lock:
            metadata = json.loads((self.root / "current.json").read_text())
            build_hourly(metadata, self.root, PROJECT / "data" / "imports")


class DashboardServer(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, port, state):
        self.state = state
        super().__init__(("127.0.0.1", port), DashboardHandler)


class DashboardHandler(BaseHTTPRequestHandler):
    # A loopback bind plus strict Host/Origin checks protect private data from websites
    # attempting cross-origin requests or DNS rebinding. No generic file server is used.
    server_version = "GarminLocal/1.0"

    def log_message(self, fmt, *args):
        pass  # Do not log URLs or private archive values.

    def allowed(self):
        port = self.server.server_address[1]
        hosts = {f"127.0.0.1:{port}", f"localhost:{port}"}
        host = self.headers.get("Host", "").lower()
        origin = self.headers.get("Origin")
        if host not in hosts:
            return False
        if origin and origin != f"http://{host}":
            return False
        return self.headers.get("Sec-Fetch-Site") != "cross-site"

    def respond(self, code, content, content_type="application/json; charset=utf-8"):
        if not isinstance(content, bytes):
            content = json.dumps(content, allow_nan=False).encode()
        self.send_response(code)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(content)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header(
            "Content-Security-Policy",
            "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
            "img-src 'self' data:; connect-src 'self'; font-src 'self'; "
            "object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
        )
        self.end_headers()
        with contextlib.suppress(BrokenPipeError, ConnectionResetError):
            self.wfile.write(content)

    def do_GET(self):
        if not self.allowed():
            self.respond(403, {"error": "Only this dashboard's local origin is allowed."})
            return
        path = urlsplit(self.path).path
        if path in ASSETS:
            filename, content_type = ASSETS[path]
            self.respond(200, (STATIC / filename).read_bytes(), content_type)
        elif path == "/favicon.ico":
            self.respond(204, b"", "image/x-icon")
        elif path == "/api/health":
            self.respond(200, {"status": "ok", "scope": "local", "timezone": str(TZ)})
        elif path == "/api/data":
            try:
                self.respond(200, self.server.state.payload())
            except Exception:  # noqa: BLE001 - keep paths and records out of error output
                self.respond(
                    503,
                    {
                        "error": "The local archive is unavailable. Refresh from R2, or run "
                        "uv run python -m migration.analysis refresh and try again."
                    },
                )
        else:
            self.respond(404, {"error": "Not found"})

    def do_POST(self):
        if not self.allowed() or self.headers.get("X-Dashboard-Request") != "1":
            self.respond(403, {"error": "Refresh must be requested from the local dashboard."})
            return
        if self.path == "/api/hourly":
            try:
                self.server.state.prepare_hourly()
                self.respond(200, {"ok": True})
            except Exception:  # noqa: BLE001 - no paths or private source details
                self.respond(
                    503,
                    {
                        "error": "Hourly history could not be prepared. The original export must be available locally; existing data remain usable."
                    },
                )
            return
        if self.path != "/api/refresh":
            self.respond(404, {"error": "Not found"})
            return
        success = self.server.state.refresh_cache()
        self.respond(
            200 if success else 502,
            {"ok": True} if success else {"error": self.server.state.refresh_error},
        )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=8765, help="Local port (default: 8765)")
    parser.add_argument(
        "--cached",
        action="store_true",
        help="Open an existing cache without checking R2 at startup",
    )
    args = parser.parse_args()
    if not 1 <= args.port <= 65535:
        parser.error("--port must be between 1 and 65535")
    os.umask(0o077)
    logging.disable(logging.CRITICAL)
    load_dotenv(PROJECT / ".env")
    state = DashboardState(PROJECT / "data" / "local", cache_only=args.cached)
    # Bind first to avoid doing remote work when a dashboard is already running.
    with DashboardServer(args.port, state) as server:
        if not args.cached:
            print("Checking the private R2 archive…", flush=True)
            if not state.refresh_cache():
                print(state.refresh_error, flush=True)
        print(f"Garmin dashboard: http://127.0.0.1:{args.port} (Ctrl+C to stop)", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
