const test = require("node:test");
const assert = require("node:assert/strict");
const {
  ACTIVITY_METRICS,
  buildOverview,
  activityDays,
  lastNight,
  movedEnd,
  reopenedView,
} = require("../dashboard_static/summary.js");

const metrics = [
  ["steps", "daily"],
  ["resting_hr_bpm", "daily"],
  ["stress", "daily"],
  ["sleep_hours", "sleep"],
  ["sleep_score", "sleep"],
  ["overnight_hrv_ms", "hrv"],
  ["body_battery_high", "daily"],
  ["body_battery_low", "daily"],
  ["waking_respiration", "respiration"],
  ["sleep_respiration", "respiration"],
].map(([key, source_kind]) => ({ key, source_kind }));
const anchor = "2026-10-05";
const archive = (days = [], activities = []) => ({ metrics, days, activities });
const tile = (data, key = "steps", day = anchor) =>
  buildOverview(data, day).find((entry) => entry.metric.key === key);
const activity = (id, day, overrides = {}) => ({
  id,
  day,
  source: "api",
  distance_km: 2,
  duration_minutes: 20,
  ...overrides,
});
const list = (day, count, partial = false) => ({
  day,
  activity_list_fetched: true,
  activity_list_count: count,
  activity_list_partial: partial,
});

test("overview includes 10 health and 3 activity metrics, all anchored to the requested day", () => {
  const data = archive([{ day: "2026-10-04", steps: 1200 }]);
  const result = buildOverview(data, anchor);
  assert.equal(result.length, 13);
  assert.ok(result.every((entry) => entry.day === anchor));
  assert.equal(tile(data).latest, null); // Never silently substitute an older observation.
  assert.equal(tile(data).points.length, 7);
  assert.deepEqual(
    ACTIVITY_METRICS.map((metric) => metric.key),
    ["activity_count", "activity_distance_km", "activity_duration_minutes"],
  );
});

test("inclusive 7/28-day means use calendar windows and retain true zeros", () => {
  const data = archive([
    { day: "2026-09-07", steps: 9000 }, // Outside 28 days.
    { day: "2026-09-08", steps: 30 },
    { day: "2026-09-28", steps: 30 }, // Outside 7 days.
    { day: "2026-09-29", steps: 10 },
    { day: "2026-10-05", steps: 0 },
    { day: "2026-10-06", steps: 9000 }, // After anchor.
  ]);
  const result = tile(data);
  assert.equal(result.latest, 0);
  assert.deepEqual(result.week, { mean: 5, n: 2, expected: 7 });
  assert.deepEqual(result.month, { mean: 17.5, n: 4, expected: 28 });
  assert.deepEqual(
    result.points.map((point) => point.value),
    [10, null, null, null, null, null, 0],
  );
});

test("partial observations stay in latest and sparkline but are excluded per metric from means", () => {
  const data = archive([
    { day: "2026-10-04", steps: 10, sleep_hours: 6, partial_metrics: [] },
    { day: anchor, steps: 90, sleep_hours: 8, partial_metrics: ["steps"] },
  ]);
  const steps = tile(data);
  assert.equal(steps.latest, 90);
  assert.equal(steps.latestPartial, true);
  assert.deepEqual(steps.week, { mean: 10, n: 1, expected: 7 });
  assert.deepEqual(steps.points.at(-1), {
    day: anchor,
    value: 90,
    partial: true,
  });
  assert.equal(tile(data, "sleep_hours").week.mean, 7);
  assert.equal(tile(data, "sleep_hours").latestPartial, false);
});

test("missing, sentinel, nonfinite and string values remain absent", () => {
  const data = archive([
    { day: "2026-09-29", steps: -1 },
    { day: "2026-09-30", steps: "100" },
    { day: "2026-10-01", steps: NaN },
    { day: "2026-10-02", steps: Infinity },
    { day: "2026-10-03", steps: false },
    {
      day: anchor,
      steps: null,
      resting_hr_bpm: 0,
      stress: 0,
      sleep_score: 101,
    },
  ]);
  assert.deepEqual(tile(data).week, { mean: null, n: 0, expected: 7 });
  assert.equal(tile(data, "resting_hr_bpm").latest, null);
  assert.equal(tile(data, "sleep_score").latest, null);
  assert.equal(tile(data, "stress").latest, 0);
});

