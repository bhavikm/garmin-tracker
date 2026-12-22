import hashlib
import json
import sqlite3
from datetime import UTC, datetime
from pathlib import Path
from zoneinfo import ZoneInfo

import pytest

from personal_report import evidence
from personal_transfer import SCHEMA, copy_archive


@pytest.mark.parametrize("truncate", [False, True])
def test_readonly_d1_snapshot_is_consistent_and_rejects_truncation(tmp_path, monkeypatch, truncate):
    import io

    import personal_transfer as transfer

    source = tmp_path / "source"
    archive_at(source)
    config = tmp_path / "cloud.json"
    config.write_text(
        json.dumps(
            {
                "account_id": "a" * 32,
                "d1_databases": [{"binding": "DB", "database_id": "a" * 36}],
            }
        )
    )
    monkeypatch.setenv("CLOUDFLARE_API_TOKEN", "synthetic-read-only")

    def request(req, **kwargs):
        sql = json.loads(req.data)["sql"]
        assert sql.count(" UNION ALL ") == 4
        with sqlite3.connect(source / "archive.sqlite") as remote:
            remote.execute("PRAGMA query_only=ON")
            remote.row_factory = sqlite3.Row
            rows = [dict(row) for row in remote.execute(sql)]
        if truncate:
            rows.pop()
        return io.BytesIO(
            json.dumps(
                {
                    "success": True,
                    "result": [{"success": True, "results": rows}],
                }
            ).encode()
        )

    monkeypatch.setattr(transfer.urllib.request, "urlopen", request)
    with sqlite3.connect(":memory:") as local:
        if truncate:
            with pytest.raises(ValueError, match="Incomplete"):
                transfer.query_index(config, local)
            assert local.execute("SELECT count(*) FROM originals").fetchone()[0] == 0
        else:
            transfer.query_index(config, local)
            transfer.verify(local, source)
            assert local.execute("SELECT count(*) FROM samples").fetchone()[0] == 1


def archive_at(root):
    root.mkdir()
    db = sqlite3.connect(root / "archive.sqlite")
    db.executescript(SCHEMA.read_text())
    raw = json.dumps({"totalSteps": 0, "avgWakingRespirationValue": 12}).encode()
    sha = hashlib.sha256(raw).hexdigest()
    key = "v1/json/" + sha
    path = root / "objects" / key
    path.parent.mkdir(parents=True)
    path.write_bytes(raw)
    db.execute("INSERT INTO originals VALUES (?,?,?)", (key, sha, len(raw)))
    db.execute("INSERT INTO revisions VALUES ('daily','2026-10-24',?)", (key,))
    db.execute(
        "INSERT INTO samples VALUES ('daily','2026-10-24','2026-10-25T07:00:00Z',?,'{}')", (key,)
    )
    db.commit()
    db.close()
    return path


def test_portable_restore_and_offline_report(tmp_path):
    archive = tmp_path / "source"
    archive_at(archive)
    (archive / "settings.env").write_text("GARMIN_PERSONAL_API_KEY=synthetic")
    backup = tmp_path / "restore"
    copy_archive(archive, backup)
    assert not (backup / "settings.env").exists()
    with pytest.raises(ValueError, match="new destination"):
        copy_archive(archive, backup)
    result = evidence(
        backup, "daily", datetime(2026, 10, 26, 1, tzinfo=UTC), ZoneInfo("America/Los_Angeles")
    )
    day = result["target_days"][0]
    assert day["day"] == "2026-10-24" and day["steps"] == 0
    assert day["overnight_hrv_ms"] is None and day["telemetry"]["stress"] is None
    assert result["freshness"]["source"] == "personal_api"


def test_corrupt_backup_never_exposes_partial_target(tmp_path):
    archive = tmp_path / "source"
    file = archive_at(archive)
    file.write_bytes(b"corrupt")
    dest = tmp_path / "restore"
    with pytest.raises(ValueError, match="checksum"):
        copy_archive(archive, dest)
    assert not dest.exists()


def test_restore_cloud_import_guard_and_readback(tmp_path, monkeypatch):
    import personal_transfer as transfer

    archive = tmp_path / "source"
    archive_at(archive)
    config = tmp_path / "destination.json"
    config.write_text('{"triggers":{"crons":[]}}')
    target = sqlite3.connect(":memory:")
    target.executescript(SCHEMA.read_text())

    def control(_config, *args, capture=False):
        if "--command" in args:
            row = target.execute(args[args.index("--command") + 1]).fetchone()
            return json.dumps([{"results": [{"n": row[0]}]}])
        if "--file" in args:
            target.executescript(Path(args[args.index("--file") + 1]).read_text())
        else:
            Path(args[args.index("--output") + 1]).write_text(
                "\n".join(line for line in target.iterdump() if line.startswith("INSERT INTO"))
            )
        return ""

    monkeypatch.setattr(transfer, "wrangler", control)
    monkeypatch.setattr(transfer, "transfer_objects", lambda *args: None)
    transfer.restore_cloud(archive, config)
    assert target.execute("SELECT count(*) FROM samples").fetchone()[0] == 1
    with pytest.raises(ValueError, match="must be empty"):
        transfer.restore_cloud(archive, config)
    target.close()


