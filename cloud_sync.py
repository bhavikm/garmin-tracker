"""Render entrypoint: preserve the collector, then publish the dashboard on success."""

import os
import subprocess
import sys
from pathlib import Path

PROJECT = Path(__file__).resolve().parent


def main():
    if os.getenv("RENDER") != "true":
        print("cloud_sync.py is reserved for the existing Render cron job.", file=sys.stderr)
        return 1
    collected = subprocess.run(
        [sys.executable, str(PROJECT / "tracker.py"), "cloud-sync"], check=False
    )
    if collected.returncode:
        return collected.returncode
    # Separate working directory; no changes to local reports or their cache paths.
    root = Path(os.environ.get("DATA_DIR", "/tmp/garmin-tracker")) / "dashboard"
    return subprocess.run(
        [sys.executable, str(PROJECT / "dashboard_publish.py"), "publish", "--root", str(root)],
        check=False,
    ).returncode


if __name__ == "__main__":
    raise SystemExit(main())
