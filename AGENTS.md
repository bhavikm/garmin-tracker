# Garmin Tracker

## Deployment boundary

- Use a dedicated Render workspace for this project. The user explicitly excluded the
  existing Render workspace that hosts PhotoStream.
- Before any deployment, list workspaces, confirm the new destination with the user,
  and supply its workspace ID explicitly. Never use a previously selected workspace
  as an implicit destination.
- Do not modify PhotoStream services, environment groups, or credentials.
- Keep the R2 bucket private and use a credential limited to the Garmin bucket.
- Report local tests, GitHub publication, cloud bootstrap, and live scheduled execution
  separately. A valid Blueprint or successful unit test is not live deployment proof.

## Development

- For daily/weekly health reports or ad hoc analysis, read `ANALYSIS_GUIDE.md` and use
  `local_analysis.py`. Refresh from R2 before querying; report freshness and data gaps.
- Local analysis jobs may write only their cache/reports under `data/`; they must not
  change Garmin data, cloud resources, code, credentials, or automation settings.
  This restriction applies to scheduled analysis, not user-requested implementation work.

- Use Python 3.12 via `uv sync --frozen`.
- Run `uv run pytest -q` and `uv run ruff check tracker.py setup_env.py tests` for code changes.
  Include `local_analysis.py` in the lint/format checks when changing local reporting.
- Preserve original data and distinguish missing metrics from zero values.
- Never commit `.env`, tokens, health exports, screenshots containing account data,
  or SQLite databases. Stage source files explicitly and verify exclusions before pushing.
