import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  mkdirSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import I from "../../dashboard_static/insights.js";
import R from "../../dashboard_static/research.js";
import {
  changeTrial,
  followUps,
  notebook,
  weekly,
  researchRequest,
} from "../personal/research.js";

const first = "2025-01-01";
const data = Array.from({ length: 400 }, (_, i) => ({
  day: I.shift(first, i),
  sleep_hours: 5 + (i % 5),
  stress: 10 + (i < 270 ? i % 5 : 4 - (i % 5)),
  steps: (i % 10) * 900,
  overnight_hrv_ms: 50 + (i % 4),
  resting_hr_bpm: 60 - (i % 3),
}));
function temporary(t) {
  const root = mkdtempSync(join(tmpdir(), "research-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
test("day and week matches do not overlap or use future values", () => {
  for (const width of [1, 7]) {
    const end = data[250].day;
    const result = R.twins(data, end, width);
    assert.equal(result.keys.length, 5);
    assert.deepEqual(result, R.twins(data.slice(0, 251), end, width));
    const dates = result.matches.map((m) => m.day).sort();
    assert.equal(dates.length, 5);
    for (let i = 0; i < dates.length; i++)
      assert.ok(I.shift(dates[i], 3 + width) <= (dates[i + 1] || end));
  }
  const rows = structuredClone(data);
  rows[250].partial_metrics = ["sleep_hours", "stress"];
  rows[250].quality = { steps: "limited" };
  assert.equal(R.twins(rows, rows[250].day).matches.length, 0);
  const selected = R.twins(data, data[250].day).matches[0];
  const next = rows.find((r) => r.day === I.shift(selected.day, 1));
  next.partial_metrics = ["sleep_score"];
  next.sleep_score = 100;
  rows[250] = data[250];
  assert.equal(
    R.twins(rows, rows[250].day, 1, "sleep_score").matches[0].after[0],
    null,
  );
});

test("screening, new observations and direction changes stay distinct", () => {
  const rows = R.join(
    data,
    Object.fromEntries(
      data.map((r) => [r.day, { busy_minutes: r.steps / 50 }]),
    ),
  );
  const original = R.revisit(rows, rows[269].day);
  const question = (arr) => arr.find((c) => c.id === "sleep_hours/stress/0");
  assert.equal(question(original).rolling.status, "repeated");
  assert.equal(question(original).latest.n, 0);
  assert.equal(
    original.find((c) => c.id === "busy_minutes/steps/0").rolling.status,
    "repeated",
  );
  const short = R.revisit(rows, rows[280].day, original);
  assert.equal(question(short).latest.rho, null);
  const later = question(R.revisit(rows, rows[364].day, short));
  assert.equal(later.latest.verdict, "reversed");
  assert.equal(later.first.end, rows[269].day);
  assert.deepEqual(later.prior, question(short).latest);
  assert.equal(later.rolling.status, "reversed");
  assert.ok(later.latest.n <= 95);
  assert.equal(R.revisit(rows.slice(0, 25), rows[24].day).length, 0);
});

test("trial matches weekdays, excludes missing outcomes, keeps skipped assignments and hides interim effects", () => {
  const schedule = R.plan(first, 4, () => 0);
  for (let i = 0; i < 28; i++)
    if (i % 14 < 7) assert.notEqual(schedule[i].arm, schedule[i + 7].arm);
  const trial = { schedule, start: first, lag: 1, outcome: "steps" };
  const rows = schedule.map((item, i) => {
    item.log = i === 0 ? "no" : "yes";
    return {
      day: I.shift(item.day, 1),
      steps: item.arm === "A" ? 0 : 100,
      partial_metrics: i === 2 ? ["steps"] : [],
    };
  });
  const interim = R.evaluate(rows, trial, rows[26].day);
  assert.equal(interim.difference, null);
  assert.equal(interim.p, null);
  const result = R.evaluate(rows, trial, rows.at(-1).day);
  assert.equal(result.pairs, 13);
  assert.equal(result.adherentPairs, 12);
  assert.equal(result.difference, 100);
  assert.equal(result.p, 2 / 8192);
  assert.equal(result.baseline, null);
});

test("experiment writes are scoped, durable, reject future logs and preserve stopped plans", (t) => {
  const root = temporary(t);
  const edit = (action) => changeTrial(root, "UTC", action, first);
  const create = {
    action: "create",
    a: "routine A",
    b: "routine B",
    weeks: 2,
    lag: 1,
    start: first,
    outcome: "steps",
  };
  assert.throws(() => edit({ ...create, start: "2024-12-01" }));
  assert.throws(() => edit({ ...create, weeks: 1 }));
  edit(create);
  const trial = () => notebook(root, "UTC").trials[0];
  const id = trial().id;
  assert.deepEqual(notebook(root, "Australia/Melbourne").trials, []);
  assert.throws(() =>
    edit({ id, action: "log", day: I.shift(first, 1), log: "yes" }),
  );
  edit({ id, action: "log", day: first, log: "yes" });
  assert.equal(trial().schedule[0].log, "yes");
  edit({ id, action: "stop" });
  assert.equal(trial().stopped, first);
  assert.throws(() => edit({ id, action: "log", day: first, log: "no" }));
});

test("research writes require JSON, a matching origin and a custom header", async (t) => {
  const root = temporary(t);
  const res = {
    setHeader() {},
    writeHead(code) {
      this.code = code;
      return this;
    },
    end() {},
  };
  const headers = {
    origin: "http://localhost:8766",
    host: "localhost:8766",
    "content-type": "application/json",
    "x-garmin-research": "1",
  };
  for (const field of ["origin", "x-garmin-research", "content-type"]) {
    await researchRequest(
      { headers: { ...headers, [field]: "other" }, method: "POST" },
      res,
      root,
      "UTC",
    );
    assert.equal(res.code, 403);
  }
});

test("a weekly run reads the shared projection without changing the archive and ignores same-date reruns", (t) => {
  const root = temporary(t),
    dir = join(root, "memory");
  mkdirSync(dir);
  const path = join(root, "archive.sqlite"),
    db = new DatabaseSync(path);
  db.exec("CREATE TABLE samples(kind,key,fetched,display);BEGIN");
  const insert = db.prepare("INSERT INTO samples VALUES(?,?,?,?)");
  for (const row of data) {
    insert.run("daily", row.day, "2026-06-01", JSON.stringify(row));
  }
  insert.run(
    "sleep",
    data[269].day,
    data[269].day,
    JSON.stringify({ sleep_hours: 10 }),
  );
  db.exec("COMMIT");
  db.close();
  const bytes = readFileSync(path);
  const prior = weekly(root, "UTC", data[269].day, dir);
  assert.ok(!prior.day.keys.includes("sleep_hours"));
  writeFileSync(join(dir, prior.end + ".json"), JSON.stringify(prior));
  assert.deepEqual(weekly(root, "UTC", prior.end, dir), prior);
  const next = weekly(root, "UTC", data[364].day, dir);
  assert.equal(next.priorEnd, prior.end);
  assert.equal(
    next.tracked.find((q) => q.id === "sleep_hours/stress/0").latest.verdict,
    "reversed",
  );
  assert.deepEqual(bytes, readFileSync(path));
});

test("a read-only mirror cannot create an archive or alter Garmin rows", async (t) => {
  const { localStore } = await import("../personal/local-store.js");
  const root = temporary(t);
  await assert.rejects(localStore(root, { readOnly: true }));
  const original = await localStore(root);
  original.close();
  const mirror = await localStore(root, { readOnly: true });
  try {
    assert.equal(
      mirror.DB.prepare("SELECT count(*) AS n FROM samples").first().n,
      0,
    );
    assert.throws(
      () => mirror.DB.prepare("DELETE FROM samples").run(),
      /readonly/,
    );
  } finally {
    mirror.close();
  }
});

test("agent checks are independent of the predefined screen and use later observations only", () => {
  const check = {
    type: "relationship",
    x: "sleep_hours",
    y: "stress",
    lag: 0,
    expect: "positive",
  };
  const active = {
    check,
    revisions: [{ through: data[269].day, state: "emerging" }],
  };
  const entries = {
    changing: active,
    unknown: {
      ...active,
      check: { ...check, x: "busy_minutes", expect: "unknown" },
    },
    retired: { ...active, revisions: [{ through: first, state: "retired" }] },
    future: {
      ...active,
      revisions: [{ through: data[380].day, state: "open" }],
    },
    context: { check: null, revisions: [{ through: first, state: "open" }] },
  };
  assert.deepEqual(followUps(entries, data, data[269].day), []);
  const early = followUps(entries, data, data[285].day);
  assert.equal(early[0].verdict, "awaiting data");
  const results = followUps(entries, data, data[365].day);
  assert.equal(results.length, 2);
  assert.equal(results[0].verdict, "reversed");
  assert.equal(results[0].start, data[270].day);
  assert.ok(results[0].n <= 96);
  assert.equal(results[1].n, 0);
  assert.equal(results[1].verdict, "awaiting data");
  assert.deepEqual(
    followUps(entries, data.slice(270, 366), data[365].day),
    results,
  );
});

test("agent change tests require both nights and exclude partial and limited outcomes", () => {
  const rows = data
    .slice(0, 80)
    .map((r, i) => ({ ...r, overnight_hrv_ms: 40 + (i % 5) }));
  const active = {
    check: {
      type: "change",
      x: "steps",
      y: "overnight_hrv_ms",
      lag: 1,
      expect: "weak",
    },
    revisions: [{ through: first, state: "open" }],
  };
  const evaluate = () => followUps({ active }, rows, rows.at(-1).day)[0];
  const count = evaluate().n;
  rows[16].partial_metrics = ["overnight_hrv_ms"];
  rows[40].quality = { overnight_hrv_ms: "limited" };
  rows.splice(62, 1);
  assert.equal(evaluate().n, count - 6);
});

test("predictions are checked only on their stated date and missing never means a miss", () => {
  const forecast = {
    check: {
      type: "prediction",
      day: data[10].day,
      metric: "steps",
      low: 0,
      high: 10,
    },
    revisions: [{ through: first, state: "open" }],
  };
  assert.deepEqual(followUps({ forecast }, data, data[9].day), []);
  const run = (rows) => followUps({ forecast }, rows, data[20].day)[0];
  assert.equal(run(data).verdict, "within range");
  assert.equal(run(data.slice(11)).verdict, "awaiting data");
  assert.equal(
    run([{ day: data[10].day, steps: 120 }]).verdict,
    "outside range",
  );
  assert.equal(
    run([{ day: data[10].day, steps: 0, partial_metrics: ["steps"] }]).verdict,
    "awaiting data",
  );
});
