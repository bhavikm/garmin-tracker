# Personal research

Select **Research** in the dashboard. The comparisons run when you open this
tab and when you refresh. They use the archive timezone and stop at yesterday.
Switch between single days and seven-day windows, pick an end date, then choose
which measurement to inspect over the following three days.

For the full view, run one of these commands in the project directory and open
the loopback address it prints. A mirror is a previously pulled local copy.
Serving it opens the Garmin index read-only and uses the timezone from its sync
receipt. Refreshing the page rereads saved data. It does not pull new data.

```sh
# Local collector
node cloud_dashboard/personal/local.js serve

# Cloudflare archive already pulled by local_analysis.py or personal_sync.py
node cloud_dashboard/personal/local.js serve-mirror data/personal-cloud
```

The hosted dashboard can compare dates and screen Garmin relationships.
Weekly memory, imports and experiment logs stay on the local computer. The
synthetic demo provides invented calendar and weather data and resets its
experiment logs when rebuilt.

## What the dashboard compares

- **Similar days and weeks** ranks up to five earlier windows on sleep duration,
  steps, overnight HRV, resting heart rate and stress. Each dimension needs 14
  historical readings and nonzero spread. The same three or more dimensions
  are required for every match. Week medians need five readings per dimension.
  The score averages absolute differences divided by historical interquartile
  ranges. Matches and their three follow-up dates cannot overlap each other
  or the target. Follow-up medians require at least three readings. The closest
  dates can still be quite different from the target.
- **Pattern discovery** checks 23 predefined questions across 180 earlier days
  and 90 later days. Each pair of dates must fit inside its window. The analysis
  uses exact calendar offsets, removes each outcome month's means from both
  measurements and drops months with fewer than five pairs. Calendar comparisons
  use weekday exposure dates. For 30 or more usable pairs with variation, the
  dashboard reports Spearman rank correlation. An earlier absolute correlation
  of at least 0.25 qualifies. A later absolute correlation below 0.20 counts as
  weaker. Otherwise the sign determines whether the direction repeated or reversed.
  These are exploratory thresholds. Shared inputs, routine, seasonality, testing
  many questions and missing data can produce misleading associations.
- **Weekly hypotheses** are saved by `local_analysis.py weekly` with the usual
  archive flags. The agent receives structured evidence and instructions in
  `ANALYSIS_GUIDE.md`. It can revisit original findings even when they drop out
  of the latest scan. Each follow-up uses only dates after the original cutoff.
  Consecutive follow-ups overlap. Repeating a cutoff updates that snapshot.
  Partial Sunday reviews stop research on Saturday. If Node 24+ is unavailable,
  the report continues with a warning. No AI service is called by the analysis.
- **Experiments** compare two low-risk routines over two, four, six or eight
  weeks. Specify A, B, the outcome and when to measure it. For example, compare
  your usual evening with reading before bed and select next-day sleep duration.
  The schedule randomises A/B order for each weekday in each pair of weeks.
  Open **Schedule and adherence** to record or correct completed assignments.
  Stop early to retain the log without a final comparison.
  The prior 28 days provide a descriptive baseline. After the last outcome date,
  the primary result is the median B minus A of matched weekday differences,
  regardless of adherence. A separate comparison uses pairs where both routines
  were followed. Each needs five observed pairs. The two-sided exact sign test
  uses at least five non-tied pairs and assumes independent assignments, no
  carryover and no assignment-dependent missingness. Its p-value measures how
  unusual the direction counts would be under no effect. Missing outcomes,
  low adherence and small samples limit interpretation.

Missing, partial and limited-quality measurements stay out of comparisons.
Readings with unknown wear quality are included. Keep synced mirrors current
using your existing archive workflow. Research cannot fill in missing days.

## Connect context on your computer

Use Python 3.12 and `uv sync --frozen`. Choose the same archive as the dashboard.
The examples below use the cloud mirror. Omit `--personal-root data/personal-cloud`
for the default local collector. Replace example dates with up to 366 completed
days per request. Rerun the relevant command for new dates, then refresh the
dashboard. No sign-in, import or schedule starts automatically.

### Work calendar

Use a method your employer permits. For Microsoft 365, use an approved Microsoft
Entra public desktop app with a localhost redirect (`http://localhost`) and delegated `Calendars.ReadBasic`.
The default sign-in endpoint supports organisations. For a single-tenant
registration, append `--tenant DIRECTORY_ID` to the command. Your IT team may
need to supply the IDs or approve access.
The client ID is a public identifier. No client secret is required.
Sign in to your work account in the browser opened by MSAL.

```sh
uv run python research_context.py --personal-root data/personal-cloud \
  --start 2026-03-01 --end 2026-11-30 --outlook APPLICATION_ID
```

