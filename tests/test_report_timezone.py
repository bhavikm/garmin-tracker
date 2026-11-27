from zoneinfo import ZoneInfo

from report_metrics import configured_zone


def test_environment_timezone_wins(tmp_path):
    (tmp_path / ".env").write_text("GARMIN_TIMEZONE=Asia/Tokyo\n")
    zone = configured_zone(tmp_path, {"GARMIN_TIMEZONE": "Europe/London"}, tmp_path / "none")
    assert zone == ZoneInfo("Europe/London")


def test_settings_file_precedes_dotenv(tmp_path):
    (tmp_path / "data/personal").mkdir(parents=True)
    (tmp_path / "data/personal/settings.env").write_text('GARMIN_TIMEZONE="America/Denver"\n')
    (tmp_path / ".env").write_text("GARMIN_TIMEZONE=Asia/Tokyo\n")
    assert configured_zone(tmp_path, {}, tmp_path / "none") == ZoneInfo("America/Denver")


def test_system_zone_then_utc_fallback(tmp_path):
    zones = tmp_path / "usr/share/zoneinfo/Pacific"
    zones.mkdir(parents=True)
    (zones / "Auckland").write_text("")
    link = tmp_path / "localtime"
    link.symlink_to(zones / "Auckland")
    assert configured_zone(tmp_path, {}, link) == ZoneInfo("Pacific/Auckland")
    assert configured_zone(tmp_path, {}, tmp_path / "missing") == ZoneInfo("UTC")
    assert configured_zone(tmp_path, {"GARMIN_TIMEZONE": "Not/AZone"}) == ZoneInfo("UTC")