@pytest.mark.parametrize("platform", ["darwin", "linux"])
def test_daily_scheduler_installs_one_calendar_trigger(tmp_path, monkeypatch, platform):
    import plistlib
    import subprocess

    import setup_personal as setup

    monkeypatch.setattr(setup.sys, "platform", platform)
    monkeypatch.setattr(setup.Path, "home", lambda: tmp_path)
    monkeypatch.setattr(setup, "NODE", "/usr/bin/node")
    monkeypatch.setattr(
        setup.subprocess, "run", lambda *args, **kw: subprocess.CompletedProcess([], 1)
    )
    commands = []
    monkeypatch.setattr(setup, "run", commands.append)
    setup.schedule()
    label = "org.garmin-personal.sync"
    if platform == "darwin":
        path = tmp_path / "Library/LaunchAgents" / (label + ".plist")
        job = plistlib.loads(path.read_bytes())
        assert job["StartCalendarInterval"] == {"Hour": 4, "Minute": 0}
        assert "RunAtLoad" not in job and "StartInterval" not in job
        assert job["ProgramArguments"][-1] == "daily-sync"
        assert commands[0][1] == "bootstrap"
    else:
        directory = tmp_path / ".config/systemd/user"
        assert "OnCalendar=*-*-* 04:00:00" in (directory / (label + ".timer")).read_text()
        assert '"daily-sync"' in (directory / (label + ".service")).read_text()
        assert commands[-1][-1] == label + ".timer"

    commands.clear()
    monkeypatch.setattr(
        setup.subprocess, "run", lambda *a, **kw: subprocess.CompletedProcess([], 0)
    )
    setup.schedule("23:57")
    if platform == "darwin":
        assert plistlib.loads(path.read_bytes())["StartCalendarInterval"] == {
            "Hour": 23,
            "Minute": 57,
        }
        assert [cmd[1] for cmd in commands] == ["bootout", "bootstrap"]
    else:
        assert "OnCalendar=*-*-* 23:57:00" in (directory / (label + ".timer")).read_text()
        assert commands[-1] == ["systemctl", "--user", "restart", label + ".timer"]


def test_macos_schedule_logs_output_and_upgrades_older_installs(tmp_path, monkeypatch):
    import plistlib
    import subprocess

    import setup_personal as setup

    monkeypatch.setattr(setup.sys, "platform", "darwin")
    monkeypatch.setattr(setup.Path, "home", lambda: tmp_path)
    monkeypatch.setattr(setup, "NODE", "/usr/bin/node")
    monkeypatch.setattr(
        setup.subprocess, "run", lambda *a, **kw: subprocess.CompletedProcess([], 0)
    )
    monkeypatch.setattr(setup, "run", lambda *a: None)
    label = "org.garmin-personal.sync"
    path = tmp_path / "Library/LaunchAgents" / (label + ".plist")
    path.parent.mkdir(parents=True)
    older = {
        "Label": label,
        "ProgramArguments": ["/usr/bin/node", str(setup.LOCAL), "daily-sync"],
        "StartCalendarInterval": {"Hour": 4, "Minute": 0},
    }
    path.write_bytes(plistlib.dumps(older))
    setup.schedule()
    job = plistlib.loads(path.read_bytes())
    log = tmp_path / "Library/Logs/Garmin Tracker" / (label + ".log")
    assert job == {**older, "StandardOutPath": str(log), "StandardErrorPath": str(log)}
    assert log.parent.is_dir()
    path.write_bytes(plistlib.dumps({**job, "StandardOutPath": "/elsewhere.log"}))
    with pytest.raises(SystemExit, match="different schedule"):
        setup.schedule()


@pytest.mark.parametrize("clock", ["00:00", "04:00", "23:59"])
def test_schedule_time_accepts_valid_clock(clock):
    from setup_personal import schedule_time

    assert schedule_time(clock) == clock


@pytest.mark.parametrize("clock", ["24:00", "12:60", "4am", "", "12:30:00"])
def test_schedule_time_rejects_invalid_clock(clock):
    import argparse

    from setup_personal import schedule_time

    with pytest.raises(argparse.ArgumentTypeError):
        schedule_time(clock)


