import io
import json
from datetime import UTC, date, datetime
from urllib.parse import parse_qs, urlsplit
from zoneinfo import ZoneInfo

import pytest

import local_analysis
import research_context as rc

ZONE = ZoneInfo("Australia/Melbourne")
START = date(2026, 10, 3)
END = date(2026, 10, 5)


def test_calendar_recurs_merges_skips_private_fields_and_splits_at_midnight(tmp_path):
    path = tmp_path / "work.ics"
    path.write_text("""BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//test//EN
BEGIN:VEVENT
UID:secret
SUMMARY:private
DTSTART;TZID=Australia/Melbourne:20261003T090000
DTEND;TZID=Australia/Melbourne:20261003T100000
RRULE:FREQ=DAILY;COUNT=3
EXDATE;TZID=Australia/Melbourne:20261005T090000
END:VEVENT
BEGIN:VEVENT
UID:2
DTSTART:20261003T093000
DTEND:20261003T110000
END:VEVENT
BEGIN:VEVENT
UID:3
DTSTART:20261003T133000Z
DTEND:20261003T163000Z
END:VEVENT
BEGIN:VEVENT
UID:4
DTSTART;VALUE=DATE:20261004
DTEND;VALUE=DATE:20261005
END:VEVENT
BEGIN:VEVENT
UID:5
DTSTART:20261005T120000
DTEND:20261005T130000
TRANSP:TRANSPARENT
END:VEVENT
BEGIN:VEVENT
UID:6
DTSTART:20261005T120000
DTEND:20261005T130000
STATUS:CANCELLED
END:VEVENT
END:VCALENDAR
""")
    rows = rc.calendar_days([path, path], START, END, ZONE)
    assert rows == {
        "2026-10-03": {"busy_minutes": 150},
        "2026-10-04": {"busy_minutes": 210},
        "2026-10-05": {"busy_minutes": 0},
    }
    rc.save(tmp_path, ZONE, rows)
    rc.save(tmp_path, ZONE, {"2026-10-05": {"rain_mm": 0, "high_c": -1}})
    context = tmp_path / "research/context.json"
    assert context.stat().st_mode & 0o777 == 0o600
    assert "private" not in context.read_text() and "secret" not in context.read_text()
    assert json.loads(context.read_text())["days"]["2026-10-05"] == {
        "busy_minutes": 0,
        "rain_mm": 0,
        "high_c": -1,
    }
    with pytest.raises(ValueError):
        rc.save(tmp_path, ZoneInfo("UTC"), rows)


def test_outlook_uses_minimal_fields_and_paginates(monkeypatch):
    import requests

    event = {
        "start": {"dateTime": "2026-10-04T01:30:00.0000000", "timeZone": "UTC"},
        "end": {"dateTime": "2026-10-04T02:30:00.0000000", "timeZone": "UTC"},
        "isCancelled": False,
        "isAllDay": False,
        "responseStatus": {"response": "accepted"},
        "showAs": "busy",
    }
    pages = [
        {
            "value": [
                event,
                {**event, "showAs": "free"},
                {**event, "isCancelled": True},
                {**event, "isAllDay": True},
                {**event, "responseStatus": {"response": "declined"}},
            ],
            "@odata.nextLink": "https://graph.microsoft.com/page2",
        },
        {"value": [event]},
    ]
    calls = []

    class Response:
        status_code = 200

        def json(self):
            return pages.pop(0)

    def fake(url, **kwargs):
        calls.append(url)
        assert not kwargs["allow_redirects"]
        return Response()

    monkeypatch.setattr(requests, "get", fake)
    events = list(rc.graph_events("synthetic", START, END, ZONE))
    assert len(events) == len(calls) == 2
    assert rc.busy_days(events, START, END, ZONE)["2026-10-04"] == {"busy_minutes": 60}
    query = parse_qs(urlsplit(calls[0]).query)
    assert query["$select"] == ["start,end,isCancelled,isAllDay,showAs,responseStatus"]
    assert query["startDateTime"] == ["2026-10-03T00:00:00+10:00"]
    assert query["endDateTime"] == ["2026-10-06T00:00:00+11:00"]
    pages.append({"value": [], "@odata.nextLink": "https://example.org/invalid"})
    with pytest.raises(ValueError):
        list(rc.graph_events("synthetic", START, END, ZONE))
    assert len(calls) == 3


def test_weather_nulls_are_gaps_and_mismatched_dates_fail(monkeypatch):
    daily = {
        "time": ["2026-10-03", "2026-10-04", "2026-10-05"],
        "temperature_2m_max": [-2, 15, None],
        "precipitation_sum": [0, None, None],
    }

    def fake(url, timeout):
        assert url.startswith("https://archive-api.open-meteo.com/v1/archive?")
        assert parse_qs(urlsplit(url).query)["timezone"] == [str(ZONE)]
        return io.BytesIO(json.dumps({"daily": daily}).encode())

    monkeypatch.setattr(rc, "urlopen", fake)
    assert rc.weather_days(-37, 145, START, END, ZONE) == {
        "2026-10-03": {"high_c": -2, "rain_mm": 0},
        "2026-10-04": {"high_c": 15},
    }
    daily["time"].reverse()
    with pytest.raises(ValueError):
        rc.weather_days(-37, 145, START, END, ZONE)


def test_weekly_memory_replaces_same_date_and_excludes_sunday(tmp_path, monkeypatch):
    monkeypatch.setattr(local_analysis, "PROJECT", tmp_path)
    import research_memory

    monkeypatch.setattr(research_memory, "PROJECT", tmp_path)
    directory = research_memory.directory_for(tmp_path, ZONE)

    def mock_node(cmd, **kwargs):
        assert cmd[-1] == "2026-10-03"
        return json.dumps(
            {"directory": str(directory), "report": {"end": "2026-10-03", "tracked": []}}
        )

    monkeypatch.setattr(local_analysis.subprocess, "check_output", mock_node)
    evidence = {"target_end": "2026-10-04", "warnings": []}
    for _ in range(2):
        local_analysis.add_research(tmp_path, ZONE, datetime(2026, 10, 4, 8, tzinfo=UTC), evidence)
    assert [p.name for p in directory.glob("*.json")] == ["2026-10-03.json"]
    assert evidence["research"] == {"end": "2026-10-03", "tracked": []}

    def unavailable(*args, **kwargs):
        raise FileNotFoundError

    monkeypatch.setattr(local_analysis.subprocess, "check_output", unavailable)
    local_analysis.add_research(tmp_path, ZONE, datetime(2026, 10, 4, 8, tzinfo=UTC), evidence)
    assert "unavailable" in evidence["warnings"][0]


def test_work_sign_in_requests_read_basic_only(monkeypatch):
    import msal

    calls = []

    class App:
        def __init__(self, client_id, **options):
            calls.append((client_id, options))

        def acquire_token_interactive(self, **options):
            calls.append(options)
            return {"access_token": "ephemeral"}

    monkeypatch.setattr(msal, "PublicClientApplication", App)
    monkeypatch.setattr(rc, "graph_events", lambda *args: [])
    assert list(rc.outlook_events("application", START, END, ZONE, "directory")) == []
    assert calls == [
        (
            "application",
            {
                "authority": "https://login.microsoftonline.com/directory",
                "exclude_scopes": ["offline_access"],
            },
        ),
        {"scopes": ["Calendars.ReadBasic"], "prompt": "select_account"},
    ]
