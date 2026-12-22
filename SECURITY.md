# Security policy

Garmin Tracker handles health data and API credentials, so security reports are welcome.

## Reporting a vulnerability

Please report vulnerabilities privately through
[GitHub private vulnerability reporting](https://github.com/bhavikm/garmin-tracker/security/advisories/new)
rather than in a public issue. Include the affected component (collector, dashboard,
setup, sync, menu bar app), steps to reproduce and the impact you expect.

Never include real health data, Garmin keys, Cloudflare tokens or dashboard URLs in a
report. Use the synthetic demo (`npm --prefix cloud_dashboard run demo`) to reproduce
dashboard issues.

## Scope

In scope: anything that could expose archived data or credentials, bypass the
Cloudflare Access owner check, get private files committed to the repository, or let a
local dashboard be reached from another host or origin.

Out of scope: issues in Garmin's or Cloudflare's own services, and setups that disable
the documented protections (for example a public R2 bucket or blank Access settings
with a modified Worker).

## Supported versions

Security fixes are made on the latest release.
