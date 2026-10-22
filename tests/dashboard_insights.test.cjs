const test = require("node:test");
const assert = require("node:assert/strict");
const I = require("../dashboard_static/insights.js");
const S = require("../dashboard_static/summary.js");
const series = (start, n, value, key = "steps") =>
  Array.from({ length: n }, (_, i) => ({
    day: I.shift(start, i),
    [key]: typeof value === "function" ? value(i) : value,
    sources: { [key]: "export" },
  }));

test("comparison uses medians, observed ranges, equal windows and true zero", () => {
  const rows = [
    ...series("2026-09-01", 28, 0),
    ...series("2026-09-29", 28, (i) => (i === 27 ? 99999 : 1000)),
  ];
  const c = I.compare(rows, "steps", "2026-09-29", "2026-10-26", "previous");
  assert.equal(c.delta, 1000);
  assert.equal(c.target.n, 28);
  assert.equal(c.reference.n, 28);
  assert.equal(c.target.p25, 1000);
  assert.equal(c.references[0].start, "2026-09-01");
});

test("comparisons exclude partial, limited and filtered rows, but count unknown wear", () => {
  const rows = [
    ...series("2025-09-01", 30, 100),
    ...series("2026-09-01", 30, 200),
  ];
  rows[0].partial_metrics = ["steps"];
  rows[1].quality = { steps: "limited" };
  rows[2].sources.steps = "api";
  const c = I.compare(rows, "steps", "2026-09-01", "2026-09-30", "year", {
    source: "export",
  });
  assert.equal(c.reference.n, 27);
  assert.equal(c.reference.unknown, 27);
  assert.equal(c.delta, 100);
  assert.equal(I.coverage({ steps: 0 }, "steps"), "unknown");
  assert.equal(I.coverage({ steps: null }, "steps"), "missing");
});

test("seasonal comparison requires two adequate nonoverlapping years and weights years equally", () => {
  const rows = [
    ...series("2026-09-01", 28, 1000),
    ...series("2025-09-01", 28, 100),
    ...series("2024-09-01", 20, 300),
  ];
  const c = I.compare(rows, "steps", "2026-09-01", "2026-09-28", "seasonal");
  assert.equal(c.reference.median, 200);
  assert.equal(c.reference.n, 48);
  assert.equal(c.delta, 800);
  assert.equal(
    I.compare(
      rows.slice(0, 56),
      "steps",
      "2026-09-01",
      "2026-09-28",
      "seasonal",
    ).comparable,
    false,
  );
  assert.equal(
    I.compare(rows, "steps", "2024-01-01", "2026-10-01", "year").comparable,
    false,
  );
  assert.equal(I.previousYear("2024-02-29", 1), "2023-02-28");
});

test("insufficient target coverage and changed measurement methods suppress deltas", () => {
  const rows = [
    ...series("2025-09-01", 28, 10),
    ...series("2026-09-01", 28, 20),
  ];
  rows[0].methods = { steps: "v1" };
  rows[30].methods = { steps: "v2" };
  assert.match(
    I.compare(rows, "steps", "2026-09-01", "2026-09-28", "year").reason,
    /methods/,
  );
  assert.equal(
    I.compare(rows.slice(0, 40), "steps", "2026-09-01", "2026-09-28", "year")
      .comparable,
    false,
  );
});

test("what changed requires a persistent shift, not one weekly spike", () => {
  const rows = [
    ...series("2025-09-01", 28, 5000),
    ...series("2026-09-01", 28, 7000),
  ];
  assert.equal(I.changes(rows, "2026-09-28")[0].persistent, 4);
  rows.slice(28, 49).forEach((r) => (r.steps = 5000));
  assert.equal(I.changes(rows, "2026-09-28").length, 0);
});

test("sleep regularity preserves midnight continuity and duration denominator", () => {
  const rows = Array.from({ length: 8 }, (_, i) => ({
    sleep_hours: i < 2 ? 6 : 8,
    bedtime_hour: i % 2 ? 24.5 : 23.5,
    wake_hour: 7,
  }));
  rows.push({ sleep_hours: null, bedtime_hour: null });
  const result = I.sleepHabits(rows, 7);
  assert.equal(result.n, 8);
  assert.equal(result.below, 2);
  assert.equal(result.bedtime, 24);
  assert.equal(result.spread, 60);
});

test("completed Monday–Sunday intensity never extrapolates gaps or drops real zeros", () => {
  const rows = series("2026-09-28", 8, 0, "moderate_minutes").map((r) => ({
    ...r,
    vigorous_minutes: 10,
  }));
  let w = I.weeklyIntensity(rows, "2026-10-06", 1)[0];
  assert.equal(w.start, "2026-09-28");
  assert.equal(w.end, "2026-10-04");
  assert.equal(w.weighted, 140);
  assert.equal(w.complete, true);
  rows[2].vigorous_minutes = null;
  w = I.weeklyIntensity(rows, "2026-10-06", 1)[0];
  assert.equal(w.n, 6);
  assert.equal(w.complete, false);
  assert.equal(w.weighted, 120);
});

test("lag pairs exact calendar days, never the previous available row", () => {
  const rows = [
    { day: "2026-10-01", steps: 50 },
    { day: "2026-10-03", steps: 200, stress: 1 },
    { day: "2026-10-04", stress: 2 },
  ];
  const r = I.relationship(
    rows,
    "steps",
    "stress",
    "2026-10-03",
    "2026-10-04",
    1,
  );
  assert.deepEqual(r.pairs, [
    { day: "2026-10-04", xDay: "2026-10-03", x: 200, y: 2 },
  ]);
  assert.equal(r.rho, null);
});

test("rank association handles ties, minimum count and monthly centering", () => {
  const rows = series("2026-08-01", 62, (i) => Math.floor(i / 2)).map((r) => ({
    ...r,
    stress: r.steps * 2,
  }));
  const raw = I.relationship(
    rows,
    "steps",
    "stress",
    "2026-08-01",
    "2026-10-01",
  );
  assert.ok(Math.abs(raw.rho - 1) < 1e-10);
  const centered = I.relationship(
    rows,
    "steps",
    "stress",
    "2026-08-01",
    "2026-10-01",
    0,
    "month",
  );
  assert.equal(centered.n, 61); // October has fewer than five pairs.
  assert.equal(centered.pairs[0].rawX, 0);
  assert.ok(Math.abs(centered.rho - 1) < 1e-10);
  assert.equal(
    I.relationship(rows, "steps", "stress", "2026-08-01", "2026-08-29").rho,
    null,
  );
});

test("overview averages exclude known limited coverage without hiding stored values", () => {
  const archive = {
    metrics: [{ key: "steps" }],
    days: [{ day: "2026-10-01", steps: 9999, quality: { steps: "limited" } }],
    activities: [],
  };
  const entry = S.buildOverview(archive, "2026-10-01")[0];
  assert.equal(entry.latest, 9999);
  assert.equal(entry.week.n, 0);
});
