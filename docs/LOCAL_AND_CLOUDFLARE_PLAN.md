# Garmin Tracker on a laptop or Cloudflare Free

Architecture proposal, 3 November 2026. The goal is one owner per installation, using the official Garmin Connect Personal API. Either installation can own collection, keep the original files, show the dashboard and survive a switch to the other environment. The cloud installation must collect and publish with the owner's computer turned off.

## Migration checkpoint · 14 November 2026

The guided installer was reviewed, tested and published. The existing isolated Cloudflare
pilot now includes verified legacy originals and historical dashboard rows. Read-only
D1/R2 pulls feed a queryable local report cache through `local_analysis.py`; the weekly
report now uses that source independently of the collector. The daily report stays paused.
The Render collector and its original store remain available; retirement is a separate step.

The migration rehearsal verifies full cloud-to-local recovery and compares the completed
week plus its earlier baseline with the legacy evidence. Live operational evidence and
account-specific results stay in ignored `data/reports/cutover-2026-11-14/`. Scheduled
collection has been observed, but successful high-percentile CPU remains above the
published 10 ms Free budget. Do not interpret completed jobs as guaranteed CPU headroom.
A new account installation and restore into a second live cloud destination remain
separate adoption checks.

## Earlier implementation checkpoint · 3 November 2026

The API-only collector, local installer and scheduler option, offline reports, portable archive, private hosted dashboard and Cloudflare Free collector are implemented. See [installation and recovery](PERSONAL_API.md). Local and cloud use the same JavaScript client and display projection. The implemented viewer pages through up to 31 dates from D1 and combines them in the browser. R2 stores original payloads and activity files. This replaces the proposed monthly dashboard snapshot stage for new installations.

- **Local verification.** The verified comparison week completed 43 jobs in the initial collector and reproduced all 70 daily metric cells, including missing observations. Immediate replay ran zero additional jobs. A second seven-day window collected through the default setup. An extracted, source-only distribution independently installed its dependencies and completed all 42 first-week jobs. The browser rendered the dashboard; restored data generated local report evidence without network access.
- **Cloud bootstrap.** The dedicated test Worker, D1 and private R2 bucket were provisioned in the confirmed Garmin Cloudflare account. The billing dashboard identified Workers Free as the current plan. The test application restricts Access to the owner’s exact email and verifies identity in the Worker. Anonymous traffic went to sign-in and the authenticated browser loaded the dashboard.
- **Observed scheduled execution.** The actual cron completed daily measurements and activity file collection. The first live attempt exposed an unsupported redirect mode; the client now uses manual redirect handling and rejects redirects. The original combined file job succeeded at 17 ms CPU. After splitting upload from checksum verification and reducing scheduling overhead, one measured file used 10 ms to download/store and 8 ms on the independent verification tick. Other successful samples reached 16 ms. The published budget is 10 ms per invocation. These are examples on one account, not worst-case headroom or a reliability guarantee.
- **Portability.** A cloud D1 export plus remote R2 binding restored all indexed originals in that snapshot to an empty local folder. The restored activity FIT matched the independent local download by SHA-256. A synthetic local object was also uploaded to R2 and read back successfully. The reverse D1 import and read-back run in regression tests. A complete restore to a second empty live cloud installation remains a release check.
- **Distribution and cutover.** `package_personal.py` builds an allowlisted source ZIP with generic instructions. GitHub publication, fresh-account automated Access provisioning, native scheduler installation on a clean host, a multi-day comparison and legacy history migration remain separate release gates. The original Render deployment and existing report schedules remain in service. Use only the official Garmin API for ongoing data in the new installations.

## Where the split is today