test("date windows preserve DST and year/leap boundaries without local timezone arithmetic", () => {
  const result = tile(archive(), "steps", "2024-03-02");
  assert.deepEqual(
    result.points.map((row) => row.day),
    [
      "2024-02-25",
      "2024-02-26",
      "2024-02-27",
      "2024-02-28",
      "2024-02-29",
      "2024-03-01",
      "2024-03-02",
    ],
  );
  assert.equal(
    tile(archive(), "steps", "2026-01-02").points[0].day,
    "2025-12-27",
  );
  assert.equal(
    tile(archive(), "steps", "2026-10-05").points[0].day,
    "2026-09-29",
  );
  for (const bad of ["2026-02-30", "2026-1-02", "not-a-date", null]) {
    assert.throws(() => buildOverview(archive(), bad), RangeError);
  }
});

test("activity days distinguish confirmed empty API lists from unknown coverage", () => {
  const data = archive([
    { day: "2026-10-01" },
    list("2026-10-02", 0),
    list("2026-10-03", 2),
    { day: "2026-10-04", activity_list_fetched: false, activity_list_count: 0 },
  ]);
  assert.deepEqual(
    activityDays(data).map((row) => row.activity_count),
    [null, 0, null, null],
  );
  for (const row of activityDays(data)) {
    assert.equal(row.activity_distance_km, row.activity_count);
    assert.equal(row.activity_duration_minutes, row.activity_count);
  }
  assert.equal(activityDays(data, "api")[1].activity_count, 0);
  assert.equal(activityDays(data, "export")[1].activity_count, null);
});

test("activities include activity-only dates and deduplicate IDs with API precedence", () => {
  const data = archive(
    [],
    [
      activity("a", "2026-10-01", { source: "export", distance_km: 50 }),
      activity("a", "2026-10-01", { distance_km: 3 }),
      activity("a", "2026-10-01", { distance_km: 3 }),
      activity(null, "2026-10-01", { distance_km: 1 }),
      activity(undefined, "2026-10-01", { distance_km: 1 }),
      activity("invalid", "2026-02-30"),
    ],
  );
  const rows = activityDays(data);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].activity_count, 3);
  assert.equal(rows[0].activity_distance_km, 5);
  assert.equal(rows[0].activity_duration_minutes, 60);
  assert.deepEqual(rows[0].partial_metrics, []);
  assert.equal(activityDays(data, "export")[0].activity_count, null);
});

test("nonempty activity totals require every archived record to have a valid value", () => {
  const data = archive(
    [],
    [
      activity("a", anchor, { distance_km: 2, duration_minutes: 0 }),
      activity("b", anchor, { distance_km: null, duration_minutes: 5 }),
    ],
  );
  const row = activityDays(data)[0];
  assert.equal(row.activity_count, 2);
  assert.equal(row.activity_distance_km, null);
  assert.equal(row.activity_duration_minutes, 5);
  assert.equal(row.sources.activity_distance_km, undefined);
});

test("activity partial flags reflect list timing and missing archived activities", () => {
  const data = archive(
    [list("2026-10-04", 2), list(anchor, 0, true)],
    [activity("a", "2026-10-04")],
  );
  const [incomplete, unfinished] = activityDays(data);
  const keys = ACTIVITY_METRICS.map((metric) => metric.key);
  assert.deepEqual(incomplete.partial_metrics, keys);
  assert.deepEqual(unfinished.partial_metrics, keys);
  assert.equal(incomplete.activity_count, 1);
  assert.equal(unfinished.activity_count, 0);
  const result = tile(data, "activity_count");
  assert.equal(result.latest, 0);
  assert.equal(result.latestPartial, true);
  assert.deepEqual(result.week, { mean: null, n: 0, expected: 7 });
});

