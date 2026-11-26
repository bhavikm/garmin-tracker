# Archive migration and historical recovery

The `migration/` package preserves readers and converters for older Garmin archives.
It has no hosting-service dependency and never collects from Garmin. New users should
start with [Personal API setup](PERSONAL_API.md); these tools are optional.

## Convert a verified recovery bundle

```sh
python3 -m migration.convert data/recovery/legacy data/legacy-migration
python3 personal_transfer.py data/legacy-migration data/backups/legacy-migration
python3 personal_sync.py push --local data/legacy-migration --config CONFIG --credentials-file PRIVATE_JSON
```

Conversion is offline and additive. It requires a new destination, verifies source
checksums and keeps original bytes and provenance. The bundle must include
`offline-dashboard/current.json`, its referenced combined database,
`offline-dashboard/dashboard.json` and every referenced original. An analysis cache
alone is not a complete recovery bundle. See [the conversion requirements](PERSONAL_API.md#import-a-legacy-recovery-bundle).

## Recover a historical checkpoint

From the repository root, install Python 3.12 dependencies and optionally create
private configuration for the frozen R2 bucket:

```sh
uv sync --frozen --group migration
uv run python -m migration.setup_env
uv run python -m migration.recover --data-dir data/recovery/checkpoint pull
```

The configuration helper uses `migration/.env.example` and refuses to overwrite `.env`. Supply bucket-scoped **read-only**
R2 credentials locally. Recovery checks SHA-256 before installing the database and
refuses to overwrite an existing database. It does not download raw originals or
sessions and is not a complete archive backup. Keep existing bundles, exports and
credentials private. The current Personal API archive uses its own config.

## Read historical data

```sh
uv run python -m migration.analysis refresh
sqlite3 -readonly data/local/analysis.sqlite < migration/analysis.sql
uv run python -m migration.dashboard --cached
uv run python -m migration.prepare build --root data/recovery/legacy/offline-dashboard
```

These commands read the frozen R2 checkpoint/export or its local cache. Preparation
can download the original export for bounded hourly decoding, verifies it, and writes
only local output. It never publishes a cloud dashboard. A complete recovery bundle
also needs all referenced originals; preparation alone does not gather the entire archive.

API records win over export records for matching historical kind/key. Missing values
and partial dates remain distinct from zero. Historical source time and a new R2 check
time are different; a frozen archive cannot establish current collection freshness.
For current reports, use `local_analysis.py` or `personal_report.py`.

## FIT and full-account exports

```sh
uv run python -m migration.recover --data-dir data/imports/sample import-fit data/manual/sample.zip
uv run python -m migration.recover --data-dir data/imports/sample status
uv run python -m migration.bulk_import build data/imports/account-export.zip \
  --root data/imports/processed --available-at 2026-10-06T00:00:00Z
```

Use actual paths and the export availability timestamp. Availability is not watch-sync
time. Imports preserve original ZIP/FIT bytes, prevent duplicates by hash and never
extract untrusted archive paths. Unknown numeric fields are not assigned guessed
meanings. The full-account importer builds a separate history database with source
JSON, file indexes, selected FIT summaries and provenance. Detailed samples stay in
the original ZIP; missing dates are not invented.

For an explicitly requested historical archive update, `python -m migration.bulk_import
publish ARCHIVE.zip --root DIR` writes only the old bucket's `imports/`, verifies uploads
and conditionally updates its manifest. It needs separately scoped write credentials.
It does not change collector checkpoints or import into the current archive automatically.
Use a verified bundle and the conversion/transfer workflow for that.

No old Garmin login, unofficial collector, session publication or hosted snapshot
publisher remains. Shared report/file helpers live outside `migration/`.
