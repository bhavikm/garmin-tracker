# Personal API installations

Each installation belongs to one Garmin account. Use the official Personal API key from Garmin Connect. Rotate it before the expiry selected at creation. The application archives daily summaries, sleep, HRV, heart rate, SpO₂, complete daily activity lists and activity originals. Charts derive supported metrics from those responses. Summary stress and breathing values cannot establish intraday coverage. VO₂ and hourly charts stay empty if the API supplies no compatible data.

To look around before using your own data, run the synthetic demo:
`npm --prefix cloud_dashboard ci && npm --prefix cloud_dashboard run demo`.

## Local

Use Python 3.12, Node 24+ and npm. From a clean checkout:

```sh
python3 setup_personal.py local --serve
```

The installer uses pinned npm dependencies, prompts for a masked Garmin key and writes private settings under the ignored data directory. It detects the machine timezone or accepts `--timezone Europe/Berlin`. Add `--schedule` to install a per-user macOS launchd or Linux systemd timer for 4:00 am in the computer’s local timezone. Choose or change the daily time by running `python3 setup_personal.py local --schedule --schedule-time 06:30` (24-hour HH:MM). A scheduled run checks the last seven dates, continues other eligible jobs after a failure, and waits up to ten minutes in total for retries. Longer backoffs carry over to the next run. On macOS, scheduled runs log to `~/Library/Logs/Garmin Tracker/`; rerun with `--schedule` to add logging to an older schedule. On Linux use `journalctl --user -u org.garmin-personal.sync`. To replace an older hourly schedule, unload and remove the old tracker service definition before rerunning setup. On Linux the user service manager must be running. The dashboard server runs while its command is open. Windows users can run the CLI manually.

```sh
node cloud_dashboard/personal/local.js sync
node cloud_dashboard/personal/local.js sync 2026-09-01 2026-09-30
node cloud_dashboard/personal/local.js status
python3 personal_transfer.py --check data/personal
node cloud_dashboard/personal/local.js serve
```

Running `sync` again on the same day fetches today and yesterday again, so run it after your watch syncs in the morning to see last night’s sleep. Naming a date range always fetches those dates again. If one response fails, `sync` finishes the rest, saves the retry and exits with status 1 while work is pending. If Garmin’s login or the account check fails, or Garmin asks for fewer requests, `sync` stops and all requests wait until the retry is due. When Garmin has no file for an activity, the activity stays in the archive, `status` counts it under `activities_without_file`, and the file is checked again whenever that day’s activity list is collected.

The default URL is http://127.0.0.1:8766. The server prints its actual URL and selects a free loopback port if the default is occupied. Set `PORT` to choose explicitly. View and refresh read local data and work offline. The data directory defaults to `data/personal`. The CLI also accepts `GARMIN_PERSONAL_DIR`, `GARMIN_TIMEZONE`, and `GARMIN_PERSONAL_API_KEY`. Process environment takes precedence over private setup settings, then the project’s existing .env. Use different directories for different accounts. To rotate the key for the same owner, rerun setup with `--rotate-key`. Set `GARMIN_HISTORY_START=YYYY-MM-DD` to gradually fill older days in the background.

### Using a saved archive

After the first setup, run `node cloud_dashboard/personal/local.js serve` to open saved data offline. Setup reuses installed dependencies when the package files and Node runtime match. If collection fails during `local --serve`, setup warns you and serves existing data when available. Use `--timezone` to update the saved calendar without replacing the key.

The overview loads the newest 35 indexed dates first. Choose **Load full history and comparisons**, open a metric or switch tabs to include older dates. Refresh reads the archive. Run a sync to request new data from Garmin.

The dashboard and `status` distinguish the last daily response, the latest usable recent summary and the last watch upload reported by Garmin. A zero measurement counts. An empty response or a historical backfill cannot make a recent summary look fresh. If a machine misses a week or more, each regular run gradually revisits missed days, including the last day that may have been partial.

Run `python3 personal_transfer.py --check data/personal` for an offline audit. It checks indexed file sizes and checksums, pending jobs, missing dates and incomplete streams. It lists up to ten recent examples per category. Coverage starts with the earliest Personal API sample and excludes today. Missing measurements and unfinished dates are informational. Damaged files or broken references produce a nonzero exit code. The check does not repair data.

When Garmin supplies a profile ID, the collector saves its hash and checks new sessions against it. A conflicting profile pauses requests. Sync also checks for conflicting archive owners before merging. An older archive without an ID may have no identity to compare, so keep using separate directories and installations for each owner.

### Reports

For report evidence from the local archive:

```sh
python3 personal_report.py weekly
python3 personal_report.py daily
```

These commands check the referenced objects, use the existing analysis rules, and write to the archive’s reports directory. They do not contact Garmin. Each report contains a local check time and a separate time for the latest recent daily collection. Reports keep the seven newest generated database snapshots, any from the past day and the current analysis database. Cleanup leaves original files and saved reports alone. A pulled archive carries the cloud installation’s calendar timezone. For cloud data, pull a verified local copy first. Repository users can combine a read-only pull and report with `local_analysis.py weekly --personal-config CONFIG --personal-root data/personal-cloud --credentials-file PRIVATE_JSON`; see `ANALYSIS_GUIDE.md`. Existing automations need that explicit source selection when migrating.

## Cloudflare Free

On a Mac or Linux computer with Python 3.12 and Node.js 24+ (including npm), open a terminal in the repository and run:

```sh
python3 setup_personal.py cloud
```

1. Sign in to Cloudflare when your browser opens. Choose the destination account in the terminal, an installation name and the email that will sign in to the dashboard. The installer uses your computer’s timezone unless you supply `--timezone`.
2. Choose **recent** for the latest seven dates, **30**, **90**, **365**, or an earliest date such as **2020-01-01**. The numbered choices count calendar dates including today. Recent collection continues while the scheduled Worker fills older available dates whenever its queue is idle. A long history arrives gradually, and coverage depends on the Garmin endpoint.
3. Follow the account-specific links to register a workers.dev address, activate R2 storage, and enrol in Zero Trust. Complete each browser step, then press Enter in the terminal. Cloudflare handles plan and payment details. In the token page, create a short-lived custom token limited to the selected account with the three permissions printed by setup. Paste it at the hidden prompt. Setup uses it to create the private Access application.
4. Create your Personal API key in the Garmin page opened by setup and paste it at the hidden prompt. Setup deploys the Worker, database, private bucket and ten-minute schedule. If Cloudflare denies automatic bucket creation, the installer guides you through creating the private bucket in the browser.
5. Setup checks that anonymous dashboard requests redirect to your Access login, opens the dashboard for you to sign in, and separately checks the cloud database for the first archived response for up to 30 minutes. If the schedule runs with an empty queue after a redeploy, setup reports that separately and leaves the Garmin key unverified. An empty dashboard can be normal during the first collection cycle. You can close the terminal after deployment and the schedule continues in Cloudflare.

To resume setup, keep the extracted folder and rerun the same command with the same account and installation name. To adjust the history window later, rerun setup and change the choice. Selecting **recent** stops queueing additional historical dates and keeps archived data.

For an existing or scripted installation, you can still specify the account and installation explicitly. For example:

```sh
python3 setup_personal.py cloud --account-id YOUR_ACCOUNT_ID --name YOUR_FRESH_INSTALL_NAME \
  --owner you@example.org --timezone Europe/Berlin --history-start 2020-01-01
```

Wrangler needs permission to deploy the Worker, create/modify D1, and create the private bucket. Sign in to Wrangler or supply a scoped Cloudflare API token through its standard environment. If bucket creation is denied, create a private Standard bucket of the selected name in the target account and rerun with `--existing-bucket`. Use a dedicated new namespace for each install. Setup saves the selected database ID and installation config in ignored files and applies migrations on each run.

