import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildDemo, demoClient, demoResponse } from "../personal/demo.js";
import { offsetDay } from "../personal/garmin.js";
import { archivePage } from "../personal/view.js";

test("demo archive builds through the real collector and projects to the dashboard", async () => {
  const dir = await mkdtemp(join(tmpdir(), "garmin-demo-"));
  const root = join(dir, "demo");
  // The collector stamps fetch times with the real clock, so the demo uses it too.
  const now = new Date();
  try {
    const { env, store, completed, today } = await buildDemo(root, { days: 30, zone: "UTC", now });
    try {
      assert.ok(completed >= 30 * 6, "every stream and date is collected");
      const page = await archivePage(env, "", now);
      assert.equal(page.range.start, offsetDay(today, -29));
      assert.equal(page.range.end, today);
      assert.ok(page.activities.length > 0);
      assert.equal(page.freshness.stale, false);
      const yesterday = page.days.find((d) => d.day === offsetDay(today, -1));
      assert.ok(yesterday.steps > 0 && yesterday.sleep_score > 0);
      // Today was fetched before it ended, so its values are flagged as partial.
      assert.ok(page.days.find((d) => d.day === today).partial_metrics.includes("steps"));
    } finally {
      store.close();
    }
    // Rebuilding replaces an earlier demo archive.
    (await buildDemo(root, { days: 3, zone: "UTC", now })).store.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("demo refuses to replace a directory it did not create", async () => {
  const dir = await mkdtemp(join(tmpdir(), "garmin-demo-"));
  try {
    await mkdir(join(dir, "personal"));
    await assert.rejects(buildDemo(join(dir, "personal"), { days: 1, zone: "UTC" }), /not a demo archive/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("demo responses are deterministic and keep missing values distinct from zero", () => {
  const a = demoResponse("daily", "2026-06-01", "2026-11-27", 400);
  assert.deepEqual(a, demoResponse("daily", "2026-06-01", "2026-11-27", 400));
  let gaps = 0;
  for (let i = 0; i < 400; i++) {
    const day = new Date(Date.UTC(2026, 10, 27) - i * 86400000).toISOString().slice(0, 10);
    if (demoResponse("sleep", day, "2026-11-27", 400) === null) gaps++;
  }
  assert.ok(gaps > 0 && gaps < 40, "a few nights have no sleep record");
});

test("demo watch sync cannot be in the future when the local date is ahead of UTC", async () => {
  const now = new Date("2026-10-01T14:20:00Z");
  const client = demoClient("2026-10-02", 10, now);
  for (const day of ["2026-10-02", "2026-10-01"]) {
    const daily = await client.read("daily", day);
    assert.ok(Date.parse(daily.lastSyncTimestampGMT + "Z") <= now.getTime());
  }
});
