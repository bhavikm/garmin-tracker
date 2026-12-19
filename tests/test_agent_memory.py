import json
from datetime import UTC, datetime
from zoneinfo import ZoneInfo

import pytest

import local_analysis
import research_memory as mem


@pytest.fixture
def local(tmp_path, monkeypatch):
    monkeypatch.setattr(mem, "PROJECT", tmp_path)
    monkeypatch.setattr(local_analysis, "PROJECT", tmp_path)
    root = tmp_path / "data/synthetic"
    root.mkdir(parents=True)
    directory = mem.directory_for(root, "UTC")
    report = tmp_path / "data/reports/test.json"
    report.parent.mkdir(parents=True)
    report.write_text("{}")
    return root, directory, report


def edit(**kw):
    return {
        "id": "sample",
        "kind": "question",
        "base": 0,
        "state": "open",
        "title": "Do late walks make a difference?",
        "note": "Compare similar days.",
        "through": "2026-04-03",
        "review": "2026-05-04",
        **kw,
    }


def test_revision_history_retains_sources_rejects_stale_edits_and_is_private(local):
    root, directory, report = local
    source = mem.reference(report)
    assert mem.apply(directory, [edit()], "2026-04-04", source) == 1
    assert mem.apply(directory, [edit()], "2026-04-04", source) == 0
    next_edit = edit(
        base=1, note="No clear pattern yet.", through="2026-04-24", state="inconclusive"
    )
    mem.apply(directory, [next_edit], "2026-04-25", source)
    with pytest.raises(ValueError):
        mem.apply(directory, [edit(id="extra"), edit(note="Stale")], "2026-05-01", source)
    book = mem.load(directory)
    assert set(book["entries"]) == {"sample"}
    assert mem.recall(book, "2026-04-02") == []
    assert mem.recall(book, "2026-04-16")[0]["current"]["state"] == "open"
    info = mem.recall(book, "2026-05-04")[0]
    assert info["due"] and info["first"]["source"] == source and info["base"] == 2
    assert info["current"]["note"] == "No clear pattern yet."
    assert (directory / "notebook.json").stat().st_mode & 0o777 == 0o600
    assert directory != mem.directory_for(root, "Australia/Melbourne")
    assert directory != mem.directory_for(root.parent, "UTC")
    with pytest.raises(ValueError):
        mem.reference(report.parent.parent / "synthetic")


def test_require_evidence_and_preserve_user_context_as_data(local):
    _, directory, report = local
    with pytest.raises(ValueError):
        mem.apply(directory, [edit()], "2026-04-03")
    mem.apply(directory, [edit(kind="context", note="<sample>")], "2026-04-03", origin="user")
    note = mem.recall(mem.load(directory), "2026-04-04")[0]
    assert note["current"]["origin"] == "user" and note["current"]["source"] is None
    with pytest.raises(ValueError):
        mem.apply(
            directory,
            [edit(base=1, kind="context", title="A different claim")],
            "2026-04-05",
            mem.reference(report),
        )


def test_no_backdated_predictions_or_changed_endpoints(local):
    _, directory, path = local
    source = mem.reference(path)
    forecast = {
        "type": "prediction",
        "metric": "steps",
        "day": "2026-04-08",
        "low": 2000,
        "high": 5000,
    }
    with pytest.raises(ValueError):
        mem.apply(directory, [edit(kind="prediction", check=forecast)], "2026-04-08", source)
    mem.apply(directory, [edit(kind="prediction", check=forecast)], "2026-04-04", source)
    with pytest.raises(ValueError):
        mem.apply(
            directory,
            [edit(kind="prediction", base=1, check={**forecast, "low": 0})],
            "2026-04-05",
            source,
        )


def test_weekly_recall_revisions_and_same_cutoff_do_not_double_count(local, monkeypatch):
    root, directory, path = local
    check = {
        "type": "relationship",
        "x": "sleep_hours",
        "y": "steps",
        "lag": 0,
        "expect": "positive",
    }
    mem.apply(
        directory, [edit(check=check, review="2026-06-01")], "2026-04-04", mem.reference(path)
    )

    def node(cmd, **kwargs):
        end = cmd[-1]
        result = {
            "id": "sample",
            "base": 1,
            "start": "2026-04-04",
            "end": end,
            "n": 35,
            "rho": -0.4,
            "verdict": "reversed",
        }
        return json.dumps(
            {"directory": str(directory), "report": {"end": end, "followUps": [result]}}
        )

    monkeypatch.setattr(local_analysis.subprocess, "check_output", node)

    def week(end):
        evidence = {"target_end": end, "warnings": []}
        local_analysis.add_research(
            root, ZoneInfo("UTC"), datetime(2026, 6, 1, tzinfo=UTC), evidence
        )
        return evidence["agent_memory"][0]

    for end in ["2026-05-10", "2026-05-10", "2026-05-17"]:
        note = week(end)
        assert note["due"] and note["latest"]["verdict"] == "reversed"
        assert note["current"]["state"] == "open"
    assert len(mem.load(directory)["entries"]["sample"]["checks"]) == 2
    assert note["prior"]["end"] == "2026-05-10"
    assert mem.reference(mem.PROJECT / note["prior"]["source"]["file"]) == note["prior"]["source"]
    mem.apply(
        directory,
        [edit(check=check, base=1, state="retired", through="2026-05-17", review=None)],
        "2026-05-18",
        mem.reference(path),
    )
    assert not week("2026-05-24")["due"]
    assert len(mem.load(directory)["entries"]["sample"]["checks"]) == 2


def test_screen_and_experiment_are_saved_once(local):
    _, directory, source = local
    tracked = {
        "id": "stress/sleep_hours/1",
        "first": {"rho": -0.44},
        "rolling": {"status": "repeated"},
        "x": "stress",
        "y": "sleep_hours",
        "lag": 1,
    }
    trial = {
        "id": "abc",
        "outcome": "steps",
        "finished": True,
        "start": "2026-02-01",
        "last": "2026-02-14",
        "pairs": 7,
        "followed": 12,
        "logged": 14,
        "difference": 220,
    }
    report = {"end": "2026-04-03", "tracked": [tracked], "experiments": [trial]}
    for _ in range(2):
        notes = mem.update_week(directory, report, source)
        assert len(notes) == 2 and all(n["base"] == 1 for n in notes)
    assert notes[0]["kind"] == "experiment"
    assert notes[1]["check"]["expect"] == "negative"
