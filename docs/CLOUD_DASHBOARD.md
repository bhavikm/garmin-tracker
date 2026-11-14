# Private cloud dashboard

The current hosted application uses the official Garmin Connect Personal API with
Cloudflare Workers, a `GarminCollector` Durable Object, D1 and a private R2 bucket.
Use [Personal API cloud setup](PERSONAL_API.md#cloudflare-free) to install or update it.
The installer selects the account and installation explicitly, configures owner access,
deploys the application and checks the first archived response separately.

## Runtime and privacy

`cloud_dashboard/personal/entry.js` initializes timezone formatting and dispatches
scheduled work through the Durable Object. `collector.js` archives source bytes before
committing D1 references and preserves retry state when an upstream request fails.
The ordinary cron Worker only dispatches and awaits completion. Collection has no
public HTTP route. The ten-minute template schedule processes queued work gradually;
a queue-seeding tick finishes before acquisition begins on a later tick.

`personal/worker.js` and `view.js` project stored records for the shared frontend.
The Worker verifies Cloudflare Access identity, issuer, audience and owner for HTTP
requests. Blank access settings deny requests, preview routes are disabled, and R2
stays private. Dashboard refresh reads archived data; it does not trigger collection.
Local Codex reports independently refresh D1/R2 using read-only credentials and write
only local evidence/reports. See [the analysis guide](../ANALYSIS_GUIDE.md).

## Verification

Use the synthetic tests and dry-run build in [Development](DEVELOPMENT.md#validation).
After an authorized deployment, verify anonymous denial, owner access, charts and
freshness. Separately observe scheduled execution and inspect D1 job outcomes and
Worker/DO logs. An upstream failure may be a recovered retry; check the job state
before concluding that data was lost. No test/build result establishes live success.

Archive backup, migration and restore commands are in
[Personal API operations](PERSONAL_API.md#backup-and-moving-between-hosts).

## Retained legacy viewer

The top-level `cloud_dashboard/worker.js` also serves prepared legacy R2 snapshots;
its Access authentication is shared with the current application. The top-level
`wrangler.json` and npm `check`/`deploy` scripts target that older viewer, not the
Personal API collector. They are retained for explicitly requested legacy comparisons.
Use `setup_personal.py cloud` for the current application.

There is no scheduled legacy publisher. `dashboard_publish.py build` prepares a local
comparison snapshot; `publish` is an explicit legacy-bucket write. The frozen archive
and old published view can still be read, but neither should be mistaken for current
collection. See [Legacy archive tools](LEGACY_ARCHIVE.md#legacy-snapshot-viewer).
