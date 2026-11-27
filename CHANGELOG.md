# Changelog

All notable changes to this project are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versions follow
[Semantic Versioning](https://semver.org/).

## [1.0.0] - 2026-11-28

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
- Importers for older exports and archives under `migration/`.

### Changed

- Reports use the configured timezone (`GARMIN_TIMEZONE`, then setup settings, then the
  system timezone) instead of a fixed zone.
- The dashboard formats dates and numbers in the viewer's locale.

[1.0.0]: https://github.com/bhavikm/garmin-tracker/releases/tag/v1.0.0
