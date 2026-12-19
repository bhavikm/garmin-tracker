"""Local Garmin research notebook. Read with list/history, write a JSON array via apply."""

import argparse
import hashlib
import json
import os
import re
import sys
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

from archive_io import encode, local_lock, private_write
from report_metrics import configured_zone

PROJECT = Path(__file__).resolve().parent
KINDS = {"hypothesis", "prediction", "question", "finding", "context", "experiment"}
STATES = {"open", "emerging", "supported", "inconclusive", "contradicted", "resolved", "retired"}
CLOSED = {"resolved", "retired"}
METRICS = {
    "steps",
    "sleep_hours",
    "sleep_score",
    "stress",
    "resting_hr_bpm",
    "overnight_hrv_ms",
    "intensity_minutes",
    "busy_minutes",
    "high_c",
    "rain_mm",
    "body_battery_high",
    "body_battery_low",
    "bedtime_hour",
    "wake_hour",
    "waking_respiration",
    "sleep_respiration",
}


def directory_for(root, zone):
    identity = json.dumps(
        [str(root.resolve()), str(zone)], ensure_ascii=False, separators=(",", ":")
    )
    return PROJECT / "data/reports/research" / hashlib.sha256(identity.encode()).hexdigest()


def load(directory):
    path = directory / "notebook.json"
    if not path.exists():
        return {"version": 1, "entries": {}}
    book = json.loads(path.read_text())
    if book.get("version") != 1 or not isinstance(book.get("entries"), dict):
        raise ValueError("Unknown notebook format")
    return book


def save(directory, book):
    content = json.dumps(book, ensure_ascii=False, allow_nan=False, indent=2) + "\n"
    private_write(directory / "notebook.json", content.encode())


def iso(value):
    if not isinstance(value, str) or date.fromisoformat(value).isoformat() != value:
        raise ValueError("Invalid date")
    return value


def reference(path):
    path = path.resolve(strict=True)
    if not path.is_relative_to((PROJECT / "data/reports").resolve()) or path.suffix not in {
        ".md",
        ".json",
    }:
        raise ValueError("Use a local report")
    return {
        "file": str(path.relative_to(PROJECT)),
        "sha256": hashlib.sha256(path.read_bytes()).hexdigest(),
    }


def validate_check(check, cutoff, today):
    if check is None:
        return
    if check.get("type") == "prediction":
        if (
            set(check) != {"type", "metric", "day", "low", "high"}
            or check["metric"] not in METRICS
            or iso(check["day"]) <= max(today, cutoff)
            or not all(type(check[k]) in (float, int) for k in ("low", "high"))
            or check["low"] > check["high"]
        ):
            raise ValueError("Invalid prediction")
    elif (
        check.get("type") not in {"relationship", "change"}
        or set(check) != {"type", "x", "y", "lag", "expect"}
        or {check["x"], check["y"]} - METRICS
        or type(check["lag"]) is not int
        or not 0 <= check["lag"] <= 30
        or check["expect"] not in {"positive", "negative", "weak", "unknown"}
        or (check["type"] == "change" and not check["lag"])
    ):
        raise ValueError("Invalid relationship")


def text_field(value, limit):
    if not isinstance(value, str) or not value.strip() or len(value) > limit:
        raise ValueError("Missing or oversized field")
    return value.strip()


def revise(book, edit, today, source, origin):
    """The test and its first cutoff stay fixed. Revisions can change the interpretation."""
    allowed = {"id", "base", "kind", "title", "state", "note", "next", "review", "through", "check"}
    if set(edit) - allowed or not re.fullmatch(r"[a-z][a-z0-9-]{1,95}", edit["id"]):
        raise ValueError("Invalid edit")
    entries = book["entries"]
    key = edit["id"]
    item = entries.get(key)
    cutoff = iso(edit["through"])
    if cutoff > today or edit["state"] not in STATES:
        raise ValueError("Invalid cutoff or state")
    if item is None:
        if edit["kind"] not in KINDS:
            raise ValueError("Invalid kind")
        validate_check(edit.get("check"), cutoff, today)
        item = {
            "kind": edit["kind"],
            "title": text_field(edit["title"], 200),
            "check": edit.get("check"),
            "revisions": [],
            "checks": [],
        }
    elif any(edit.get(k, item[k]) != item[k] for k in ("title", "kind", "check")):
        raise ValueError("A changed question requires a new id")
    revs = item["revisions"]
    review = edit.get("review")
    if review is not None and not isinstance(review, str):
        raise ValueError("Invalid review date")
    if review and iso(review) < cutoff:
        raise ValueError("Invalid review date")
    if origin != "user" and not source:
        raise ValueError("Include supporting evidence")
    rev = {
        "through": cutoff,
        "origin": origin,
        "state": edit["state"],
        "note": text_field(edit["note"], 2000),
        "next": text_field(edit["next"], 600) if edit.get("next") else None,
        "review": review or None,
        "source": source,
    }
    if revs and all(revs[-1][k] == val for k, val in rev.items()):
        return False
    if (
        type(edit["base"]) is not int
        or edit["base"] != len(revs)
        or (revs and cutoff < revs[-1]["through"])
    ):
        raise ValueError("Stale revision")
    rev["recorded"] = datetime.now(UTC).isoformat()
    revs.append(rev)
    entries[key] = item
    return True


def apply(directory, edits, today, source=None, origin="agent"):
    if not isinstance(edits, list) or not edits:
        raise ValueError("Expected a nonempty array")
    with local_lock(directory, blocking=True):
        book = load(directory)
        changed = sum(revise(book, e, today, source, origin) for e in edits)
        if changed:
            save(directory, book)
        return changed