The importer reads the default calendar via
[Microsoft Graph calendarView](https://learn.microsoft.com/en-us/graph/api/calendar-list-calendarview?view=graph-rest-1.0)
and requests times, cancellation, all-day, availability and response status.
It excludes cancelled, all-day, free, working-elsewhere and declined events.
Tentative holds, timed private blocks and other busy time can count. Busy minutes
measure scheduled time. Actual attendance can differ. The importer uses an in-memory token
cache and requests no offline access.

Alternatively, use a permitted local iCalendar export. Keep the original file
outside the project. Include all calendars for the range in one command.

```sh
uv run python research_context.py --personal-root data/personal-cloud \
  --start 2026-03-01 --end 2026-11-30 --calendar ~/Downloads/work.ics
```

The file importer expands recurring events, treats floating times as archive
local time and skips all-day, cancelled and transparent/free events. Exported
files may lack attendance status. Both methods merge overlapping intervals
and split them at local midnight. **Use only dates fully covered by the source.**
Every date in the requested range replaces its previous calendar total, including
zero on days with no timed commitments. Dates outside the imported range stay
unchanged. No titles, attendees, locations or individual times are saved.

### Weather

Use approximate city coordinates. The example uses central Melbourne. Choose
separate date ranges for travel. This command sends the coordinates, date
range, timezone and weather field selection to Open-Meteo. It sends no Garmin
or calendar data. The [historical API](https://open-meteo.com/en/docs/historical-weather-api)
supplies modelled outdoor daily highs in °C and total precipitation in mm.
Missing values leave earlier observations unchanged. Recent dates can lag.
Weather data by [Open-Meteo](https://open-meteo.com/), CC BY 4.0.
The free endpoint is for [non-commercial use](https://open-meteo.com/en/terms).

```sh
uv run python research_context.py --personal-root data/personal-cloud \
  --start 2026-03-01 --end 2026-11-30 --weather -37.81 144.96
```

## Storage and privacy

Each local archive has a private `research/` directory. Daily aggregates live
in `context.json`, experiment assignments and logs in `experiments.sqlite`.
The loopback server accepts only experiment actions at `POST /api/research`
with a same-origin JSON request and a custom header. The hosted Worker has
no research write route. Garmin transfers exclude these files. Back them up
separately with the dashboard closed. Keep one owner's data per archive path.

Weekly snapshots and the agent notebook live under `data/reports/research/`, grouped by archive path
and timezone. Moving the archive starts a separate history. Weekly evidence
also contains derived associations and experiment statistics without routine
names. Treat reports and local research files as private health data.


## Agent notebook

Open **Research → Agent notebook** on the local dashboard or add `#agent-notebook`
to the dashboard URL. Search entries, filter
by topic type or due date, and expand the history behind a conclusion. The notebook
keeps findings, questions, hypotheses, predictions, completed experiments and relevant
context that you have shared. An agent can add any research question, even if the
dashboard has no automatic way to answer it.

The weekly command stores new screening candidates and completed experiment results.
It checks measurable claims using later dates and supplies the agent with the original
interpretation, the current one, the last two tests and a list of due entries.
The agent decides whether to revise an interpretation and records the reason.
A new result never silently rewrites an authored conclusion. Closed topics stay in the
history. The command runs locally without a model API. Agent-written reviews require
an agent following [the analysis guide](../ANALYSIS_GUIDE.md).

The private file is `data/reports/research/<archive-and-timezone-hash>/notebook.json`.
It is separate from the browser, Garmin transfers, general chat memory and cloud
storage. Treat it and any report containing excerpts as private. Use one archive
path per owner. Preserve the whole reports directory for backups, including the
evidence files. A moved archive or changed timezone has its own notebook.

To inspect remembered entries from the project root, substitute your local archive
path. The second command retrieves all revisions and checks for one returned ID.

```sh
uv run --no-sync python research_memory.py list --personal-root data/personal-cloud
uv run --no-sync python research_memory.py history --personal-root data/personal-cloud --id ENTRY_ID
```

Numeric predictions specify a future date and inclusive range. A missing or partial
reading stays pending. A relationship compares one metric with another on the
same day or up to 30 days later. A change check compares the first metric against
the difference in the second metric between those two dates. Both endpoints must
be usable and later than the initial cutoff. As in the scan, monthly centring
requires five pairs per outcome month and a correlation needs 30 pairs with
variation. A magnitude below 0.20 is labelled weak. This threshold is descriptive.
A reversal or a first usable result flags the entry for agent review. Follow-ups
accumulate overlapping dates. Re-running a cutoff counts once.
