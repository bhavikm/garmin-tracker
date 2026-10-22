# Repository architecture

The optional [cloud dashboard adapter](CLOUD_DASHBOARD.md) runs the existing data
projection after Render collection and serves private prepared snapshots through
Cloudflare Access. Its deployment status must be verified separately. Local Codex
reports continue to use their existing cache and commands.

Garmin Tracker has four parts: a scheduled collector, a historical export importer,
a local analysis cache, and a local web dashboard. They share SQLite records and
normalization rules. The dashboard and reports consume stored data; refreshing them
does not collect new measurements from Garmin.

For operating commands, see the [README](../README.md),
[dashboard guide](../DASHBOARD.md), and [analysis guide](../ANALYSIS_GUIDE.md).
For changing and testing the code, see [Development](DEVELOPMENT.md).

## Stack

| Layer | Implementation |
| --- | --- |
| Runtime | Python 3.12, managed locally with `uv` |
| Garmin collection | `garminconnect`; official `garmin-fit-sdk` for FIT decoding |
| Storage | SQLite with JSON payloads; original files stored by content hash |
| Cloud archive | Private Cloudflare R2, accessed through `boto3`'s S3 client |
| Session protection | `cryptography` Fernet encryption for the remote Garmin session |
| Local configuration | Environment variables and `python-dotenv` |
| Dashboard server | Python standard-library `ThreadingHTTPServer`, bound to `127.0.0.1` |
| Dashboard UI | Plain HTML, CSS, JavaScript, and SVG charts; no frontend build step |
| Scheduled collection | Render cron job defined in `render.yaml` |
| Checks | `pytest`, Ruff, and Node's built-in test runner for summary calculations |

There is no React, Flask, FastAPI, external chart service, or cloud database server.
Node is used for JavaScript checks, not to run the dashboard.

## Data flow

```mermaid
flowchart TD
    Garmin[Garmin Connect] --> Collector[tracker.py: collector]
    Collector --> Live[Local collector SQLite and raw files]
    Live --> R2[Private R2: state, snapshots, raw files]
    Export[Full-account export ZIP] --> Importer[bulk_import.py: build]
    Importer --> History[Local history SQLite]
    History --> Publish[bulk_import.py: explicit publish]
    Export --> Publish
    Publish --> Imports[Private R2: imports]
    R2 --> Refresh[local_analysis.py: refresh]
    Imports --> Refresh
    Refresh --> Cache[Validated local analysis cache]
    Cache --> Reports[Daily and weekly JSON evidence]
    Cache --> Projection[dashboard_data.py]
    Projection --> Server[dashboard.py: local HTTP API]
    Server --> Browser[dashboard_static: browser UI]
```

Arrows show data movement, not automatic triggers. Local `tracker.py sync` collects
without publishing; the Render `cloud-sync` command restores and publishes cloud
checkpoints. Full-account history publication is a separate explicit command.

The local Codex report schedules are configured outside this repository. They run
the analysis helper and produce written reports from its evidence. The Python helper
does not call an LLM. Render's collector runs independently of those local schedules.

## Source map