def test_incremental_push_pull_and_retry(tmp_path, monkeypatch):
    import shutil
    from contextlib import closing

    import personal_sync as sync

    local, remote = tmp_path / "local", tmp_path / "remote"
    original = archive_at(local)
    remote.mkdir()
    config = tmp_path / "cloud.json"
    config.write_text(
        json.dumps(
            {
                "account_id": "a" * 32,
                "d1_databases": [{"binding": "DB", "database_id": "test"}],
                "r2_buckets": [{"binding": "ARCHIVE", "bucket_name": "test"}],
            }
        )
    )
    with closing(sqlite3.connect(remote / "archive.sqlite")) as db:
        db.executescript(SCHEMA.read_text())
        db.execute("INSERT INTO settings VALUES('recent','cloud-only')")
        db.commit()

    def export(_config, db, _dump):
        with closing(sqlite3.connect(remote / "archive.sqlite")) as cloud:
            cloud.backup(db)

    transfers = []

    def transfer(direction, _config, stage):
        with closing(sqlite3.connect(stage / "archive.sqlite")) as db:
            for (key,) in db.execute("SELECT object FROM originals"):
                source, dest = (stage, remote) if direction == "put" else (remote, stage)
                target = dest / "objects" / key
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(source / "objects" / key, target)
                transfers.append(direction)

    def execute(_config, *args):
        sql = Path(args[args.index("--file") + 1]).read_text()
        with closing(sqlite3.connect(remote / "archive.sqlite")) as db:
            db.executescript("BEGIN;" + sql + "COMMIT;")

    monkeypatch.setattr(sync, "export_index", export)
    monkeypatch.setattr(sync, "transfer_objects", transfer)
    monkeypatch.setattr(sync, "wrangler", execute)
    assert sync.sync_archive("push", local, config) == {
        "originals": 1,
        "samples": 1,
        "revisions": 1,
    }
    assert not any(sync.sync_archive("push", local, config).values())
    with closing(sqlite3.connect(remote / "archive.sqlite")) as db:
        db.execute(
            "UPDATE samples SET fetched='2026-10-26T00:00:00Z',display=?",
            ('{"note":"owner\'s value"}',),
        )
        db.commit()
    assert not any(sync.sync_archive("push", local, config).values())
    assert sync.sync_archive("pull", local, config)["samples"] == 1
    assert transfers == ["put"]
    fresh = tmp_path / "fresh"

    def interrupt(*args):
        transfer(*args)
        raise OSError("interrupted")

    monkeypatch.setattr(sync, "transfer_objects", interrupt)
    with pytest.raises(OSError, match="interrupted"):
        sync.sync_archive("pull", fresh, config)
    with closing(sqlite3.connect(fresh / "archive.sqlite")) as db:
        assert db.execute("SELECT count(*) FROM samples").fetchone() == (0,)
    monkeypatch.setattr(sync, "transfer_objects", transfer)
    assert sync.sync_archive("pull", fresh, config)["originals"] == 1
    assert (fresh / original.relative_to(local)).read_bytes() == original.read_bytes()
    with closing(sqlite3.connect(fresh / "archive.sqlite")) as db:
        assert db.execute("SELECT display FROM samples").fetchone() == (
            '{"note":"owner\'s value"}',
        )
        assert db.execute("SELECT count(*) FROM settings").fetchone() == (0,)
    assert not any(sync.sync_archive("pull", fresh, config).values())


@pytest.mark.parametrize("direction", ["push", "pull"])
def test_archive_sync_schedule_keeps_direction_paths_and_private_credentials(
    tmp_path, monkeypatch, direction
):
    import sys

    import personal_sync as sync

    root = tmp_path / "local"
    archive_at(root)
    config = tmp_path / "cfg.json"
    config.write_text(
        json.dumps(
            {
                "account_id": "a" * 32,
                "d1_databases": [{"binding": "DB", "database_id": "x"}],
                "r2_buckets": [{"binding": "ARCHIVE", "bucket_name": "test"}],
            }
        )
    )
    credentials = tmp_path / "private.json"
    credentials.write_text('{"CLOUDFLARE_API_TOKEN":"synthetic-only"}')
    credentials.chmod(0o600)
    monkeypatch.setenv("CLOUDFLARE_API_TOKEN", "")
    monkeypatch.setattr(sync, "NODE", "/usr/bin/node")
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "personal_sync.py",
            direction,
            "--local",
            str(root),
            "--config",
            str(config),
            "--schedule",
            "--schedule-time",
            "05:45",
            "--credentials-file",
            str(credentials),
        ],
    )
    saved = []
    monkeypatch.setattr(sync, "schedule", lambda at, **kw: saved.append((at, kw)))
    sync.main()
    at, job = saved[0]
    assert at == "05:45" and direction in job["label"]
    assert job["argv"][-7:] == [
        direction,
        "--local",
        str(root),
        "--config",
        str(config),
        "--credentials-file",
        str(credentials),
    ]
    assert "synthetic-only" not in " ".join(job["argv"])


def test_bucket_scoped_sync_roundtrip(tmp_path, monkeypatch):
    import io

    import personal_sync as sync

    boto3 = pytest.importorskip("boto3")
    store = {}

    class S3:
        def put_object(self, *, Bucket, Key, Body, ContentLength, IfNoneMatch):
            assert IfNoneMatch == "*" and Bucket == "garmin-fixture"
            store[Key] = Body.read()
            assert len(store[Key]) == ContentLength

        def get_object(self, *, Bucket, Key):
            assert Bucket == "garmin-fixture"
            data = store[Key]
            return {"Body": io.BytesIO(data), "ContentLength": len(data)}

    monkeypatch.setenv("GARMIN_SYNC_R2_ACCESS_KEY_ID", "fixture")
    monkeypatch.setenv("GARMIN_SYNC_R2_SECRET_ACCESS_KEY", "fixture")
    monkeypatch.setattr(boto3, "client", lambda *args, **kwargs: S3())
    config = tmp_path / "cfg.json"
    config.write_text(
        json.dumps(
            {
                "account_id": "a" * 32,
                "r2_buckets": [{"binding": "ARCHIVE", "bucket_name": "garmin-fixture"}],
            }
        )
    )
    stage = tmp_path / "stage"
    path = archive_at(stage)
    expected = path.read_bytes()
    sync.sync_objects("put", config, stage)
    path.unlink()
    sync.sync_objects("get", config, stage)
    assert path.read_bytes() == expected


