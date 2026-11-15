import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { localStore, localFile } from "../personal/local-store.js";
import { DeferredJobError, seed, runOne, stmt } from "../personal/collector.js";
import { drainDaily } from "../personal/local-daily.js";
import hosted, { serve } from "../personal/worker.js";
import { garminClient, ApiFailure } from "../personal/garmin.js";
import { project } from "../personal/projection.js";
import { activityUpdates, applyUpdates, updateSql } from "../personal/reproject.js";

async function setup(t) {
  const path = await mkdtemp(join(tmpdir(), "garmin-synthetic-"));
  const store = await localStore(path);
  t.after(async () => {
    store.close();
    await rm(path, { recursive: true, force: true });
  });
  return { ...store, root: path, LOCAL: true, GARMIN_TIMEZONE: "Australia/Melbourne" };
}

test("activity pool lengths are centimetres regardless of display preference", () => {
  for (const [poolLength, unit, metres] of [
    [5000, "meter", 50], [2500, "meter", 25], [2286, "yard", 22.86],
    [5000, undefined, 50], [null, "meter", null], [undefined, "meter", null],
    [0, "meter", null], [-1, "yard", null], ["5000", "meter", null],
  ]) {
    const [activity] = project("activities", [{
      activityId: 1, startTimeLocal: "2026-10-20T10:00:00",
      activityType: { typeKey: "lap_swimming" }, poolLength,
      unitOfPoolLength: { unitKey: unit },
    }]);
    assert.equal(activity.swim.pool_length_m, metres);
  }
  assert.equal(project("activities", [{
    activityId: 1, startTimeLocal: "2026-10-20T10:00:00",
    activityType: { typeKey: "open_water_swimming" }, poolLength: 5000,
  }])[0].swim, null);
});

async function oldSwimView(t) {
  const env = await setup(t);
  await seed(env.DB, "2026-10-20", "2026-10-21");
  const swims = [
    { activityId: 42, poolLength: 5000, unitOfPoolLength: { unitKey: "meter" } },
    { activityId: 43, poolLength: 2286, unitOfPoolLength: { unitKey: "yard" } },
  ].map((a) => ({
    ...a, startTimeLocal: "2026-10-20T10:00:00",
    activityType: { typeKey: "lap_swimming" }, activityName: "Swimmer's ? pool",
    distance: 500, duration: 600,
  }));
  await runOne(env, { client: { read: async () => swims } });
  const current = stmt(env.DB, "SELECT * FROM samples WHERE kind='activities'").first();
  const wrong = JSON.parse(current.display);
  wrong[0].swim.pool_length_m = 5000;
  wrong[1].swim.pool_length_m = 2286 * 0.9144;
  stmt(env.DB, "UPDATE samples SET display=? WHERE kind='activities'", JSON.stringify(wrong)).run();
  return { env, current };
}

test("activity reprojection verifies originals, preserves archive state and is repeatable", async (t) => {
  const { env, current } = await oldSwimView(t);
  stmt(env.DB, "INSERT INTO samples VALUES('legacy_day','2026-10-19','old',NULL,?)",
    JSON.stringify({ activities: [{ swim: { source: "fit", pool_length_m: 50 } }] })).run();
  const originalPath = join(env.root, "objects", current.object);
  const original = await readFile(originalPath);
  const otherState = () => JSON.stringify(["jobs", "originals", "revisions"].map(
    (table) => env.DB.prepare("SELECT * FROM " + table).all().results));
  const before = otherState();
  const updates = await activityUpdates(env.root);
  assert.equal(updates.length, 1);
  assert.equal(JSON.parse(stmt(env.DB, "SELECT display FROM samples WHERE kind='activities'").first().display)[0].swim.pool_length_m, 5000);
  assert.equal(applyUpdates(env.root, updates), 1);
  const row = stmt(env.DB, "SELECT * FROM samples WHERE kind='activities'").first();
  assert.deepEqual(row, current);
  assert.equal(otherState(), before);
  assert.deepEqual(await readFile(originalPath), original);
  assert.equal(JSON.parse(stmt(env.DB, "SELECT display FROM samples WHERE kind='legacy_day'").first().display).activities[0].swim.pool_length_m, 50);
  assert.equal(applyUpdates(env.root, updates), 0);
  assert.deepEqual(await activityUpdates(env.root), []);
});

