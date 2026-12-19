import json
import sqlite3
from datetime import UTC, date, datetime, timedelta
from html import unescape
from pathlib import Path
from xml.etree import ElementTree
from zoneinfo import ZoneInfo

from report_metrics import packet
from weekly_charts import chart_data, value_label, write_charts


def test_sleep_median_rounds_half_minutes_up():
    assert value_label("sleep_hours", (7 + 2 / 60 + 7 + 3 / 60) / 2) == "7:03"
    assert value_label("sleep_hours", 7.999) == "8:00"


def week(count=35):
    with sqlite3.connect(":memory:") as db:
        db.execute("CREATE TABLE records (kind, record_key, payload, fetched_at)")
        for offset in range(count):
            day = date(2027, 1, 3) - timedelta(days=offset)
            steps = {0: 9999, 1: 0, 2: None}.get(offset, 2000)
            sleep = {"sleepTimeSeconds": 27000, "sleepScores": {"overall": {"value": 82}}}
            db.execute(
                "INSERT INTO records VALUES ('daily',?,?,?)",
                (day.isoformat(), json.dumps({"totalSteps": steps}), "2027-01-03T01:00:00Z"),
            )
            if offset > 0:
                db.execute(
                    "INSERT INTO records VALUES ('sleep',?,?,?)",
                    (day.isoformat(), json.dumps({"dailySleepDTO": sleep}), "2027-01-03T01:00:00Z"),
                )
        return packet(
            db,
            {
                "checked_at": None,
                "database": "/private/test",
                "manifest": {"snapshot": "", "sha256": ""},
            },
            "weekly",
            datetime(2027, 1, 3, 8, tzinfo=UTC),
            ZoneInfo("Australia/Melbourne"),
            include_sunday=True,
        )


def test_weekly_charts_match_and_keep_partial_values_out_of_scale(tmp_path):
    data = week()
    bars = next(chart_data(data))[-1]
    assert bars[0] == ("Mon 28", "2,000", 76)
    assert bars[-3:] == [("Fri 1", "—", 0), ("Sat 2", "0", 0), ("Sun 3", "9,999*", 0)]
    paths = write_charts(tmp_path / "weekly.json", data)
    svg = Path(paths["chart_file"])
    email = Path(paths["email_chart_file"])
    assert svg.name in paths["chart_markdown"]
    assert svg.stat().st_mode & 0o777 == email.stat().st_mode & 0o777 == 0o600
    text = " ".join(ElementTree.parse(svg).getroot().itertext())
    html = unescape(email.read_text())
    for content in (text, html):
        assert "28 Dec 2026–3 Jan 2027" in content
        assert "30 Nov–27 Dec 2026" in content
        assert "Median 2,000 (n=5)  ·  Prior 2,000 (n=28)" in content
        assert "Median 7:30 (n=6)" in content
        assert "9,999*" in content
        assert "/private" not in content
    assert html.count("<table ") == 3
    assert not any(tag in html for tag in ("<img", "<script", "href=", "src=", "url("))


def test_sparse_week_and_per_metric_coverage(tmp_path):
    data = week(3)
    data["target_days"][-2]["collected_before_day_end"] = ["sleep"]
    steps, sleep, score = chart_data(data)
    assert steps[-1][-2][1] == "0"
    assert sleep[-1][-2][1] == "7:30*"
    assert score[-1][-2][1] == "82*"
    assert "Too few to compare" in steps[2]
    assert "Median" not in steps[2]
    assert write_charts(tmp_path / "daily.json", {"period": "daily"}) == {}
    assert not list(tmp_path.iterdir())