test("source filtering never invents zero for omitted activity records", () => {
  const data = archive(
    [list(anchor, 1)],
    [activity("a", anchor, { source: "export" })],
  );
  assert.equal(activityDays(data, "all")[0].activity_count, 1);
  assert.equal(activityDays(data, "export")[0].activity_count, 1);
  assert.equal(activityDays(data, "api")[0].activity_count, null);
  const emptyList = archive([list(anchor, 0)], data.activities);
  assert.equal(activityDays(emptyList, "api")[0].activity_count, 0);
  assert.equal(activityDays(emptyList, "all")[0].activity_count, 1);
  assert.throws(() => activityDays(data, "unknown"), RangeError);
});

test("mixed-source activity totals show provenance and source slices keep their own totals", () => {
  const data = archive(
    [list(anchor, 2)],
    [
      activity("a", anchor, { source: "export", distance_km: 1 }),
      activity("b", anchor, { distance_km: 3 }),
    ],
  );
  const all = activityDays(data)[0];
  assert.equal(all.activity_distance_km, 4);
  assert.equal(all.sources.activity_count, "mixed");
  assert.equal(activityDays(data, "api")[0].activity_distance_km, 3);
  assert.equal(activityDays(data, "export")[0].activity_distance_km, 1);
  assert.deepEqual(activityDays(data, "api")[0].partial_metrics, []);
});

test("activity averages include observed zero days, omit gaps, and retain calendar spark gaps", () => {
  const data = archive(
    [list("2026-10-03", 0), { day: "2026-10-04" }],
    [activity("a", anchor), activity("b", anchor)],
  );
  const result = tile(data, "activity_count");
  assert.deepEqual(result.week, { mean: 1, n: 2, expected: 7 });
  assert.deepEqual(
    result.points.map((row) => row.value),
    [null, null, null, null, 0, null, 2],
  );
});

test("summary calculations never mutate input", () => {
  const data = archive([list(anchor, 1)], [activity("a", anchor)]);
  const before = JSON.stringify(data);
  buildOverview(data, anchor);
  activityDays(data, "api");
  assert.equal(JSON.stringify(data), before);
});

test("last night uses today's row, keeps gaps and leaves averages ending yesterday", () => {
  const data = {
    ...archive([
      { day: "2026-10-04", sleep_hours: 6 },
      { day: "2026-10-05", sleep_hours: 8 },
      { day: "2026-10-06", sleep_hours: 7.5, sleep_score: 0, partial_metrics: ["sleep_hours"] },
    ]),
    today: "2026-10-06",
  };
  const overview = buildOverview(data, anchor);
  const night = lastNight(data, overview);
  assert.equal(night.day, "2026-10-06");
  assert.equal(night.recorded, true);
  assert.deepEqual(night.readings.map((r) => r.value), [7.5, 0, null]);
  assert.equal(night.readings[0].usual.mean, 7);
  assert.equal(night.readings[0].usual.n, 2);
  // An older night is never shown as last night.
  assert.equal(lastNight({ ...data, today: "2026-10-07" }, overview).recorded, false);
  assert.equal(lastNight({ ...data, today: undefined }, overview), null);
});

test("rolling views reopen on the newest days and custom ranges keep their dates", () => {
  const dates = { start: "2026-10-29", end: "2026-11-27" };
  assert.deepEqual(reopenedView({ period: "month", metric: "steps", ...dates }), {
    period: "month",
    metric: "steps",
  });
  assert.deepEqual(reopenedView({ period: "custom", ...dates }), { period: "custom", ...dates });
  assert.equal(reopenedView(null), null);
});

test("an open page moves with a new day only from the newest rolling views", () => {
  const moved = (view) => movedEnd({ period: "week", ...view }, "2026-10-05", "2026-10-06");
  assert.equal(moved({ end: "2026-10-04" }), "2026-10-05");
  assert.equal(moved({ end: "2026-10-05" }), "2026-10-06");
  assert.equal(moved({ end: "2026-09-20" }), null);
  assert.equal(moved({ end: "2026-10-04", period: "custom" }), null);
  assert.equal(movedEnd({ period: "week", end: "2026-10-04" }, "2026-10-05", "2026-10-05"), null);
});
