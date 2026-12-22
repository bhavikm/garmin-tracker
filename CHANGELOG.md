# Changelog

All notable changes to this project are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versions follow
[Semantic Versioning](https://semver.org/).

## [1.0.0] - 2026-12-22

First public release.

### Added

- Collection from the official Garmin Connect Personal API (daily summary, sleep, HRV,
  heart rate, SpO₂, activities and activity files) into a portable, checksummed archive.
- Local mode (SQLite and files, loopback dashboard, optional daily schedule on macOS or
  Linux) and Cloudflare mode (Workers, Durable Object collector, D1, private R2, Access
  sign-in), set up with `setup_personal.py`.
- Shared dashboard: daily snapshot, metric detail and personal comparisons,
  relationships, activities with pool-swim detail, coverage calendar and day detail.
- Verified backup/restore (`personal_transfer.py`) and incremental local ↔ cloud sync
  (`personal_sync.py`), including scheduled runs.
- Offline daily/weekly report evidence (`personal_report.py`, `local_analysis.py`).
- Optional macOS menu bar app with personal baselines, 7-day trends, live heart-rate
  sessions from the watch broadcast and a floating live window.
- Synthetic demo (`npm --prefix cloud_dashboard run demo`) that needs no Garmin
  account, plus synthetic menu bar fixtures (`menubar/fixtures/demo.mjs`).
- Last night's sleep duration, sleep score and overnight HRV on the dashboard overview.
- Research view: similar days and weeks, repeated screening, randomised experiments, a
  private agent notebook, and optional calendar and weather context.
- Offline archive integrity check (`personal_transfer.py --check`) and weekly charts.
- Menu bar **Yesterday** view with a configurable quick view, and grouped settings.
- Importers for older exports and archives under `migration/`.

### Changed

- Reports use the configured timezone (`GARMIN_TIMEZONE`, then setup settings, then the
  system timezone) instead of a fixed zone.
- The dashboard formats dates and numbers in the viewer's locale.
- Cloud collection runs up to four units per ten-minute tick instead of one, and fetches
  today and yesterday again after 09:00 and 13:00 local time.
- Scheduled runs on macOS write a log to `~/Library/Logs/Garmin Tracker/`.
- Updated Wrangler and Miniflare to versions without known vulnerabilities.

### Fixed

- `sync` can fetch today's data again on the same day.
- One failed response no longer stops a manual `sync`, and activities without a file no
  longer retry forever.
- Week, month and year views reopen on the newest days instead of the last saved dates.
- Interrupted collection recovers, and damaged downloads are fetched again.
- The menu bar app stays visible beside a MacBook notch and handles heart-rate uploads
  that arrive after midnight.

[1.0.0]: https://github.com/bhavikm/garmin-tracker/releases/tag/v1.0.0