- The Python collector in `tracker.py` uses the unofficial `garminconnect` library. It checkpoints nine daily streams plus activity lists, saves revised originals by hash and downloads activity files. The cloud path restores a compressed SQLite database, loads an encrypted login session from R2 and publishes a new checkpoint. Both this entry point and `cloud_sync.py` explicitly require Render.
- The browser UI and the private Cloudflare Access viewer already exist. Render also runs `dashboard_publish.py`, which merges the collector snapshot with export history, builds hourly detail and publishes a verified JSON snapshot. Moving only the download job would strand this publisher.
- Local collection, export import, dashboard and report calculations exist. However, `dashboard.py` and `local_analysis.py` refresh from R2. Cache-only viewing does not pick up a fresh local collection. The analysis cache is a merged read model, so copying it alone cannot restore the original FIT files, ZIPs or collector state.
- Dates, sample deployment names, paths and instructions currently reflect one installation. The historical import documented in the README contains a 104 MB ZIP with more than 28,000 FIT files. Use that scale when testing adoption and recovery.

## Garmin data contract

Each owner generates their key on Garmin Connect, accepts Garmin's terms and installs the key directly into their own runtime. Garmin exchanges the key for an access token valid for up to 24 hours. Owners choose a key lifetime of 30, 90 or 180 days or one year. Setup should record the chosen expiry, check authentication, and support replacing the key without rebuilding the archive. Keep tokens out of URLs, logs, exports and repositories. [Garmin Personal API FAQ](https://developer.garmin.com/gc-developer-program/personal/personal-faq) · [Garmin personal key terms](https://connect.garmin.com/web-translations/partner_portal/partner_portal.properties)

### Completed comparison