For automatic Access configuration, supply the prompted Cloudflare setup token with permission to read the Workers subdomain and Zero Trust organization and create Access applications/policies in this account. It sends the token directly to Cloudflare and creates an exact-host app with an exact-email allow policy. Alternatively create the app in Zero Trust and pass `--issuer https://YOUR-TEAM.cloudflareaccess.com --audience YOUR_APP_AUD --owner you@example.org`. The Worker verifies the signature, issuer, audience and owner on every HTTP request. Deploying with `--collector-only` disables all viewer and API requests at the Worker, including on an existing installation. Leave out the viewer flags. Collection continues and any existing Access policy is preserved. Redeploy in viewer mode with the same owner to restore access. Preview routes are disabled. Test an anonymous request and an owner sign-in on the deployed URL. [Cloudflare Access for Workers](https://developers.cloudflare.com/workers/configuration/cloudflare-access/)

The hosted entry point prepares timezone formatting during Worker startup, before any scheduled invocation. The setup CLI updates older `worker.js` installation configs to `entry.js`; keep that entry point when deploying manually. The portable `worker.js` handler remains shared with local mode.

The hosted cron dispatches one internal RPC to a SQLite-backed Durable Object named `GarminCollector`. This gives collection the documented 30-second CPU budget on the Workers Free plan; the ordinary cron Worker only dispatches and awaits completion. D1 and private R2 remain the source of truth, with no health data stored in the object’s SQLite storage. Collection has no public HTTP route. The installer adds the `COLLECTOR` binding and `collector-v1` class migration when upgrading an existing installation.

The template runs up to four queued units every ten minutes. Each unit is a separate RPC call: it either collects one response or does queue bookkeeping (seeding the day or advancing backfill), so the two keep separate invocation budgets. A tick ends early when the queue is idle or paused, or when a unit fails. The daily queue covers the last seven dates and starts after local midnight. Today and yesterday are fetched again after 09:00 and 13:00 local time, so last night’s sleep appears the same day. A year of history takes about five days. The first week populates gradually. Recent dates have priority. The installer stores the selected earliest date in the Worker setting `GARMIN_HISTORY_START`. Each job archives its source before updating D1. If one fails, successful streams stay readable. A 429 delays all further requests. Revoked credentials pause collection for an hour before retrying. Inspect Workers logs and query D1 for counts grouped by kind, done and error. A job failure records its retry before throwing; upstream 5xx responses therefore appear as exception invocations even when a later attempt succeeds. The additional `retry_scheduled` log records only stream, stage, HTTP status, attempt and retry time. Unknown failures remain exceptions. Logs contain no measurements or credentials. Original files are streamed, hashed and read back on both runtimes. A temporary read error retries verification. A missing or damaged pending download triggers a replacement. After two quick replacements the collector retries once a day. Failed unverified bytes stay in storage outside the backup index.

R2 Standard includes monthly allowances and bills excess usage. Account-wide quotas matter for shared accounts. Inspect storage, requests and scheduled CPU after initial backfill. [R2 pricing](https://developers.cloudflare.com/r2/pricing/) · [Durable Object limits](https://developers.cloudflare.com/durable-objects/platform/limits/) · [Durable Object pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) · [Workers limits](https://developers.cloudflare.com/workers/platform/limits/)

## Sync local and cloud archives

Run these commands on the computer holding the local archive. Select two installations for **the same Garmin owner**. The config selects the Cloudflare account, D1 database and private R2 bucket. The default local directory is `data/personal`; use `--local PATH` to select a different one.

```sh
# One-off local to cloud
python3 personal_sync.py push --config cloud_dashboard/personal/wrangler.NAME.local.json

# One-off cloud to local (can initialize an empty local archive)
python3 personal_sync.py pull --config cloud_dashboard/personal/wrangler.NAME.local.json

# Schedule either direction. This example pulls at 05:30 each day.
python3 personal_sync.py pull --config cloud_dashboard/personal/wrangler.NAME.local.json --schedule --schedule-time 05:30
```

`--schedule` installs a daily macOS or Linux user job. Its default time is **04:00** on the computer’s clock. Rerun with a new time to change that direction’s timer. Each direction and archive pair has a separate service label, printed during installation. For unattended operation pass `--credentials-file /absolute/private/path/sync.json` when installing the schedule. Use a mode-600 JSON object outside Git. Only its path is stored in the scheduler definition. Set `CLOUDFLARE_API_TOKEN` with D1 Read for pull, or D1 Write for push. Token-authenticated pulls use one read-only query for a consistent index snapshot; they do not require D1 export or interactive login. Cloudflare scopes D1 permission to the selected account. The API result-size limit is enforced; an oversized or incomplete snapshot fails without replacing the previous cache. For a dashboard protected by Access, the direct R2 option uses `GARMIN_SYNC_R2_ACCESS_KEY_ID` and `GARMIN_SYNC_R2_SECRET_ACCESS_KEY` in that same file. Generate credentials restricted to the selected Garmin bucket, with read permission for pull or read/write for push. Install boto3 for this optional backend in the Python environment used by the scheduled command (`uv sync --frozen`). The default storage backend uses a temporary Wrangler binding. It needs a usable Access login interactively or an authorized Access service token when run unattended. The computer must be available for either direction. A collection job and a transfer job are independent; choose times accordingly.

Each run compares snapshots of the two indexes, transfers only missing indexed originals, and merges new revisions. New objects are verified before publishing references. The newer fetch wins for a matching stream/key, with deterministic ordering on ties. Data present only at the destination is retained. The source snapshot defines the cutoff for that run. Rerunning safely picks up later changes or resumes after interruption. Each installation retains its own collection jobs, credentials, reports and settings. For a full handoff including collector checkpoints, use the restore command below.

## Import a legacy recovery bundle

`python3 -m migration.convert` converts a verified legacy recovery bundle into a **new** portable
archive without modifying its source. The bundle must contain `offline-dashboard/current.json`
pointing to its combined SQLite database and `offline-dashboard/dashboard.json`, plus
all referenced `raw/`, `snapshots/`, `imports/` and `state/latest.json` originals.
Validate the recovered dashboard against the legacy published snapshot before conversion.
The metadata records the database and export checksums. Do not use an analysis cache alone.

```sh
python3 -m migration.convert data/recovery/legacy data/legacy-migration
python3 personal_transfer.py data/legacy-migration data/backups/legacy-migration
python3 personal_sync.py push --local data/legacy-migration --config CONFIG --credentials-file PRIVATE_JSON
```

The converter retains source bytes in content-addressed `v1/legacy/` objects and keeps a
manifest mapping the old names to those objects. Historical daily, hourly, activity and
fitness views retain their source and partial-day flags. New Personal API records overlay
matching supported fields, including nulls and zeroes, while the originals remain intact.
Pull the merged cloud archive to a fresh folder and verify reports and charts before
switching a report automation. Preserve the original recovery bundle and backups
after cutover; stopping an old collector does not require deleting its archive. An imported history date never establishes current collection freshness.

## Rebuild saved activity display values

If an older installation shows a 50 m pool as 5,000 m, update the source and
rebuild its derived activity views. The activity-list API stores pool length in
centimetres, independently of the preferred display unit. Original JSON and FIT
files, collection timestamps and jobs are preserved. Missing lengths remain missing.

For a local installation, preview then apply:

```sh
node cloud_dashboard/personal/reproject.js data/personal
node cloud_dashboard/personal/reproject.js data/personal --apply
```

For Cloudflare, deploy the updated collector first, pull a fresh archive using
the existing private sync credentials, then generate and apply a guarded patch:

```sh
python3 personal_sync.py pull --local data/personal-cloud --config CONFIG --credentials-file PRIVATE_JSON
node cloud_dashboard/personal/reproject.js data/personal-cloud --sql data/activity-projections.sql
cloud_dashboard/node_modules/.bin/wrangler d1 execute DB --remote --config CONFIG --file data/activity-projections.sql
```

The SQL file contains private activity data; keep it under ignored `data/` and do
not commit it. Each update checks the original reference, fetch time and previous
display value, so a concurrent collection or repeated patch cannot overwrite a
newer sample. Pull again after applying; if concurrent collection skipped an
update, regenerate the patch from the refreshed archive. Preview returns zero
candidates once the views match the current projection. Run the local `--apply`
command on previously synced local copies too: sync preserves fetch timestamps
and does not guarantee that a derived-only correction wins its tie-break.
Refresh the dashboard.

## Backup and moving between hosts

The SQLite tables in D1 and on disk share one schema. The transfer CLI copies every indexed original, revision and checkpoint and verifies SHA-256. A verified local backup is a runnable archive. Secrets, generated reports and local machine settings are separate.

```sh
python3 personal_transfer.py data/personal data/backups/first
python3 personal_transfer.py --from-cloud cloud_dashboard/personal/wrangler.NAME.local.json data/restored
python3 personal_transfer.py --to-cloud data/backups/first cloud_dashboard/personal/wrangler.NEW_NAME.local.json
```

For cloud transfer, token-authenticated reads use the D1 query API; interactive reads fall back to Wrangler export. Writes use Wrangler import. R2 uses bucket-scoped S3 credentials when supplied, otherwise a short-lived authenticated remote binding to the installation’s named R2 bucket. Only this bucket is included in the transfer binding. Provisioning requires separate permissions. Restore to a freshly provisioned private bucket and empty migrated database. Deploy the destination with an empty cron list before importing. After verification, install the owner's key, set the timezone, stop the previous writer, and enable scheduling. To try the local backup, set `GARMIN_PERSONAL_DIR=data/backups/first` and start the local server. To stop local scheduling, remove the user launchd job or disable the systemd timer named `org.garmin-personal.sync`; the archive remains on disk.

## Verification commands

```sh
python3 -m pytest -q tests/test_personal_archive.py
npm --prefix cloud_dashboard test
npm --prefix cloud_dashboard run test:runtime
```

The runtime smoke uses synthetic data in workerd with D1 and R2. Verify live scheduled collection independently. The legacy full-account export and collector checkpoint use different storage formats. Retain those originals and verified recovery bundles after migration.

## Local research

Open Research to compare similar days and check recurring patterns. See
[the research guide](RESEARCH.md) for experiments, weekly follow-up,
Microsoft 365 and weather. The local research folder is separate from transfers.
