# Contributing

Thanks for helping. Garmin Tracker stores people's health data, so changes need to keep
that data private and accurate.

## Ground rules

- **Synthetic data only.** Tests, fixtures, screenshots, issues and pull requests must
  never contain real health records, Garmin keys, Cloudflare tokens or account IDs. Use
  the demo (`npm --prefix cloud_dashboard run demo`) and `menubar/fixtures/demo.mjs`.
- **Missing is not zero.** Keep missing measurements, genuine zeros and partial days
  distinct in collection, storage, charts and reports.
- **Preserve originals.** The archive stores Garmin's responses unchanged; derive views
  from them rather than rewriting them.
- Never commit `.env`, anything under `data/`, SQLite databases, FIT files or ZIPs.
  Stage files explicitly.

## Set up

```sh
uv sync --frozen
npm --prefix cloud_dashboard ci
```

## Before opening a pull request

```sh
uv run pytest -q
uv run ruff check *.py migration tests
uv run ruff format --check *.py migration tests
npm --prefix cloud_dashboard test
npm --prefix cloud_dashboard run test:runtime
node --test tests/*.test.cjs
menubar/test.sh   # if you changed menubar/ (macOS)
```

If you add a file that a new owner's installation needs, add it to the list in
`package_personal.py`. If you change the dashboard's look, regenerate the README
screenshots as described in [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md#screenshots).

Describe what you verified. A passing test or dry-run build is not proof that a live
deployment collects correctly, so say so if you didn't check that.
