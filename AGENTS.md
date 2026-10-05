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

- Use Python 3.12 via `uv sync --frozen`.
- Run `uv run pytest -q` and `uv run ruff check tracker.py setup_env.py tests` for code changes.
- Preserve original data and distinguish missing metrics from zero values.
- Never commit `.env`, tokens, health exports, screenshots containing account data,
  or SQLite databases. Stage source files explicitly and verify exclusions before pushing.
