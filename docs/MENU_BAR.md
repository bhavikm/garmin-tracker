# Mac menu bar stats

Garmin Stats is an optional native macOS menu bar app. It shows a few of today's
numbers next to the clock and the full set in its menu:

```text
🚶 8,412   ♥ 70   ⚡ 62   🛏 82
```

By default it shows **steps today**, **recent heart-rate average**, **Body Battery** and
**last night's sleep score**. Sleep score pairs with Body Battery as a morning
readiness check, so it is the fourth default. Click any stat under **Today** to show or
hide it in the menu bar. You can also show resting heart rate, today's average stress,
intensity minutes, active calories, floors climbed and distance.

On a MacBook with a notch, Garmin Stats adjusts to the space available on the
right. It tightens spacing, then reduces text size, then temporarily shows
fewer stats or a heart icon. Your saved choices return when space allows.
To open the menu even when the icon is hidden, launch **Garmin Stats** again
from Spotlight or Applications while it is running. The menu opens at the pointer.

It is installed separately from the archive and dashboard, and works with or without them.
For second-by-second heart rate, start a timed [live session](#live-heart-rate) from the watch's
Bluetooth broadcast.

## Yesterday

The Yesterday row shows steps, average heart rate, sleep score and average stress.
Open it for all ten stats. Choose **Yesterday → Edit quick view…** or
**Settings → Yesterday quick view…** to pick up to five stats in the order you
want to see them. Uncheck all to keep just the submenu. **Restore four defaults**
resets this selection. Save applies the changes without changing today’s menu bar.

Yesterday uses the previous local calendar day. Average heart rate is the mean
of valid, distinct timestamped readings that day, including overnight. Gaps
contribute no samples. Body Battery shows the daily high and sleep is the night
ending on that date. A dash means a value is unavailable. Late uploads may
change yesterday's figures. The menu bar continues to show today's stats.

## Screenshots

All screenshots use made-up demo data.

![Menu bar showing steps, heart rate, Body Battery and sleep score next to the system icons and clock](images/menubar-bar.png)

The app's numbers in the menu bar, next to the clock.

<img src="images/menubar-menu.png" alt="Menu listing today's stats with usual ranges and 7-day trends" width="60%">

This earlier menu shows the 28-day ranges and 7-day trends. The current menu adds Yesterday and groups preferences under Settings.

<img src="images/menubar-status.png" alt="Status item in light and dark menu bars: with icons, with text, an error marker, no key set, and live heart rate">

The menu bar item with icons or text, in light and dark mode, including live sessions.

<img src="images/menubar-live-window-light.png" alt="Floating live heart-rate window in light mode" width="45%"> <img src="images/menubar-live-window-dark.png" alt="Floating live heart-rate window in dark mode" width="45%">

The floating live heart-rate window.

<img src="images/menubar-live-chart.png" alt="Live session chart with a warm-up, two efforts, a signal gap and a cool-down">

A live session chart. A gap means the signal dropped out.

## How it gets data

The cloud collector stores today's summary only once, shortly after midnight, so the
archive cannot show live step counts. The menu bar app calls the official
[Garmin Connect Personal API](https://developer.garmin.com/gc-developer-program/personal/personal-api)
directly. It uses the same read-only endpoints as `cloud_dashboard/personal/garmin.js`:

| Request | Frequency |
| --- | --- |
| Daily summary and heart rate for today | Every refresh (default 10 minutes; choose 5–60). |
| Last night's sleep | At most hourly, or every 15 minutes until a score exists. |
| Yesterday's summary and heart rate for recent readings | Hourly, only while today lacks a Body Battery value or heart-rate samples, or while the heart-rate window reaches back past midnight. |

The history fetch also reads yesterday's heart-rate samples to calculate the daily
average. It checks again after six hours for late uploads. It fetches no older
heart-rate series. The same request limits apply.

It refreshes again after the Mac wakes and when the date changes. A `429` pauses every
request made with the key (refresh, sleep, yesterday and the history fetch) for Garmin's
`Retry-After` period, counted from when the 429 arrived (at least one minute, 15 minutes if
unspecified); even **Refresh now** waits for it. A rejected key pauses automatic retries
for an hour; **Refresh now** retries that at once.
The app writes nothing to the archive, Cloudflare, D1 or R2.

Garmin only has readings up to the watch's last upload through Garmin Connect
Mobile. The menu shows **Watch reading** so an old upload isn't mistaken for
a current value. If an upload arrives late and the averaging window crosses
midnight, the app includes the previous day's heart-rate samples even if its
daily summary is unavailable.

### What each value means

| Stat | Source |
| --- | --- |
| Steps | `totalSteps` and `dailyStepGoal` for today. |
| Heart rate | Mean of valid samples in the 15/30/60/120 minutes ending at the newest sample (not at the current time). |
| Body Battery | `bodyBatteryMostRecentValue`, plus today's high/low in the tooltip. |
| Sleep score | Overall score for the night ending today, with duration. |
| Resting HR | Garmin's resting heart rate and its 7-day average. |
| Stress | Today's average and maximum so far. |
| Intensity minutes | Moderate + 2 × vigorous today (Garmin's weighting). |

Missing values show as `—`, never `0`. A genuine zero, such as no steps yet, is shown
as `0`. Negative markers, booleans and invalid zero heart rates count as missing,
the same as the [report rules](../ANALYSIS_GUIDE.md#metrics-and-interpretation).
Between midnight and the first watch upload, Body Battery and heart rate show
yesterday's last reading, labelled "yesterday" in the menu. Just after midnight the
heart-rate window includes yesterday's last samples, so a 30-minute average at 00:05
still covers 30 minutes. Daily totals never fall
back to yesterday. If a refresh fails, the last good values stay with a ⚠︎ marker.
After the date changes, failed refreshes show dashes rather than yesterday's totals.

These are wearable estimates for personal awareness, not medical measurements.

## Your usual range and 7-day trend

The second line shows recent history. Hover over a stat for the full reading,
including details such as step goal, sleep duration and the longer comparison.

```text
Resting heart rate   56 bpm · 7-day avg 54
                     Usual 53 · most days 51–56 · 7 d ▃▄▃▂▅▆▇
```

| Part | Meaning |
| --- | --- |
| Usual | Median of the 28 complete days before today. |
| Most days | 10th–90th percentile of those days. |
| 7 d | Sparkline of the previous seven days, oldest first; `·` is a missing day. |
| Building baseline (n of 7 days) | Fewer than seven usable days; no comparison is made. |

These follow the [report rules](../ANALYSIS_GUIDE.md#dates-and-freshness): today is never part of
its own baseline, a day fetched before it ended is treated as partial and skipped, missing days
are not zeros, and at least seven observations are required. Steps, calories, intensity
minutes, floors and distance are compared with **full-day** totals. Today's value is still
accumulating, so it is expected to sit below "usual" until evening. The Personal API has no
intraday step series, so the app cannot compare steps at the same time of day.
Body Battery is compared using the daily high (its morning charge). The recent heart-rate
average has no daily baseline.

**Mark unusual resting HR and sleep score** (off by default) adds ↑ or ↓ in the menu bar
when today's resting heart rate or sleep score is outside your "most days" range. Only these
two are marked, because they are settled early in the day. A marker is a description of
your own data, not a health alert.

To build history, the app fetches the daily summary and sleep for each of the 28 previous
days once, one request every 1.5 seconds, in the background after a refresh. That is
about 56 requests on first run. The last three days are fetched again until a fetch
made a full day after the day ended, because late watch uploads can change them. A 429
from either the menu bar refresh or the history fetch pauses both until Garmin's retry time.
Only the daily metrics and fetch times needed for the menu and baselines are kept in
`~/Library/Application Support/Garmin Stats/history.json` (mode 600). Raw responses are not
kept. The cache is tagged with a one-way hash of the key that fetched it and is never used
with another key. Replacing or removing the key (from the menu, `--set-key` or
`--delete-key`) clears it, and `uninstall.sh --forget` deletes it.

## Live heart rate

Synced values are only as recent as the watch's last upload. For a live reading, most
recent Garmin watches can broadcast heart rate over Bluetooth using the standard Heart Rate
profile, the same signal a gym machine or bike computer receives. The app can listen
for a limited time:

1. On the watch, turn on **Broadcast Heart Rate**. On a fēnix 6: heart rate widget → hold
   MENU → *Heart Rate Options* → *Broadcast Heart Rate* → *Start*. Other models have it in the
   controls menu or under *Settings → Sensors* (or *Health & Wellness*) → *Wrist Heart Rate*.
   Some older watches broadcast only over ANT+, which a Mac cannot receive.
2. In the menu, choose **Live heart rate → For 15 / 30 / 60 / 120 minutes**. The first time,
   macOS asks to allow Bluetooth for Garmin Stats.

While the session runs, the menu bar shows live bpm (about once a second) with an ECG
icon (`Live 74` in text mode), in place of the synced heart-rate average. If that stat is
hidden, the live reading goes first. It does not need the Personal API key. The menu shows the
source device and when the session ends. **Stop live heart rate** (⌘L) ends it early.
Turn off broadcasting on the watch afterwards; it uses noticeably more watch battery.

During and after a session the menu shows a chart of the whole session. Gaps longer than
10 seconds are left as breaks. Below the chart are the average, minimum and maximum. The
average is weighted by time, and gaps count for at most 5 seconds. To also see time in
heart-rate zones, choose **Live heart rate → Set max heart rate for zones…** and enter the
maximum heart rate from your watch (*User Profile → Heart Rate Zones*). Zones use Garmin's
default percentages of maximum: Z1 50–60 %, Z2 60–70 %, Z3 70–80 %, Z4 80–90 %, Z5 90 %+.
The last session's chart and summary stay in the menu until you start another session
or quit the app. They are never saved.

### Floating window

To keep live heart rate in view, turn on **Settings → Floating heart rate window → Show during live
sessions**. During a session a small see-through window shows the current bpm in large
type, your zone (when a max heart rate is set) and the chart. It
never takes focus from the app you're using.

- **Move it:** drag it anywhere, on any display. It reopens where you left it; if that
  display is gone it returns to the top right. **Move to top right** resets it.
- **Always on top** (default) keeps it above every window, on every Space and over
  full-screen apps. **On the desktop, behind windows** places it just above the desktop
  icons, like a widget, visible wherever no window covers it.
- **Clear background** drops the frosted backdrop so only the number, text and line show,
  with a soft shadow for contrast.
- **Lock position** lets clicks pass through to whatever is underneath, so it can't be
  moved by accident. Unlock it from the menu bar menu.
- Right-click the window for the same options, **Stop live heart rate** and **Hide
  floating window**.

It appears when a session starts, shows the session's average and maximum for a minute
after it ends, then hides. It shows nothing outside live sessions.

| Situation | Behaviour |
| --- | --- |
| No broadcasting sensor within 60 seconds | Session ends: "No broadcasting watch found". |
| Watch found but slow to accept the connection | Waits up to 2 minutes ("can take a minute"); a fēnix 6 has taken ~55 s right after a previous connection ended. |
| Watch not worn / no skin contact | Connected, shows `—` ("is the watch worn?"). |
| Nothing received for 15 seconds | `—`, drops the silent connection and reconnects; ends 2 minutes after the last reading, however many attempts. |
| Mac goes to sleep | Session stops. |
| Bluetooth off or not allowed | Session ends with the reason in the menu. |

The app connects to the first nearby device advertising the Heart Rate service, so a
broadcasting chest strap works too. Turn off other broadcasting sensors if it picks the
wrong one. Only heart rate is available this way; steps, Body Battery and stress
are not part of the Bluetooth broadcast and stay on the synced values. Live readings are
shown, not stored. To watch connection steps while reproducing a problem, run
`log stream --info --predicate 'subsystem == "org.garmin-tracker.menubar"'`; readings are never logged. Rebuilding the ad-hoc signed app can make macOS
ask for Bluetooth permission again.

## Install

Requirements: macOS 13 or later to run. Building needs Swift 5.10 or later: Xcode 15.3+
(which needs macOS 13.5+) or its Command Line Tools (`xcode-select --install`). The
installer checks the version. No admin password or Apple developer account is needed.

From the repository or extracted source ZIP:

```sh
menubar/install.sh
```

The installer:

1. builds a release binary with `swift build`;
2. wraps it in `Garmin Stats.app` with a local ad-hoc signature, in `/Applications`
   when you can write there, otherwise `~/Applications`;
3. adds a per-user LaunchAgent (`~/Library/LaunchAgents/org.garmin-tracker.menubar.plist`)
   so the app opens at login, and starts it now.

Use `menubar/install.sh --no-login` to skip the login item. You can toggle it later from
the menu (**Settings → Open at login**). Rerun the installer to update; it replaces the app in place.

On first launch the app asks for a Personal API key. Create one in
[Garmin Connect → Personal API](https://connect.garmin.com/app/settings/personalApiToken),
or use **Open Garmin Connect** in the dialog. Garmin shows a key only once.
You can paste the key your collector already uses. If you create a new key and delete the
old one, update the collector as well with `python3 setup_personal.py cloud --rotate-key`
or `local --rotate-key`.

The key is stored in your login keychain (service `org.garmin-tracker.menubar`) through
Apple's `/usr/bin/security` tool, so rebuilding the app does not trigger keychain prompts.
It is passed on standard input, never as a command-line argument. It is sent only to
`personal.connectapi.garmin.com`, and redirects are refused. From Terminal you can
also run `GarminStats --set-key` (hidden input, up to 4,096 characters) or
`GarminStats --delete-key`; a running app picks up the change at its next refresh and
discards anything it was fetching with the old key.

Trade-off: because the keychain item trusts `/usr/bin/security` rather than this ad-hoc
signed app, any program running as you can read the key with that tool while your login
keychain is unlocked, without a prompt. Restricting it to the app would mean a password
prompt after every rebuild. If that matters to you, keep the key's Garmin access easy to
revoke (create a new key in Garmin Connect to retire the old one).

## Customise

Choose **Settings** for preferences, including **Open at login**. Pinning today's
stats, live sessions, Refresh now and Open dashboard remain in the main menu.

| Menu item | Effect |
| --- | --- |
| Yesterday quick view | Choose up to five stats independently of your menu bar. |
| Click a stat under Today | Show or hide it in the menu bar; the menu always lists all stats. |
| Heart rate average | Window for the average: 15, 30, 60 or 120 minutes. |
| Refresh every | 5, 10, 15, 30 or 60 minutes. |
| Show icons | SF Symbols, or short text labels (`Steps 8,412  HR 70 …`). |
| Mark unusual resting HR and sleep score | ↑/↓ in the menu bar outside your usual range (off by default). |
| Live heart rate → Set max heart rate for zones… | Enables time-in-zone for live sessions. |
| Floating heart rate window | Movable window during live sessions: on top or on the desktop, frosted or clear, lockable. |
| Set dashboard address… | Adds **Open dashboard** (⌘D) for your private dashboard (`https://`, or `http://127.0.0.1` for local). |
| Replace / Remove Garmin API key | Manage the saved key. |

Preferences are stored with `defaults` in the `org.garmin-tracker.menubar` domain.

## Check and troubleshoot

```sh
"/Applications/Garmin Stats.app/Contents/MacOS/GarminStats" --print
"/Applications/Garmin Stats.app/Contents/MacOS/GarminStats" --print --day 2026-11-26
```

`--print` fetches once with the saved key and prints the menu bar text and every
stat. Add `--baselines` to also fill the history cache and print each baseline line. These are your health values, so avoid pasting the output into shared places.
`--day` shows a past date as it looked at the end of that day. Use `~/Applications/…` if
the installer chose that location.

| Symptom | Check |
| --- | --- |
| `Set key` in the menu bar | No key saved; choose **Settings → Add Garmin API key…**. |
| `!` or ⚠︎ | The menu's second line has the error and retry time. |
| Values look old | **Watch reading** in the menu; sync the watch with Garmin Connect Mobile. |
| Item missing on a notched MacBook | Press ⌘Space, type Garmin Stats and press Return to reopen its menu. Click a checked stat under Today to unpin it. |
| Not starting at login | `launchctl print gui/$(id -u)/org.garmin-tracker.menubar` |

## Uninstall

```sh
menubar/uninstall.sh            # app and login item
menubar/uninstall.sh --forget   # also the saved key, preferences and cached history
```

It only removes an app bundle whose identifier is `org.garmin-tracker.menubar`, and
reports an error if the keychain refuses to delete the key.

## Development

```sh
menubar/test.sh                       # unit tests (synthetic data; one keychain round trip
                                      # under a throwaway service name)
swift build --package-path menubar
node menubar/fixtures/demo.mjs data/menubar-demo   # synthetic fixtures for today
GARMIN_STATS_FIXTURE_DIR=data/menubar-demo \
  menubar/.build/debug/GarminStats --render-preview /tmp/bar.png
```

`test.sh` adds the swift-testing framework path when only the Command Line Tools
are installed. `GARMIN_STATS_FIXTURE_DIR` makes the app or `--print` read `daily.json`,
`heart_rate.json` and `sleep.json` from a folder instead of the network or keychain
(a dated file such as `daily-2026-11-27.json` takes precedence for that day); in
that mode the menu has no key items, so the real keychain is never changed.
Keep fixtures synthetic. `--render-preview` draws the status item on light and dark
backgrounds for icon, text, error, no-key and live-session states, a `-bar-*.png`
menu bar strip at 2x beside system icons and the clock, plus light and dark
`-chart-*.png` images of a synthetic live session chart and `-floating-*.png` images of the
floating window (frosted and clear; a translucent fill stands in for the on-screen blur).

| Code | Responsibility |
| --- | --- |
| `GarminStatsCore/GarminClient.swift` | Token exchange, renewal on 401, error mapping, no-redirect transport, fixtures. |
| `GarminStatsCore/Stats.swift` | Stat catalogue, value validation, formatting and the heart-rate window. |
| `GarminStatsCore/StatsService.swift` | Refresh budget, sleep/yesterday caching, back-off and stale-day handling. |
| `GarminStatsCore/Preferences.swift`, `KeyStore.swift` | Saved choices and keychain access. |
| `GarminStats/QuickView.swift`, `GarminStatsCore/MenuMetrics.swift` | Native menu layout, quick view editor and daily value formatting. |
| `GarminStatsCore/History.swift` | Past-day cache, baselines, sparklines, unusual markers and the slow history fetcher. |
| `GarminStatsCore/LiveHeartRate.swift` | Heart Rate Measurement parsing, the timed live-session state machine and session summary/zones. |
| `GarminStats/LiveChartView.swift` | Session chart drawn inside the menu and the floating window. |
| `GarminStats/FloatingHeartRateWindow.swift` | Movable, non-activating live heart-rate window. |
| `GarminStats/LiveHeartRateMonitor.swift` | CoreBluetooth scan, connect and notifications for the Heart Rate service. |
| `GarminStats/AppController.swift` | Status item, menu, prompts, live session timer and login item. |
