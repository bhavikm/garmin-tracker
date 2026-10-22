# Development guide

Read [AGENTS.md](../AGENTS.md) for project constraints and
[Architecture](ARCHITECTURE.md) for the source/storage map. User-facing commands and
cloud setup remain in the [README](../README.md); reporting rules are in
[ANALYSIS_GUIDE.md](../ANALYSIS_GUIDE.md).

## Environment and local preview

From the repository root, use Python 3.12 and the committed lockfile:

```sh
uv sync --frozen
```

The synthetic tests do not require Garmin login or live R2 access. The code uses
POSIX file locking (`fcntl`) and local symlinks, as used on macOS/Linux.

To preview an existing local cache without a startup network check:

```sh
uv run python dashboard.py --cached
```

Open <http://127.0.0.1:8765>. For a startup refresh from R2, omit `--cached`;
the dashboard's Refresh button also reads R2. Use `--port 8766` for another port.
Refresh needs local R2 configuration; cached viewing needs an existing valid cache.
See [DASHBOARD.md](../DASHBOARD.md) for behavior when the cache is unavailable or stale.

## Command boundaries

These commands have different effects. A cache refresh is the normal path for
viewing or reporting on stored data; collection and publication are separate tasks.

| Command | Local effects | External effects |
| --- | --- | --- |
| `local_analysis.py refresh` | Validates/downloads snapshots and updates `data/local/`. | Reads R2 only. |
| `local_analysis.py daily` / `weekly` | Refreshes first, then writes JSON evidence under `data/reports/`. | Reads R2 only. Written interpretation is a separate report workflow. |
| `dashboard.py` | Refreshes and serves the analysis cache locally. `--cached` skips the startup refresh. | Reads R2 on refresh; no Garmin calls or cloud writes. |
| `tracker.py status` | Reads collector counts; opening `Archive` can create its local directory/schema/database. | None. |
| `tracker.py import-fit PATH` | Writes originals and decoded FIT data into the local collector archive. | None. |
| `bulk_import.py build ARCHIVE.zip --root DIR --available-at TIMESTAMP` | Builds/replaces derived history output in `DIR`; preserves the source ZIP. | None. |
| `tracker.py sync` | Collects into the local archive and may refresh local authentication. | Calls Garmin read/download APIs; does not publish to R2. |
| `tracker.py pull` | Downloads a cloud database into a fresh collector root. Refuses to overwrite an existing database. | Reads R2 only. |
| `setup_env.py` / `tracker.py login` | Creates private configuration / local session files. | Setup is local; login authenticates with Garmin. |
| `tracker.py push-session` | Reads the local session. | Replaces encrypted R2 authentication; use only while cloud collection is idle. |
| `tracker.py bootstrap-cloud` | Uses the prepared local archive/session. | Initializes an empty R2 live checkpoint and encrypted session. |
| `tracker.py cloud-sync` | Restores cloud state into the collector root and collects updates. | Garmin reads plus R2 checkpoint/session publication and old snapshot pruning; guarded for Render execution. |
| `bulk_import.py publish ARCHIVE.zip --root DIR` | Reads and checks the prepared history export. | Writes only R2 `imports/`, verifies uploads by reading them back, and conditionally updates its manifest. |

Run Python scripts with `uv run python`. `tracker.py --data-dir DIR` is a global
option placed **before** its subcommand. Full-account `--available-at` is the export
email's availability timestamp, not the watch-sync time. Use the README runbook for
authentication, bootstrap, publication, and deployment rather than running them as
part of routine dashboard development.

For analysis, refresh first and open the cache read-only:

```sh
uv run python local_analysis.py refresh
sqlite3 -readonly data/local/analysis.sqlite < analysis.sql
```

Keep both data gaps and freshness visible in any interpretation. A healthy local
HTTP endpoint does not prove that the collector or watch has supplied recent data.

## Validation

Run Python tests and lint after code changes. The full check set also covers the
importer, local reporting, and dashboard:

```sh
uv run pytest -q
uv run ruff check tracker.py setup_env.py bulk_import.py local_analysis.py dashboard.py dashboard_data.py dashboard_metrics.py dashboard_detail.py tests
uv run ruff format --check tracker.py setup_env.py bulk_import.py local_analysis.py dashboard.py dashboard_data.py dashboard_metrics.py dashboard_detail.py tests
node --check dashboard_static/app.js
node --check dashboard_static/summary.js
node --check dashboard_static/insights.js
node --test tests/dashboard_summary.test.cjs tests/dashboard_insights.test.cjs
```

