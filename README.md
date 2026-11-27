# Garmin Tracker

**Keep your own copy of your Garmin health data, and actually look at it.**

Garmin Tracker collects your daily Garmin Connect data through Garmin's official
[Personal API](https://developer.garmin.com/gc-developer-program/personal/personal-api)
into a private archive you control, on your laptop or in your own Cloudflare account.
It includes a dashboard for trends and patterns, and an optional Mac menu bar app for
today's numbers and live heart rate.

![Dashboard overview: daily snapshot tiles for steps, resting heart rate, stress, sleep, HRV, Body Battery and respiration, each with 7- and 28-day averages](docs/images/dashboard-overview.png)

<sub>All screenshots use the built-in synthetic demo. No real health data is shown.</sub>

## What you get

| | |
| --- | --- |
| **A private archive** | Daily summaries, sleep, HRV, heart rate, SpO₂, activities and original activity files. Garmin's original responses are stored unchanged and checksummed. Missing values stay missing and are never shown as zero. |
| **A dashboard** | Daily snapshot, metric history with personal comparisons, relationships between metrics, an activity log with pool-swim detail, and a coverage calendar showing what was actually recorded. Works on a phone too. |
| **Two ways to run it** | Run it **locally** (SQLite and files, served on `127.0.0.1`) or **in your own Cloudflare account** (Workers, D1 and a private R2 bucket, with sign-in limited to your email). Both use the same archive format, and you can sync between them. |
| **A Mac menu bar app** (optional) | Today's steps, heart rate, Body Battery and sleep score next to the clock, each compared with your usual range, plus timed live heart-rate sessions from your watch's Bluetooth broadcast. |
| **Backups and reports** | Verified backup and restore, incremental local ↔ cloud sync, and offline daily/weekly evidence packets for writing health summaries. |

## Quick start

### 1. Try the demo (no Garmin account needed)

Needs [Node.js 24+](https://nodejs.org/).

```sh
npm --prefix cloud_dashboard ci
npm --prefix cloud_dashboard run demo
```

Open the printed address (normally http://127.0.0.1:8766). The demo builds a throwaway
archive of 400 days of invented data under `data/demo/` by running the real collector
against a fake Garmin server, then serves the real dashboard. It needs no network access
or credentials.

### 2. Run it on your own data

Needs Python 3.12 and Node.js 24+.

1. Create a Personal API key in
   [Garmin Connect → Settings → Personal API](https://connect.garmin.com/app/settings/personalApiToken).
2. From this folder, run:

   ```sh
   python3 setup_personal.py local --serve
   ```

   Setup asks for the key without showing it, collects the last seven days and opens the
   dashboard. Add `--schedule` to collect every day at 4:00 am (macOS or Linux), or
   `--schedule --schedule-time 06:30` for another time.

### 3. Or host it in your own Cloudflare account

```sh
python3 setup_personal.py cloud
```

A guided setup walks you through Cloudflare sign-in, storage, private dashboard access
and your Garmin key, then lets you choose how much history to collect (a week, 30, 90 or
365 days, or from a date). Collection then runs every ten minutes in Cloudflare, with or
without your computer. It is designed to fit Cloudflare's free plan; R2 storage beyond
the monthly allowance is billed by Cloudflare.
[Full cloud guide](docs/PERSONAL_API.md#cloudflare-free)

### 4. Add the Mac menu bar app (optional)

```sh
menubar/install.sh
```

Needs macOS 13+ and Swift 5.10+ (`xcode-select --install`). The app asks for your key and
stores it in the macOS keychain. [Menu bar guide](docs/MENU_BAR.md)

## A closer look

### Dashboard

<table>
<tr>
<td width="50%"><img src="docs/images/dashboard-metric-detail.png" alt="Metric detail for overnight HRV: a month of daily values, summary statistics and a comparison with the same dates last year"><br><b>Metric detail.</b> Any metric over a day, week, month, year or custom range, with weekday and source filters and a comparison against your own history.</td>
<td width="50%"><img src="docs/images/dashboard-explore.png" alt="Explore view: scatter plot of sleep score against overnight HRV with a rank correlation, and average steps by weekday"><br><b>Explore.</b> Plot any two metrics against each other, on the same day or with a lag, and see weekday patterns. Correlations are labelled as associations, not causes.</td>
</tr>
<tr>
<td><img src="docs/images/dashboard-activities.png" alt="Activities view: totals, pool-swimming medians and an activity log with distance, duration and average heart rate"><br><b>Activities.</b> Every recorded activity, with filters, totals and pool-swim SWOLF.</td>
<td><img src="docs/images/dashboard-coverage.png" alt="Coverage calendar for sleep score, with one missing night and today's partial day marked"><br><b>Coverage.</b> A calendar of what was recorded, missing or only partial for each metric, so gaps are never mistaken for zeros.</td>
</tr>
<tr>
<td><img src="docs/images/dashboard-day-detail.png" alt="Daily detail dialog listing every stored value for one date with its source"><br><b>Day detail.</b> Every stored value for a date, with its source and the watch's last sync.</td>
<td><img src="docs/images/dashboard-mobile.png" alt="Dashboard overview on a phone-sized screen" width="60%"><br><b>Phone.</b> The same dashboard on a small screen.</td>
</tr>
</table>

### Mac menu bar

<table>
<tr>
<td width="55%"><img src="docs/images/menubar-menu.png" alt="Menu bar app menu listing today's stats with usual ranges and 7-day sparklines"></td>
<td>
<b>Today at a glance.</b> Choose which stats appear next to the clock. The menu shows
all of them, each with your usual 28-day range and a 7-day trend. Readings are labelled
with the time of the watch's last upload, so an old value isn't mistaken for a current one.
<br><br>
<img src="docs/images/menubar-status.png" alt="Status item variants in light and dark menu bars: icons, text labels, an error marker, no key set, and live heart rate">
<br><sub>The status item with icons or text, in light and dark menu bars, including live-session states.</sub>
</td>
</tr>
<tr>
<td><img src="docs/images/menubar-live-window-dark.png" alt="Floating live heart-rate window showing 128 bpm, zone 2 and a session chart"></td>
<td>
<b>Live heart rate.</b> Start a timed session to read your watch's heart-rate
broadcast over Bluetooth, second by second. You get a chart in the menu, a summary
with time in each zone at the end, and an optional floating window you can move
anywhere. Signal dropouts show as gaps, never as made-up values.
<br><br>
<img src="docs/images/menubar-live-chart.png" alt="Live session chart with warm-up, two efforts, a signal gap and cool-down">
</td>
</tr>
</table>

## How it works

```mermaid
flowchart LR
    Garmin[Garmin Personal API] --> Collector
    subgraph Your computer or your Cloudflare account
      Collector[Collector] --> Archive[(Archive<br/>original responses + index)]
      Archive --> Dashboard[Dashboard]
      Archive --> Reports[Reports and backups]
    end
    Garmin --> MenuBar[Mac menu bar app<br/>live, read-only]
```

- **Collection** works through a queue of (stream, date) jobs, most recent first. It
  backs off when Garmin rate-limits, retries failures, and can fill in older history
  gradually.
- **The archive** stores each Garmin response unchanged, with a SHA-256 checksum, before
  indexing it. Local mode uses SQLite and files; cloud mode uses D1 and R2 with the same
  schema, so backups and syncs move between them.
- **The dashboard** reads only stored data. Opening it never contacts Garmin.
- **The menu bar app** reads today's values directly from Garmin with your keychain key
  and never writes to the archive.

More detail: [architecture](docs/ARCHITECTURE.md).

## Privacy and your data

- Everything runs on your machine or in your own cloud account. There is no shared
  server, account or telemetry.
- Keys are entered at hidden prompts and stored in ignored local files or the macOS
  keychain, never in the repository.
- The hosted dashboard requires a Cloudflare Access sign-in restricted to your email,
  and the R2 bucket stays private.
- Health data, keys and databases live under the ignored `data/` folder.
  `package_personal.py` builds a source-only ZIP from an explicit file list, so private
  files can't slip into a copy you share.

## Requirements

| Part | Needs |
| --- | --- |
| Demo | Node.js 24+ |
| Local archive and dashboard | Python 3.12, Node.js 24+, macOS or Linux (Windows can run the CLI by hand) |
| Cloudflare hosting | The above, plus a Cloudflare account (the free plan works) |
| Menu bar app | macOS 13+, Swift 5.10+ (Xcode 15.3+ or the Command Line Tools) |
| Data | A Garmin Connect account with a Personal API key |

## Documentation

| Guide | What it covers |
| --- | --- |
| [Personal API setup](docs/PERSONAL_API.md) | Local and cloud installation, scheduling, sync, backup and restore. |
| [Mac menu bar app](docs/MENU_BAR.md) | Install, key storage, stat choices, live heart rate and troubleshooting. |
| [Cloud dashboard](docs/CLOUD_DASHBOARD.md) | The hosted collector, private access and deployment checks. |
| [Architecture](docs/ARCHITECTURE.md) | Components, data flow, storage and source map. |
| [Development](docs/DEVELOPMENT.md) | Environment, what each command touches, tests and screenshots. |
| [Analysis guide](ANALYSIS_GUIDE.md) | Rules for daily and weekly reports: freshness, coverage and interpretation. |
| [Legacy archive tools](docs/LEGACY_ARCHIVE.md) | Optional importers for older exports and archives (`migration/`). |
| [Historical viewer](docs/HISTORICAL_DASHBOARD.md) | Optional local viewer for historical recovery comparisons. |

## Development

```sh
uv sync --frozen
npm --prefix cloud_dashboard ci
uv run pytest -q
uv run ruff check *.py migration tests
npm --prefix cloud_dashboard test
npm --prefix cloud_dashboard run test:runtime
node --test tests/*.test.cjs
menubar/test.sh   # macOS only
```

All tests use synthetic data. Passing tests show the code works; they don't show that a
live deployment is collecting. Check that separately. See the
[development guide](docs/DEVELOPMENT.md) for what each command touches and how to
regenerate the screenshots, and [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull
request. Report security issues privately as described in [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE). Garmin Tracker is an independent project. It is not affiliated with,
endorsed by or supported by Garmin. Garmin, Garmin Connect and Body Battery are
trademarks of Garmin Ltd. or its subsidiaries. Nothing here is medical advice.
