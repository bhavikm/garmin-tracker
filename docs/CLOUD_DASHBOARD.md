# Private cloud dashboard

The hosted dashboard uses the existing Python calculations and HTML/CSS/JavaScript
frontend. One Render cron collects and publishes; a small Cloudflare Worker checks
Cloudflare Access and streams prepared JSON from the private Garmin R2 bucket.
The browser calculates interactive chart summaries and insights from those measurements.
There is no always-on Python server, extra database service, or AI API.

Codex's daily/weekly reports, automation settings, commands, and local report paths
are unchanged. Reports are neither read nor uploaded by the dashboard publisher.

## Live deployment

The private dashboard is available at
<https://garmin-dashboard.garmin-private-dashboard.workers.dev/>.
Sign in with the owner's Cloudflare account. Access protects all Worker traffic
with an exact-email allow policy; the Worker verifies the signed identity again.
Cloudflare Workers and Zero Trust use their free plans, with the existing private
R2 bucket and Render cron. No additional Render service was created.

On 23 October 2026 (Melbourne), source commit `f3862a8` was published to GitHub
and deployed by Render Blueprint sync. A manual cloud run completed successfully
and published a checksum-verified snapshot at 01:47 AEDT. Authenticated browser
checks confirmed loading, refresh, chart drill-down and calculated insights;
unauthenticated API requests were redirected to Access without dashboard data.
Local verification passed 65 Python, 25 browser-calculation and 5 Worker tests.

The daily schedule remains `17 1 * * *` UTC: 12:17 pm Melbourne during AEDT,
11:17 am during AEST. The first scheduled execution of this new publisher was
not yet observed at deployment verification; the completed run was manual.

## Components

- `cloud_sync.py`: runs the existing `tracker.py cloud-sync`, then publishes the
  dashboard only after successful collection. A dashboard failure cannot undo the
  collected archive. The cron exits nonzero so existing failure notifications apply.
- `dashboard_publish.py`: refreshes into a separate working directory, reuses the
  analysis normalizers, merges historical hourly detail with API precedence, and
  prepares the browser payload. It never collects from Garmin or changes auth/state.
- `cloud_dashboard/worker.js`: verifies Access JWT signature, issuer, audience,
  expiry, token type, and the permitted email before serving assets or data. It
  exposes only the current dashboard snapshot and six named frontend paths.
- `cloud_dashboard/wrangler.json`: safe template; blank auth settings deny every
  request. Static assets also pass through authentication. Preview URLs are disabled.
- `dashboard_static/summary.js`: updates the viewing date and snapshot age using
  the Worker's current response time. Failed schedules therefore cannot freeze the
  UI at an apparently fresh date or show an old day as yesterday.

## Data and publication

The publisher reads existing collection/history objects and writes only `dashboard/`:

```text
dashboard/latest.json                         Conditional current pointer
dashboard/snapshots/<sha256>.json              Prepared display data
dashboard/hourly/v<version>/<archive-sha>.json  Reusable bounded historical detail
```

Original ZIPs are downloaded and checksum-verified only when the historical detail
cache needs building. Hourly decoding retains the existing limit of 1,000 indexed
monitoring files and displays coverage and decode failures. It is not exhaustive.

New data is uploaded and read back before conditionally updating the pointer. The
publisher also checks both source manifests for changes. Failed preparation or
pointer publication keeps the previous dashboard usable. Seven referenced dashboard
snapshots are retained; cleanup touches only older snapshots in its own manifest.
An interrupted/rejected publication can leave an unreferenced snapshot. Hourly caches
are retained per export/version and are not repeatedly decoded on ephemeral Render disks.

The Worker streams the prepared JSON without decoding FIT or querying SQLite.
Refresh reloads the latest published dashboard; it never triggers collection or a
Render job. All private responses use `no-store`. Dates and coverage remain visible.

## Local preparation and checks

```sh
uv sync --frozen
# Reads R2 and writes only data/cloud-dashboard; does not upload anything:
uv run python dashboard_publish.py build

uv run pytest -q
uv run ruff check tracker.py setup_env.py bulk_import.py local_analysis.py dashboard.py dashboard_data.py dashboard_metrics.py dashboard_detail.py dashboard_publish.py cloud_sync.py tests
uv run ruff format --check tracker.py setup_env.py bulk_import.py local_analysis.py dashboard.py dashboard_data.py dashboard_metrics.py dashboard_detail.py dashboard_publish.py cloud_sync.py tests
node --test tests/dashboard_summary.test.cjs tests/dashboard_insights.test.cjs tests/dashboard_cloud.test.cjs
npm --prefix cloud_dashboard ci
npm --prefix cloud_dashboard test
npm --prefix cloud_dashboard run check
```

The Node dependencies are only for the Cloudflare adapter and its deployment tests;
the existing local dashboard still runs without npm or a frontend build.

## Deployment runbook

1. Verify/list Render workspaces and obtain the destination confirmation required
   by `AGENTS.md`. Update the existing Garmin cron only; do not create another writer.
2. Authenticate Wrangler to the Cloudflare account that owns `garmin-tracker`.
   Limit OAuth scopes to account/user read and Workers scripts write if sufficient;
   do not request broad DNS, email, database, or unrelated resource permissions.
3. Set up Cloudflare Access on its free plan. Choose an email-only allow policy for
   the owner. Enable Access on the Worker's `workers.dev` hostname and keep previews
   disabled. Ensure every alternate hostname is disabled or equally protected.
4. Copy `cloud_dashboard/wrangler.json` to ignored `wrangler.local.json` in the same
   directory. Set the explicit `account_id`, `ACCESS_ISSUER` (team URL without a
   trailing slash), `ACCESS_AUD` (application audience), and `ALLOWED_EMAIL`.
   The R2 binding is only the existing private Garmin bucket; never enable a public URL.
   The Worker code has no arbitrary-object route, write operation, or Garmin secret.
5. Deploy using `npm --prefix cloud_dashboard run deploy`. A deployment with blank
   auth settings is safely locked until Access configuration is completed.
6. For the initial dashboard only, run `uv run python dashboard_publish.py publish`.
   This writes the separate dashboard objects and leaves the live collector intact.
7. Publish reviewed source to the private GitHub repository. Apply the existing cron's
   start command `python cloud_sync.py` and deploy the intended commit in the confirmed
   Garmin workspace. Service auto-deployment remains off, but Blueprint auto-sync
   can apply a changed `render.yaml` and deploy after a push. Inspect the current
   deployment before triggering another. Wait for any active run to finish
   before a manual verification run: triggering cancels an active Render cron run.
8. Verify an unauthenticated request returns an Access login/denial without health
   data, a valid owner login displays charts and insights, refresh works, and a
   scheduled cloud run advances `dashboard/latest.json`. Report each check separately.

Free-tier request/CPU allowances are shared with other account workloads. Authentication
runs on asset requests too. Actual Worker CPU usage should be checked after deployment;
do not upgrade to a paid plan implicitly. The existing Render job incurs additional
runtime, especially on the first historical decode; no second service minimum is added.

Rollback: restore the cron start command to `python tracker.py cloud-sync` and the
previous source commit if necessary. Disable the Worker route or keep Access denying
requests. Collection and local Codex reports do not depend on dashboard objects.

Implementation and local checks are not proof of GitHub publication, deployment,
Access configuration, or successful scheduled execution.
