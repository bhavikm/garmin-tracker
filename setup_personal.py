"""Set up the official Garmin Personal API tracker locally or in an owner's Cloudflare account."""

import argparse
import getpass
import hashlib
import json
import os
import plistlib
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
import webbrowser
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from urllib.parse import urlsplit
from zoneinfo import ZoneInfo

ROOT = Path(__file__).resolve().parent
APP = ROOT / "cloud_dashboard"
PERSONAL = APP / "personal"
WRANGLER = APP / "node_modules/.bin/wrangler"
NODE = shutil.which("node")
LOCAL = PERSONAL / "local.js"


def run(argv, **kwargs):
    return subprocess.run(argv, cwd=ROOT, check=True, **kwargs)


def install_deps():
    if (
        not NODE
        or int(subprocess.check_output([NODE, "-p", "process.versions.node.split('.')[0]"])) < 24
    ):
        raise SystemExit("Install Node.js 24 or newer, then rerun setup.")
    fingerprint = hashlib.sha256()
    for name in ("package.json", "package-lock.json"):
        fingerprint.update((APP / name).read_bytes())
    fingerprint.update(
        subprocess.check_output(
            [NODE, "-p", "process.platform+process.arch+process.versions.modules"]
        )
    )
    modules = APP / "node_modules"
    marker = modules / ".garmin-deps"
    if (
        marker.is_file()
        and marker.read_text() == fingerprint.hexdigest()
        and WRANGLER.is_file()
        and (modules / "jose/dist/webapi/index.js").is_file()
    ):
        return
    run(["npm", "--prefix", str(APP), "ci", "--no-audit", "--no-fund"])
    marker.write_text(fingerprint.hexdigest())


def template(zone):
    config = json.loads((PERSONAL / "wrangler.json").read_text())
    config["vars"]["GARMIN_TIMEZONE"] = zone
    return config


CLOCK_TIME = r"(?:[01][0-9]|2[0-3]):[0-5][0-9]"


def schedule_time(value):
    if not re.fullmatch(CLOCK_TIME, value):
        raise argparse.ArgumentTypeError("use a 24-hour time from 00:00 to 23:59 (HH:MM)")
    return value


DEFAULT_SCHEDULE_TIME = "04:00"


def schedule(at=DEFAULT_SCHEDULE_TIME, *, label="org.garmin-personal.sync", argv=None):
    hour, minute = map(int, schedule_time(at).split(":"))
    if argv is None:
        argv = [NODE, str(LOCAL), "daily-sync"]
    if sys.platform == "darwin":
        path = Path.home() / "Library/LaunchAgents" / (label + ".plist")
        path.parent.mkdir(parents=True, exist_ok=True)
        # launchd discards output unless told otherwise. Linux keeps it in the journal.
        logs = Path.home() / "Library/Logs/Garmin Tracker"
        logs.mkdir(parents=True, exist_ok=True, mode=0o700)
        output = dict.fromkeys(
            ("StandardOutPath", "StandardErrorPath"), str(logs / (label + ".log"))
        )
        data = plistlib.dumps(
            {
                "Label": label,
                "ProgramArguments": argv,
                **output,
                "StartCalendarInterval": {"Hour": hour, "Minute": minute},
            }
        )
        previous = path.read_bytes() if path.exists() else None
        changed = previous != data
        if previous is not None and changed:
            old = plistlib.loads(previous)
            old_time = old.pop("StartCalendarInterval", None)
            # Schedules installed before logging was added have neither key.
            old_output = {key: old.pop(key) for key in output if key in old}
            if (
                old != {"Label": label, "ProgramArguments": argv}
                or old_output not in ({}, output)
                or not isinstance(old_time, dict)
                or set(old_time) != {"Hour", "Minute"}
            ):
                raise SystemExit(
                    "A different schedule exists with this label. Inspect it before reinstalling."
                )
        target = f"gui/{os.getuid()}"
        service = target + "/" + label
        loaded = (
            subprocess.run(
                ["launchctl", "print", service], check=False, capture_output=True
            ).returncode
            == 0
        )
        if changed and loaded:
            if previous is None:
                raise SystemExit("Another loaded job already uses this label.")
            run(["launchctl", "bootout", service])
        if changed:
            path.write_bytes(data)
        if changed or not loaded:
            run(["launchctl", "bootstrap", target, str(path)])
    elif sys.platform.startswith("linux"):
        directory = Path.home() / ".config/systemd/user"
        directory.mkdir(parents=True, exist_ok=True)
        # JSON quoting here escapes whitespace and quotes in absolute paths for ExecStart.
        service = directory / (label + ".service")
        timer = directory / (label + ".timer")
        command = " ".join(json.dumps(s.replace("%", "%%")) for s in argv)
        service_text = f"[Service]\nType=oneshot\nExecStart={command}\n"
        timer_template = (
            "[Timer]\nOnCalendar=*-*-* {}:00\nPersistent=true\n[Install]\nWantedBy=timers.target\n"
        )
        previous = timer.read_text() if timer.exists() else None
        if service.exists() and service.read_text() != service_text:
            raise SystemExit("Another service already uses this name.")
        if previous is not None and (
            not service.exists()
            or not re.fullmatch(
                re.escape(timer_template).replace(re.escape("{}"), CLOCK_TIME), previous
            )
        ):
            raise SystemExit("Another timer already uses this name.")
        service.write_text(service_text)
        timer.write_text(timer_template.format(at))
        run(["systemctl", "--user", "daemon-reload"])
        run(["systemctl", "--user", "enable", "--now", label + ".timer"])
        if previous is not None and previous != timer_template.format(at):
            run(["systemctl", "--user", "restart", label + ".timer"])
    else:
        raise SystemExit("Automatic scheduling supports macOS and Linux user sessions.")