@pytest.mark.parametrize("bad", ["2026-02-30", "2999-01-01", "20261001", "0", "-7"])
def test_cloud_history_rejects_invalid_choices(bad):
    from setup_personal import history_start

    with pytest.raises(ValueError):
        history_start(bad, "Australia/Melbourne")


def test_cloud_history_preserves_explicit_date_and_disables_backfill(monkeypatch):
    from datetime import timedelta
    from types import SimpleNamespace

    import setup_personal as setup

    zone = "Australia/Melbourne"
    today = datetime.now(ZoneInfo(zone)).date()
    assert setup.history_start("30", zone) == (today - timedelta(days=29)).isoformat()
    settings = {"GARMIN_HISTORY_START": "2020-02-29"}
    args = SimpleNamespace(history_start=None)
    setup.select_history(settings, args, zone, False)
    assert settings["GARMIN_HISTORY_START"] == "2020-02-29"
    answers = iter(["typo", "recent"])
    monkeypatch.setattr(setup, "prompt", lambda *a: next(answers))
    setup.select_history(settings, args, zone, True)
    assert "GARMIN_HISTORY_START" not in settings


@pytest.mark.parametrize(
    "bucket_error", [None, "Authentication error (10000)", "Bucket already exists"]
)
def test_guided_cloud_from_empty_account_and_resume(tmp_path, monkeypatch, bucket_error):
    import io
    import subprocess
    from types import SimpleNamespace

    import setup_personal as setup

    account = "a" * 32
    owner = "owner@example.org"
    name = "garmin-test"
    issuer = "https://fixture.cloudflareaccess.com"
    (tmp_path / "wrangler.json").write_bytes((setup.PERSONAL / "wrangler.json").read_bytes())
    monkeypatch.setattr(setup, "PERSONAL", tmp_path)
    monkeypatch.setattr(setup, "ROOT", tmp_path)
    monkeypatch.setattr(setup.sys, "stdin", SimpleNamespace(isatty=lambda: True))
    monkeypatch.setattr("builtins.input", lambda *_: "")
    pages = []
    monkeypatch.setattr(setup, "browser_page", lambda msg, url: pages.append(url))
    monkeypatch.setattr(
        setup,
        "prompt",
        lambda msg, default="": name if "Installation" in msg or "new bucket" in msg else default,
    )
    monkeypatch.setenv("GARMIN_SETUP_ACCESS_TOKEN", "access-fixture")
    monkeypatch.setenv("GARMIN_PERSONAL_API_KEY", "garmin-fixture")
    commands = []
    deployments = []
    policy = []

    def api(req, timeout):
        path = req.full_url.split(account)[1]
        assert req.get_header("Authorization") == "Bearer access-fixture"
        if path.endswith("/settings"):
            raise setup.urllib.error.HTTPError(
                req.full_url, 404, "missing", {}, io.BytesIO(b'{"errors":[{"code":10007}]}')
            )
        if path == "/access/apps":
            policy.append(json.loads(req.data))
        result = {
            "/workers/subdomain": {"subdomain": "fixture"},
            "/access/organizations": {"auth_domain": "fixture.cloudflareaccess.com"},
            "/access/apps": {"aud": "fixture-aud"},
        }[path]
        return io.BytesIO(json.dumps({"success": True, "result": result}).encode())

    monkeypatch.setattr(setup.urllib.request, "urlopen", api)
    monkeypatch.setattr(
        setup.subprocess, "run", lambda *a, **kw: subprocess.CompletedProcess([], 1)
    )

    def run(cmd, **kw):
        commands.append(cmd)
        result = ""
        if "whoami" in cmd:
            result = json.dumps({"accounts": [{"id": account, "name": "Fixture"}], "email": owner})
        elif "d1" in cmd and "create" in cmd:
            result = json.dumps({"database_id": "00000000-0000-0000-0000-000000000000"})
        elif "r2" in cmd and bucket_error:
            raise subprocess.CalledProcessError(1, cmd, stderr=bucket_error)
        elif "deploy" in cmd:
            assert kw["env"]["CLOUDFLARE_ACCOUNT_ID"] == account
            assert "garmin-fixture" not in cmd
            if "--secrets-file" in cmd:
                assert (
                    json.loads(Path(cmd[-1]).read_text())["GARMIN_PERSONAL_API_KEY"]
                    == "garmin-fixture"
                )
            deployments.append(json.loads(Path(cmd[cmd.index("--config") + 1]).read_text()))
        elif "execute" in cmd:
            result = '[{"results":[{"collected":1,"error":null}]}]'
        return subprocess.CompletedProcess(cmd, 0, result)

    monkeypatch.setattr(setup, "run", run)
    checked = []
    monkeypatch.setattr(setup, "check_private_dashboard", lambda *a: checked.append(a))
    args = SimpleNamespace(
        account_id=None,
        name=None,
        owner=None,
        collector_only=False,
        timezone=None,
        history_start="2020-01-01",
        issuer=None,
        audience=None,
        existing_bucket=False,
        rotate_key=False,
    )
    if bucket_error == "Bucket already exists":
        with pytest.raises(SystemExit, match="already in use"):
            setup.cloud(args, "Australia/Melbourne")
        assert not deployments
        return
    setup.cloud(args, "Australia/Melbourne")
    saved = setup.PERSONAL / "wrangler.garmin-test.local.json"
    old_config = json.loads(saved.read_text())
    old_config["main"] = "worker.js"
    old_config.pop("durable_objects")
    old_config.pop("migrations")
    saved.write_text(json.dumps(old_config))
    args.account_id = args.history_start = None
    setup.cloud(args, "Australia/Melbourne")
    assert deployments[0] == deployments[1]
    assert deployments[1]["main"] == "entry.js"
    assert deployments[1]["durable_objects"]["bindings"] == [
        {"name": "COLLECTOR", "class_name": "GarminCollector"}
    ]
    assert deployments[1]["migrations"] == [
        {"tag": "collector-v1", "new_sqlite_classes": ["GarminCollector"]}
    ]
    assert deployments[0]["vars"]["GARMIN_HISTORY_START"] == "2020-01-01"
    assert deployments[0]["triggers"]["crons"] and deployments[0]["preview_urls"] is False
    assert len(policy) == 1 and policy[0]["policies"][0]["include"] == [{"email": {"email": owner}}]
    assert sum("create" in c for c in commands) == 2
    assert sum("--secrets-file" in c for c in commands) == 1
    assert checked == [("https://garmin-test.fixture.workers.dev", issuer)] * 2
    assert pages[-1] == checked[0][0]

    args.collector_only = True
    with pytest.raises(SystemExit, match="viewer settings"):
        setup.cloud(args, "Australia/Melbourne")
    args.owner = None
    setup.cloud(args, "Australia/Melbourne")
    assert deployments[-1]["vars"]["COLLECTOR_ONLY"] == "1"
    assert deployments[-1]["vars"]["ACCESS_AUD"] == "fixture-aud"
    args.collector_only = False
    args.owner = owner
    setup.cloud(args, "Australia/Melbourne")
    assert deployments[-1]["vars"].get("COLLECTOR_ONLY") != "1"
    assert len(policy) == 1


