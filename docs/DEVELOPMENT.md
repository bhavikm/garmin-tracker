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

Synthetic tests do not need Garmin credentials or live R2 access. Python legacy tools
use POSIX file locking and symlinks on macOS/Linux. For an existing local Personal API
installation, start the server with `python3 setup_personal.py local --serve`; setup
can install dependencies and collect data, so use it only when those effects are intended.
For a legacy cache preview, `uv run python dashboard.py --cached` skips startup refresh
and serves on loopback. See [the legacy dashboard guide](../DASHBOARD.md).

## Command boundaries

| Command | Local effects | External effects |
| --- | --- | --- |
| `setup_personal.py local` | Configures and collects into a local archive; optional server/scheduler. | Reads Garmin through the Personal API. |
| `setup_personal.py cloud` | Saves ignored installation configuration. | Provisions/deploys the selected Cloudflare installation and can configure Access and scheduling. |
| `personal_sync.py pull` | Merges verified cloud data into the local portable archive. | Reads the selected D1/R2 installation. |
| `personal_sync.py push` | Reads the local portable archive. | Merges missing objects/revisions into the selected cloud archive. |
| `personal_transfer.py` | Builds/verifies a backup or restore. | Cloud endpoints read/write the selected installation when supplied. |
| `personal_legacy.py` | Creates a new portable archive from a complete verified legacy bundle. | None. |
| `local_analysis.py refresh`, `daily`, `weekly` with Personal API flags | Refreshes the mirror/cache; reports write bounded JSON evidence. | Reads D1/R2 with scoped credentials. |
| `local_analysis.py` without Personal API flags | Refreshes the frozen legacy comparison cache. | Reads legacy R2 only. |
| `dashboard.py` | Serves the legacy cache; `--cached` skips startup refresh. | Reads legacy R2 on refresh. |
| `tracker.py login`, `sync` | Creates/refreshes a local session and archive. | Authenticates with Garmin and reads/downloads data; no R2 publication. |
| `tracker.py status`, `import-fit` | Opens/creates the legacy database; import also preserves/decodes source files. | None. |
| `tracker.py pull` | Recovers a checksum-verified legacy database into a fresh root. | Reads R2 only. |
| `setup_env.py` | Creates a private `.env` template; refuses overwrite. | None. |
| `bulk_import.py build` | Builds derived history from an original full-account export. | None. |
| `bulk_import.py publish` | Reads and checks the prepared export. | Writes only legacy R2 `imports/`, with read-back verification. |
| `dashboard_publish.py build` / `publish` | Prepares a legacy dashboard snapshot. | Build reads R2; explicit publish also writes/prunes its own `dashboard/` snapshots. |

Run Python tools with `uv run python`. `tracker.py --data-dir DIR` goes before its
subcommand. See [Legacy archive tools](LEGACY_ARCHIVE.md) for recovery and import
commands. Analysis automations only read cloud data and write local caches/reports;
they must not run collection, publication, setup or scheduling commands.

## Validation

```sh
uv run pytest -q
uv run ruff check *.py tests
uv run ruff format --check *.py tests
node --check dashboard_static/app.js
node --test tests/*.test.cjs
npm --prefix cloud_dashboard test
npm --prefix cloud_dashboard run test:runtime
# Build the current hosted entrypoint without deploying it:
(cd cloud_dashboard && npx wrangler deploy --config personal/wrangler.json --dry-run --outdir ../data/personal-worker-build)
```

The runtime smoke uses synthetic workerd, D1 and R2. Python tests include local HTTP
servers; allow loopback access in restricted test environments. Test discovery is
limited to `tests/`, excluding private dependency caches under `data/`.

### Test map

| Tests | Coverage |
| --- | --- |
| `tests/test_personal_archive.py`, `test_personal_legacy.py` | Portable archive transfer, sync, installer, reporting and legacy conversion. |
| `cloud_dashboard/tests/personal.test.js`, `personal-runtime.mjs` | Collector/retry behavior, storage, projections, RPC scheduling and runtime I/O. |
| `tests/test_tracker.py` | FIT/ZIP preservation, local collection, failed/partial streams and checksum-verified recovery; retired cloud commands fail before archive access. |
| `tests/test_bulk_import.py` | Export units, partial coverage, ZIP validation, inferred HRV dates, precedence and explicit publication. |
| `tests/test_local_analysis.py` | Read-only refresh, recovery, report windows, baselines and freshness. |
| `tests/test_dashboard_*.py` | Legacy projection, metrics, HTTP restrictions, bounded FIT detail and snapshot publication. |
| `tests/*.test.cjs`, `cloud_dashboard/tests/worker.test.js` | Browser calculations, missing/partial/zero values, cloud snapshot freshness and Access authentication. |

For UI changes, check desktop and narrow layouts, controls, detail views, activities,
reload and refresh failures. Keep account-data screenshots under ignored `data/`.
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
Garmin Cloudflare account/config; never modify PhotoStream resources or credentials.
