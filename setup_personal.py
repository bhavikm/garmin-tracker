"""Set up the official Garmin Personal API tracker locally or in an owner's Cloudflare account."""

import argparse
import getpass
import json
import os
import plistlib
import re
import shutil
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request
from pathlib import Path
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
    run(["npm", "--prefix", str(APP), "ci", "--no-audit", "--no-fund"])


def template(zone):
    config = json.loads((PERSONAL / "wrangler.json").read_text())
    config["vars"]["GARMIN_TIMEZONE"] = zone
    return config


def schedule():
    label = "org.garmin-personal.sync"
    if sys.platform == "darwin":
        path = Path.home() / "Library/LaunchAgents" / (label + ".plist")
        path.parent.mkdir(parents=True, exist_ok=True)
        data = plistlib.dumps(
            {
                "Label": label,
                "ProgramArguments": [NODE, str(LOCAL), "sync"],
                "StartInterval": 3600,
                "RunAtLoad": True,
            }
        )
        if path.exists() and path.read_bytes() != data:
            raise SystemExit(
                "A different schedule exists with this label. Inspect it before reinstalling."
            )
        path.write_bytes(data)
        target = f"gui/{os.getuid()}"
        if subprocess.run(
            ["launchctl", "print", target + "/" + label], check=False, capture_output=True
        ).returncode:
            run(["launchctl", "bootstrap", target, str(path)])
    elif sys.platform.startswith("linux"):
        directory = Path.home() / ".config/systemd/user"
        directory.mkdir(parents=True, exist_ok=True)
        # JSON quoting here escapes whitespace and quotes in absolute paths for ExecStart.
        for ext, content in {
            "service": "[Service]\nType=oneshot\nExecStart="
            + " ".join(json.dumps(s.replace("%", "%%")) for s in [NODE, str(LOCAL), "sync"])
            + "\n",
            "timer": "[Timer]\nOnCalendar=hourly\nPersistent=true\n[Install]\nWantedBy=timers.target\n",
        }.items():
            path = directory / f"{label}.{ext}"
            if path.exists() and path.read_text() != content:
                raise SystemExit("Another schedule already uses this name.")
            path.write_text(content)
        run(["systemctl", "--user", "daemon-reload"])
        run(["systemctl", "--user", "enable", "--now", label + ".timer"])
    else:
        raise SystemExit("Automatic scheduling supports macOS and Linux user sessions.")


def personal_key():
    value = os.environ.get("GARMIN_PERSONAL_API_KEY") or getpass.getpass(
        "Garmin Personal API key: "
    )
    if not value or not re.fullmatch(r"[!-~]+", value) or any(c in value for c in "\"'\\#"):
        raise SystemExit("Expected a nonempty Garmin key without whitespace or quoting characters.")
    return value


def local(args, zone):
    config = ROOT / "data/personal/settings.env"
    if not config.exists() or args.rotate_key:
        config.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile("w", dir=config.parent, delete=False) as f:
            f.write(f"GARMIN_PERSONAL_API_KEY={personal_key()}\nGARMIN_TIMEZONE={zone}\n")
        os.replace(f.name, config)
    run([NODE, str(LOCAL), "sync"])
    if args.schedule:
        schedule()
    if args.serve:
        run([NODE, str(LOCAL), "serve"])
    else:
        print("Start the dashboard with: node cloud_dashboard/personal/local.js serve")


def configure_access(account, name, owner):
    """Create an exact-host, exact-email Access app in an enrolled Zero Trust account."""
    token = os.getenv("GARMIN_SETUP_ACCESS_TOKEN") or getpass.getpass(
        "Cloudflare Access setup token: "
    )
    base = f"https://api.cloudflare.com/client/v4/accounts/{account}"

    def api(path, body=None):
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
            raise SystemExit(
                f"Cloudflare Access setup returned HTTP {exc.code}. Verify Zero Trust enrollment and token permissions."
            ) from None
        if not result.get("success"):
            raise SystemExit("Cloudflare Access setup failed.")
        return result["result"]

    subdomain = api("/workers/subdomain")["subdomain"]
    hostname = f"{name}.{subdomain}.workers.dev"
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
    return issuer, app["aud"]


def cloud(args, zone):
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
    bind = config["d1_databases"][0]
    if "database_id" not in bind:
        result = run(
            [str(WRANGLER), "d1", "create", args.name, "--config", str(dest)],
            env=env,
            capture_output=True,
            text=True,
        )
        match = re.search(r'"database_id":\s*"([0-9a-f-]{36})"', result.stdout)
        if not match:
            raise SystemExit(f"Add the newly created database_id to {dest} then rerun.")
        bind["database_id"] = match[1]
        dest.write_text(json.dumps(config, indent=2))
    receipt = (
        ROOT / "data" / "personal-installations" / (args.account_id + "-" + args.name + ".json")
    )
    state = json.loads(receipt.read_text()) if receipt.exists() else {}
    if not args.existing_bucket and not state.get("bucket_created"):
        run([str(WRANGLER), "r2", "bucket", "create", args.name, "--config", str(dest)], env=env)
    state["bucket_created"] = True
    receipt.parent.mkdir(parents=True, exist_ok=True)
    receipt.write_text(json.dumps(state))
    run(
        [str(WRANGLER), "d1", "migrations", "apply", "DB", "--remote", "--config", str(dest)],
        env=env,
    )
    settings = config["vars"]
    if args.timezone or not state.get("deployed"):
        settings["GARMIN_TIMEZONE"] = zone
    if args.issuer or args.audience:
        if not (args.issuer and args.audience and args.owner):
            raise SystemExit("Supply --issuer, --audience and --owner together.")
        settings.update(
            ACCESS_ISSUER=args.issuer, ACCESS_AUD=args.audience, ALLOWED_EMAIL=args.owner
        )
    elif args.owner and not settings.get("ACCESS_AUD"):
        issuer, audience = configure_access(args.account_id, args.name, args.owner)
        settings.update(ACCESS_ISSUER=issuer, ACCESS_AUD=audience, ALLOWED_EMAIL=args.owner)
    elif args.owner and args.owner != settings.get("ALLOWED_EMAIL"):
        raise SystemExit("Update the Access owner policy explicitly before changing accounts.")
    if not settings.get("ACCESS_AUD") and not args.collector_only:
        raise SystemExit(
            "Supply --owner to configure the private viewer or --collector-only to keep all web access denied."
        )
    dest.write_text(json.dumps(config, indent=2))
    with tempfile.TemporaryDirectory() as directory:
        command = [str(WRANGLER), "deploy", "--config", str(dest)]
        if args.rotate_key or not state.get("deployed"):
            secrets = Path(directory) / "secrets.json"
            secrets.write_text(json.dumps({"GARMIN_PERSONAL_API_KEY": personal_key()}))
            command.extend(["--secrets-file", str(secrets)])
        run(command, env=env)
    state["deployed"] = True
    receipt.write_text(json.dumps(state))
    print(
        "Collection deployed. The viewer denies access until its Access application and owner are configured."
    )


def main():
    os.umask(0o077)
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("mode", choices=("local", "cloud"))
    p.add_argument("--timezone", default=None)
    p.add_argument("--schedule", action="store_true")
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
    main()