def recall(book, end):
    """Show only information available at the requested cutoff, with due items first."""
    notes = []
    for key, item in book["entries"].items():
        revs = [r for r in item["revisions"] if r["through"] <= end]
        if not revs:
            continue
        latest = revs[-1]
        checks = [c for c in item["checks"] if c["end"] <= end]
        recent = checks[-1] if checks else None
        changed = any(
            c["end"] > latest["through"]
            and c["verdict"] != "awaiting data"
            and (i == 0 or checks[i - 1]["verdict"] != c["verdict"])
            for i, c in enumerate(checks)
        )
        due = latest["state"] not in CLOSED and bool(
            changed or (latest["review"] and latest["review"] <= end)
        )
        notes.append(
            {
                "id": key,
                "base": len(revs),
                "kind": item["kind"],
                "title": item["title"],
                "due": due,
                "current": latest,
                "first": revs[0] if len(revs) > 1 else None,
                "check": item["check"],
                "latest": recent,
                "prior": checks[-2] if len(checks) > 1 else None,
            }
        )
    return sorted(notes, key=lambda n: (not n["due"], n["id"]))


def update_week(directory, report, snapshot):
    """Keep automatic evidence separate from authored revisions."""
    end = iso(report["end"])
    with local_lock(directory, blocking=True):
        book = load(directory)
        entries = book["entries"]
        # A backfill or same-cutoff rerun can replace the rolling snapshot.
        # Preserve exactly what a revision or check cited.
        blob = snapshot.read_bytes()
        permanent = directory / "evidence" / (hashlib.sha256(blob).hexdigest() + ".json")
        if not permanent.exists():
            private_write(permanent, blob)
        source = reference(permanent)
        next_date = (date.fromisoformat(end) + timedelta(days=7)).isoformat()
        for row in report.get("tracked", []):
            key = "scan-" + row["id"].replace("/", "-").replace("_", "-")
            if key in entries or any(
                i["check"]
                and i["check"]["type"] == "relationship"
                and all(i["check"][k] == row[k] for k in ("x", "y", "lag"))
                for i in entries.values()
            ):
                continue
            first = row["first"]
            revise(
                book,
                {
                    "id": key,
                    "base": 0,
                    "kind": "hypothesis",
                    "through": end,
                    "title": f"{row['x']} and {row['y']} ({row['lag']} days apart)",
                    "note": f"Initial screen ρ = {first['rho']:.2f}. Rolling comparison — {row['rolling']['status']}.",
                    "state": "emerging",
                    "review": next_date,
                    "next": "Check later pairs before drawing conclusions.",
                    "check": {
                        "type": "relationship",
                        "x": row["x"],
                        "y": row["y"],
                        "lag": row["lag"],
                        "expect": "positive" if first["rho"] > 0 else "negative",
                    },
                },
                end,
                source,
                "scan",
            )
        for trial in report.get("experiments", []):
            if not trial["finished"]:
                continue
            key = "experiment-" + trial["id"]
            note = (
                f"{trial['start']} to {trial['last']} · {trial['pairs']} weekday pairs. "
                f"Followed on {trial['followed']} of {trial['logged']} logged days. "
                f"Assigned B minus A = {trial['difference']}."
                if trial["difference"] is not None
                else f"Insufficient matching outcomes ({trial['pairs']} pairs)."
            )
            prior = entries.get(key, {}).get("revisions", [])
            if prior and (
                prior[-1]["origin"] != "experiment"
                or prior[-1]["note"] == note
                or prior[-1]["through"] >= end
            ):
                continue
            revise(
                book,
                {
                    "id": key,
                    "base": len(prior),
                    "kind": "experiment",
                    "through": end,
                    "title": f"{trial['outcome']} experiment starting {trial['start']}",
                    "state": "open",
                    "note": note,
                    "review": end,
                    "next": "Review adherence and uncertainty.",
                },
                end,
                source,
                "experiment",
            )
        for result in report.get("followUps", []):
            item = entries[result["id"]]
            if len(item["revisions"]) != result["base"]:
                continue
            checks = item["checks"]
            if checks and checks[-1]["end"] == end:
                checks[-1] = {**result, "source": source}
            elif not checks or checks[-1]["end"] < end:
                checks.append({**result, "source": source})
        if entries:
            save(directory, book)
        return recall(book, end)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["list", "history", "apply"])
    parser.add_argument("--personal-root", required=True, type=Path)
    parser.add_argument("--timezone", type=ZoneInfo)
    parser.add_argument("--evidence", type=Path)
    parser.add_argument("--origin", choices=["user", "agent"], default="agent")
    parser.add_argument("--id")
    args = parser.parse_args()
    root = args.personal_root.resolve(strict=True)
    if not (root / "archive.sqlite").is_file() or not root.is_relative_to(
        (PROJECT / "data").resolve()
    ):
        parser.error("Select a local archive under data/")
    zone = args.timezone or configured_zone(root=root)
    directory = directory_for(root, zone)
    today = datetime.now(zone).date().isoformat()
    if args.action == "apply":
        source = reference(args.evidence) if args.evidence else None
        result = {"changed": apply(directory, json.load(sys.stdin), today, source, args.origin)}
    elif args.action == "history":
        result = load(directory)["entries"][args.id]
    else:
        result = recall(load(directory), today)
    print(encode(result))


if __name__ == "__main__":
    os.umask(0o077)
    try:
        main()
    except (OSError, KeyError, TypeError, ValueError, AttributeError) as error:
        sys.exit(
            f"Notebook operation failed ({type(error).__name__}). Check the archive, evidence, fields and current revision."
        )