@pytest.mark.parametrize(
    "target,valid",
    [
        ("https://team.cloudflareaccess.com/cdn-cgi/access/login/dashboard", True),
        ("https://team.cloudflareaccess.com.example.org/cdn-cgi/access/login/dashboard", False),
        ("http://team.cloudflareaccess.com/cdn-cgi/access/login/dashboard", False),
        ("https://team.cloudflareaccess.com/unrelated", False),
    ],
)
def test_private_dashboard_requires_matching_access_redirect(monkeypatch, target, valid):
    from types import SimpleNamespace

    import setup_personal as setup

    def redirect(request, timeout):
        raise setup.urllib.error.HTTPError(
            request.full_url, 302, "redirect", {"Location": target}, None
        )

    monkeypatch.setattr(
        setup.urllib.request, "build_opener", lambda *_: SimpleNamespace(open=redirect)
    )
    monkeypatch.setattr(setup.time, "sleep", lambda *_: None)
    args = ("https://dashboard.example.workers.dev", "https://team.cloudflareaccess.com")
    if valid:
        setup.check_private_dashboard(*args)
    else:
        with pytest.raises(SystemExit, match="Could not verify"):
            setup.check_private_dashboard(*args)


@pytest.mark.parametrize("cloud", [False, True])
def test_current_analysis_cli_selects_personal_archive(tmp_path, monkeypatch, capsys, cloud):
    import local_analysis as analysis

    root = tmp_path / "data" / ("personal-cloud" if cloud else "personal")
    root.parent.mkdir()
    archive_at(root)
    monkeypatch.setattr(analysis, "PROJECT", tmp_path)
    monkeypatch.setenv("GARMIN_TIMEZONE", "Australia/Melbourne")
    pulls = []
    monkeypatch.setattr(
        analysis,
        "sync_archive",
        lambda direction, source, config: pulls.append((direction, source, config)) or {},
    )
    argv = ["local_analysis.py", "refresh"]
    config = tmp_path / "selected-installation.json"
    if cloud:
        config.write_text(json.dumps({"vars": {"GARMIN_TIMEZONE": "Asia/Tokyo"}}))
        argv += ["--personal-config", str(config)]
    monkeypatch.setattr("sys.argv", argv)
    analysis.main()
    result = json.loads(capsys.readouterr().out)
    assert result["source"] == "personal_api"
    assert result["timezone"] == ("Asia/Tokyo" if cloud else "Australia/Melbourne")
    assert Path(result["database"]).is_symlink()
    assert pulls == ([("pull", root, config)] if cloud else [])
    assert not (tmp_path / "data/local").exists()


