# Personal API installations

Each installation belongs to one Garmin account. Use the official Personal API key from Garmin Connect. Rotate it before the expiry selected at creation. The application archives daily summaries, sleep, HRV, heart rate, SpO₂, complete daily activity lists and activity originals. Charts derive supported metrics from those responses. Summary stress and breathing values cannot establish intraday coverage. VO₂ and hourly charts stay empty if the API supplies no compatible data.

## Local

Use Python 3.12, Node 24+ and npm. From a clean checkout:

```sh
python3 setup_personal.py local --serve
```

The installer uses pinned npm dependencies, prompts for a masked Garmin key and writes private settings under the ignored data directory. It detects the machine timezone or accepts `--timezone Europe/Berlin`. Add `--schedule` to install a per-user macOS launchd or Linux systemd timer for 4:00 am in the computer’s local timezone. Choose or change the daily time by running `python3 setup_personal.py local --schedule --schedule-time 06:30` (24-hour HH:MM). A scheduled run checks the last seven dates, continues other eligible jobs after a failure, and waits up to ten minutes in total for retries. Longer backoffs carry over to the next run. To replace an older hourly schedule, unload and remove the old tracker service definition before rerunning setup. On Linux the user service manager must be running. The dashboard server runs while its command is open. Windows users can run the CLI manually.

```sh
node cloud_dashboard/personal/local.js sync
node cloud_dashboard/personal/local.js sync 2026-09-01 2026-09-30
node cloud_dashboard/personal/local.js status
node cloud_dashboard/personal/local.js serve
```

The default URL is http://127.0.0.1:8766. The server prints its actual URL and selects a free loopback port if the default is occupied. Set `PORT` to choose explicitly. View and refresh read local data and work offline. The data directory defaults to `data/personal`. The CLI also accepts `GARMIN_PERSONAL_DIR`, `GARMIN_TIMEZONE`, and `GARMIN_PERSONAL_API_KEY`. Process environment takes precedence over private setup settings, then the project’s existing .env. Use different directories for different accounts. To rotate the key for the same owner, rerun setup with `--rotate-key`. Set `GARMIN_HISTORY_START=YYYY-MM-DD` to gradually fill older days in the background.

For report evidence from the local archive:

```sh
python3 personal_report.py weekly
python3 personal_report.py daily
```

These commands check the referenced objects, use the existing analysis rules, and write to the archive’s reports directory. They do not contact Garmin. Each report contains a local check time and a separate time for the latest recent daily collection. For cloud data, export a verified local copy first. Existing report automations may continue to target the legacy archive until migration.

## Cloudflare Free

Use a Cloudflare account with Workers enabled, a workers.dev subdomain, R2 Standard activated, and Zero Trust enrolled if you want a signed-in dashboard. The owner approves account enrollment and Garmin key creation. From the checkout, run:

```sh
python3 setup_personal.py cloud --account-id YOUR_ACCOUNT_ID --name YOUR_FRESH_INSTALL_NAME \
  --owner you@example.org --timezone Europe/Berlin
```

Wrangler needs permission to deploy the Worker, create/modify D1, and create the private bucket. Sign in to Wrangler or supply a scoped Cloudflare API token through its standard environment. If bucket creation is denied, create a private Standard bucket of the selected name in the target account and rerun with `--existing-bucket`. Use a dedicated new namespace for each install. Setup saves the selected database ID and installation config in ignored files and applies migrations on each run.