test("exported activity repair SQL quotes values and skips concurrently changed samples", async (t) => {
  const { env, current } = await oldSwimView(t);
  const updates = await activityUpdates(env.root);
  const sql = updateSql(updates).trim().slice(0, -1);
  // Same SQL is accepted by SQLite locally and D1 remotely, including ? and apostrophes.
  assert.equal(env.DB.prepare(sql).run().meta.changes, 1);
  assert.equal(stmt(env.DB, "SELECT display FROM samples WHERE kind='activities'").first().display, current.display);
  stmt(env.DB, "UPDATE samples SET display=?,fetched=? WHERE kind='activities'", "[]", "2026-10-22T00:00:00Z").run();
  assert.equal(applyUpdates(env.root, updates), 0);
  assert.equal(env.DB.prepare(sql).run().meta.changes, 0);
  assert.equal(stmt(env.DB, "SELECT display FROM samples WHERE kind='activities'").first().display, "[]");
});

test("activity repair refuses corrupted originals before preparing updates", async (t) => {
  const { env, current } = await oldSwimView(t);
  await writeFile(join(env.root, "objects", current.object), "[]");
  await assert.rejects(activityUpdates(env.root), /checksum mismatch/);
  assert.equal(JSON.parse(stmt(env.DB, "SELECT display FROM samples WHERE kind='activities'").first().display)[0].swim.pool_length_m, 5000);
});
test("official-only collection, original verification, gap semantics and replay", async (t) => {
  const env = await setup(t),
    day = "2026-10-20",
    now = new Date("2026-10-22T00:00:00Z");
  const client = {
    async read(kind) {
      if (kind === "activities")
        return [
          {
            activityId: 42,
            startTimeLocal: day + "T10:00:00",
            distance: 1000,
            duration: 360,
          },
        ];
      if (kind === "file") return new Response(new Uint8Array([1, 2, 3]));
      if (kind === "daily")
        return {
          calendarDate: day,
          totalSteps: 0,
          avgWakingRespirationValue: 12,
          userProfileId: 9,
        };
      return null;
    },
  };
  await seed(env.DB, day, day);
  const work = () => runOne(env, { now, client, storeFile: localFile });
  const results = await Promise.all([work(), work()]);
  assert.ok(results.every((r) => r.status === "done"));
  while ((await work()).status === "done") {}
  await seed(env.DB, day, day);
  assert.equal((await work()).status, "idle");
  const page = await (
    await serve(new Request("http://localhost/api/data"), env)
  ).json();
  assert.equal(page.days[0].steps, 0);
  assert.equal(page.days[0].sleep_hours, null);
  assert.equal(page.days[0].telemetry.stress, undefined);
  assert.equal(page.days[0].activity_list_count, 1);
  assert.equal(page.activities[0].distance_km, 1);
  assert.equal(JSON.stringify(page).includes("userProfileId"), false);
  assert.equal(
    (
      await stmt(
        env.DB,
        "SELECT count(*) AS n FROM originals WHERE bytes=3 AND object LIKE 'v1/files/%'",
      ).first()
    ).n,
    1,
  );
});
test("rate-limited day retains its previous complete data and pauses all streams", async (t) => {
  const env = await setup(t),
    day = "2026-10-20";
  await seed(env.DB, day, day);
  const ok = { read: async () => [] };
  await runOne(env, { client: ok }); // activity list
  await assert.rejects(
    runOne(env, {
      client: {
        read: async () => {
          throw new ApiFailure(429, 600);
        },
      },
    }),
    /429/,
  );
  assert.equal((await runOne(env, { client: ok })).status, "paused");
  assert.equal(
    (
      await stmt(
        env.DB,
        "SELECT display FROM samples WHERE kind='activities'",
      ).first()
    ).display,
    "[]",
  );
  assert.equal(
    (
      await stmt(
        env.DB,
        "SELECT count(*) AS n FROM jobs WHERE error IS NOT NULL AND done=0",
      ).first()
    ).n,
    1,
  );
});
test("official login supports plain bearer, refreshes once and rejects incomplete pagination", async () => {
  let tokens = 0,
    fetches = 0;
  const client = garminClient("synthetic", async (url, init) => {
    assert.equal(init.redirect, "manual");
    if (init.method === "POST") return new Response("token-" + ++tokens);
    if (++fetches === 1) return new Response(null, { status: 401 });
    return Response.json(
      Array.from({ length: 100 }, (_, i) => ({
        activityId: i + 1,
        startTimeLocal: "2026-10-20T00:00:00",
      })),
    );
  });
  await assert.rejects(
    client.read("activities", "2026-10-20"),
    /Invalid activity page/,
  );
  assert.equal(tokens, 2);
});

