"""Create a clean source distribution from an explicit list of public template files."""

import argparse
import json
import zipfile
from pathlib import Path

from setup_personal import ROOT

FILES = [
    "archive_io.py",
    "report_metrics.py",
    "research_context.py",
    "research_memory.py",
    "docs/RESEARCH.md",
    "ANALYSIS_GUIDE.md",
    "pyproject.toml",
    "uv.lock",
    "dashboard_static/research.js",
    "dashboard_static/research-ui.js",
    "cloud_dashboard/personal/research.js",
    "cloud_dashboard/tests/research.test.js",
    "weekly_charts.py",
    "personal_report.py",
    "local_analysis.py",
    "personal_transfer.py",
    "personal_sync.py",
    "migration/__init__.py",
    "migration/convert.py",
    "setup_personal.py",
    "dashboard_static/index.html",
    "dashboard_static/app.js",
    "dashboard_static/style.css",
    "dashboard_static/insights.js",
    "dashboard_static/summary.js",
    "cloud_dashboard/http.js",
    "cloud_dashboard/package-lock.json",
    "cloud_dashboard/personal/collector.js",
    "cloud_dashboard/personal/garmin.js",
    "cloud_dashboard/personal/local-store.js",
    "cloud_dashboard/personal/local.js",
    "cloud_dashboard/personal/local-server.js",
    "cloud_dashboard/personal/demo.js",
    "cloud_dashboard/personal/local-daily.js",
    "cloud_dashboard/personal/metrics.json",
    "cloud_dashboard/personal/projection.js",
    "cloud_dashboard/personal/reproject.js",
    "cloud_dashboard/personal/view.js",
    "cloud_dashboard/personal/worker.js",
    "cloud_dashboard/personal/entry.js",
    "cloud_dashboard/personal/transfer-objects.js",
    "cloud_dashboard/personal/wrangler.json",
    "cloud_dashboard/personal/migrations/0001_archive.sql",
    "cloud_dashboard/tests/personal.test.js",
    "cloud_dashboard/tests/personal-runtime.mjs",
    "cloud_dashboard/tests/demo.test.js",
    "menubar/Package.swift",
    "menubar/install.sh",
    "menubar/uninstall.sh",
    "menubar/test.sh",
    "menubar/Sources/GarminStatsCore/GarminClient.swift",
    "menubar/Sources/GarminStatsCore/History.swift",
    "menubar/Sources/GarminStatsCore/KeyStore.swift",
    "menubar/Sources/GarminStatsCore/LiveHeartRate.swift",
    "menubar/Sources/GarminStatsCore/Preferences.swift",
    "menubar/Sources/GarminStatsCore/Stats.swift",
    "menubar/Sources/GarminStatsCore/StatsService.swift",
    "menubar/Sources/GarminStats/AppController.swift",
    "menubar/Sources/GarminStats/LiveChartView.swift",
    "menubar/Sources/GarminStats/FloatingHeartRateWindow.swift",
    "menubar/Sources/GarminStats/LiveHeartRateMonitor.swift",
    "menubar/Sources/GarminStats/PreviewCommand.swift",
    "menubar/Sources/GarminStats/PrintCommand.swift",
    "menubar/Sources/GarminStats/main.swift",
    "menubar/Tests/GarminStatsCoreTests/ClientTests.swift",
    "menubar/Tests/GarminStatsCoreTests/HistoryTests.swift",
    "menubar/Tests/GarminStatsCoreTests/LiveHeartRateTests.swift",
    "menubar/Tests/GarminStatsCoreTests/PreferencesTests.swift",
    "menubar/Tests/GarminStatsCoreTests/StatsTests.swift",
    "menubar/fixtures/demo.mjs",
    "docs/MENU_BAR.md",
    "tests/metric-fixtures.json",
    "tests/test_personal_archive.py",
    "tests/test_personal_legacy.py",
    "LICENSE",
]


def build(path):
    path.parent.mkdir(parents=True, exist_ok=True)
    package = json.loads((ROOT / "cloud_dashboard/package.json").read_text())
    package["scripts"] = {
        "test": "node --test tests/personal.test.js tests/demo.test.js tests/research.test.js",
        "demo": "node personal/demo.js",
        "test:runtime": "node tests/personal-runtime.mjs",
        "check": "wrangler deploy --config personal/wrangler.json --dry-run",
        "deploy": "python3 ../setup_personal.py cloud",
    }
    with zipfile.ZipFile(path, "x", compression=zipfile.ZIP_DEFLATED) as out:
        for name in FILES:
            out.write(ROOT / name, name)
        out.writestr("cloud_dashboard/package.json", json.dumps(package, indent=2) + "\n")
        out.writestr(
            ".gitignore",
            "data/\n.env*\n*.sqlite*\n*.db\n*.ics\n*.fit\n*.zip\nnode_modules/\n.build/\n.wrangler/\n.dev.vars*\nwrangler.*.local.json\n__pycache__/\n.pytest_cache/\n",
        )
        out.write(ROOT / "docs/PERSONAL_API.md", "README.md")
    print(path)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    build(parser.parse_args().output)