The 3 November authenticated comparison covered the week of 19–25 October 2026, its preceding 28 days and a June 2020 pool swim. Use these results as the reference for the new adapters. [Comparison chat](codex://threads/01a19c07-f31b-7ee1-a44d-063670d37f60) · [Private local comparison results](../data/local/personal-api-comparison-20261103/result.md)

| What was checked | Result | Migration consequence |
| --- | --- | --- |
| Weekly measurements and activity | All ten daily report metrics matched on each of the seven dates, including a missing night. Recorded activity details and heart-rate sample counts also matched for that week. | Use the official API as the primary source for these measurements and for activity collection. |
| Prior 28 days | All ten baseline medians and observation counts matched with the original partial-day exclusions. On six export-backed nights, official sleep breathing rates were rounded to whole numbers. | Preserve historical eligibility, source precision and original records. A later fetch time cannot establish that the original observation was complete. |
| Stress and breathing coverage | The official responses tested supplied daily summaries without the all-day samples that supported the archive’s low-coverage caveat. | Store summary availability and sample coverage separately. Keep existing telemetry and label future coverage unknown wherever samples are unavailable. |
| Activity original | The FIT for the 22 June 2020 swim matched the archived file byte for byte, decoded cleanly and reproduced pool length and SWOLF. | Use the official download path. Keep pagination, unattended FIT processing and large-file handling in the runtime tests. |

Training-status and VO₂ max continuity and the earliest available date for each stream remain open. Target those checks specifically. Carry historical export and legacy data forward regardless of retention. Store provider and schema version with each record and checkpoint. Use synthetic fixtures in CI and keep account-specific evidence local.

The owner accepted gaps in coverage on 3 November. New installations use only the official Personal API. Preserve previously collected originals when migrating, show unknown sample coverage explicitly, and leave unsupported metrics empty. The new collector has no legacy login fallback. [Official endpoint inventory](https://github.com/garmin/connect-personal-api-python#endpoint-wrappers)

## Target architecture

| Responsibility | Local owner | Cloudflare owner |
| --- | --- | --- |
| Collection and normalization | Shared TypeScript fetch client and normalizers under Node, SQLite checkpoints | Same modules in a scheduled Worker with D1 checkpoints |
| Originals | Content-addressed files in a private data directory | Private R2 Standard bucket, accessed via a bucket binding |
| Dashboard | Loopback server, existing browser UI, local SQLite/files | Existing Access-protected Worker and UI, reading prepared chunks from R2 |
| Schedule | Installer registers a user-level scheduler, initially macOS launchd or Linux systemd. Catch up from the last success after sleep. | UTC Cron Trigger claims a bounded unit of work. Track the owner's IANA timezone for calendar boundaries and daylight saving. |
| Historical import | Reuse Python full-export and FIT tooling, exposed through setup | Browser-side import in a Web Worker, or an optional prebuilt import from the local CLI. The browser importer is a feasibility gate for cloud-only adoption. |
| Reports | Existing Python daily/weekly evidence and optional personal narrative/email workflow | Publish the same normalized evidence inputs for local readers. Keep existing personal report delivery opt-in and separate from cloud collection. |

Start with a shared implementation for new acquisition and normalization. Port existing Python projections incrementally, using the current Python output and Node chart tests as references. Keep the Python importer and current entry points available while migrating. A small SQLite/D1 adapter and file/R2 adapter should be enough. Use one schema for normalized days, activities, provenance and jobs. Keep large telemetry and original files in object storage. Index by date and activity ID. Preserve original payloads alongside derived rows and rebuild derived rows from them.

Split dashboard snapshots by month and publish a small versioned manifest. Reuse unchanged chunks across runs. The viewer can assemble the selected range in the browser and retain the existing chart calculations. Validate all required chunks before switching the manifest, leave the previous version readable on failure, and avoid rebuilding all years for a revised day. Refreshing the viewer should only read committed data.

### Test the free tier before committing to the port

Workers Free currently allows 10 ms CPU per HTTP request or cron invocation and 128 MB memory. Network wait is separate. D1 Free allows 500 MB per database, 5 million rows read and 100,000 written per day. R2 Standard includes 10 GB-month per month, 1 million Class A operations and 10 million Class B operations per month. These allowances are shared with other usage on the account. R2 usage beyond them can incur charges. Cloudflare Containers require Workers Paid, starting at US$5/month, so they do not meet the intended default. [Worker limits](https://developers.cloudflare.com/workers/platform/limits/) · [D1 limits](https://developers.cloudflare.com/d1/platform/limits/) · [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/) · [R2 pricing](https://developers.cloudflare.com/r2/pricing/) · [Container pricing](https://developers.cloudflare.com/containers/platform/pricing/)

- Prototype one endpoint/date per job, with a limited batch only when measurement supports it. Write the raw object first, then atomically upsert normalized rows and advance the checkpoint. Use stable job IDs and an expiring lease. Retry rate limits with backoff, honor Retry-After when supplied, stop on a revoked key and show the last good sync. Prioritize recent revisions over backfill.
- Measure actual deployed CPU, memory failures, external requests, D1 reads/writes, R2 operations and storage growth. Exercise the largest representative day, large activity downloads, a seven-day refresh, cold startup and a full historical import. Stream bulky responses directly into R2. Split work further when a representative invocation lacks headroom. Keep a persistent backlog, surface its age, and stop optional backfill when nearing an operator-set budget.
- Test FIT separately. Scheduled cloud collection should archive each new original unattended. Try bounded decoding for the specific fields the dashboard uses. For heavy ZIP imports, prototype processing a user-selected file in the browser and uploading resumable, checksummed chunks under Access. Test cancellation, resumption and the existing full-export scale. If detailed charts require opening a browser after every new activity, record the gap explicitly before claiming cloud feature parity. Full cloud automation for those metrics then depends on a successful bounded decoder or an official summary with equivalent fields.

## What a new owner would do

**Local.** From a release, run one documented setup command, choose Local, enter the key through a hidden prompt and accept or change the detected timezone. Setup installs pinned dependencies, creates the data directory, initializes the schema, syncs a small recent window, opens the loopback dashboard and offers to install the schedule. Importing a Garmin export is optional. A status command shows the last collection, last complete day by stream, next scheduled run and any action needed. Test a fresh machine with no Cloudflare, Render, GitHub or Codex credentials. Test restart and missed schedules. Document the supported platforms and test Windows before advertising it.

**Cloudflare.** Offer a Deploy to Cloudflare button from a clean public template and a repeatable setup CLI for existing deployments or private source. The owner signs in to their own Cloudflare account, completes R2 activation/checkout, selects the destination and supplies their owner email, timezone and Garmin key as a secret. Provision the Worker, D1, migrations, private R2, bindings and cron with collection gated until setup passes. Configure Access with an owner-only policy and verify signed identity on all routes, including assets and import endpoints. Verify the anonymous denial and an authenticated owner request before starting the first sync. Setup must resume after partial provisioning, reuse only its own resources, and never select the author's bucket by default. The deploy button covers Worker bindings. Zero Trust enrollment, owner identity and private Access setup need their own installer steps and a tested fallback. [Deploy to Cloudflare](https://developers.cloudflare.com/workers/platform/deploy-buttons/) · [R2 activation](https://developers.cloudflare.com/r2/get-started/)

**Distribution.** Produce a clean template/release with a chosen license, synthetic demo data and generic examples. Keep the current private repository and its operational history separate. Remove machine-specific paths, health history, owner addresses, deployment IDs and live URLs from distributed docs and fixtures. Set the timezone once for collection, SQL aggregation, reports, UI labels and scheduling. Provide upgrade, key rotation, backup, restore and uninstall commands. Uninstall should retain the archive by default.

## Delivery order and exit checks

1. **Prove the collector fits Workers Free.** Exercise a verified daily-summary endpoint and an activity download end to end in isolated D1/R2 storage. Measure deployed CPU, requests and storage, verify the saved original by checksum, and test retry after interruption. Use the completed comparison as the regression reference. Track historical reach separately. Training-status continuity and intraday sample coverage are accepted gaps.
2. **Ship standalone local mode.** Wire local collection through to the viewer and report evidence with R2 disabled. Add provider-aware checkpoints, owner configuration and scheduling. Acceptance requires new data visible after a scheduled run, interrupted backfill resuming without duplicates, and a restart with the last good dashboard available offline.
3. **Ship hosted daily sync.** Add D1/R2 adapters, bounded jobs, dashboard chunks, authenticated setup, first-sync status and missed-run detection. Verify a real unattended schedule with the owner's computer off. Compare normalized rows, missing-value flags, dashboard charts and report evidence against local mode on the same input.
4. **Finish import and portability.** Define a versioned transfer manifest containing original object references and checksums, normalized records, provenance, collector checkpoints and history supplements. Exclude credentials and machine-specific paths. Support local-to-cloud and cloud-to-local into an empty destination, keep scheduling disabled until verification, then resume with that owner's key. Test both directions, including a historical swim, hourly details, empty activity dates and subsequent collection. The local analysis cache alone is insufficient for this test.
5. **Rehearse adoption.** Install from the release on a clean computer and in a separate Cloudflare account on Free. Run setup twice, test denied access, rotate the key, simulate quota and network failures, restore a backup, and verify that billing or prerequisite steps are visible before enabling collection.
6. **Migrate this installation last.** Take a verified archive and checkpoint backup. Backfill a separate destination with the new importer. Run both collectors against isolated stores for seven days and compare outputs and failure handling. Add a read-only refresh adapter that materializes the new cloud manifest and normalized chunks into the SQLite input that local_analysis.py expects. Verify the existing local weekly evidence workflow against that source, including freshness when a sync fails. At handoff, pause the dedicated Garmin Render job, confirm no run is active, reconcile through its last checkpoint and switch the dashboard source and scheduler. Retain the old store and prior configuration for rollback. To roll back, stop the new writer before restoring the previous source and scheduler, and preserve any newer originals. Retire the Garmin Render job, Blueprint and old session credentials only after multiple observed Cloudflare scheduled runs and a successful local restore. Follow the project's workspace confirmation boundary for Render operations.

Report local checks, GitHub/template publication, cloud provisioning, manual cloud sync and observed scheduled execution separately. A completed setup screen cannot establish scheduled collection or archive recoverability.
