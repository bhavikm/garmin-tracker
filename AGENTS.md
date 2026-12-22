# Garmin Tracker

## Helping someone set up Garmin Tracker

Work through these steps in order. Stop after each one and tell the person what happened.

1. **Check requirements.** Node.js 24+ and Python 3.12, on macOS or Linux. For the menu
   bar app: macOS 13+ and Swift 5.10+ (`xcode-select --install`). Say what is missing
   and how to install it. Don't install system tools without asking.
2. **Give them the setup command.** They need a Personal API key from
   https://connect.garmin.com/app/settings/personalApiToken. Then they run one of these
   in their own terminal window:
   - **On this computer (most people):** `python3 setup_personal.py local --serve`.
     It asks for the key at a hidden prompt and saves it in `data/personal/settings.env`
     (ignored by Git). It then collects the last seven days and opens the dashboard.
   - **In their own Cloudflare account:** `python3 setup_personal.py cloud`. This
     walks them through browser sign-ins. See `docs/PERSONAL_API.md`.

   **Keys stay out of the chat.** Never ask the person to paste a Garmin key,
   Cloudflare token or password into the conversation. Never put one in a command,
   file or environment variable yourself. Setup needs a real terminal for its hidden
   prompt, so the person runs it, not you.
3. **Schedule daily collection (local).** Once `data/personal/settings.env` exists you
   can run `python3 setup_personal.py local --schedule` yourself; it doesn't ask for the
   key again. Add `--schedule-time HH:MM` for a time other than 4:00 am.
4. **Older history (if they want it).** Local setup collects only the last seven days.
   Run `node cloud_dashboard/personal/local.js sync FROM TO` (YYYY-MM-DD, not in the
   future) a few weeks at a time. If it stops with "Garmin requests paused", stop and
   tell them. Unfinished days stay queued, and the next plain
   `node cloud_dashboard/personal/local.js sync` or scheduled run carries on. Don't
   repeat a range already collected; that fetches those days again. For newer readings
   from today and yesterday, run plain `sync` again at any time.
5. **Check it worked.** `node cloud_dashboard/personal/local.js status` shows what has
   been collected. If a scheduled run failed or data is missing, read its log:
   - **macOS:** `~/Library/Logs/Garmin Tracker/`, one file per schedule. If a schedule
     has no log, rerun its `--schedule` command to turn logging on.
   - **Linux:** `journalctl --user -u org.garmin-personal.sync`.
   - **Cloudflare:** the collector Worker's logs in the owner's Cloudflare dashboard.

   Logs hold job status and errors, not measurements or keys.
6. **Health reviews.** For reviews or questions about their data, follow
   `ANALYSIS_GUIDE.md`. Use `python3 personal_report.py daily` or `weekly`, or
   `local_analysis.py` for ad hoc analysis.
   For a personal review or a follow-up on earlier findings, consult the archive’s
   agent notebook as described in `ANALYSIS_GUIDE.md`. Update it when new evidence
   changes a conclusion or the owner shares relevant context for future reviews.
   Keep all notebook records under ignored `data/reports/`.

Only if they ask: the demo uses made-up data and needs no key
(`npm --prefix cloud_dashboard ci && npm --prefix cloud_dashboard run demo`, usually at
http://127.0.0.1:8766). The menu bar app installs with `menubar/install.sh` and asks
for the key in its own window.

## Deployment boundary

- Collection and hosting use the owner's Garmin Cloudflare installation. Select its
  account and installation config explicitly; never infer a deployment destination.
- Do not modify other projects' services, environment groups, or credentials that share
  the Cloudflare account.
- Keep the R2 bucket private and use a credential limited to the Garmin bucket.
- Report local tests, GitHub publication, cloud bootstrap, and live scheduled execution
  separately. A successful build or unit test is not live deployment proof.

## Development

- For daily/weekly health reports or ad hoc analysis, read `ANALYSIS_GUIDE.md` and use
  `local_analysis.py`. Refresh from R2 before querying; report freshness and data gaps.
- Local analysis jobs may write only their cache/reports under `data/`; they must not
  change Garmin data, cloud resources, code, credentials, or automation settings.
  This restriction applies to scheduled analysis, not user-requested implementation work.

- Use Python 3.12 via `uv sync --frozen`.
- Run `uv run pytest -q` and `uv run ruff check *.py migration tests` for code changes.
  For `menubar/` (Swift) changes run `menubar/test.sh`. Its fixtures must stay synthetic.
- Screenshots and demos use only the synthetic demo (`npm --prefix cloud_dashboard run demo`,
  `menubar/fixtures/demo.mjs`); see `docs/DEVELOPMENT.md#screenshots`.
  Include `local_analysis.py` in the lint/format checks when changing local reporting.
- Preserve original data and distinguish missing metrics from zero values.
- Never commit `.env`, tokens, health exports, screenshots containing account data,
  or SQLite databases. Stage source files explicitly and verify exclusions before pushing.
