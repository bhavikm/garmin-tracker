# Repository architecture

Garmin Tracker collects from the official Garmin Connect Personal API into a portable
archive. It runs locally with SQLite/files or on Cloudflare with Workers, D1 and
private R2. The dashboard and local reports read stored data; opening a report does
not trigger Garmin collection. See [setup and operations](PERSONAL_API.md) and
[development](DEVELOPMENT.md) for commands.

## Current data flow

```mermaid
flowchart TD
    Cron[Cloudflare cron] --> DO[GarminCollector Durable Object]
    Garmin[Garmin Personal API] --> DO
    DO --> R2[Private R2 originals and revisions]
    DO --> D1[D1 index and collection jobs]
    D1 --> Viewer[Worker dashboard projection]
    R2 --> Viewer
    Access[Cloudflare Access owner identity] --> Viewer
    Viewer --> Browser[Shared dashboard UI]
    D1 --> Pull[Read-only archive pull]
    R2 --> Pull
    Pull --> Local[Local portable archive]
    Local --> Report[Python report cache and evidence]
    Garmin --> LocalCollector[Local Node collector]
    LocalCollector --> Local
```

The hosted cron dispatches an internal RPC to `GarminCollector`. D1 and R2 remain
the source of truth; the object's SQLite storage does not hold health records.
The same collection logic runs locally. Original bytes are verified before index
references are committed, jobs retain retry state, and rate limits defer work.
Cloud collection runs independently of local report/transfer schedules.

## Source map

| Component | Responsibility |
| --- | --- |
| `setup_personal.py` | Guided local/cloud installation, owner access, private key input and scheduling. |
| `package_personal.py` | Allowlisted source ZIP for a new owner's installation; excludes private configuration and data. |
| `cloud_dashboard/personal/entry.js` | Hosted entrypoint and Durable Object RPC boundary; initializes timezone formatting at startup. |
| `cloud_dashboard/personal/worker.js` | Portable scheduled handler and authenticated dashboard routes. |
| `cloud_dashboard/personal/collector.js`, `garmin.js` | Collection queue, backfill, retry handling and official API downloads. |
| `cloud_dashboard/personal/local.js`, `local-store.js`, `local-daily.js` | Node local server, SQLite/file adapters and local collection command. |
| `cloud_dashboard/personal/projection.js`, `view.js`, `metrics.json` | Shared normalized views, metadata, coverage and freshness. |
| `cloud_dashboard/personal/migrations/0001_archive.sql` | Portable archive schema used by SQLite and D1. |
| `personal_transfer.py`, `personal_sync.py` | Verified backup/restore and incremental synchronization, preserving destination-only data. |
| `personal_legacy.py` | Converts a full verified legacy bundle without modifying its originals. |
| `personal_report.py`, `local_analysis.py`, `report_metrics.py` | Read-only cloud refresh, report-compatible SQLite cache, metric normalization and bounded evidence packets. |
| `archive_io.py` | Private file writes and deterministic serialization shared by Python tools. |
| `dashboard_static/` | Shared HTML/CSS/JavaScript UI, SVG charts, summary calculations and insights. |
| `cloud_dashboard/worker.js` | Shared Access authentication plus the retained legacy snapshot viewer. |

Node.js 24+ runs the local Personal API collector/server and Cloudflare development
tools. Python 3.12 with `uv` runs the archive, installer and reporting tools. The
frontend has no separate build step. Dependencies are locked in `uv.lock` and
`cloud_dashboard/package-lock.json`.

## Storage and ownership

The portable schema indexes original objects, latest records, revisions, collector
jobs and settings. D1/cloud and SQLite/local share that schema. Transfers verify
indexed object hashes and use source snapshots as the cutoff for each run. A backup
with its originals is runnable locally; secrets and machine schedules are separate.

Legacy migration keeps original bytes under content-addressed `v1/legacy/` objects
with a mapping from old names. Imported historical views retain provenance and
partial-day flags. Official responses overlay matching supported fields, including
nulls and genuine zeroes. Historical presence never proves recent collection.

Generated files stay under ignored `data/`:

| Path | Purpose |
| --- | --- |
| `data/personal/` | Default local Personal API archive. |
| `data/personal-cloud/` | Local mirror used by this installation's cloud reporting. |
| `data/local-personal/` | Derived read-only report cache and provenance. |
| `data/backups/` | Verified archive backups. |
| `data/credentials/` | Private scoped credentials, excluded from source distributions. |
| `data/reports/` | JSON evidence, written reports and operational verification. |
| `data/local/` | Legacy checkpoint/history comparison cache. |
| `data/raw/`, `data/auth/`, `data/imports/` | Preserved legacy originals, local session and export history. |

The [analysis guide](../ANALYSIS_GUIDE.md) specifies the current cloud config and
read-only credentials. Configuration templates never contain live keys. Keep R2
private and restrict credentials to the intended bucket. HTTP access checks owner
identity before serving assets or measurements; private responses use `no-store`.

## Legacy compatibility

`tracker.py` retains the local collector, FIT import, original-file preservation and
read-only checkpoint recovery. Its R2 helper is also used by legacy readers and the
explicit import/dashboard publishers. There is no legacy cloud collection or session
publication entrypoint.

`bulk_import.py` handles full-account exports. `dashboard_data.py`,
`dashboard_metrics.py` and `dashboard_detail.py` project the legacy SQLite cache,
including bounded on-demand FIT detail. `dashboard.py` serves that cache on loopback.
The legacy `records`, `fit_files`, `fit_messages`, `completed`, `runs` and `settings`
tables remain readable, as do the export provenance tables and frozen R2 manifests.
See [Legacy archive tools](LEGACY_ARCHIVE.md) and [the local dashboard](../DASHBOARD.md).

The root Python files are scripts and importable modules. Preserve their CLI paths
and imports when changing them: report automations use absolute paths, and caches
are anchored to the project directory. Keep private files and source separate.

## Data interpretation

Dashboards and reports share normalization and coverage rules. Missing values,
observed zeroes and partial dates stay distinct. Source collection time, retrieval
time and watch-upload time are separate. A working dashboard or a successful pull
is not proof of fresh or complete measurements. Use the
[analysis contract](../ANALYSIS_GUIDE.md) for health interpretations and the
[development guide](DEVELOPMENT.md#validation) for verification boundaries.
