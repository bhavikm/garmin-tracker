# Development guide

Read [AGENTS.md](../AGENTS.md) for constraints, [Architecture](ARCHITECTURE.md) for the
source map and [Personal API setup](PERSONAL_API.md) for installation and operations.
Reporting rules are in [ANALYSIS_GUIDE.md](../ANALYSIS_GUIDE.md).

## Environment

Use Python 3.12 and Node.js 24+ with the committed lockfiles:

```sh
uv sync --frozen
npm --prefix cloud_dashboard ci
```

The default `dev` dependency group includes the optional `migration` group so the
full test suite can exercise historical readers. For current runtime dependencies
only, use `uv sync --frozen --no-dev`. To add historical tools without development
dependencies, use `uv sync --frozen --no-dev --group migration` and run them with
`uv run --no-dev --group migration python -m migration.NAME`.

Synthetic tests do not need Garmin credentials or live R2 access. Python legacy tools
use POSIX file locking and symlinks on macOS/Linux. For an existing local Personal API
installation, start the server with `python3 setup_personal.py local --serve`; setup
can install dependencies and collect data, so use it only when those effects are intended.
For a legacy cache preview, `uv run python -m migration.dashboard --cached` skips startup refresh
and serves on loopback. See [the legacy dashboard guide](HISTORICAL_DASHBOARD.md).

## Synthetic demo

```sh
npm --prefix cloud_dashboard run demo                 # build data/demo and serve it
node cloud_dashboard/personal/demo.js build           # build only
GARMIN_DEMO_DAYS=60 PORT=8800 npm --prefix cloud_dashboard run demo
```

`cloud_dashboard/personal/demo.js` runs the real collector against an in-process fake
Garmin client that returns deterministic, invented responses (default 400 days, with a
few missing nights and an unworn day), then serves the dashboard through the same
loopback server as `local.js serve` (`local-server.js`). It writes only to `data/demo`
(or `GARMIN_DEMO_DIR`) and refuses to replace a directory it didn't create.
`menubar/fixtures/demo.mjs OUTPUT_DIR` writes matching menu bar fixtures for today and
the previous 35 days.

## Command boundaries

| Command | Local effects | External effects |
| --- | --- | --- |
| `setup_personal.py local` | Configures and collects into a local archive; optional server/scheduler. | Reads Garmin through the Personal API. |
| `setup_personal.py cloud` | Saves ignored installation configuration. | Provisions/deploys the selected Cloudflare installation and can configure Access and scheduling. |
| `personal_sync.py pull` | Merges verified cloud data into the local portable archive. | Reads the selected D1/R2 installation. |
| `personal_sync.py push` | Reads the local portable archive. | Merges missing objects/revisions into the selected cloud archive. |
| `personal_transfer.py` | Builds/verifies a backup or restore. | Cloud endpoints read/write the selected installation when supplied. |
| `menubar/install.sh` | Builds and installs `Garmin Stats.app` with a per-user login item. | The app reads Garmin through the Personal API with a keychain key. |
| `python -m migration.convert` | Creates a new portable archive from a complete verified legacy bundle. | None. |
| `local_analysis.py refresh`, `daily`, `weekly` with Personal API flags | Refreshes the mirror/cache; reports write bounded JSON evidence. | Reads D1/R2 with scoped credentials. |
| `local_analysis.py` without cloud flags | Checks the local Personal API archive at `data/personal`. | None. |
| `python -m migration.dashboard` | Serves the legacy cache; `--cached` skips startup refresh. | Reads legacy R2 on refresh. |
| `python -m migration.recover pull` | Recovers a checksum-verified legacy database into a fresh root. | Reads R2 only. |
| `python -m migration.setup_env` | Creates a private `.env` template; refuses overwrite. | None. |
| `python -m migration.bulk_import build` | Builds derived history from an original full-account export. | None. |
| `python -m migration.bulk_import publish` | Reads and checks the prepared export. | Writes only legacy R2 `imports/`, with read-back verification. |

Run Python tools with `uv run python`. Historical tools use `uv run python -m migration.NAME`. See [Legacy archive tools](LEGACY_ARCHIVE.md) for recovery and import
commands. Analysis automations only read cloud data and write local caches/reports;
they must not run collection, publication, setup or scheduling commands.

## Validation