def personal_key():
    value = os.environ.get("GARMIN_PERSONAL_API_KEY") or getpass.getpass(
        "Garmin Personal API key: "
    )
    if not value or not re.fullmatch(r"[!-~]+", value) or any(c in value for c in "\"'\\#"):
        raise SystemExit("Expected a nonempty Garmin key without whitespace or quoting characters.")
    return value


def has_saved_data():
    import sqlite3
    from contextlib import closing

    root = Path(os.environ.get("GARMIN_PERSONAL_DIR") or ROOT / "data/personal")
    try:
        with closing(
            sqlite3.connect(
                (ROOT / root / "archive.sqlite").resolve().as_uri() + "?mode=ro", uri=True
            )
        ) as db:
            return bool(
                db.execute(
                    "SELECT 1 FROM samples WHERE kind NOT IN ('file','file_download','legacy_archive') LIMIT 1"
                ).fetchone()
            )
    except sqlite3.Error:
        return False


def local(args, zone):
    config = ROOT / "data/personal/settings.env"
    if not config.exists() or args.rotate_key:
        config.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile("w", dir=config.parent, delete=False) as f:
            f.write(f"GARMIN_PERSONAL_API_KEY={personal_key()}\nGARMIN_TIMEZONE={zone}\n")
        os.replace(f.name, config)
    elif args.timezone:
        lines = [
            line
            for line in config.read_text().splitlines()
            if not line.startswith("GARMIN_TIMEZONE=")
        ]
        with tempfile.NamedTemporaryFile("w", dir=config.parent, delete=False) as f:
            f.write("\n".join([*lines, f"GARMIN_TIMEZONE={zone}", ""]))
        os.replace(f.name, config)
    if args.schedule:
        schedule(args.schedule_time or DEFAULT_SCHEDULE_TIME)
    try:
        run([NODE, str(LOCAL), "daily-sync" if args.schedule else "sync"])
    except subprocess.CalledProcessError:
        if not args.serve or not has_saved_data():
            raise
        print(
            "Collection incomplete. Serving saved data only. Check the archive status before relying on it.",
            file=sys.stderr,
        )
    if args.serve:
        run([NODE, str(LOCAL), "serve"])
    else:
        print("Start the dashboard with: node cloud_dashboard/personal/local.js serve")


def browser_page(message, url):
    print(f"{message}\n{url}", flush=True)
    webbrowser.open(url)


def prompt(label, default=""):
    suffix = f" [{default}]" if default else ""
    return input(label + suffix + ": ").strip() or default