for (const status of [500, 504, 520]) {
  test(`Garmin HTTP ${status} preserves data and records a recoverable retry`, async (t) => {
    const env = await setup(t),
      day = "2026-10-20";
    await seed(env.DB, day, day);
    await runOne(env, { client: { read: async () => [] } });
    const prior = await stmt(
      env.DB, "SELECT * FROM samples WHERE kind='activities'",
    ).first();
    await stmt(env.DB, "UPDATE jobs SET done=0,available=0 WHERE kind='activities'").run();
    let retry;
    await assert.rejects(runOne(env, {
      client: { read: async () => { throw new ApiFailure(status); } },
    }), (error) => {
      assert.ok(error instanceof DeferredJobError);
      retry = error.details;
      assert.equal(retry.kind, "activities");
      assert.equal(retry.stage, "Garmin request");
      assert.equal(retry.httpStatus, status);
      assert.equal(retry.attempt, 2);
      return true;
    });
    assert.deepEqual(
      await stmt(env.DB, "SELECT * FROM samples WHERE kind='activities'").first(),
      prior,
    );
    const pending = await stmt(env.DB, "SELECT * FROM jobs WHERE kind='activities'").first();
    assert.equal(pending.done, 0);
    assert.equal(pending.lease, null);
    assert.equal(pending.available, Date.parse(retry.retryAt));
    assert.ok(pending.available > Date.now());
    const result = await runOne(env, {
      now: new Date(pending.available + 1), client: { read: async () => [] },
    });
    assert.deepEqual(result, { status: "done", kind: "activities" });
    const recovered = await stmt(env.DB, "SELECT done,error FROM jobs WHERE kind='activities'").first();
    assert.equal(recovered.done, 1);
    assert.equal(recovered.error, null);
    assert.equal((await stmt(env.DB, "SELECT count(*) AS n FROM originals").first()).n, 1);
  });
}

test("hosted seeding has its own tick and retries remain observable", async (t) => {
  const env = { ...await setup(t), GARMIN_PERSONAL_API_KEY: "synthetic-private-key" };
  const logs = [], errors = [];
  let requests = 0, fail = true;
  t.mock.method(console, "log", (line) => logs.push(JSON.parse(line)));
  t.mock.method(console, "error", (line) => errors.push(JSON.parse(line)));
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    requests++;
    if (init.method === "POST") return new Response("synthetic-private-token");
    return fail ? new Response(null, { status: 504 }) : Response.json({});
  });
  await hosted.scheduled({}, env);
  assert.equal(requests, 0);
  assert.deepEqual(logs, [{ status: "seeded" }]);
  assert.equal((await stmt(env.DB, "SELECT count(*) AS n FROM jobs").first()).n, 42);
  await assert.rejects(hosted.scheduled({}, env), DeferredJobError);
  assert.equal(errors[0].status, "retry_scheduled");
  assert.equal(errors[0].kind, "activities");
  assert.equal(errors[0].httpStatus, 504);
  assert.equal(errors[0].attempt, 1);
  assert.equal(JSON.stringify(errors).includes("synthetic-private"), false);
  fail = false;
  await hosted.scheduled({}, env);
  assert.deepEqual(logs.at(-1), { status: "done", kind: "daily" });
  assert.equal((await stmt(env.DB, "SELECT done FROM jobs WHERE kind='activities' ORDER BY key DESC LIMIT 1").first()).done, 0);
});

test("first run, missed schedules, and bounded history filling", async (t) => {
  const { seedRecent, seedBackfill } = await import("../personal/collector.js");
  const env = await setup(t),
    start = new Date("2026-10-01T12:00:00Z"),
    later = new Date("2026-10-20T12:00:00Z");
  await seedRecent(env, start);
  await seedRecent(env, start);
  assert.equal(
    (await stmt(env.DB, "SELECT count(*) AS n FROM jobs").first()).n,
    42,
  );
  await seedRecent(env, later);
  await seedBackfill(env, later);
  assert.equal(
    (
      await stmt(
        env.DB,
        "SELECT count(*) AS n FROM jobs WHERE key='2026-10-02'",
      ).first()
    ).n,
    6,
  );
  assert.equal(
    (
      await stmt(
        env.DB,
        "SELECT count(*) AS n FROM jobs WHERE key='2026-10-03'",
      ).first()
    ).n,
    0,
  );
});