```sh
uv run pytest -q
uv run ruff check *.py migration tests
uv run ruff format --check *.py migration tests
node --check dashboard_static/app.js
node --test tests/*.test.cjs
npm --prefix cloud_dashboard test
npm --prefix cloud_dashboard run test:runtime
# Build the current hosted entrypoint without deploying it:
npm --prefix cloud_dashboard run check
# macOS menu bar app (Swift; Command Line Tools are enough):
menubar/test.sh
```

The runtime smoke uses synthetic workerd, D1 and R2. Python tests include local HTTP
servers; allow loopback access in restricted test environments. Test discovery is
limited to `tests/`, excluding private dependency caches under `data/`.

### Test map

| Tests | Coverage |
| --- | --- |
| `tests/test_personal_archive.py`, `test_personal_legacy.py` | Portable archive transfer, sync, installer, reporting and legacy conversion. |
| `cloud_dashboard/tests/personal.test.js`, `personal-runtime.mjs` | Collector/retry behavior, storage, projections, RPC scheduling and runtime I/O. |
| `cloud_dashboard/tests/demo.test.js` | Synthetic demo builds through the real collector, projects to the dashboard and never replaces a non-demo directory. |
| `tests/test_report_timezone.py` | Report timezone selection: environment, setup settings, `.env`, system zone, UTC. |
| `tests/test_migration_archive.py` | FIT/ZIP preservation and checksum-verified recovery; collection commands fail before archive access. |
| `tests/test_bulk_import.py` | Export units, partial coverage, ZIP validation, inferred HRV dates, precedence and explicit publication. |
| `tests/test_migration_analysis.py` | Historical read-only refresh, recovery, report windows, baselines and freshness. |
| `tests/test_dashboard_*.py` | Legacy projection, metrics, HTTP restrictions, bounded FIT detail and local preparation. |
| `menubar/Tests/` | Menu bar parsing, missing vs zero, heart-rate window, yesterday fallback, token renewal, 429 back-off, preferences, keychain, baselines/history cache, Bluetooth heart-rate parsing, live-session timing and zones. |
| `tests/*.test.cjs`, `cloud_dashboard/tests/worker.test.js` | Browser calculations, missing/partial/zero values, cloud snapshot freshness and Access authentication. |

For UI changes, check desktop and narrow layouts, controls, detail views, activities,
reload and refresh failures. Keep account-data screenshots under ignored `data/`.

### Screenshots

Images in `docs/images/` (used by the README, `docs/DASHBOARD.md` and
`docs/MENU_BAR.md`) come only from the synthetic demo. To regenerate the
dashboard images (needs Chrome or Chromium; set `CHROME` if it isn't in the default
macOS location):

```sh
PORT=8799 GARMIN_TIMEZONE=UTC npm --prefix cloud_dashboard run demo   # leave running
node scripts/dashboard-screenshots.mjs http://127.0.0.1:8799 docs/images
```

Menu bar images: run `node menubar/fixtures/demo.mjs data/menubar-demo`, then
`GARMIN_STATS_FIXTURE_DIR=data/menubar-demo menubar/.build/debug/GarminStats --render-preview
data/menubar-preview/bar.png` for the status item, the menu bar strip (`bar-bar-light.png`,
used as `menubar-bar.png`), live chart and floating window.
`menubar-menu.png` is a screen capture of the open menu with the app running on those
fixtures. Crop it to the menu so no other menu bar items appear.
For documentation changes, verify links and command names against source.

Local tests, GitHub publication, cloud bootstrap/deployment and live scheduled execution
are separate evidence. A passing build does not prove the deployed collector has run.

## Changes and dependencies

Collection changes start in `cloud_dashboard/personal/collector.js` and `garmin.js`;
keep originals durable before references and preserve retry checkpoints. Hosted changes
must retain the `entry.js` Durable Object boundary. Report changes use
`personal_report.py`, `local_analysis.py` and `report_metrics.py`; retain provenance,
partial dates and missing values. UI calculations live in `summary.js`/`insights.js`;
interaction and presentation live in `app.js`, `index.html` and `style.css`.

`pyproject.toml` declares Python dependencies; update `uv.lock` with `uv lock` after
intentional changes, then validate with `uv sync --frozen`. Node dependencies are
locked in `cloud_dashboard/package-lock.json`. No separate pip requirements export
is needed. Preserve existing CLI paths and project-relative cache/static paths.

Keep `.env`, tokens, exports, databases, reports and private screenshots out of Git.
Before a requested commit, inspect the diff, stage source files explicitly, and
review `git diff --cached` and `git diff --cached --check`. Deployment uses an explicit
Garmin Cloudflare account/config; never modify other projects' resources or credentials
that share the account.