| File or directory | Responsibility |
| --- | --- |
| [`tracker.py`](../tracker.py) | Collector CLI, endpoint/date checkpoints, archive schema, FIT/ZIP import, original-file preservation, R2 snapshots, and encrypted Garmin sessions. Also supplies shared file/locking helpers. |
| [`bulk_import.py`](../bulk_import.py) | Builds a separate history database from a full-account export. Preserves JSON and provenance, indexes FIT files, decodes selected summaries, and explicitly publishes the supplement under R2 `imports/`. |
| [`local_analysis.py`](../local_analysis.py) | Downloads and validates cloud snapshots, merges history with API precedence, normalizes daily metrics, and prepares bounded daily/weekly report evidence. |
| [`dashboard_data.py`](../dashboard_data.py) | Read-only projection of the analysis cache into dashboard JSON: daily metrics, activities, source/coverage flags, and freshness. Keeps raw payloads and private configuration out of responses. |
| [`dashboard_metrics.py`](../dashboard_metrics.py) | Sleep clocks, intensity/stress, sparse dated VO₂ estimates, unique FIT swim matching, coverage and method annotations. |
| [`dashboard_detail.py`](../dashboard_detail.py) | Bounded on-demand local FIT decoding into checksum-keyed hourly stress aggregates under `data/local/dashboard/`. |
| [`dashboard.py`](../dashboard.py) | Local HTTP server, asset allowlist, request checks, cache refresh coordination, and dashboard API routes. |
| [`dashboard_static/index.html`](../dashboard_static/index.html) | Page structure, controls, metric detail, relationship explorer, and activity table. |
| [`dashboard_static/app.js`](../dashboard_static/app.js) | Browser state, filtering, SVG charts, interaction, tooltips, tables, CSV export, and view preferences. |
| [`dashboard_static/summary.js`](../dashboard_static/summary.js) | Pure overview/activity calculations shared by the browser and Node tests. Keeps date windows, missing values, partial observations, and known-zero activity days consistent. |
| [`dashboard_static/insights.js`](../dashboard_static/insights.js) | Pure median/seasonal comparisons, coverage rules, persistent-change display, sleep regularity, weekly intensity and calendar-lag relationships. |
| [`dashboard_static/style.css`](../dashboard_static/style.css) | Compact dark theme and responsive layout. |
| [`setup_env.py`](../setup_env.py) | Creates a private `.env` from the template with a generated encryption key; refuses to overwrite an existing file. |
| [`analysis.sql`](../analysis.sql) | Example SQLite queries for archived summaries, activities, and FIT data. |
| [`tests/`](../tests/) | Synthetic Python tests and JavaScript summary tests; see the [test map](DEVELOPMENT.md#test-map). |

### Configuration and documentation

| File | Purpose |
| --- | --- |
| [`pyproject.toml`](../pyproject.toml) | Python dependencies, development dependencies, pytest and Ruff configuration. |
| [`uv.lock`](../uv.lock), [`.python-version`](../.python-version) | Locked dependency resolution and local Python version. |
| [`requirements.txt`](../requirements.txt) | Generated, hashed production dependency export used by Render. |
| [`render.yaml`](../render.yaml) | Cron configuration and environment-variable declarations. Its existence is not proof of a successful deployment or scheduled run. |
| [`.env.example`](../.env.example), [`.gitignore`](../.gitignore) | Configuration template and exclusions for credentials, archives, caches, and generated files. |
| [`README.md`](../README.md) | Entry point, operating/setup instructions, cloud runbook, and dated verification history. |
| [`DASHBOARD.md`](../DASHBOARD.md) | Dashboard startup, controls, date windows, coverage, and privacy behavior. |
| [`ANALYSIS_GUIDE.md`](../ANALYSIS_GUIDE.md) | Authoritative reporting rules, freshness checks, metric interpretation, and report format. |
| [`AGENTS.md`](../AGENTS.md) | Project development, deployment, and data-handling instructions for agents. |

### Dependency boundaries

The root Python files are both scripts and importable modules. `bulk_import` uses
`tracker`'s archive/storage helpers. `local_analysis` uses those helpers and the
importer's extra table definitions. `dashboard_data` uses the analysis normalizers;
`dashboard` connects that projection to the refresh helper and HTTP server.

This reuse keeps dashboard and report interpretations aligned. It also means moving
one file is not just a cosmetic change: imports, script commands, tests, and paths
derived from `__file__` must remain consistent.

## Storage and ownership

All generated local data belongs under ignored `data/`. These are logical paths,
not a claim that every directory exists in every checkout:

```text
data/
  analysis.sqlite         Local collector / small FIT-import database
  raw/                    Original content-addressed API, FIT, and ZIP bytes
  auth/                   Local Garmin session files
  imports/processed/      Full-account import output (history.sqlite, summary.json)
  local/
    snapshots/            Validated API snapshot versions
    history.sqlite        Downloaded history supplement cache
    combined/             Derived API + history databases
    analysis.sqlite       Stable symlink to the selected analysis database
    current.json          Cache metadata and freshness information
  reports/                Daily/weekly JSON evidence and written reports
```

The collector's root can be changed with `--data-dir` / `DATA_DIR`; Render uses
`/tmp/garmin-tracker`. `bulk_import.py --root` selects the import output directory.
Local analysis and dashboard cache paths are anchored to the project directory.

### SQLite model

| Table or view | Meaning |
| --- | --- |
| `records` | Latest payload per `(kind, record_key)`, with fetch time and original-object reference. |
| `fit_files`, `fit_messages` | Content-hash import identity and decoded FIT messages. Unknown numeric field IDs are preserved. |
| `completed` | Successful endpoint/date checkpoints; separate from actual measurement coverage. |
| `runs`, `settings` | Collection run reports and persistent collector settings. |
| `daily_summary`, `sleep_summary`, `activities` | Convenience SQL views over JSON records. Reporting code applies additional normalization and coverage rules. |
| `export_documents`, `export_files`, `export_fit_summaries`, `export_provenance` | Historical source documents, file index, selected FIT summaries, and record provenance. Added by the full-account importer and retained in the combined cache. |

Revised API payloads replace the current `records` row while original raw versions
remain preserved by content hash. During the local history merge, an existing API
record wins for its entire kind/key, even when a field is missing. History fills
missing records; it does not overwrite API records or complete API checkpoints.

### R2 object groups

| Prefix/key | Owner and purpose |
| --- | --- |
| `raw/` | Collector's original archived bytes. |
| `snapshots/`, `state/latest.json` | Collector's compressed SQLite checkpoints and current manifest. Publication uploads originals first and conditionally updates the manifest to reject stale writers. The manifest tracks up to seven snapshots; successful publications prune older referenced snapshots. A rejected publication can leave an unreferenced snapshot. |
| `auth/garmin_tokens.enc` | Encrypted Garmin session used by cloud collection. |
| `imports/`, `imports/latest.json` | Separate original full-account export and derived history snapshot, published by `bulk_import.py`. |

The bucket stays private. Analysis refreshes only read R2; dashboard refreshes use
that same path. Neither reader accesses Garmin session tokens or writes cloud objects.
See the [development command boundaries](DEVELOPMENT.md#command-boundaries) before
using collector, authentication, or publication commands.

## Dashboard contract

`GET /api/data` returns the normalized cache projection. `GET /api/health` proves
only that the local server responds. `POST /api/refresh` checks R2 again and requires
`X-Dashboard-Request: 1`. A failed refresh retains the previous usable cache with a
warning. The server checks Host/Origin and serves only explicitly named assets.
`POST /api/hourly` requires the same local request header and prepares derived hourly
history from the original local ZIP. It has no network access or source writes.

The overview currently has ten health measures: steps, resting heart rate, stress,
sleep duration, sleep score, overnight HRV, Body Battery high/low, and waking/sleep
respiration. Three activity tiles show count, distance, and duration. Seven additional
daily metrics appear in an expandable grid, with dated VO₂ estimates in a separate
panel. Sleep habits, completed intensity weeks, seasonal comparisons, a coverage
calendar and consecutive-day exploration use the same projection. Detailed pool
swimming and hourly stress use preserved FIT source data. More streams remain
archived than normalized into dashboard tiles, including SpO2 and heart-rate traces.

Dates use Australia/Melbourne. Missing observations stay missing; only confirmed
empty API activity lists establish zero-activity days. Partial and source coverage
are carried through the API and UI. Tile windows and detail filters have different
roles, documented in the [dashboard guide](../DASHBOARD.md). The browser stores view
preferences only; health responses use `no-store` and no external frontend services.

## Does the repository need reorganizing?

No major source reorganization is needed at its current size. Root scripts provide
simple, established commands; `tests/` and `dashboard_static/` already separate
their concerns. Technical documentation now lives together in `docs/`, with an index
in the README. The existing root guides remain at the paths used by workflows.

The useful next changes, when the related code grows, are:

1. Split `dashboard_static/app.js` into chart rendering, view/state, and interaction
   modules as more dashboard views are added. Keep `summary.js` as the independently
   tested calculation layer.
2. Extract shared storage, schema, and normalization modules if another collector
   or consumer needs them. Keep root CLI wrappers stable. In particular, `R2` owns
   snapshot recovery/publication as well as S3 access, and `local_analysis.py` derives
   its cache root from its own location.
3. Move the README's growing operational history/runbook into dedicated documents
   if it becomes difficult to navigate; preserve links and dated verification evidence.

A `src/` migration would also require packaging/import configuration, test changes,
and care with Render and automation entry points. There is no present need to take
on that work solely to change the folder layout.
