const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
  currentCloudSnapshot,
  buildOverview,
  canPrepareHourly,
} = require("../dashboard_static/summary.js");

test("imported historical metadata cannot enable preparation in either Personal API mode", () => {
  const history = { available: true, files: 0 };
  for (const mode of ["local", "cloud"]) {
    assert.equal(canPrepareHourly({
      provider: "personal",
      delivery: { mode },
      hourly_history: history,
    }), false);
  }
  assert.deepEqual(history, { available: true, files: 0 });
});

test("the historical local viewer can still prepare an available unprocessed export", () => {
  const payload = { hourly_history: { available: true, files: 0 } };
  assert.equal(canPrepareHourly(payload), true);
  assert.equal(canPrepareHourly({ ...payload, delivery: { mode: "cloud" } }), false);
  assert.equal(canPrepareHourly({ hourly_history: { available: true, files: 12 } }), false);
  assert.equal(canPrepareHourly({ hourly_history: { available: false, files: 0 } }), false);
  assert.equal(canPrepareHourly({}), false);
  assert.equal(canPrepareHourly(null), false);
});

test("cloud snapshot uses viewing date and ages stale evidence without changing measurements", () => {
  const original = {
    today: "2026-10-20",
    timezone: "Australia/Melbourne",
    delivery: { mode: "cloud", published_at: "2026-10-20T01:00:00Z" },
    freshness: {
      checked_at: "2026-10-20T01:00:00Z",
      cloud_last_success_at: "2026-10-20T00:00:00Z",
      stale: false,
    },
    days: [{ day: "2026-10-19", steps: 0 }],
    metrics: [{ key: "steps", source_kind: "daily" }],
    warnings: [],
  };
  const snapshot = structuredClone(original);
  const result = currentCloudSnapshot(original, "2026-10-22T14:30:00Z");
  assert.equal(result.today, "2026-10-23");
  assert.equal(result.freshness.stale, true);
  assert.equal(result.freshness.publication_stale, true);
  assert.equal(result.freshness.cloud_success_age_hours, 62.5);
  assert.equal(result.freshness.checked_at, original.freshness.checked_at);
  assert.equal(buildOverview(result, "2026-10-22")[0].latest, null);
  assert.equal(result.days[0].steps, 0);
  assert.deepEqual(original, snapshot);
  assert.equal(result.warnings.length, 2);
});

test("fresh cloud snapshot and local dashboard preserve their respective semantics", () => {
  const local = { today: "2026-10-01" };
  assert.equal(currentCloudSnapshot(local, null), local);
  const cloud = {
    ...local,
    delivery: { mode: "cloud", published_at: "2026-10-03T15:30:00Z" },
    freshness: { cloud_last_success_at: "2026-10-03T15:00:00Z" },
    warnings: [],
  };
  const result = currentCloudSnapshot(cloud, "2026-10-03T16:30:00Z");
  assert.equal(result.today, "2026-10-04"); // Melbourne DST transition.
  assert.equal(result.freshness.stale, false);
  assert.equal(result.freshness.publication_stale, false);
  assert.throws(() => currentCloudSnapshot(cloud, "invalid"));
  assert.throws(() => currentCloudSnapshot(cloud, null));
});
