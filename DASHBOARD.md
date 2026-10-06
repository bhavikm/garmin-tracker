# Local dashboard

From this project directory:

```sh
uv sync --frozen
uv run python dashboard.py
```

Open <http://127.0.0.1:8765>. Leave the terminal running; press Ctrl+C to stop.
Use `--port 8766` if the default port is already in use. The server binds only to
`127.0.0.1` and has no public deployment or hosted frontend dependencies.

Startup checks the private R2 archive through `local_analysis.refresh`, downloads
changed snapshots, and reads the validated local SQLite cache in read-only mode.
The dashboard's **Refresh** button checks R2 again. Neither operation collects from
Garmin, accesses Garmin session tokens, uploads records, or changes cloud settings.

To view a previously downloaded cache without a network check:

```sh
uv run python dashboard.py --cached
```

Cached mode is labelled in the dashboard. Failed refreshes retain the prior cache
and show a warning. If there is no usable cache, the dashboard offers a retry.
`/api/health` checks only whether the local HTTP server is running; it does not
prove freshness, cloud success, or archive availability.

## Exploring the archive

- The dark overview starts with 10 health tiles and 3 activity tiles. Every tile
  shows yesterday's value, observed-day averages for the last 7 and 28 calendar
  days, and a 7-day sparkline. The shared date is yesterday in Melbourne; missing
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

Day, Week, Month, and Year select rolling 1-, 7-, 30-, and 365-day windows ending
on the selected date. The initial detail Week view ends yesterday. All spans the stored
archive; Custom uses your exact inclusive dates. Weekly chart groups start Monday,
and monthly chart groups use calendar months. Chart filters do not change the fixed
overview tile windows. View preferences survive a reload; metric detail starts closed.
Expand **Daily records** and use **Export CSV** to download metric values with source and coverage
columns; excluded and missing observations have blank value cells.

Tile averages exclude partial observations. Yesterday's value and sparkline retain
partial observations with an amber marker. A zero activity day requires an observed,
empty API activity list. Days with no activity coverage stay missing. Nonempty daily
distance/duration totals require all included activities to have that measurement;
an incomplete set is not silently summed. Activity averages use observed days with
explicit counts and do not imply a complete exercise history.

All dates use Australia/Melbourne. Sleep stays on Garmin's recorded calendar date.
Missing measurements stay missing, and a real zero remains zero. Detail charts exclude
partial records by default, separately for each metric's source. A response collected
after midnight still does not prove continuous wear. Metric summaries and grouped
charts describe available observations, with counts; gaps are not extrapolated.

Historical HRV dates can be inferred from nearby exported sleep summaries. API
records take precedence when the history import overlaps. Summary-only export
records do not contain complete sensor traces. Activity filters describe recorded
activities; an empty slice does not mean there was no movement. Paired metric charts
are descriptive and do not establish causes. See [ANALYSIS_GUIDE.md](ANALYSIS_GUIDE.md)
for the archive's source, coverage, and interpretation rules.

The freshness panel distinguishes the last successful cloud collection from the
last R2 cache check. A collection older than 36 hours is flagged as stale. Refreshing
the cache cannot make old watch measurements current.

## Privacy and development

Static assets and chart code are served locally. No analytics, external fonts,
chart CDN, or third-party browser requests are required. Browser storage holds
view preferences only. Health data responses are marked `no-store`. Keep exported
data and any health screenshots private and under ignored `data/` when saving them
in this project. Do not commit them.

The server serves only named dashboard assets and API routes. It checks Host and
Origin, rejects cross-site requests, and requires a custom header for refreshes.
This is a personal local tool; it has no multi-user authentication and should not
be exposed through a proxy, tunnel, or LAN bind.

See the [architecture map](docs/ARCHITECTURE.md) for the server, data projection,
and browser modules, and the [development guide](docs/DEVELOPMENT.md#validation)
for the complete validation commands and test map.

Tests use synthetic records and check missingness, provenance, freshness, unit
conversion, and HTTP access boundaries. GitHub publication, cloud deployment, and
scheduled cloud execution are separate from running this dashboard locally.