def guided_account(args):
    whoami = [str(WRANGLER), "whoami", "--json"]
    result = subprocess.run(whoami, cwd=ROOT, capture_output=True, text=True, check=False)
    if result.returncode:
        print("Sign in to Cloudflare and authorize deployment in the browser.")
        run(
            [
                str(WRANGLER),
                "login",
                "--scopes",
                "account:read",
                "user:read",
                "workers:write",
                "workers_scripts:write",
                "d1:write",
            ]
        )
        result = run(whoami, capture_output=True, text=True)
    identity = json.loads(result.stdout)
    accounts = identity.get("accounts", [])
    if not accounts:
        raise SystemExit("Cloudflare returned no accessible accounts. Check the signed-in account.")
    for i, item in enumerate(accounts, 1):
        print(f"{i}. {item['name']} ({item['id']})")
    while True:
        choice = prompt("Cloudflare account number", "1" if len(accounts) == 1 else "")
        if choice.isdecimal() and 1 <= int(choice) <= len(accounts):
            break
    args.account_id = accounts[int(choice) - 1]["id"]
    args.name = args.name or prompt("Installation name (reuse it to resume)", "garmin-personal")
    if not args.collector_only:
        while not re.fullmatch(r"[^@\s]+@[^@\s]+\.[^@\s]+", args.owner or ""):
            args.owner = prompt("Email allowed to open the dashboard", identity.get("email") or "")


def history_start(choice, zone):
    today = datetime.now(ZoneInfo(zone)).date()
    if choice == "recent":
        return None
    if choice in ("30", "90", "365"):
        return (today - timedelta(days=int(choice) - 1)).isoformat()
    try:
        start = date.fromisoformat(choice)
        if start.isoformat() == choice and start <= today:
            return choice
    except ValueError:
        pass
    raise ValueError("Choose recent, 30, 90, 365, or a past or current date (YYYY-MM-DD).")


def select_history(settings, args, zone, guided):
    choice = args.history_start
    if choice is None and not guided:
        return
    while True:
        if choice is None:
            choice = prompt(
                "History: recent week, 30/90/365 days, or YYYY-MM-DD",
                settings.get("GARMIN_HISTORY_START") or "recent",
            )
        try:
            start = history_start(choice, zone)
            break
        except ValueError as error:
            if args.history_start is not None:
                raise SystemExit(str(error)) from None
            print(error)
            choice = None
    if start:
        settings["GARMIN_HISTORY_START"] = start
    else:
        settings.pop("GARMIN_HISTORY_START", None)


def check_private_dashboard(url, issuer):
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *args):
            return None

    opener = urllib.request.build_opener(NoRedirect())
    for attempt in range(12):
        try:
            with opener.open(
                urllib.request.Request(url + "/api/data", headers={"Accept": "text/html"}),
                timeout=10,
            ):
                raise SystemExit(
                    "Anonymous dashboard API returned success. Check Access immediately."
                )
        except urllib.error.HTTPError as error:
            error.close()
            location = urlsplit(error.headers.get("Location", ""))
            if (
                error.code in (302, 303, 307)
                and location.scheme == "https"
                and location.netloc == urlsplit(issuer).netloc
                and location.path.startswith("/cdn-cgi/access/login")
            ):
                return
        except urllib.error.URLError:
            pass
        if attempt < 11:
            time.sleep(5)
    raise SystemExit(
        f"Could not verify the Cloudflare Access login redirect at {url}. "
        "Check the Access application in Zero Trust and rerun setup."
    )


def wait_for_collection(dest, env, since):
    print(
        "Waiting for the first archived response (up to four jobs every ten minutes). "
        "Ctrl-C ends this check and leaves cloud collection scheduled.",
        flush=True,
    )
    sql = (
        "SELECT EXISTS(SELECT 1 FROM samples WHERE kind IN "
        "('daily','sleep','hrv','heart_rate','activities','spo2') "
        f"AND julianday(fetched)>=julianday('{since}')) AS collected, "
        "(SELECT value FROM settings WHERE key='last_failure_at' "
        f"AND julianday(value)>=julianday('{since}')) AS error, "
        "(SELECT value FROM settings WHERE key='last_idle_at' "
        f"AND julianday(value)>=julianday('{since}')) AS idle"
    )
    for attempt in range(31):
        result = run(
            [
                str(WRANGLER),
                "d1",
                "execute",
                "DB",
                "--remote",
                "--config",
                str(dest),
                "--command",
                sql,
                "--json",
            ],
            env=env,
            capture_output=True,
            text=True,
        )
        status = json.loads(result.stdout)[0]["results"][0]
        if status["error"]:
            raise SystemExit(
                "The collector recorded a failed job. Check the Worker logs and "
                "Garmin key. Use --rotate-key to replace the key."
            )
        if status["collected"]:
            print("Verified a new cloud collection since deployment.")
            return
        if status.get("idle"):
            print(
                "Verified that the cloud schedule ran with an empty queue. "
                "No new Garmin request was due, so the key remains unverified."
            )
            return
        if attempt < 30:
            time.sleep(60)
    raise SystemExit(
        "Deployment succeeded, but no collection was verified within 30 minutes. "
        "Check the Worker's Cron Triggers and logs in Cloudflare."
    )


