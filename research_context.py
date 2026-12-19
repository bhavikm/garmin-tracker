"""Import only daily context aggregates into a local Garmin research folder."""

import argparse
import json
import math
import os
import sys
from datetime import UTC, date, datetime, time, timedelta
from pathlib import Path
from urllib.parse import urlencode, urlsplit
from urllib.request import urlopen
from uuid import UUID
from zoneinfo import ZoneInfo

from archive_io import encode, local_lock, private_write
from report_metrics import configured_zone

DAY = timedelta(days=1)
PROJECT = Path(__file__).resolve().parent


def calendar_days(files, start, end, zone):
    return busy_days(calendar_events(files, start, end), start, end, zone)


def calendar_events(files, start, end):
    import recurring_ical_events
    from icalendar import Calendar

    for path in files:
        cal = Calendar.from_ical(path.read_bytes())
        if cal.name != "VCALENDAR" or cal.errors:
            raise ValueError("Invalid calendar")
        for component in cal.walk("VEVENT"):
            if component.errors or "DTSTART" not in component:
                raise ValueError("Incomplete event")
            for field in ("DTSTART", "DTEND"):
                stamp = component.get(field)
                if stamp and stamp.params.get("TZID") and not getattr(stamp.dt, "tzinfo", None):
                    raise ValueError("Unresolved timezone")
            rule = component.get("RRULE")
            if rule and str(rule["FREQ"][0]).upper() in {"SECONDLY", "MINUTELY"}:
                raise ValueError("Unsupported recurrence")
        for event in recurring_ical_events.of(cal).between(start - DAY, end + 2 * DAY):
            if (
                str(event.get("STATUS", "")).upper() == "CANCELLED"
                or str(event.get("TRANSP", "")).upper() == "TRANSPARENT"
                or str(event.get("X-MICROSOFT-CDO-BUSYSTATUS", "")).upper() == "FREE"
            ):
                continue
            if not isinstance(event.start, datetime):
                continue
            yield event.start, event.end


def outlook_events(client_id, start, end, zone, tenant=None):
    import msal

    app = msal.PublicClientApplication(
        str(client_id),
        authority=f"https://login.microsoftonline.com/{tenant or 'organizations'}",
        exclude_scopes=["offline_access"],
    )
    result = app.acquire_token_interactive(scopes=["Calendars.ReadBasic"], prompt="select_account")
    if "access_token" not in result:
        raise ValueError("Sign-in failed")
    yield from graph_events(result["access_token"], start, end, zone)


def graph_events(token, start, end, zone):
    import requests

    def instant(field):
        if field["timeZone"] != "UTC":
            raise ValueError("Expected UTC")
        return datetime.fromisoformat(field["dateTime"]).replace(tzinfo=UTC)

    url = "https://graph.microsoft.com/v1.0/me/calendarView?" + urlencode(
        {
            "startDateTime": datetime.combine(start, time.min, zone).isoformat(),
            "endDateTime": datetime.combine(end + DAY, time.min, zone).isoformat(),
            "$select": "start,end,isCancelled,isAllDay,showAs,responseStatus",
            "$top": 500,
        }
    )
    seen = set()
    while url:
        target = urlsplit(url)
        if (
            target.scheme != "https"
            or target.netloc != "graph.microsoft.com"
            or url in seen
            or len(seen) >= 100
        ):
            raise ValueError("Invalid Graph page")
        seen.add(url)
        response = requests.get(
            url,
            headers={"Authorization": "Bearer " + token, "Prefer": 'outlook.timezone="UTC"'},
            timeout=30,
            allow_redirects=False,
        )
        if response.status_code != 200:
            raise ValueError("Calendar unavailable")
        page = response.json()
        for item in page["value"]:
            if (
                item["isCancelled"]
                or item["isAllDay"]
                or item["showAs"] in ("free", "workingElsewhere")
                or item["responseStatus"]["response"] == "declined"
            ):
                continue
            yield instant(item["start"]), instant(item["end"])
        url = page.get("@odata.nextLink")