Node is only a development prerequisite for the JavaScript checks; there is no
`npm install` or frontend build. Review formatting differences before applying a
formatter, especially when the working tree already contains unrelated changes.
For documentation-only changes, verify links and commands against the source.

For UI changes, also check the real dashboard at desktop and narrow widths:
overview tiles, opening/closing metric detail, date/grouping controls, filters,
relationship charts, activities, reload behavior, and refresh failure states.
Keep screenshots containing health data under ignored `data/`.
Pytest discovery is restricted to `tests/` so private analysis dependency caches
under `data/` do not contribute third-party test suites.

### Test map

| Test file | Main coverage |
| --- | --- |
| [`test_tracker.py`](../tests/test_tracker.py) | FIT/ZIP import, raw preservation, idempotency, endpoint checkpoints, partial failures, rate limits, R2 checksums/conditional writes/retention, and encrypted sessions. |
| [`test_bulk_import.py`](../tests/test_bulk_import.py) | Export mappings and units, partial coverage, ZIP validation, HRV date matching, API precedence, and separate history publication. |
| [`test_local_analysis.py`](../tests/test_local_analysis.py) | Read-only cloud refresh, cache recovery, report date windows, baselines, gaps, partial data, and freshness. |
| [`test_dashboard_data.py`](../tests/test_dashboard_data.py) | Safe read-only projection, units, provenance, calendar gaps, observed zeros, and activity-list coverage. |
| [`test_dashboard_server.py`](../tests/test_dashboard_server.py) | Asset/API access, Host/Origin restrictions, refresh header, cache failure behavior, and process health. |
| [`dashboard_summary.test.cjs`](../tests/dashboard_summary.test.cjs) | Yesterday and 7/28-day windows, daylight-saving/leap dates, partial/missing/zero handling, activity deduplication, observed coverage, and input immutability. |
| [`test_dashboard_metrics.py`](../tests/test_dashboard_metrics.py) | Recorded local clock time, active swim pace, ambiguous matches, and bounded hourly cache provenance/source preservation. |
| [`dashboard_insights.test.cjs`](../tests/dashboard_insights.test.cjs) | Median/seasonal comparisons, coverage suppression, persistent changes, sleep regularity, incomplete intensity weeks, and exact calendar lags. |

Tests use synthetic records and simulated services. Passing them is local proof;
GitHub publication, cloud bootstrap/deployment, and successful live scheduled
execution must each be verified and reported separately.

## Where to make changes

- **Collection or original archive behavior:** start in `tracker.py`; preserve raw
  bytes, endpoint checkpoints, retry behavior, and conditional cloud publication.
- **Historical export mapping:** start in `bulk_import.py`; preserve source values
  and provenance, unit conversions, and API precedence in the combined cache.
- **Health metrics or reporting:** start in `local_analysis.py` and the analysis
  guide. Reuse its normalization in `dashboard_data.py`; keep missing, real zero,
  source, and partial coverage distinct.
- **Dashboard summaries:** adjust `summary.js` with calculation tests. A new metric
  also needs its API projection/metadata and browser presentation reviewed.
- **Dashboard insights:** `dashboard_metrics.py` projects additional source metrics;
  `dashboard_detail.py` prepares the on-demand hourly cache; `insights.js` contains
  pure comparison, coverage, lag, sleep and weekly-intensity calculations.
- **Dashboard interaction or appearance:** use `app.js`, `index.html`, and
  `style.css`; maintain the asset allowlist in `dashboard.py` if adding files.

Preserve root CLI paths: Render invokes `python tracker.py cloud-sync`, and local
report instructions reference `local_analysis.py` by absolute path. A module move
must account for `PROJECT`, `.env`, cache/static paths, imports, and tests.

## Dependencies and private files

`pyproject.toml` declares dependencies; `uv.lock` locks them. After an intentional
dependency change and lockfile update, regenerate the production export:

```sh
uv export --frozen --no-dev --no-emit-project -o requirements.txt
```

Render installs that export with `pip install --require-hashes -r requirements.txt`.
Review the declaration, lockfile, and export together. Do not hand-edit the generated
requirements or introduce a Node package/build system for ordinary static UI changes.

Keep `.env`, session tokens, exports, SQLite databases, reports, and account-data
screenshots out of Git. `.env.example` is the configuration template. Before any
requested commit, inspect `git status --short` and `git diff`, stage source files
explicitly, and review `git diff --cached` plus `git diff --cached --check`.

Deployments must use the dedicated Garmin Render workspace, with its destination
confirmed and workspace ID supplied explicitly as required by [AGENTS.md](../AGENTS.md).
Never reuse the PhotoStream workspace, services, environment groups, or credentials.