def configure_access(account, name, owner, guided=False):
    """Create an exact-host, exact-email Access app in an enrolled Zero Trust account."""
    if guided and not os.getenv("GARMIN_SETUP_ACCESS_TOKEN"):
        browser_page(
            "Create a custom API token limited to this Cloudflare account. Select account "
            "permissions Workers Scripts (Read), Access: Organizations, Identity Providers, "
            "and Groups (Read), and Access: Apps and Policies (Edit).",
            "https://dash.cloudflare.com/profile/api-tokens",
        )
    token = os.getenv("GARMIN_SETUP_ACCESS_TOKEN") or getpass.getpass(
        "Cloudflare Access setup token: "
    )
    base = f"https://api.cloudflare.com/client/v4/accounts/{account}"

    def api(path, body=None, missing_script=False):
        request = urllib.request.Request(
            base + path,
            headers={
                "Authorization": "Bearer " + token,
                "Content-Type": "application/json",
            },
            data=None if body is None else json.dumps(body).encode(),
        )
        try:
            with urllib.request.urlopen(request, timeout=30) as response:
                result = json.load(response)
        except urllib.error.HTTPError as exc:
            if (
                missing_script
                and exc.code in (400, 404)
                and any(err.get("code") == 10007 for err in json.load(exc).get("errors", []))
            ):
                return None
            raise SystemExit(
                f"Cloudflare Access setup returned HTTP {exc.code}. Verify Zero Trust enrollment and token permissions."
            ) from None
        if not result.get("success"):
            raise SystemExit("Cloudflare Access setup failed.")
        return result["result"]

    subdomain = api("/workers/subdomain")["subdomain"]
    hostname = f"{name}.{subdomain}.workers.dev"
    if not re.fullmatch(r"[a-z0-9-]+", subdomain or ""):
        raise SystemExit("Register a workers.dev subdomain in Workers & Pages, then rerun setup.")
    if guided and api(f"/workers/scripts/{name}/settings", missing_script=True) is not None:
        raise SystemExit("A Worker already uses this name. Rerun with a fresh installation name.")
    issuer = "https://" + api("/access/organizations")["auth_domain"]
    if not re.fullmatch(r"https://[a-z0-9-]+\.cloudflareaccess\.com", issuer):
        raise SystemExit("Unexpected Cloudflare Access issuer.")
    app = api(
        "/access/apps",
        {
            "type": "self_hosted",
            "name": "Garmin Personal · " + name,
            "domain": hostname,
            "session_duration": "24h",
            "policies": [
                {
                    "name": "Installation owner",
                    "decision": "allow",
                    "precedence": 1,
                    "include": [{"email": {"email": owner}}],
                }
            ],
        },
    )
    return issuer, app["aud"], hostname