def busy_days(events, start, end, zone):
    def instant(value):
        if not value.tzinfo:
            value = value.replace(tzinfo=zone)
        return value.astimezone(UTC)

    def midnight(day):
        return datetime.combine(day, time.min, zone).astimezone(UTC)

    spans = {}
    for i in range((end - start).days + 1):
        day = start + DAY * i
        spans[day] = []
    for left, right in events:
        left, right = instant(left), instant(right)
        day = max(start, left.astimezone(zone).date())
        while day <= end and midnight(day) < right:
            a, b = max(left, midnight(day)), min(right, midnight(day + DAY))
            if b > a:
                spans[day].append((a, b))
            day += DAY
    result = {}
    for day, intervals in spans.items():
        seconds = 0
        last = midnight(day)
        for left, right in sorted(intervals):
            seconds += max(0, (right - max(last, left)).total_seconds())
            last = max(last, right)
        result[day.isoformat()] = {"busy_minutes": round(seconds / 60, 1)}
    return result


def weather_days(lat, lon, start, end, zone):
    if not (-90 <= lat <= 90 and -180 <= lon <= 180):
        raise ValueError("Coordinates out of range")
    query = urlencode(
        {
            "latitude": lat,
            "longitude": lon,
            "start_date": start,
            "end_date": end,
            "timezone": str(zone),
            "daily": "temperature_2m_max,precipitation_sum",
            "temperature_unit": "celsius",
            "precipitation_unit": "mm",
        }
    )
    with urlopen("https://archive-api.open-meteo.com/v1/archive?" + query, timeout=30) as response:
        daily = json.load(response)["daily"]
    rows = {}
    expected = [(start + DAY * i).isoformat() for i in range((end - start).days + 1)]
    if daily["time"] != expected:
        raise ValueError("Unexpected weather dates")
    for day, high, rain in zip(
        expected, daily["temperature_2m_max"], daily["precipitation_sum"], strict=True
    ):
        row = {}
        for key, val in (("high_c", high), ("rain_mm", rain)):
            if val is None:
                continue
            if (
                type(val) not in (float, int)
                or not math.isfinite(val)
                or (key == "rain_mm" and val < 0)
            ):
                raise ValueError("Invalid weather")
            row[key] = val
        if row:
            rows[day] = row
    if not rows:
        raise ValueError("No weather")
    return rows


def save(root, zone, rows):
    directory = root / "research"
    path = directory / "context.json"
    with local_lock(directory):
        context = (
            json.loads(path.read_text()) if path.exists() else {"timezone": str(zone), "days": {}}
        )
        if context["timezone"] != str(zone):
            raise ValueError("Wrong timezone")
        for day, row in rows.items():
            context["days"].setdefault(day, {}).update(row)
        private_write(path, (encode(context) + "\n").encode())


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--personal-root", type=Path, default=PROJECT / "data/personal")
    parser.add_argument("--timezone", type=ZoneInfo)
    parser.add_argument(
        "--tenant", type=UUID, help="Optional Microsoft Entra directory ID for a single-tenant app"
    )
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument(
        "--outlook",
        type=UUID,
        metavar="CLIENT_ID",
        help="Sign into Microsoft 365 with a public client application ID",
    )
    source.add_argument(
        "--calendar",
        type=Path,
        nargs="+",
        help="Local .ics exports covering the entire specified range",
    )
    source.add_argument(
        "--weather",
        nargs=2,
        type=float,
        metavar=("LAT", "LON"),
        help="Send coordinates, dates and timezone to Open-Meteo",
    )
    parser.add_argument("--start", type=date.fromisoformat, required=True)
    parser.add_argument("--end", type=date.fromisoformat, required=True)
    args = parser.parse_args()
    if args.tenant and not args.outlook:
        parser.error("--tenant requires --outlook")
    root = args.personal_root.resolve()
    if not (root / "archive.sqlite").is_file() or (root / ".garmin-demo").exists():
        parser.error("Choose an existing non-demo archive")
    zone = args.timezone or configured_zone(root=root)
    if (
        not args.start <= args.end < datetime.now(zone).date()
        or (args.end - args.start).days >= 366
    ):
        parser.error("Choose 1–366 completed dates")
    if args.calendar:
        rows = calendar_days(args.calendar, args.start, args.end, zone)
    elif args.outlook:
        events = outlook_events(args.outlook, args.start, args.end, zone, args.tenant)
        rows = busy_days(events, args.start, args.end, zone)
    else:
        rows = weather_days(*args.weather, args.start, args.end, zone)
    save(root, zone, rows)
    print(f"Saved {len(rows)} dates in {zone}.")
    if not args.weather:
        print("Dates without busy events count as zero within the supplied range.")
    else:
        print("Weather data by Open-Meteo (https://open-meteo.com/), CC BY 4.0.")


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:  # noqa: BLE001 - redact private source details
        sys.exit(
            f"Import failed ({type(exc).__name__}). Check the source, dates and archive timezone."
        )