def test_current_analysis_does_not_fall_back_to_historical_store(tmp_path, monkeypatch):
    import local_analysis as analysis

    monkeypatch.setattr(analysis, "PROJECT", tmp_path)
    monkeypatch.setattr("sys.argv", ["local_analysis.py", "refresh"])
    inspected = []

    def absent_archive(root, *args):
        inspected.append(root)
        raise FileNotFoundError("Personal archive missing")

    monkeypatch.setattr(analysis, "read_model", absent_archive)
    with pytest.raises(FileNotFoundError):
        analysis.main()
    assert inspected == [tmp_path / "data/personal"]


def test_local_failures_survive_cloud_receipt_and_no_record_is_not_fresh(tmp_path):
    root = tmp_path / "local"
    archive_at(root)
    (root / "sync-status.json").write_text('{"collection_failures":[]}')
    raw = b"null"
    sha = hashlib.sha256(raw).hexdigest()
    key = "v1/json/" + sha
    (root / "objects" / key).write_bytes(raw)
    with sqlite3.connect(root / "archive.sqlite") as db:
        db.execute("INSERT INTO originals VALUES (?,?,?)", (key, sha, len(raw)))
        db.execute("UPDATE samples SET object=?", (key,))
        db.execute(
            "INSERT INTO jobs(kind,key,cycle,error) VALUES('file','1','2026-10-24','failed')"
        )
    result = evidence(root, "daily", datetime(2026, 10, 25, 8, tzinfo=UTC), UTC)
    fresh = result["freshness"]
    assert fresh["recent_daily_summary_fetched_at"] is None
    assert fresh["last_daily_fetch_at"]
    assert fresh["collection_failures"] == [{"source": "local", "kind": "file", "error": "failed"}]
    assert fresh["cloud_failures"] == []


@pytest.mark.parametrize("direction", ["push", "pull"])
def test_sync_rejects_mismatched_profiles_before_transfer(tmp_path, monkeypatch, direction):
    import personal_sync as sync

    root = tmp_path / "local"
    archive_at(root)
    with sqlite3.connect(root / "archive.sqlite") as db:
        db.execute("INSERT INTO settings VALUES ('owner_sha256',?)", ("1" * 64,))
    cfg = tmp_path / "config.json"
    cfg.write_text(
        json.dumps(
            {
                "account_id": "a" * 32,
                "d1_databases": [{"binding": "DB", "database_id": "id"}],
                "r2_buckets": [{"binding": "ARCHIVE", "bucket_name": "test"}],
            }
        )
    )

    def export(config, db, dump):
        db.executescript(SCHEMA.read_text())
        db.execute("INSERT INTO settings VALUES ('owner_sha256',?)", ("2" * 64,))
        db.commit()

    monkeypatch.setattr(sync, "export_index", export)
    monkeypatch.setattr(sync, "sync_objects", lambda *args: pytest.fail("unexpected transfer"))
    with pytest.raises(ValueError, match="account mismatch"):
        sync.sync_archive(direction, root, cfg)


def test_local_timezone_update_without_key_rotation(tmp_path, monkeypatch):
    from types import SimpleNamespace

    import setup_personal as setup

    config = tmp_path / "data/personal/settings.env"
    config.parent.mkdir(parents=True)
    config.write_text("OTHER=preserve\nGARMIN_TIMEZONE=UTC\n")
    monkeypatch.setattr(setup, "ROOT", tmp_path)
    monkeypatch.setattr(setup, "run", lambda *args, **kw: None)
    setup.local(
        SimpleNamespace(timezone="Asia/Tokyo", rotate_key=False, schedule=False, serve=False),
        "Asia/Tokyo",
    )
    assert config.read_text() == "OTHER=preserve\nGARMIN_TIMEZONE=Asia/Tokyo\n"


def test_redeploy_does_not_hide_credential_failure_behind_old_data(monkeypatch):
    from types import SimpleNamespace

    import setup_personal as setup

    def run(cmd, **kw):
        sql = cmd[cmd.index("--command") + 1]
        assert "julianday(fetched)>=" in sql and "last_failure_at" in sql
        return SimpleNamespace(stdout='[{"results":[{"collected":1,"error":"Garmin HTTP 401"}]}]')

    monkeypatch.setattr(setup, "run", run)
    with pytest.raises(SystemExit, match="failed job"):
        setup.wait_for_collection("config", {}, "2026-01-01T00:00:00.000Z")


