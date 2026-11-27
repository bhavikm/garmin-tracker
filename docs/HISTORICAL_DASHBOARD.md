# Legacy local dashboard

This guide covers the Python viewer for the frozen legacy archive. For the current
local or hosted application, use [Personal API setup](PERSONAL_API.md). Both
use the shared charts and insights; generated reports stay local.

From this project directory:

```sh
uv sync --frozen --group migration
uv run python -m migration.dashboard
```

Open <http://127.0.0.1:8765>. Leave the terminal running; press Ctrl+C to stop.
Use `--port 8766` if the default port is already in use. The server binds only to
`127.0.0.1` and has no public deployment or hosted frontend dependencies.

Startup checks the private R2 archive through `migration.analysis.refresh`, downloads
changed snapshots, and reads the validated local SQLite cache in read-only mode.
The dashboard's **Refresh** button checks R2 again. Neither operation collects from
Garmin, accesses Garmin session tokens, uploads records, or changes cloud settings.

To view a previously downloaded cache without a network check:

```sh
uv run python -m migration.dashboard --cached
```

Cached mode is labelled in the dashboard. Failed refreshes retain the prior cache
and show a warning. If there is no usable cache, the dashboard offers a retry.
`/api/health` checks only whether the local HTTP server is running; it does not
prove freshness, cloud success, or archive availability.

## Exploring the archive

- The dark overview starts with 10 health tiles and 3 activity tiles. Every tile
  shows yesterday's value, observed-day averages for the last 7 and 28 calendar
  days, and a 7-day sparkline. The shared date is yesterday in the configured timezone; missing
  values do not fall back to an older day. Counts show how many days support each mean.
- Select any tile to open its detailed chart below the complete tile grid. Close
  the chart to return to the compact overview. Activity tiles show recorded count,
  daily distance, and daily duration.
- Change the chart period or choose exact dates, then move backward/forward in time.
- Group detail charts by day, week, or month. Day is the default; changing the
  period, including Year, preserves a grouping you explicitly selected.
- Slice daily metrics by weekday/weekend, API/export source, and partial-day inclusion.
- Explore paired metrics on a scatter chart and compare weekday patterns.
- Browse recorded activities by date and sport.
- Expand **More metrics** for bedtime, wake time, moderate/vigorous/weighted
  intensity, awake stress and sleep stress. Historical sleep respiration also uses
  the exported sleep summary when a separate respiration record is absent.
  Awake stress comes from historical export summaries; newer API days can be missing.
- **Sleep habits** shows the last 28 days' timing, bedtime spread (interquartile
  range) and nights below an adjustable duration reference. Sleep times use recorded
  local timestamps or the source's recorded UTC offset; unknown offsets stay missing.
- **Weekly intensity** shows the last four completed Monday–Sunday weeks, with
  moderate + twice vigorous minutes. Incomplete totals are labelled and never scaled up.
- **Estimated VO₂ max** shows the latest dated estimate and opens its sparse history.
  A later API response repeating an old estimate does not create a new update.
- **What changed?** offers up to three persistent, adequately covered changes and
  opens their evidence in metric detail. It is a descriptive display, not a health
  score, significance test, or illness detector. Its rules are visible in the panel.
- **Coverage** shows per-metric observed, wear-unknown, limited, partial, missing,
  and source-filtered days. Select a date to inspect it. Longer ranges are paginated
  in twelve-month groups without losing the selected date range.

Day, Week, Month, and Year select rolling 1-, 7-, 30-, and 365-day windows ending
on the selected date. The initial detail Week view ends yesterday. All spans the stored
archive; Custom uses your exact inclusive dates. Weekly chart groups start Monday,
and monthly chart groups use calendar months. Chart filters do not change the fixed
overview tile windows. View preferences survive a reload; metric detail starts closed.
Expand **Daily records** and use **Export CSV** to download metric values with source and coverage
columns; excluded and missing observations have blank value cells.

Tile averages exclude partial and known limited-coverage observations. Yesterday's value and sparkline retain
partial observations with an amber marker. A zero activity day requires an observed,
empty API activity list. Days with no activity coverage stay missing. Nonempty daily
distance/duration totals require all included activities to have that measurement;
an incomplete set is not silently summed. Activity averages use observed days with
explicit counts and do not imply a complete exercise history.

