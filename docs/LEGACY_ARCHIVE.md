# Legacy archive tools

These tools support the original archive format and historical comparisons. Ongoing
collection and reporting use the [Personal API archive](PERSONAL_API.md). The legacy
cloud checkpoint is frozen; checking R2 again does not make its measurements current.

## Local configuration and recovery

```sh
uv sync --frozen
uv run python setup_env.py
```

The setup helper creates a private `.env` from `.env.example` and refuses to replace
an existing file. For legacy R2 readers, fill in the account, bucket and scoped
**read-only** S3 credentials locally. The current Personal API archive uses its own
installation config and credentials file, described in [the analysis guide](../ANALYSIS_GUIDE.md).
Existing `.env`, authentication files, exports and backups are retained; never commit them.

Recover the last legacy collector database into a fresh directory:

```sh
uv run python tracker.py --data-dir data/recovery/checkpoint pull
```

Recovery checks the snapshot's SHA-256 before installing it and refuses to overwrite
an existing database. It downloads the database only, not raw originals or authentication.
It is not a complete archive backup. Preserve the full recovery bundle and exports for
conversion with [personal_legacy.py](PERSONAL_API.md#import-a-legacy-recovery-bundle).

For a read-only legacy comparison cache:

```sh
uv run python local_analysis.py refresh
sqlite3 -readonly data/local/analysis.sqlite < analysis.sql
uv run python dashboard.py --cached
```

This cache combines the frozen collector snapshot and the historical supplement.
API records win for overlapping kind/key, including missing fields. History fills
missing records without changing collection checkpoints. `current.json` records
provenance and the R2 check time separately from collection time. Reports must state
that this source is frozen. Use the Personal API flags for current reports.

## FIT and full-account exports

```sh
uv run python tracker.py import-fit data/manual/sample.zip
uv run python tracker.py status
uv run python bulk_import.py build data/imports/account-export.zip \
  --root data/imports/processed --available-at 2026-10-06T00:00:00Z
```

Replace the example paths and timestamp with the actual export and its availability
time. Export availability is not watch-sync time. Small FIT imports preserve original
ZIP/FIT bytes and use hashes to prevent duplicates. Numeric fields with unknown
meaning remain unlabelled. ZIP members are read without extracting their paths.

The full-account importer preserves JSON, indexes nested files and decodes selected
FIT summaries into a separate history database. Rebuilding replaces only derived
output. `export_documents`, `export_files`, `export_fit_summaries` and
`export_provenance` retain the evidence behind normalized records. Detailed samples
remain in the original ZIP for on-demand decoding; missing dates are not invented.
See [the reporting rules](../ANALYSIS_GUIDE.md) for units, partial days and HRV date inference.

For an explicitly requested update of a legacy archive, `bulk_import.py publish
ARCHIVE.zip --root DIR` writes only `imports/`, verifies uploads by reading them back,
and conditionally updates `imports/latest.json`. It requires bucket-scoped write
credentials. It does not update collector checkpoints or authentication. It does not
import into the Personal API archive automatically; use a verified recovery bundle
and the conversion/transfer tools for that migration.

## Optional local collector

For an existing legacy installation that still needs an explicit local collection:

```sh
uv run python tracker.py login
uv run python tracker.py sync
# Optional older history:
uv run python tracker.py sync --start-date 2020-01-01 --batch-days 7
```

Login prompts in your terminal and saves the session privately under `data/auth/`.
The password is not stored. This collector uses `garminconnect`; it is separate from
the official Personal API collector. It writes only its local archive and session.
The global `--data-dir DIR` option goes before the command when using another root.

The first default run requests seven recent dates. Later runs refresh recent dates
and backfill missing historical dates per stream. Endpoint failures keep successful
work and remain eligible for retry. Rate-limit/authentication failures stop further
requests. Raw revisions are retained, and missing measurements remain missing.
Activity files are downloaded once; remote deletions and older edits outside the
recent window are not automatically propagated.

## Legacy snapshot viewer

`dashboard_publish.py build` reads the legacy R2 archive and prepares a local dashboard
under `data/cloud-dashboard/`. It never calls Garmin. The explicit `publish` command
can write verified `dashboard/` snapshots to the legacy bucket for comparison; it is
not scheduled. It checks source manifests and read-back hashes before changing the
pointer, retains seven referenced snapshots and prunes only its own older snapshots.

`cloud_dashboard/worker.js` and the top-level Wrangler template retain the private
snapshot viewer and shared Access authentication code. The current installation uses
`cloud_dashboard/personal/entry.js` instead. See [Cloud dashboard](CLOUD_DASHBOARD.md).