def cloud(args, zone):
    if args.collector_only and (args.owner or args.issuer or args.audience):
        raise SystemExit("--collector-only cannot be combined with viewer settings.")
    guided = not args.account_id
    if guided:
        if not sys.stdin.isatty():
            raise SystemExit(
                "Guided cloud setup needs an interactive terminal. "
                "For unattended setup, supply --account-id and --name."
            )
        guided_account(args)
    if not re.fullmatch("[a-f0-9]{32}", args.account_id or ""):
        raise SystemExit("Specify your Cloudflare --account-id.")
    if not re.fullmatch("[a-z][a-z0-9-]{2,45}", args.name or ""):
        raise SystemExit("Specify a new installation --name, such as my-garmin-personal.")
    dest = PERSONAL / f"wrangler.{args.name}.local.json"
    env = dict(os.environ, CLOUDFLARE_ACCOUNT_ID=args.account_id)
    if dest.exists():
        config = json.loads(dest.read_text())
        if config.get("account_id") != args.account_id or config["name"] != args.name:
            raise SystemExit("Existing installation has a different destination.")
    else:
        config = template(zone)
        config.update(account_id=args.account_id, name=args.name)
        config["d1_databases"][0]["database_name"] = args.name
        config["r2_buckets"][0]["bucket_name"] = args.name
        # Keep the install's selected resources across partial setup and retries.
        dest.write_text(json.dumps(config, indent=2))
    receipt = (
        ROOT / "data" / "personal-installations" / (args.account_id + "-" + args.name + ".json")
    )
    state = json.loads(receipt.read_text()) if receipt.exists() else {}
    settings = config["vars"]
    if args.timezone or not state.get("deployed"):
        settings["GARMIN_TIMEZONE"] = zone
    select_history(settings, args, settings["GARMIN_TIMEZONE"], guided)
    dashboard = f"https://dash.cloudflare.com/{args.account_id}"
    if guided and not state.get("deployed"):
        for message, link in [
            (
                "Register a workers.dev subdomain in Workers & Pages if needed.",
                dashboard + "/workers/subdomain",
            ),
            (
                "Activate R2 Standard storage by completing checkout if needed.",
                dashboard + "/r2/overview",
            ),
        ]:
            browser_page(message, link)
            input("Press Enter when ready. ")
        if not args.collector_only and not settings.get("ACCESS_AUD"):
            browser_page(
                "Complete Zero Trust enrollment and choose the Free plan.",
                "https://one.dash.cloudflare.com/" + args.account_id,
            )
            input("Press Enter when enrollment is complete. ")
    # Preserve the owner's existing Access policy for an explicit return to viewer mode.
    if args.collector_only:
        settings["COLLECTOR_ONLY"] = "1"
    else:
        settings.pop("COLLECTOR_ONLY", None)
    if args.issuer or args.audience:
        if not (args.issuer and args.audience and args.owner):
            raise SystemExit("Supply --issuer, --audience and --owner together.")
        settings.update(
            ACCESS_ISSUER=args.issuer, ACCESS_AUD=args.audience, ALLOWED_EMAIL=args.owner
        )
    elif args.owner and not settings.get("ACCESS_AUD"):
        issuer, audience, hostname = configure_access(
            args.account_id, args.name, args.owner, guided
        )
        state["hostname"] = hostname
        settings.update(ACCESS_ISSUER=issuer, ACCESS_AUD=audience, ALLOWED_EMAIL=args.owner)
    elif args.owner and args.owner != settings.get("ALLOWED_EMAIL"):
        raise SystemExit("Update the Access owner policy explicitly before changing accounts.")
    if not settings.get("ACCESS_AUD") and not args.collector_only:
        raise SystemExit(
            "Supply --owner to configure the private viewer or --collector-only to keep all web access denied."
        )
    if config.get("main") == "worker.js":
        config["main"] = "entry.js"
    if config.get("main") == "entry.js":
        bindings = config.setdefault("durable_objects", {}).setdefault("bindings", [])
        if not any(b.get("name") == "COLLECTOR" for b in bindings):
            bindings.append({"name": "COLLECTOR", "class_name": "GarminCollector"})
        migrations = config.setdefault("migrations", [])
        if not any(m.get("tag") == "collector-v1" for m in migrations):
            migrations.append({"tag": "collector-v1", "new_sqlite_classes": ["GarminCollector"]})
    dest.write_text(json.dumps(config, indent=2))
    receipt.parent.mkdir(parents=True, exist_ok=True)
    receipt.write_text(json.dumps(state))
    bind = config["d1_databases"][0]
    if "database_id" not in bind:
        result = run(
            [str(WRANGLER), "d1", "create", args.name, "--no-update-config", "--config", str(dest)],
            env=env,
            capture_output=True,
            text=True,
        )
        match = re.search(r'"database_id":\s*"([0-9a-f-]{36})"', result.stdout)
        if not match:
            raise SystemExit(f"Add the newly created database_id to {dest} then rerun.")
        bind["database_id"] = match[1]
        dest.write_text(json.dumps(config, indent=2))
    if not args.existing_bucket and not state.get("bucket_created"):
        try:
            run(
                [
                    str(WRANGLER),
                    "r2",
                    "bucket",
                    "create",
                    args.name,
                    "--no-update-config",
                    "--config",
                    str(dest),
                ],
                env=env,
                capture_output=True,
                text=True,
            )
        except subprocess.CalledProcessError as error:
            diagnostic = (error.stdout or "") + (error.stderr or "")
            if "already exists" in diagnostic.lower() or "10073" in diagnostic:
                raise SystemExit(
                    "This bucket name is already in use. Choose a fresh installation name."
                ) from None
            if not guided or not re.search(
                r"permission|unauthorized|authentication error|10000|10042|403",
                diagnostic,
                re.IGNORECASE,
            ):
                raise
            browser_page(
                f"Automatic bucket creation failed. In the selected account, create "
                f"a new private Standard bucket named {args.name}. If the name belongs "
                "to another application, stop and choose a new installation name.",
                dashboard + "/r2/overview",
            )
            if prompt("Type the name of the new bucket you created") != args.name:
                raise SystemExit("Bucket setup incomplete.")
    state["bucket_created"] = True
    receipt.write_text(json.dumps(state))
    run(
        [str(WRANGLER), "d1", "migrations", "apply", "DB", "--remote", "--config", str(dest)],
        env=env,
    )
    with tempfile.TemporaryDirectory() as directory:
        command = [str(WRANGLER), "deploy", "--config", str(dest)]
        if args.rotate_key or not state.get("deployed"):
            if guided and not os.environ.get("GARMIN_PERSONAL_API_KEY"):
                browser_page(
                    "Create a Garmin Personal API key and paste it at the hidden prompt.",
                    "https://connect.garmin.com/app/settings/personalApiToken",
                )
            secrets = Path(directory) / "secrets.json"
            secrets.write_text(json.dumps({"GARMIN_PERSONAL_API_KEY": personal_key()}))
            command.extend(["--secrets-file", str(secrets)])
        run(command, env=env)
        deployed_at = datetime.now(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    state["deployed"] = True
    receipt.write_text(json.dumps(state))
    print("Cloud collection schedule deployed.")
    if not args.collector_only and state.get("hostname") and settings.get("ACCESS_AUD"):
        url = "https://" + state["hostname"]
        print("Dashboard:", url)
        if guided:
            check_private_dashboard(url, settings["ACCESS_ISSUER"])
            browser_page(
                "Verified anonymous requests go to Access. Sign in to your dashboard.", url
            )
    if guided:
        wait_for_collection(dest, env, deployed_at)


def main():
    os.umask(0o077)
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("mode", choices=("local", "cloud"))
    p.add_argument("--timezone", default=None)
    p.add_argument("--history-start", help="Cloud backfill: recent, 30, 90, 365, or YYYY-MM-DD")
    p.add_argument("--schedule", action="store_true")
    p.add_argument(
        "--schedule-time",
        type=schedule_time,
        metavar="HH:MM",
        help=f"Local daily sync time, in 24-hour machine time (default: {DEFAULT_SCHEDULE_TIME}). Use with local --schedule.",
    )
    p.add_argument("--serve", action="store_true")
    p.add_argument("--rotate-key", action="store_true")
    p.add_argument("--collector-only", action="store_true")
    p.add_argument(
        "--existing-bucket",
        action="store_true",
        help="Use an already created private bucket with the selected installation name",
    )
    for name in ("account-id", "name", "issuer", "audience", "owner"):
        p.add_argument("--" + name)
    args = p.parse_args()
    if args.collector_only and args.mode != "cloud":
        p.error("--collector-only requires cloud mode")
    if args.history_start is not None and args.mode != "cloud":
        p.error("--history-start requires cloud mode")
    if args.schedule_time is not None and (args.mode != "local" or not args.schedule):
        p.error("--schedule-time requires local --schedule")
    install_deps()
    zone = (
        args.timezone
        or subprocess.check_output(
            [NODE, "-p", "Intl.DateTimeFormat().resolvedOptions().timeZone"], text=True
        ).strip()
    )
    ZoneInfo(zone)
    if args.mode == "local":
        local(args, zone)
    else:
        cloud(args, zone)


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        raise SystemExit(
            "Setup check interrupted. Rerun with the same account and installation name to resume."
        ) from None
    except urllib.error.URLError:
        raise SystemExit(
            "Could not reach Cloudflare. Check your connection and rerun setup."
        ) from None
    except subprocess.CalledProcessError as error:
        raise SystemExit(
            f"{Path(error.cmd[0]).name} {error.cmd[1]} failed (exit {error.returncode}). "
            "Check account permissions and connectivity, then rerun setup."
        ) from None