Dashboard date navigation uses the configured timezone (`GARMIN_TIMEZONE`). Sleep stays on Garmin's recorded
calendar date; displayed sleep times and hourly stress use recorded local clock time.
Missing measurements stay missing, and a real zero remains zero. Detail charts exclude
partial records by default, separately for each metric's source. A response collected
after midnight still does not prove continuous wear. Metric summaries and grouped
charts describe available observations, with counts; gaps are not extrapolated.

Historical HRV dates can be inferred from nearby exported sleep summaries. API
records take precedence when the history import overlaps. Summary-only export
records do not contain complete sensor traces. Activity filters describe recorded
activities; an empty slice does not mean there was no movement. Paired metric charts
are descriptive and do not establish causes. See [ANALYSIS_GUIDE.md](../ANALYSIS_GUIDE.md)
for the archive's source, coverage, and interpretation rules.

The freshness panel distinguishes the last successful cloud collection from the
last R2 cache check. A collection older than 36 hours is flagged as stale. Refreshing
the cache cannot make old watch measurements current.

## Comparisons and detailed exploration

Metric detail compares medians with the previous equal period, the same dates last
year, or up to three prior seasonal windows. It shows observation counts, exact
reference dates, and the middle 50% observed range (not a confidence interval).
Target coverage must be at least 70% and five days, or all days for shorter slices.
Each reference needs at least seven observations and 70% coverage. Seasonal mode
needs two eligible years and gives their medians equal weight. Overlapping periods
and known Body Battery version / respiration precision changes suppress the delta.
Partial and limited-coverage values are excluded regardless of the chart's toggle.
Wear-unknown values remain included and counted explicitly.

The coverage filter flags an export daily record with more than 240 off-wrist
minutes or fewer than 600 valid stress minutes (when both counters are available),
and sleep explicitly marked unconfirmed/off-wrist. These are conservative display
rules, not medical thresholds. Missing telemetry alone never proves limited wear.
The chart and daily detail still expose the stored observations.

Explore pairs the horizontal metric with the vertical metric on the same date or
1, 2 or 7 calendar days later. The selected range/weekday applies to the outcome
(vertical axis); earlier exposure values may precede the selected range. Gaps are
never bridged. Spearman rank correlation requires at least 30 pairs. Optional monthly
centering subtracts each outcome calendar month's means from both metrics, requiring
five pairs in a month. It reduces monthly drift, not all confounding; repeated daily
measurements and overlapping Garmin score inputs do not establish causation.

**Stress through the day** can prepare a private derived cache on demand using the
original local export. It examines at most 1,000 indexed monitoring FIT files ordered
by filename sequence; actual available dates and decode failures are disclosed. It
does not imply full archive coverage. The cache is keyed by archive checksum and
contains day/hour medians, counts and source/partial flags, not raw traces. Each
day-hour needs 20 distinct valid samples; each displayed hour needs three days.
Daily medians have equal weight and partial export periods remain excluded. API
hours take precedence when both sources supply the same day-hour. Hours include
sleep; they are not an awake-only profile. Cached files live under `data/local/dashboard/`.

Pool swimming details match a unique FIT session by UTC start time and swim type.
Active time, timer time, elapsed time, rest/pauses, active pace per 100 m, pool length,
and SWOLF remain separate. Pool filters and summaries avoid comparing mixed pool
lengths; session distances can still differ. Missing or ambiguous FIT matches stay
unavailable. No local notes or experiment journal is included.

## Privacy and development

Static assets and chart code are served locally. No analytics, external fonts,
chart CDN, or third-party browser requests are required. Browser storage holds
view preferences only. Health data responses are marked `no-store`. Keep exported
data and any health screenshots private and under ignored `data/` when saving them
in this project. Do not commit them.

The server serves only named dashboard assets and API routes. It checks Host and
Origin, rejects cross-site requests, and requires a custom header for refreshes and
local hourly-cache preparation (`POST /api/hourly`).
This is a personal local tool; it has no multi-user authentication and should not
be exposed through a proxy, tunnel, or LAN bind.

See the [architecture map](ARCHITECTURE.md) for the server, data projection,
and browser modules, and the [development guide](DEVELOPMENT.md#validation)
for the complete validation commands and test map.

Tests use synthetic records and check missingness, provenance, freshness, unit
conversion, and HTTP access boundaries. GitHub publication, cloud deployment, and
scheduled cloud execution are separate from running this dashboard locally.