def test_health_check_is_offline_and_reports_damage_and_gaps(tmp_path):
    from personal_transfer import health_check

    root = tmp_path / "archive"
    path = archive_at(root)
    now = datetime(2026, 10, 26, 7, tzinfo=UTC)
    before = (root / "archive.sqlite").read_bytes()
    result = health_check(root, UTC, now)
    assert result["integrity_ok"] and result["objects_checked"] == 1
    assert result["missing_dates"] == {"count": 1, "latest": ["2026-10-25"]}
    assert result["incomplete_streams"]["count"] == 1
    assert (root / "archive.sqlite").read_bytes() == before
    path.write_bytes(b"broken")
    assert health_check(root, UTC, now)["objects"]["corrupt"] == 1
    path.unlink()
    result = health_check(root, UTC, now)
    assert not result["integrity_ok"] and result["objects"]["missing"] == 1


def test_local_serve_after_failure_requires_readable_archive(tmp_path, monkeypatch):
    import subprocess
    from types import SimpleNamespace

    import setup_personal as setup

    monkeypatch.delenv("GARMIN_PERSONAL_DIR", raising=False)
    root = tmp_path / "data/personal"
    root.parent.mkdir()
    archive_at(root)
    (root / "settings.env").write_text("GARMIN_TIMEZONE=UTC")
    monkeypatch.setattr(setup, "ROOT", tmp_path)
    calls = []

    def run(cmd):
        calls.append(cmd[-1])
        if cmd[-1] == "sync":
            raise subprocess.CalledProcessError(1, cmd)

    monkeypatch.setattr(setup, "run", run)
    args = SimpleNamespace(timezone=None, rotate_key=False, schedule=False, serve=True)
    setup.local(args, "UTC")
    assert calls == ["sync", "serve"]
    (root / "archive.sqlite").unlink()
    with pytest.raises(subprocess.CalledProcessError):
        setup.local(args, "UTC")


def test_install_skips_matching_dependencies_but_rechecks_lockfile(tmp_path, monkeypatch):
    import setup_personal as setup

    monkeypatch.setattr(setup, "APP", tmp_path)
    modules = tmp_path / "node_modules"
    wrangler = modules / ".bin/wrangler"
    monkeypatch.setattr(setup, "WRANGLER", wrangler)
    for p in [
        wrangler,
        modules / "jose/dist/webapi/index.js",
        tmp_path / "package.json",
        tmp_path / "package-lock.json",
    ]:
        p.parent.mkdir(exist_ok=True, parents=True)
        p.touch()
    monkeypatch.setattr(setup, "NODE", "node")
    monkeypatch.setattr(setup.subprocess, "check_output", lambda *args: b"24")
    commands = []
    monkeypatch.setattr(setup, "run", commands.append)
    setup.install_deps()
    setup.install_deps()
    assert len(commands) == 1
    (tmp_path / "package-lock.json").write_text("new")
    setup.install_deps()
    assert len(commands) == 2


def test_shared_archive_metrics():
    from report_metrics import daily_rows

    fixtures = json.loads(Path(__file__).with_name("metric-fixtures.json").read_text())
    day = datetime(2026, 10, 1, tzinfo=UTC).date()
    for case in fixtures:
        with sqlite3.connect(":memory:") as db:
            db.execute("CREATE TABLE records(kind, record_key, payload, fetched_at)")
            for kind, value in [
                ("daily", case["daily"]),
                ("sleep", {"dailySleepDTO": case["sleep"]}),
            ]:
                db.execute(
                    "INSERT INTO records VALUES (?,?,?,?)",
                    (kind, day.isoformat(), json.dumps(value), "2026-10-02T06:00:00Z"),
                )
            row = daily_rows(db, day, day, ZoneInfo("UTC"))[0]
            assert {key: row[key] for key in case["expected"]} == case["expected"]


def test_concurrent_reports_retain_active_recent_and_unrelated_files(tmp_path, monkeypatch):
    import os
    from concurrent.futures import ThreadPoolExecutor

    import personal_report as report

    monkeypatch.setattr(report, "PROJECT", tmp_path)
    root = tmp_path / "archive"
    archive_at(root)
    cache = root / "report-cache"
    cache.mkdir()
    snapshots = [cache / f"{i:064x}.sqlite" for i in range(10)]
    for i, path in enumerate(snapshots):
        path.touch()
        os.utime(path, (1000 + i, 1000 + i))
    active = tmp_path / "data/local-personal/analysis.sqlite"
    active.parent.mkdir(parents=True)
    active.symlink_to(snapshots[0])
    unrelated = cache / "mine.sqlite"
    unrelated.touch()
    os.utime(unrelated, (1000, 1000))
    now = datetime(2026, 10, 26, tzinfo=UTC)
    with ThreadPoolExecutor(max_workers=4) as pool:
        paths = list(
            pool.map(lambda _: report.read_model(root, now, ZoneInfo("UTC"))["database"], range(8))
        )
    assert len(set(paths)) == 1
    with sqlite3.connect(paths[0]) as db:
        assert db.execute("PRAGMA quick_check").fetchone() == ("ok",)
    assert active.is_file() and unrelated.is_file()
    assert all(path.is_file() for path in snapshots[4:])
    assert not any(path.exists() for path in snapshots[1:4])
    for path in snapshots:
        path.touch()
    report.prune_report_cache(cache, Path(paths[0]))
    assert all(path.is_file() for path in snapshots)