test("missing credentials block every hosted path", async () => {
  const { default: worker } = await import("../personal/worker.js");
  for (const path of [
    "/",
    "/api/data",
    "/api/data?after=2026-09-01",
    "/app.js",
    "/v1/json/test",
  ])
    assert.equal(
      (await worker.fetch(new Request("https://test.invalid" + path), {}))
        .status,
      403,
    );
});

test("legacy history retains gaps and detail while official streams take precedence", async (t) => {
  const env = await setup(t);
  const { archivePage } = await import("../personal/view.js");
  const day = "2026-10-20";
  const historical = {
    day: { day, steps: 20, overnight_hrv_ms: null, training_load: 100,
      sources: {steps: "export", training_load: "api"}, partial_metrics: ["steps"],
      quality: {steps: "partial"}, methods: {}, telemetry: {stress: {usable: 8}} },
    activities: [{id: "1", day, name: "old"}], hourly: [{day,hour:1}], fitness: [{day,value:50}],
  };
  await stmt(env.DB,"INSERT INTO samples VALUES('legacy_day',?,'2026-10-21T01:00:00Z',NULL,?)",day,JSON.stringify(historical)).run();
  await stmt(env.DB,"INSERT INTO samples VALUES('legacy_archive','archive','2026-10-21T01:00:00Z',NULL,?)",JSON.stringify({method_changes: ["preserved"]})).run();
  await stmt(env.DB,"INSERT INTO samples VALUES('daily',?,'2026-10-21T02:00:00Z',NULL,?)",day,JSON.stringify({steps:0,resting_hr_bpm:null})).run();
  await stmt(env.DB,"INSERT INTO samples VALUES('activities',?,'2026-10-21T02:00:00Z',NULL,'[]')",day).run();
  const result = await archivePage(env,"",new Date("2026-10-22T00:00:00Z"));
  assert.equal(result.days[0].steps,0);
  assert.equal(result.days[0].overnight_hrv_ms,null);
  assert.equal(result.days[0].training_load,100);
  assert.deepEqual(result.days[0].partial_metrics,[]);
  assert.equal(result.days[0].sources.steps,"api");
  assert.deepEqual(result.activities,[]);
  assert.equal(result.hourly.length,1);
  assert.equal(result.fitness.length,1);
  assert.deepEqual(result.range,{start:day,end:day});
  assert.equal(result.freshness.stale,true); // Imported history cannot refresh collection freshness.
  assert.deepEqual(result.method_changes,["preserved"]);
});

test("daily run retries a transient failure after finishing other ready jobs", async (t) => {
  const env = await setup(t);
  const day = "2026-10-20";
  await seed(env.DB, day, day);
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(day) });
  const calls = [],
    waits = [];
  const client = {
    async read(kind) {
      calls.push(kind);
      if (calls.length === 1) throw new ApiFailure(503);
      return kind === "activities" ? [] : null;
    },
  };
  const completed = await drainDaily(env, { client }, async (ms) => {
    waits.push(ms);
    t.mock.timers.tick(ms);
  });
  assert.equal(completed, 6);
  assert.deepEqual(waits, [120000]);
  assert.equal(calls[0], calls.at(-1));
  assert.equal(new Set(calls.slice(0, -1)).size, 6);
});

for (const [label, code, retryAfter, expectedWaits] of [
  ["long rate limit", 429, 1800, []],
  ["repeated server error", 503, 0, [120000, 240000]],
]) {
  test("daily run preserves pending work after " + label, async (t) => {
    const env = await setup(t);
    const day = "2026-10-20";
    await stmt(
      env.DB,
      "INSERT INTO jobs(kind,key,cycle) VALUES('daily',?,?)",
      day,
      day,
    ).run();
    t.mock.timers.enable({ apis: ["Date"], now: Date.parse(day) });
    const waits = [];
    const completed = await drainDaily(
      env,
      {
        client: {
          read() {
            throw new ApiFailure(code, retryAfter);
          },
        },
      },
      async (ms) => {
        waits.push(ms);
        t.mock.timers.tick(ms);
      },
    );
    assert.equal(completed, 0);
    assert.deepEqual(waits, expectedWaits);
    const job = await stmt(env.DB, "SELECT done,available FROM jobs").first();
    assert.equal(job.done, 0);
    assert.ok(job.available > Date.now());
  });
}
