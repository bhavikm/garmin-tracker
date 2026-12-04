# Garmin Tracker

**Keep your own copy of your Garmin health data, and let your AI agent help you
understand it.**

Garmin Tracker saves your daily Garmin data on your own computer or in your own
Cloudflare account. Your AI agent can then read your whole history, not just today's
numbers. It can write you a weekly review, spot trends over months and answer questions
about your own health, all from your own data. A dashboard lets you explore the data
yourself, and an optional Mac menu bar app shows today's numbers and live heart rate.

![Dashboard overview: tiles for steps, resting heart rate, stress, sleep, HRV, Body Battery and breathing, each with 7- and 28-day averages](docs/images/dashboard-overview.png)

## What it does

- **Saves your data automatically.** It uses Garmin's official
  [Personal API](https://developer.garmin.com/gc-developer-program/personal/personal-api)
  to collect steps, sleep, heart rate, HRV, stress, Body Battery, activities and more.
- **Keeps it where you choose.** Your computer or your own Cloudflare account. There's
  no shared server.
- **Shows it in a dashboard.** See trends over time, compare with your own past, find
  links between metrics and browse your activities.
- **Gives AI agents a reliable source for your health reviews.** Your history sits in
  one place, in one format, so an agent can analyse it the same way every time
  ([more below](#use-it-with-an-ai-agent)).
- **Puts today's numbers in your Mac menu bar** (optional), plus live heart rate from
  your watch.

## Quick start

**1. Create your Garmin key.** Go to
[Garmin Connect → Settings → Personal API](https://connect.garmin.com/app/settings/personalApiToken),
create a Personal API key and copy it.

**2. Ask your agent to get things ready.** Paste this into your agent:

```text
Clone https://github.com/bhavikm/garmin-tracker and read AGENTS.md. Check I have
what it needs, then give me the command to set it up with my own Garmin data.
I'll run it myself, so don't ask me for my key.
```

**3. Run the setup command and paste in your key.** Run the command your agent gives
you in your own terminal window. It's usually this:

```sh
python3 setup_personal.py local --serve
```

When it asks for your key, paste it in. Nothing appears on screen as you paste. The key
is saved only on your computer, in `data/personal/settings.env`, and is never committed
to Git. It stays out of the agent chat, so it isn't sent to the AI service or kept in
your chat history. Setup then collects your last seven days and opens your dashboard.

**4. Keep it up to date.** Ask your agent to collect new data every day. It runs
`python3 setup_personal.py local --schedule`, which won't ask for your key again.

**5. Add your older history (optional).** Setup collects only your last seven days. To
go further back, ask your agent, for example: "Collect my Garmin data from 1 January
this year." It fetches the extra days a few weeks at a time. If Garmin asks it to slow
down, it stops and carries on later, keeping the days it already has. How far back you
can go depends on what Garmin's Personal API provides.

Want to look around first? Ask your agent to start the demo, which uses made-up data.

## Use it with an AI agent

Once your data is saved, you can ask your agent questions like these:

- "Write my weekly health review."
- "How has my sleep changed this month compared with last month?"
- "Do I sleep better on days I exercise?"

Or ask for a deep dive into your history:

```text
Do a deep dive into my Garmin history. Month by month, how have my sleep, resting
heart rate, HRV, stress and activity changed? Compare my best and worst weeks, point
out anything unusual, and tell me how sure you are given any missing days.
```

The agent reads your saved archive instead of logging in to Garmin or reading
screenshots. Each time it gets the same data, in the same format, with gaps marked as
gaps. [`ANALYSIS_GUIDE.md`](ANALYSIS_GUIDE.md) gives it the rules for reviews. It
checks how recent the data is and how complete each metric is, and it never fills in
missing days. Your agent finds these instructions in [`AGENTS.md`](AGENTS.md).

**Get a weekly summary by email.** Agents such as Claude Code and Codex can run a task
on a schedule. Ask yours, for example: "Every Sunday at 6 pm, write my weekly health
review and email it to me." Your agent needs a way to send email, such as a Gmail
connection. A schedule that runs on your computer needs the computer on and the agent
app available at that time.

## Dashboard

<img src="docs/images/dashboard-metric-detail.png" alt="One month of overnight HRV, compared with the same dates last year" width="49%"> <img src="docs/images/dashboard-explore.png" alt="Scatter plot of sleep score against overnight HRV, and average steps by weekday" width="49%">

![Activity log with distance, duration and average heart rate for each activity](docs/images/dashboard-activities.png)

- **Trends** (top left): see any metric over a week, month or year, compared with your
  own history.
- **Explore** (top right): plot two metrics against each other and see weekday patterns.
- **Activities** (bottom): every recorded run, ride, swim and walk.

More in the [dashboard tour](docs/DASHBOARD.md).

## Mac menu bar app

![Mac menu bar showing steps 11,000, heart rate 50, Body Battery 27 and sleep score 70 next to the system icons and clock](docs/images/menubar-bar.png)

An optional Mac app that keeps today's key numbers next to your clock, so you can check
them without picking up your phone. By default it shows steps, recent heart rate, Body
Battery and last night's sleep score. You choose which numbers appear.

**Why have it?** The dashboard and your agent look back over weeks and months. The menu
bar app is for right now: has my Body Battery recovered, am I close to my step goal, how
did I sleep? It reads today's numbers straight from Garmin every 10 minutes (you can
choose 5 to 60) and saves nothing. It works on its own, with or without the rest of
Garmin Tracker.

<img src="docs/images/menubar-menu.png" alt="Menu bar app menu listing today's stats with usual ranges and 7-day trends" width="49%"> <img src="docs/images/menubar-live-window-dark.png" alt="Floating window showing live heart rate of 128 bpm, zone 2, with a chart" width="49%">

**Today at a glance** (left). Click the numbers to open the menu. It lists every stat
with your usual range over the last 28 days and a 7-day trend, so you can see whether
today is normal for you. You can also show resting heart rate, stress, intensity
minutes, active calories, floors and distance. Each reading shows when your watch last
synced, so you can tell an old number from a new one.

**Live heart rate** (right). Normal readings are only as recent as your watch's last
sync. For a second-by-second reading, turn on **Broadcast Heart Rate** on your watch and
start a live session from the menu, for 15, 30, 60 or 120 minutes. Your Mac picks up
the watch over Bluetooth and doesn't need your Garmin key. During a session you get:

- your current heart rate in the menu bar, updated about once a second
- a chart of the session with its average, lowest and highest heart rate
- time in each heart-rate zone, once you enter your maximum heart rate
- an optional floating window with your heart rate in large type. You can drag it
  anywhere, keep it above other windows or behind them like a widget, or lock it in
  place.

Live readings are shown, never saved. Gaps in the signal show as gaps in the chart.
It works with most recent Garmin watches and with Bluetooth chest straps. Turn off
broadcasting afterwards, because it uses extra watch battery.
[Menu bar guide](docs/MENU_BAR.md)

## Other ways to run it

You need [Node.js 24+](https://nodejs.org/). To use your own data, you also need
Python 3.12 and a Mac or Linux computer.

**Try the demo.** It uses made-up data and needs no account:

```sh
npm --prefix cloud_dashboard ci
npm --prefix cloud_dashboard run demo
```

Then open the address it prints (usually http://127.0.0.1:8766).

**Host it in your own Cloudflare account.** Collection then keeps running when your
computer is off, and your key is kept as a secret in your Cloudflare account. It's
designed for Cloudflare's free plan. Storage beyond the free allowance is billed by
Cloudflare. Setup walks you through each step.
[Full cloud guide](docs/PERSONAL_API.md#cloudflare-free)

```sh
python3 setup_personal.py cloud
```

**Add the Mac menu bar app.** It needs macOS 13+ and Swift 5.10+ (from
`xcode-select --install`). The app asks for your key and keeps it in the macOS
keychain.

```sh
menubar/install.sh
```

## How it works

```mermaid
flowchart LR
    Garmin[Garmin] --> Collector --> Archive[(Your archive)]
    Archive --> Dashboard
    Archive --> Agent[AI agent reviews]
    Garmin --> MenuBar[Mac menu bar app]
```

The collector saves Garmin's responses unchanged in your archive. The dashboard and
your agent read only that archive, so neither contacts Garmin. The menu bar app reads
today's numbers straight from Garmin and saves nothing.

## Privacy

- Everything runs on your computer or in your own Cloudflare account. There's no
  tracking.
- Keys are typed at hidden prompts and kept out of the code. The Mac app keeps its key
  in the macOS keychain.
- The hosted dashboard only lets your email address sign in.

## Learn more

- [Setup guide](docs/PERSONAL_API.md): local and cloud setup, schedules, sync and backups
- [Dashboard tour](docs/DASHBOARD.md): every dashboard view
- [Mac menu bar app](docs/MENU_BAR.md): install, settings and live heart rate
- [Health reviews](ANALYSIS_GUIDE.md): rules agents follow for daily and weekly reviews
- [How it's built](docs/ARCHITECTURE.md) and [development](docs/DEVELOPMENT.md)
- [Contributing](CONTRIBUTING.md) and [security](SECURITY.md)

## License

[MIT](LICENSE). Garmin Tracker is an independent project. It isn't affiliated with,
endorsed by or supported by Garmin. Garmin, Garmin Connect and Body Battery are
trademarks of Garmin Ltd. or its subsidiaries. Nothing here is medical advice.