For automatic Access configuration, supply the prompted Cloudflare setup token with permission to read the Workers subdomain and Zero Trust organization and create Access applications/policies in this account. It sends the token directly to Cloudflare and creates an exact-host app with an exact-email allow policy. Alternatively create the app in Zero Trust and pass `--issuer https://YOUR-TEAM.cloudflareaccess.com --audience YOUR_APP_AUD --owner you@example.org`. The Worker verifies the signature, issuer, audience and owner on every HTTP request. `--collector-only` permits unattended collection with a locked viewer. Preview routes are disabled. Test an anonymous request and an owner sign-in on the deployed URL. [Cloudflare Access for Workers](https://developers.cloudflare.com/workers/configuration/cloudflare-access/)

The template runs one queued unit every ten minutes. The first week populates gradually. Recent dates have priority. To backfill older dates in Cloudflare, set the non-secret `GARMIN_HISTORY_START` in the installation’s Wrangler config and redeploy. Each job archives its source before updating D1. If one fails, successful streams stay readable. A 429 delays all further requests. Revoked credentials pause collection for an hour before retrying. Inspect Workers logs and query D1 for counts grouped by kind, done and error. Logs contain operational status only. Original files are streamed, hashed and read back on both runtimes.

R2 Standard includes monthly allowances and bills excess usage. Account-wide quotas matter for shared accounts. Inspect storage, requests and scheduled CPU after initial backfill. [R2 pricing](https://developers.cloudflare.com/r2/pricing/) · [Workers limits](https://developers.cloudflare.com/workers/platform/limits/)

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

`--schedule` installs a daily macOS or Linux user job. Its default time is **04:00** on the computer’s clock. Rerun with a new time to change that direction’s timer. Each direction and archive pair has a separate service label, printed during installation. For unattended operation pass `--credentials-file /absolute/private/path/sync.json` when installing the schedule. Use a mode-600 JSON object outside Git. Only its path is stored in the scheduler definition. Set `CLOUDFLARE_API_TOKEN` for D1 export (and import for push). For a dashboard protected by Access, the direct R2 option uses `GARMIN_SYNC_R2_ACCESS_KEY_ID` and `GARMIN_SYNC_R2_SECRET_ACCESS_KEY` in that same file. Generate credentials restricted to the selected Garmin bucket, with read permission for pull or read/write for push. Install boto3 for this optional backend in the Python environment used by the scheduled command (`uv sync --frozen` in the repository or `python3 -m pip install boto3` in a virtual environment for the standalone distribution). The default storage backend uses a temporary Wrangler binding. It needs a usable Access login interactively or an authorized Access service token when run unattended. The computer must be available for either direction. A collection job and a transfer job are independent; choose times accordingly.

Each run compares snapshots of the two indexes, transfers only missing indexed originals, and merges new revisions. New objects are verified before publishing references. The newer fetch wins for a matching stream/key, with deterministic ordering on ties. Data present only at the destination is retained. The source snapshot defines the cutoff for that run. Rerunning safely picks up later changes or resumes after interruption. Each installation retains its own collection jobs, credentials, reports and settings. For a full handoff including collector checkpoints, use the restore command below.

## Backup and moving between hosts

The SQLite tables in D1 and on disk share one schema. The transfer CLI copies every indexed original, revision and checkpoint and verifies SHA-256. A verified local backup is a runnable archive. Secrets, generated reports and local machine settings are separate.

```sh
python3 personal_transfer.py data/personal data/backups/first
python3 personal_transfer.py --from-cloud cloud_dashboard/personal/wrangler.NAME.local.json data/restored
python3 personal_transfer.py --to-cloud data/backups/first cloud_dashboard/personal/wrangler.NEW_NAME.local.json
```

For cloud transfer, Wrangler uses D1 export/import and a short-lived authenticated remote binding to the installation’s named R2 bucket. Only this bucket is included in the transfer binding. Provisioning requires separate permissions. Restore to a freshly provisioned private bucket and empty migrated database. Deploy the destination with an empty cron list before importing. After verification, install the owner's key, set the timezone, stop the previous writer, and enable scheduling. To try the local backup, set `GARMIN_PERSONAL_DIR=data/backups/first` and start the local server. To stop local scheduling, remove the user launchd job or disable the systemd timer named `org.garmin-personal.sync`; the archive remains on disk.

## Verification commands

```sh
python3 -m pytest -q tests/test_personal_archive.py
npm --prefix cloud_dashboard test
npm --prefix cloud_dashboard run test:runtime
```

The runtime smoke uses synthetic data in workerd with D1 and R2. Verify live scheduled collection independently. The legacy full-account export and Render checkpoint use different storage formats. Retain those originals and the old deployment until the migration rehearsal is complete.
