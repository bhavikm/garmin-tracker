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
    Garmin --> MenuBar[Mac menu bar app, live and read-only]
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
| `cloud_dashboard/personal/local.js`, `local-server.js`, `local-store.js`, `local-daily.js` | Local CLI, loopback dashboard server, SQLite/file adapters and local collection command. |
| `cloud_dashboard/personal/demo.js` | Synthetic demo: fake Garmin client, real collector, throwaway archive and local server. |
| `cloud_dashboard/personal/projection.js`, `view.js`, `metrics.json` | Shared normalized views, metadata, coverage and freshness. |
| `cloud_dashboard/personal/migrations/0001_archive.sql` | Portable archive schema used by SQLite and D1. |
| `personal_transfer.py`, `personal_sync.py` | Verified backup/restore and incremental synchronization, preserving destination-only data. |
| `migration/convert.py` | Converts a full verified legacy bundle without modifying its originals. |
| `personal_report.py`, `local_analysis.py`, `report_metrics.py` | Read-only cloud refresh, report-compatible SQLite cache, metric normalization and bounded evidence packets. |
| `archive_io.py` | Private file writes and deterministic serialization shared by Python tools. |
| `dashboard_static/` | Shared HTML/CSS/JavaScript UI, SVG charts, summary calculations and insights. |
| `cloud_dashboard/http.js` | Shared Access authentication, security headers and frontend asset allowlist. |
| `menubar/` | Optional native macOS menu bar app; reads today's values live from the Personal API, separate from the archive. See [Mac menu bar stats](MENU_BAR.md). |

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

## Historical migration tools

The optional `migration/` package contains historical SQLite/FIT import, R2 checkpoint
recovery, export mapping, comparison reports, local dashboard projection and conversion
into the current portable format. It does not collect from Garmin or host a cloud
snapshot publisher. `migration/storage.py` accesses the frozen private R2 archive;
`migration/archive.py` preserves the original schema and raw bytes.

Current reporting imports shared file/locking helpers from `archive_io.py` and metric
rules from `report_metrics.py`. It does not import the historical collector or readers.
Without cloud flags, `local_analysis.py` selects `data/personal`; cloud flags explicitly
select D1/R2 and `data/personal-cloud`. Existing report automation paths remain stable.

The historical `records`, FIT, checkpoint and export provenance tables remain readable.
See [Archive migration](LEGACY_ARCHIVE.md) and [the historical viewer](HISTORICAL_DASHBOARD.md).

## Data interpretation

Dashboards and reports share normalization and coverage rules. Missing values,
observed zeroes and partial dates stay distinct. Source collection time, retrieval
time and watch-upload time are separate. A working dashboard or a successful pull
is not proof of fresh or complete measurements. Use the
[analysis contract](../ANALYSIS_GUIDE.md) for health interpretations and the
[development guide](DEVELOPMENT.md#validation) for verification boundaries.
