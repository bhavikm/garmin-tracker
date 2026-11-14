"""On-demand, local-only hourly FIT cache. Never extracts or changes original files."""

import hashlib
import io
import json
import re
import statistics
from collections import defaultdict
from contextlib import closing
from datetime import UTC, datetime, timedelta
from pathlib import Path
from zipfile import ZipFile

from garmin_fit_sdk import Decoder, Stream

from archive_io import private_write
from migration.dashboard_metrics import has_table, instant
from report_metrics import number, read_db

CACHE_VERSION = 1


def cache_path(metadata, root):
    digest = (metadata.get("history") or {}).get("archive_sha256", "")
    if not re.fullmatch(r"[a-f0-9]{64}", digest):
        return None
    return root / "dashboard" / f"hourly-v{CACHE_VERSION}-{digest}.json"


def hourly_history(metadata, root):
    path = cache_path(metadata, root)
    if path and path.exists():
        try:
            payload = json.loads(path.read_text())
            if isinstance(payload.get("hours"), list):
                return payload
        except (ValueError, OSError):
            pass
    return {"hours": [], "files": 0, "errors": 0}


def build_hourly(metadata, root, imports):
    path = cache_path(metadata, root)
    if path is None:
        raise ValueError("No historical export manifest")
    if path.exists() and hourly_history(metadata, root)["hours"]:
        return
    digest = metadata["history"]["archive_sha256"]
    archive = None
    for candidate in imports.rglob("*.zip"):
        with candidate.open("rb") as stream:
            if hashlib.file_digest(stream, "sha256").hexdigest() == digest:
                archive = candidate
                break
    if archive is None:
        raise FileNotFoundError("Original export is not available locally")
    with closing(read_db(Path(metadata["database"]))) as db:
        if not has_table(db, "export_files"):
            raise ValueError("No FIT index")
        names = [
            p
            for p, c in db.execute("SELECT path,message_counts FROM export_files")
            if "stress_level_mesgs" in json.loads(c or "{}") and "!" in p
        ]
        # Original export period coverage remains authoritative even where the
        # combined database now prefers a later API summary for that date.
        complete = set()
        if has_table(db, "export_documents"):
            for (raw,) in db.execute(
                "SELECT payload FROM export_documents WHERE path LIKE '%UDSFile%'"
            ):
                payload = json.loads(raw)
                for row in payload if isinstance(payload, list) else []:
                    day = row.get("calendarDate")
                    end = instant(row.get("wellnessEndTimeLocal"))
                    if day and end and end >= instant(day) + timedelta(days=1):
                        complete.add(day)

    # Bounded on-demand work; actual decoded dates are disclosed rather than assuming
    # these monotonically named files provide a complete requested date range.
    def sequence(name):
        value = re.search(r"_(\d+)\.fit$", name)
        return int(value[1]) if value else 0

    names = sorted(names, key=sequence, reverse=True)[:1000]
    samples = {}
    errors = 0
    with ZipFile(archive) as outer:
        nested = {}
        try:
            for name in names:
                parent, member = name.split("!", 1)
                if parent not in nested:
                    nested[parent] = ZipFile(io.BytesIO(outer.read(parent)))
                messages, decode_errors = Decoder(
                    Stream.from_byte_array(bytearray(nested[parent].read(member)))
                ).read()
                if decode_errors:
                    errors += 1
                    continue
                info = (messages.get("monitoring_info_mesgs") or [{}])[0]
                ts, local = info.get("timestamp"), number(info.get("local_timestamp"))
                if not isinstance(ts, datetime) or local is None:
                    continue
                offset = local - (ts - datetime(1989, 12, 31, tzinfo=UTC)).total_seconds()
                if not -12 <= offset / 3600 <= 14:
                    continue
                for row in messages.get("stress_level_mesgs", []):
                    t, value = (
                        row.get("stress_level_time"),
                        number(row.get("stress_level_value"), maximum=100),
                    )
                    if isinstance(t, datetime) and value is not None:
                        at = t + timedelta(seconds=offset)
                        samples.setdefault(t, (at.date().isoformat(), at.hour, value))
        finally:
            for z in nested.values():
                z.close()
    grouped = defaultdict(list)
    for day, hour, value in samples.values():
        grouped[day, hour].append(value)
    hours = [
        {
            "day": day,
            "hour": hour,
            "value": statistics.median(values),
            "n": len(values),
            "source": "export",
            "partial": day not in complete,
        }
        for (day, hour), values in sorted(grouped.items())
        if len(values) >= 20
    ]
    result = {"hours": hours, "files": len(names), "errors": errors}
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    private_write(path, json.dumps(result, allow_nan=False).encode())
