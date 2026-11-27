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

## Mac menu bar stats

An optional macOS menu bar app shows today's steps, recent heart-rate average, Body
Battery and sleep score next to the clock. It reads the Personal API live with a key
from your keychain. Choose the stats in its menu, see each against your usual 28-day range
and 7-day trend, or start a timed live heart-rate session (with a chart and summary, and an optional
movable floating window) from your watch's Bluetooth broadcast. Install it separately:

```sh
menubar/install.sh
```

[Menu bar setup and options](docs/MENU_BAR.md)

## Current deployment

Collection and the private dashboard run on Cloudflare using the Personal API.
Scheduled collection runs in a Durable Object; D1 stores the index and private R2
stores original responses and files. Local reports refresh from this archive.
See [Personal API operations](docs/PERSONAL_API.md) and the
[analysis guide](ANALYSIS_GUIDE.md) for setup, backups, freshness and reporting.

## Import an existing archive

Historical export readers and conversion tools live under `migration/`. They preserve
originals and can convert a verified recovery bundle to the current portable archive.
New installations do not need them. Their extra Python dependencies are in the
optional `migration` group; `uv sync --frozen --no-dev` installs only current runtime
dependencies. The default development environment includes migration dependencies
for testing. See [Archive migration](docs/LEGACY_ARCHIVE.md).

## Development

Use Python 3.12 and Node.js 24+:

```sh
uv sync --frozen
npm --prefix cloud_dashboard ci
uv run pytest -q
uv run ruff check *.py migration tests
npm --prefix cloud_dashboard test
npm --prefix cloud_dashboard run test:runtime
menubar/test.sh   # macOS only, optional menu bar app
```

Tests use synthetic records. Local checks, GitHub publication, cloud deployment and
successful scheduled collection are separate verification steps.

## Documentation

| Document | What it covers |
| --- | --- |
| [Personal API setup](docs/PERSONAL_API.md) | Local/cloud installation, scheduling, archive sync, migration and backup. |
| [Repository architecture](docs/ARCHITECTURE.md) | Current components, data flow, storage and legacy compatibility. |
| [Development guide](docs/DEVELOPMENT.md) | Command effects, tests, change locations and dependencies. |
| [Cloud dashboard](docs/CLOUD_DASHBOARD.md) | Current hosted collector, private dashboard and deployment commands. |
| [Mac menu bar stats](docs/MENU_BAR.md) | Optional live menu bar app: install, key storage, stat choices and checks. |
| [Legacy archive tools](docs/LEGACY_ARCHIVE.md) | Frozen checkpoint recovery, historical imports and archive conversion. |
| [Historical archive viewer](docs/HISTORICAL_DASHBOARD.md) | Optional local viewer for historical recovery comparisons. |
| [Analysis guide](ANALYSIS_GUIDE.md) | Report workflow, freshness, metric interpretation and evidence rules. |
| [Agent instructions](AGENTS.md) | Development, private-data and deployment constraints. |