def test_custom_archive_calendar(tmp_path, monkeypatch):
    from personal_transfer import health_check
    from report_metrics import configured_zone

    monkeypatch.delenv("GARMIN_TIMEZONE", raising=False)
    root = tmp_path / "custom"
    archive_at(root)
    (root / "sync-status.json").write_text('{"timezone":"Asia/Tokyo"}')
    assert str(configured_zone(root=root)) == "Asia/Tokyo"
    (root / "settings.env").write_text("GARMIN_TIMEZONE=Pacific/Auckland")
    assert health_check(root)["timezone"] == "Pacific/Auckland"


def test_old_error_cannot_block_a_new_deployment(monkeypatch):
    from types import SimpleNamespace

    import setup_personal as setup

    with sqlite3.connect(":memory:") as db:
        db.executescript(SCHEMA.read_text())
        db.execute("INSERT INTO jobs(kind,key,cycle,error) VALUES ('daily','x','x','old error')")
        db.execute("INSERT INTO settings VALUES ('last_failure_at','2026-01-01T00:00:00Z')")
        db.execute("INSERT INTO samples VALUES ('sleep','x','2026-01-02T00:00:00+00:00',NULL,'{}')")
        db.row_factory = sqlite3.Row

        def run(cmd, **kw):
            result = dict(db.execute(cmd[cmd.index("--command") + 1]).fetchone())
            assert result == {"collected": 1, "error": None, "idle": None}
            return SimpleNamespace(stdout=json.dumps([{"results": [result]}]))

        monkeypatch.setattr(setup, "run", run)
        setup.wait_for_collection("config", {}, "2026-01-02T00:00:00.000Z")


@pytest.mark.parametrize("direction", ["pull", "push"])
def test_sync_checks_untagged_archives_before_merging(tmp_path, monkeypatch, direction):
    import shutil
    from contextlib import closing

    import personal_sync as sync

    local, remote = tmp_path / "local", tmp_path / "remote"
    for index, root in enumerate((local, remote), start=10):
        archive_at(root)
        raw = json.dumps({"userProfileId": index, "totalSteps": 0}).encode()
        sha = hashlib.sha256(raw).hexdigest()
        key = "v1/json/" + sha
        (root / "objects" / key).write_bytes(raw)
        with sqlite3.connect(root / "archive.sqlite") as db:
            db.execute("INSERT INTO originals VALUES(?,?,?)", (key, sha, len(raw)))
            db.execute("UPDATE samples SET object=?", (key,))

    def export(config, db, dump):
        with closing(sqlite3.connect(remote / "archive.sqlite")) as cloud:
            cloud.backup(db)

    def read_profile(action, config, folder):
        assert action == "get"
        with closing(sqlite3.connect(folder / "archive.sqlite")) as db:
            assert db.execute("SELECT object FROM originals").fetchall() == [(key,)]
        path = folder / "objects" / key
        path.parent.mkdir(parents=True)
        shutil.copyfile(remote / "objects" / key, path)

    monkeypatch.setattr(sync, "validate_config", lambda _: None)
    monkeypatch.setattr(sync, "export_index", export)
    monkeypatch.setattr(sync, "sync_objects", read_profile)
    with pytest.raises(ValueError, match="account mismatch"):
        sync.sync_archive(direction, local, tmp_path / "config.json")
    assert not (local / "objects" / key).exists()


def test_idle_redeployment_verifies_schedule_only(monkeypatch, capsys):
    from types import SimpleNamespace

    import setup_personal as setup

    def run(cmd, **kw):
        assert "last_idle_at" in cmd[cmd.index("--command") + 1]
        return SimpleNamespace(stdout='[{"results":[{"collected":0,"error":null,"idle":"now"}]}]')

    monkeypatch.setattr(setup, "run", run)
    setup.wait_for_collection("config", {}, "2026-01-01T00:00:00.000Z")
    assert "key remains unverified" in capsys.readouterr().out


@pytest.mark.parametrize("value", ["synthetic\n", "syn thetic", "synthétic"])
def test_credentials_that_an_http_error_could_quote_are_rejected(tmp_path, monkeypatch, value):
    import sys

    import personal_sync as sync

    monkeypatch.setenv("CLOUDFLARE_API_TOKEN", "")
    path = tmp_path / "private.json"
    path.write_text(json.dumps({"CLOUDFLARE_API_TOKEN": value}))
    path.chmod(0o600)
    with pytest.raises(ValueError, match="CLOUDFLARE_API_TOKEN contains") as error:
        sync.load_credentials(path)
    assert "thetic" not in str(error.value)

    # The same token inherited from the environment is stopped before any request.
    monkeypatch.setenv("CLOUDFLARE_API_TOKEN", value)
    monkeypatch.setattr(sync, "sync_archive", lambda *_: pytest.fail("sync started"))
    monkeypatch.setattr(sys, "argv", ["personal_sync.py", "pull", "--config", str(path)])
    with pytest.raises(ValueError, match="CLOUDFLARE_API_TOKEN contains") as error:
        sync.main()
    assert "thetic" not in str(error.value)
