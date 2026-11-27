# Garmin Tracker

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
