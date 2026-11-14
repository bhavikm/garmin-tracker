# Garmin Tracker

Build a private archive for your own Garmin account using the official Garmin Connect Personal API. Run it on a laptop with SQLite and files, or in your own Cloudflare account with Workers, D1 and a private R2 bucket.

## Start in your own Cloudflare account

From the extracted tracker ZIP or this checkout, with Python 3.12 and Node.js 24+ with npm installed:

```sh
python3 setup_personal.py cloud
```

Follow the browser prompts for Cloudflare sign-in, storage activation, private dashboard access and your Garmin key. Choose the recent week, 30, 90 or 365 days, or an earliest date. The installer opens the private dashboard and checks for the first archived response. [Guided cloud setup](docs/PERSONAL_API.md#cloudflare-free)

## Start locally

With Node.js 24+, npm and Python 3.12, run this from the checkout:

```sh
python3 setup_personal.py local --serve
```

Create a key in [Garmin Connect](https://connect.garmin.com/app/settings/personalApiToken). The installer prompts privately for the key, collects seven recent calendar dates and serves the dashboard on loopback. Add `--schedule` for daily sync at 4:00 am local time on macOS or Linux. Use `--schedule --schedule-time 06:30` to choose another time. [Personal API setup, cloud deployment and backup](docs/PERSONAL_API.md)

To assemble a source-only copy for another owner, run `python3 package_personal.py data/releases/garmin-personal.zip` and share the resulting ZIP. Each owner provisions their own credentials.

Use `personal_sync.py push` or `pull` to sync an existing local and cloud archive once or on a daily timer. [Archive sync commands](docs/PERSONAL_API.md#sync-local-and-cloud-archives)

## Existing archive

The original installation uses a Render collector and a private Cloudflare dashboard. Its historical importer and readers remain available during migration. Its commands and deployment history are documented below.

## Documentation

| Document | What it covers |
| --- | --- |
| [Repository architecture](docs/ARCHITECTURE.md) | Stack, component map, data flow, storage, and repository organization. |
| [Development guide](docs/DEVELOPMENT.md) | Setup, command effects, tests, change locations, and dependency management. |
| [Local dashboard](DASHBOARD.md) | Starting the dashboard, tiles, period views, filters, and coverage. |
| [Cloud dashboard](docs/CLOUD_DASHBOARD.md) | Private Cloudflare viewer, scheduled snapshot publication, and deployment runbook. |
| [Analysis guide](ANALYSIS_GUIDE.md) | Daily/weekly report workflow, freshness, metric interpretation, and evidence rules. |
| [Agent instructions](AGENTS.md) | Development, private-data, and deployment constraints. |

Setup, collection, historical import, and R2/Render operating instructions follow
below. The architecture guide distinguishes source code from ignored private data.

## Recorded operational status

These entries record verification performed on the dates shown. They are not a live
status check; refresh the analysis cache to inspect current collection freshness.

- Downloaded the **4 October 2026** wellness export through signed-in Chrome.
- Verified ZIP integrity and decoded **10 FIT files / 6,879 messages** with the official Garmin FIT SDK.
- Garmin's full-account export arrived on 6 October 2026. Local import includes
  **2,578 daily summaries, 2,426 sleep records, 232 activities and 1,350 matched HRV nights**.
  The original 104 MB ZIP preserves all 28,333 FIT files and 214 JSON documents.
  Original ZIP and derived history database were uploaded to private R2 and checksum
  verified by downloading them again. Local daily and weekly evidence runs include history.
- Local importer, daily collector, R2 checkpoint logic, and Render Blueprint are implemented.
- Garmin API login and live collection verified for all ten streams over seven recent
  days, plus one older activity date. Sleep and HRV sample values match the FIT export.
- R2 bootstrapped and downloaded back successfully: identical database, valid SQLite
  integrity, all referenced originals present, and encrypted Garmin session verified.
- Private GitHub repository published and connected to Render. Dedicated workspace:
  **Garmin Tracker** (`tea-db1o24btqb8s73e0f8cg`).
- **Deployed:** [garmin-daily-sync on Render](https://dashboard.render.com/cron/crn-db1oe360tbcc73bq16fg).
  Manual cloud execution succeeded on 5 October 2026 at 10:26 pm Melbourne time.
  All ten streams completed without errors; repeat collection preserved row counts.
- Verified the resulting cloud database, all referenced raw objects, encrypted session,
  and receipt of a Render failure email. The R2 checkpoint now reports a successful
  collection on 6 October 2026 at 12:18 pm Melbourne time.
- Exported daily/sleep history spans **1 April 2017–5 October 2026**, with gaps;
  activity summaries span December 2017–September 2026. This is available account
  history, not a claim of continuous wear or complete telemetry for every date.
- Unit tests simulate Garmin/R2; the API and R2 checks above used the live services.

## Local setup

For an interactive view of the stored archive, run `uv run python dashboard.py`
and open <http://127.0.0.1:8765>. See [Local dashboard](DASHBOARD.md) for period views,
metric filters, charts, cached mode, and data coverage notes.

```sh
cd /Users/bhavik/projects/garmin-tracker
uv sync --frozen
uv run python tracker.py login
```

Enter your Garmin email, password, and any MFA code in your own terminal. The password
is not stored. The session is saved under `data/auth/` with restricted file permissions.
The session is separate from your Chrome login; the script does not extract browser cookies.

The local `.env` has already been created with a random token-encryption key. On a fresh
checkout use `uv run python setup_env.py` once. Keep this key: the Render job needs the
same value to decrypt the stored session. Do not print or commit `.env` or `data/`.

## Import and analyse the downloaded sample

```sh
uv run python tracker.py import-fit data/manual/2026-10-04.zip
uv run python tracker.py status
sqlite3 data/analysis.sqlite < analysis.sql
```

Repeated imports are safe: FIT content hashes prevent duplicate messages. The original
ZIP and FIT bytes are preserved in `data/raw/`. `fit_files` records provenance;
`fit_messages` retains decoded fields as JSON, including unknown Garmin message types.
Unknown numbered fields are not assigned guessed meanings. Sample dates and timestamps
are preserved as provided by Garmin; the export date is not substituted for event times.

The sample importer accepts wellness/activity FIT and ZIP files, including nested FIT
ZIPs. Use `bulk_import.py` for the full-account export rather than expanding every FIT
message into the live collector database.

## Full-account history import

`bulk_import.py build ARCHIVE.zip --root data/imports/processed --available-at TIMESTAMP`
validates nested ZIP members, preserves JSON documents, indexes original files, decodes
selected FIT summaries, and normalizes daily/sleep/activity/HRV records. Use the export
email's timestamp for `--available-at`; it is not a watch-sync time. Original archive
paths are never extracted or executed. Repeated builds replace only the derived history
database and cannot duplicate rows.

After validating the local result, `bulk_import.py publish ARCHIVE.zip --root
data/imports/processed` saves the original and compressed history database to private
R2 under `imports/`, reads both back to verify their checksums, then conditionally
registers `imports/latest.json`. It never changes `state/latest.json`, authentication,
or the Render service. A different future export requires explicit reconciliation.

`local_analysis.py` merges the history supplement with each new API snapshot. Existing
API records win on overlapping kind/key, even if some fields are missing. The history
fills missing records without replacing newer data or marking API backfill complete.
No change to the daily/weekly automation commands is needed.

Query the familiar `daily_summary`, `sleep_summary`, and `activities` views against
`data/local/analysis.sqlite`. Original export JSON is in `export_documents`; nested file
paths, hashes and decoded message counts are in `export_files`; selected FIT summaries
are in `export_fit_summaries`. Raw detailed FIT samples remain available inside the ZIP
for on-demand decoding. Missing historical dates are not invented.

Mappings verified against overlapping API records: daily resting heart rate uses
`currentDayRestingHeartRate`; activity duration converts milliseconds to seconds and
distance converts centimetres to metres. Sleep duration sums measured sleep stages,
excluding awake time. Original field values remain available for audit. See
`ANALYSIS_GUIDE.md` for partial days and inferred HRV-date limitations.

## Daily sync and history

```sh
uv run python tracker.py sync
# To request older history, use your actual earliest wanted date, for example:
uv run python tracker.py sync --start-date 2020-01-01 --batch-days 7
```

Without a chosen start date, the first run fetches the most recent seven calendar days.
It does not claim to have fetched all history. The earliest requested start date is saved.
Each later run refreshes seven recent days and imports up to seven additional missing
historical days **per data type**. Progress is committed per endpoint/date. Failed dates
stay eligible for retry; successful empty responses are recorded as JSON null/empty,
not invented zeros. A run with an endpoint failure exits nonzero while preserving its
successful work. Rate-limit and authentication failures stop further requests.

Current streams: daily summary, sleep, heart rate, stress, Body Battery, HRV, respiration,
SpO2, training status, and activity lists. For activities, summaries are refreshed and
the original FIT/ZIP is downloaded once. Data availability depends on your account and
device. This is a defined collection set, not a promise to export every Garmin endpoint.

Activity originals changed in Garmin after their first download need an explicit future
re-download feature. Remote deletions are not propagated: this is a personal archive.
Older edits outside the recent window are not detected automatically. The API start date
should ultimately cover all desired history; the bulk export can reduce that work.

Use `daily_summary`, `sleep_summary`, and `activities` for convenient SQL queries after
API sync. Those views are empty until the corresponding API data is collected. FIT-only
imports populate `fit_files` and `fit_messages`. Full response JSON remains available
in `records`, so we can add more analysis views without fetching the data again.

## Cloudflare R2 setup

1. In Cloudflare, open **Storage & databases → R2 → Overview** and activate R2.
   Cloudflare requires its subscription/checkout flow even though monthly free usage exists.
2. Create a **private Standard-storage** bucket named `garmin-tracker`. Do not enable
   an `r2.dev` public URL or public custom domain.
3. Create an S3-compatible access token with **Object Read & Write**, limited to that bucket.
   Put the account ID, access key ID and secret access key directly into local `.env`.
4. Keep `TOKEN_ENCRYPTION_KEY` from local `.env` for the Render environment settings.

The user should complete R2 activation and credential creation directly, or approve the
specific access grant at the browser step. Never paste API secrets into chat.

Once Garmin login and a local live sync work:

```sh
uv run python tracker.py bootstrap-cloud
```

This writes raw data, the initial database snapshot, and the encrypted Garmin session
to your R2 bucket. It refuses to replace an already-initialized cloud archive. Bootstrap
is not counted as a verified scheduled sync.

## Render deployment

`render.yaml` defines one small Python cron job in Singapore, with no web server or
database service. Source repository: [bhavikm/garmin-tracker](https://github.com/bhavikm/garmin-tracker)
(private). Keep private exports, SQLite files, `.env`, and tokens out of the repository.

**Use a separate Render workspace for Garmin. Do not deploy into the existing workspace
that hosts PhotoStream.** Suggested name: `Garmin Tracker`, on the Hobby workspace plan.
Render permits additional Hobby workspaces without a workspace subscription fee; the
cron service still has its own usage/minimum charges.

Create the workspace using the dashboard's workspace dropdown → **New Workspace**.
Select the new workspace before creating/importing the Blueprint. Confirm its workspace
ID from a fresh workspace listing and pass that ID explicitly to deployment tools;
do not rely on their previously selected workspace. If the new workspace is not visible
to the Render connector, refresh its access before deploying.

Give Render access to this private repository and supply the Garmin project's own secret
environment variables from `.env`. Do not attach PhotoStream environment groups or copy
PhotoStream service credentials. The R2 bucket and token should also be dedicated to
Garmin; they can live in your existing Cloudflare account.

`requirements.txt` is exported from `uv.lock` with hashes for reproducible installation.
Auto-deployment is off. The Blueprint does not choose a Render workspace, so changing
the destination does not require a script or YAML change.

Schedule: **01:17 UTC daily**, which is **12:17 pm AEDT / 11:17 am AEST** in Melbourne.
This deliberately accepts a one-hour seasonal shift; calendar dates are calculated in
`Australia/Melbourne`. Your Pixel must have uploaded watch data before it can be collected.

Render's cron is the sole cloud writer. `cloud-sync` refuses to run outside Render.
Do not create a second cron against the same bucket or reuse its token for simultaneous
local syncing. Render serializes scheduled runs, but manually triggering an active job
cancels the current run. Wait for it to finish before triggering another.
The dashboard's run list can lag behind execution. An empty or unchanged list does not
prove the job is idle; check logs and a completed run event before triggering again.

Each cloud run:

1. Downloads and verifies the latest SQLite checkpoint.
2. Restores the encrypted Garmin session and collects data.
3. Saves refreshed session credentials separately, including after collection failure.
4. Uploads raw data, then a new database snapshot, then conditionally updates the manifest.
5. Keeps seven database snapshots and all original raw data. Retires only the older
   snapshots listed in its own manifest.

The manifest is not updated until all referenced uploads succeed. Failed uploads leave
the previous checkpoint usable. Conditional writes reject stale checkpoint publishers.
Encryption protects Garmin tokens in R2; the decryption key lives in local `.env` and
Render secrets. Other private health files use R2's ordinary storage protection and
bucket access controls, without an additional application encryption layer.

If Garmin requires a fresh login, wait for the cron to be idle, run `tracker.py login`
locally, then `tracker.py push-session`. This replaces only its encrypted session.
Do not bootstrap again or overwrite the cloud database to repair authentication.

Render workspace notifications are set to **Email / Only failure notifications**.
Failure-email delivery was verified on 5 October 2026 during cloud testing. An independent
missed-run alert is not wired yet. The manifest stores `last_success_at` to support it.
Successful collection does not prove the watch has synced recently; inspect source
dates/timestamps separately.

## Download the analysis database

For frequent local queries and the scheduled health reports, use the refreshable cache:

```sh
uv run python local_analysis.py refresh
sqlite3 -readonly data/local/analysis.sqlite
# Refresh and prepare evidence for yesterday / the last completed calendar week:
uv run python local_analysis.py daily
uv run python local_analysis.py weekly
```

The helper downloads only changed snapshots, verifies their checksum and SQLite
integrity, then updates the local pointer. A failed download preserves the previous
cache and exits with an error. It only reads R2 and never uses the Garmin login session.
The analysis guide and tests describe missing-data, partial-day and baseline handling.

Two local Codex automations are active on this chat: **Garmin daily refresh and insights**
at 13:00 Melbourne, and **Garmin weekly health review** on Sundays at 19:00 Melbourne.
They run this helper, analyse its evidence, save Markdown alongside JSON under
`data/reports/`, and return their reports to this chat. Daily reports cover yesterday;
weekly reports cover the previous completed Monday–Sunday week. Both use older data
only as comparison context. See [ANALYSIS_GUIDE.md](ANALYSIS_GUIDE.md).

The Mac and Codex must be available for local scheduled runs. These are not a server-side
guarantee that the Mac updates while asleep/offline. The next successful local run
downloads the current cloud snapshot. Render's collection continues independently.
No new model API key or always-on query server was added. Scheduled analyses consume
the app's normal AI usage. Cached database versions and reports are retained locally.

The original one-off download command is also available:

```sh
uv run python tracker.py --data-dir data/downloaded-snapshot pull
```

The destination must not already contain `analysis.sqlite`; use a new directory for each
download. Open the file with SQLite, Python, or a notebook. `pull` downloads the database,
not every original FIT archive or the authentication session.

## Checks and live verification

See the [development validation commands](docs/DEVELOPMENT.md#validation) and
[test map](docs/DEVELOPMENT.md#test-map) for Python, importer, analysis, dashboard,
and JavaScript checks. Tests use simulated services; the dated live checks below
are separate evidence.

Completed on 5 October 2026: live Garmin login and API coverage; sleep/HRV comparison
against the downloaded Connect FIT export; R2 bootstrap and database round trip;
successful Render execution; newer cloud manifest; database integrity and SQL views;
repeat-run deduplication; encrypted-session recovery; and actual failure-email delivery.
The initial verification was interrupted by a manual retry while the dashboard lagged.
That retry collected successfully but failed to publish from its older checkpoint,
consistent with the conditional-write protection; the subsequent idle-only run succeeded.
No application-code change was needed. The live code is commit `5f71538`.

The latest verified local database is `data/verified-render/analysis.sqlite`. It contains
82 API records, 11 FIT files, and 11,083 FIT messages. These are initial verification
counts, not a target or completeness guarantee. Use `data/local/analysis.sqlite` for
current API data plus imported history. There is no independent missed-run monitor.

Expected small-job budget: **US$1–3/month**, subject to measured runtime and archive size.
Render has a US$1 cron minimum. R2 Standard includes 10 GB-month and request allowances.
The full historical archive and seven database snapshots count toward storage usage.

## References checked 5 October 2026

- [Garmin export instructions](https://support.garmin.com/en-US/?faq=W1TvTPW8JZ6LfJSfK512Q8)
- [Python Garmin client and current authentication](https://github.com/cyberjunky/python-garminconnect)
- [GarminDB alternative evaluated](https://github.com/tcgoetz/GarminDB)
- [Render cron constraints](https://render.com/docs/cronjobs)
- [Render workspace creation](https://render.com/docs/team-members)
- [R2 activation](https://developers.cloudflare.com/r2/get-started/)
- [R2 pricing](https://developers.cloudflare.com/r2/pricing/)
- [R2 conditional S3 operations](https://developers.cloudflare.com/r2/api/s3/api/)

The small custom collector was chosen for explicit per-endpoint checkpoints, encrypted
remote session persistence, and controlled R2 snapshots. GarminDB remains an alternative
for its richer existing analysis models; no Garmin authentication flow was reimplemented.
