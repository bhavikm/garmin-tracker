# Garmin Tracker

Garmin Tracker keeps a copy of your Garmin data on your computer or in your own
Cloudflare account. It uses Garmin's official
[Personal API](https://developer.garmin.com/gc-developer-program/personal/personal-api)
to collect sleep, steps, heart rate, HRV, stress, Body Battery and activities.

You can look through your history in the dashboard or ask an AI agent to review
it. How has your sleep changed this month? Do you tend to sleep better on days
you exercise? There's also an optional Mac app for checking today's stats from
the menu bar.

![Dashboard overview with daily stats, 7- and 28-day averages, and recent trends](docs/images/dashboard-overview.png)

![Mac menu bar showing steps, heart rate, Body Battery and sleep score next to the clock](docs/images/menubar-bar.png)

<img src="docs/images/menubar-live-window-dark.png" alt="Floating window showing live heart rate and a chart" width="49%">

## Quick start

### Quick start for the local collector and dashboard

You'll need a Mac or Linux computer with [Node.js 24+](https://nodejs.org/) and
Python 3.12. If you just want to see what it looks like, [try the demo](#demo).

1. **Get a Personal API key** from
   [Garmin Connect](https://connect.garmin.com/app/settings/personalApiToken).
2. **Clone this repo.** If you're using an agent, give it this prompt.

   ```text
   Clone https://github.com/bhavikm/garmin-tracker and read AGENTS.md. Check that I have what I need to run it locally and tell me how to start setup. I'll enter my Garmin key in my own terminal.
   ```

3. **Run setup** from the project directory in your own terminal.

   ```sh
   python3 setup_personal.py local --serve
   ```

   Paste your key at the hidden prompt. Keep it out of the chat. Setup saves it
   in `data/personal/settings.env`, which Git ignores, then fetches the last
   seven days. Open the dashboard URL printed in the terminal. To view saved
   data offline later, run `node cloud_dashboard/personal/local.js serve`.
4. **Set up daily collection.** Run `python3 setup_personal.py local --schedule`
   or ask your agent to run it. It'll use the key you already entered and run
   at 4 am by default.
5. **Add older data if you want it.** Ask your agent something like “Collect my
   Garmin data from 1 January this year.” It can fetch a few weeks at a time.
   If Garmin asks it to slow down, collection pauses and the next sync picks
   up the unfinished days. How far back you can go depends on what Garmin
   makes available.

### Quick start for Cloudflare and Mac Menu Bar App

To run Garmin Tracker in your own free Cloudflare account, see [Cloudflare setup](#cloudflare).
On a Mac, you can also [install the menu bar app](#install-the-menu-bar-app).

## Use it with an AI agent

After doing the quick start and collecting your historical data one of the most useful features is incorparting your personal health data into your agent such as ChatGPT/Codex or Claude. Open the project in your agent and ask something like “Review my Garmin data from the past week” or “Compare my sleep, resting heart rate and activity over the past three months. Which weeks stand out, and where am I missing data?”

The agent reads your saved archive. [AGENTS.md](AGENTS.md) points it to the
[analysis guide](ANALYSIS_GUIDE.md), which covers how to check when the data was
last collected, how much is available for each metric and how to handle gaps.

With an agent like Codex or Claude Code, you can also schedule a review every
week to pick up how your last week has been relative to your history or spot anomalies. If your agent can send email, ask it to email you the review.

## Dashboard

<img src="docs/images/dashboard-metric-detail.png" alt="One month of overnight HRV compared with the same dates last year" width="49%"> <img src="docs/images/dashboard-explore.png" alt="Sleep score plotted against overnight HRV, with average steps by weekday" width="49%">

Use **Trends** to compare a metric with your own history, **Explore** to plot two
metrics against each other and **Activities** to browse runs, rides, swims and
walks.

![Activity log with distance, duration and average heart rate for each activity](docs/images/dashboard-activities.png)

Open **Research** to find similar days or weeks and see which patterns repeat
in later months. The local dashboard also supports randomised experiments,
weekly hypothesis tracking and optional Outlook and weather imports.
See the [research guide](docs/RESEARCH.md) and [dashboard tour](docs/DASHBOARD.md).

## Garmin Tracker menu bar app

![Mac menu bar showing steps, heart rate, Body Battery and sleep score next to the clock](docs/images/menubar-bar.png)

The app shows today's steps, recent heart rate, Body Battery and last
night's sleep score next to the clock. When you sit down in the morning, you can
compare your sleep score with your usual range. Later, you can check how
close you are to your step goal without reaching for your phone. Click the
numbers to open the menu and choose which stats appear. The app checks Garmin
every 10 minutes by default and shows when the watch last recorded a reading.
It works on its own and keeps a small local cache for the comparisons in the
menu.

<img src="docs/images/menubar-menu.png" alt="Menu bar app showing today's stats with usual ranges and 7-day trends" width="49%">

### Live heart rate

<img src="docs/images/menubar-live-window-dark.png" alt="Floating window showing live heart rate and a chart" width="49%">

Turn on **Broadcast Heart Rate** on your watch, then start a session under
**Live heart rate** in the app menu. Your Mac reads your heart rate over
Bluetooth and shows it in the menu bar or a floating window. A Bluetooth
chest strap works too.

If you're following an indoor cycling workout on your Mac, you can keep the
floating window beside the video and check your heart rate without looking
down at your watch. Set your maximum heart rate in the app to see which zone
you're in.

During a stressful meeting, you can keep your live heart rate in the menu bar.
If you notice it climbing, try slowing your breathing and see how your heart
rate responds. Using a live reading as feedback this way is the idea behind
[biofeedback (Mayo Clinic)](https://www.mayoclinic.org/tests-procedures/biofeedback/about/pac-20384664).

### Install the menu bar app

Ask your agent to help with setup, or follow the steps below.

The app runs on macOS 13 or later. To build it, you'll need Swift 5.10 or
later.

1. **Install Apple's command line tools.** If you already have Swift 5.10 or
   later, skip this step. Otherwise, open Terminal, run the command below and
   follow the prompts. These tools include Swift.

   ```sh
   xcode-select --install
   ```

2. **Install the app.** In Terminal, type `cd` followed by a space, drag
   the Garmin Tracker folder into the Terminal window and press Return. Then
   run the installer.

   ```sh
   menubar/install.sh
   ```

The installer opens the menu bar app. Paste your Garmin key when the app asks for
it. The app stores the key in the macOS Keychain. See the
[menu bar guide](docs/MENU_BAR.md) for settings and live session details.

## Other ways to run it

### Demo

The demo runs with sample data like the screenshots above. You can try it
without a Garmin account.

```sh
npm --prefix cloud_dashboard ci
npm --prefix cloud_dashboard run demo
```

Open the address it prints, usually <http://127.0.0.1:8766>.

### Cloudflare

Host the collector and dashboard in your own Cloudflare account if you want
collection to keep running while your computer is off. The installer walks
you through sign-in and setup. It stores your Garmin key as a Cloudflare secret
and restricts dashboard sign-in to the email address you choose. The setup is
designed for the free plan. See the [cloud setup guide](docs/PERSONAL_API.md#cloudflare-free)
for storage allowances and costs.

```sh
python3 setup_personal.py cloud
```

## How it works

```mermaid
flowchart LR
    Garmin[Garmin] --> Collector
    subgraph Hosting["On your computer or in your Cloudflare account"]
        Collector --> Archive[(Your archive)] --> Dashboard
    end
    Archive --> Agent[AI agent reviews]
    Garmin --> MenuBar[Garmin Tracker menu bar app]
```

The collector saves Garmin's original responses. The dashboard and agent use
the saved archive. The menu bar app gets its stats directly from Garmin.
Garmin Tracker has no shared server or tracking.

## More docs

- [Setup, scheduling, sync and backups](docs/PERSONAL_API.md)
- [Architecture](docs/ARCHITECTURE.md) and [development](docs/DEVELOPMENT.md)
- [Contributing](CONTRIBUTING.md) and [security](SECURITY.md)

## License

[MIT](LICENSE). Garmin Tracker is an independent project. It isn't affiliated with,
endorsed by or supported by Garmin. Garmin, Garmin Connect and Body Battery are
trademarks of Garmin Ltd. or its subsidiaries. Nothing here is medical advice.
