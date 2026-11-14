# Garmin Tracker

Build a private archive for your own Garmin account using the official Garmin Connect Personal API. Run it on a laptop with SQLite and files, or in your own Cloudflare account with Workers, D1 and a private R2 bucket.

## Start in your own Cloudflare account

From the extracted tracker ZIP or this checkout, with Python 3.12 and Node.js 24+ with npm installed:

```sh
python3 setup_personal.py cloud
```

Follow the browser prompts for Cloudflare sign-in, storage activation, private dashboard access and your Garmin key. Choose the recent week, 30, 90 or 365 days, or an earliest date. The installer opens the private dashboard and checks for the first archived response. [Guided cloud setup](docs/PERSONAL_API.md#cloudflare-free)

## Start locally

With Node.js 24+, npm and Python 3.12, run this from the checkout:

```sh
python3 setup_personal.py local --serve
```

Create a key in [Garmin Connect](https://connect.garmin.com/app/settings/personalApiToken). The installer prompts privately for the key, collects seven recent calendar dates and serves the dashboard on loopback. Add `--schedule` for daily sync at 4:00 am local time on macOS or Linux. Use `--schedule --schedule-time 06:30` to choose another time. [Personal API setup, cloud deployment and backup](docs/PERSONAL_API.md)

To assemble a source-only copy for another owner, run `python3 package_personal.py data/releases/garmin-personal.zip` and share the resulting ZIP. Each owner provisions their own credentials.

Use `personal_sync.py push` or `pull` to sync an existing local and cloud archive once or on a daily timer. [Archive sync commands](docs/PERSONAL_API.md#sync-local-and-cloud-archives)

## Current deployment

Collection and the private dashboard run on Cloudflare using the Personal API.
Scheduled collection runs in a Durable Object; D1 stores the index and private R2
stores original responses and files. Local reports refresh from this archive.
See [Personal API operations](docs/PERSONAL_API.md) and the
[analysis guide](ANALYSIS_GUIDE.md) for setup, backups, freshness and reporting.

The previous Render cron was suspended and its Blueprint auto-sync disabled on
14 November 2026. The service definition remains for recovery; it was not deleted.
Its deployment files and cloud writer commands have been removed from this checkout.
The original archive, backups and historical import tools remain available. This dated
retirement record is not a live freshness check.

## Historical archive and recovery

The legacy Python collector is available for explicit local use, FIT import and
read-only checkpoint recovery. It no longer publishes collector checkpoints or Garmin
sessions to the cloud. Use the Personal API setup above for ongoing collection.

[Legacy archive tools](docs/LEGACY_ARCHIVE.md) covers recovery, full-account exports,
local collection and the older dashboard. Preserve the original exports and recovery
bundles even after importing them into the Personal API archive. Refresh the current
archive with the Personal API flags in [ANALYSIS_GUIDE.md](ANALYSIS_GUIDE.md); omitting
those flags selects the frozen legacy source.

## Development

Use Python 3.12 and Node.js 24+:

```sh
uv sync --frozen
npm --prefix cloud_dashboard ci
uv run pytest -q
uv run ruff check tracker.py setup_env.py tests
npm --prefix cloud_dashboard test
npm --prefix cloud_dashboard run test:runtime
```

Tests use synthetic records. Local checks, GitHub publication, cloud deployment and
successful scheduled collection are separate verification steps.

## Documentation

| Document | What it covers |
| --- | --- |
| [Personal API setup](docs/PERSONAL_API.md) | Local/cloud installation, scheduling, archive sync, migration and backup. |
| [Repository architecture](docs/ARCHITECTURE.md) | Current components, data flow, storage and legacy compatibility. |
| [Development guide](docs/DEVELOPMENT.md) | Command effects, tests, change locations and dependencies. |
| [Cloud dashboard](docs/CLOUD_DASHBOARD.md) | Current hosted collector/viewer and retained snapshot adapter. |
| [Legacy archive tools](docs/LEGACY_ARCHIVE.md) | Frozen checkpoint recovery, historical import and local collector. |
| [Legacy local dashboard](DASHBOARD.md) | Python dashboard controls, cached mode and data coverage. |
| [Analysis guide](ANALYSIS_GUIDE.md) | Report workflow, freshness, metric interpretation and evidence rules. |
| [Agent instructions](AGENTS.md) | Development, private-data and deployment constraints. |
