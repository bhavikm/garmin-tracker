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
  stmt(env.DB,"INSERT INTO jobs(kind,key,cycle) VALUES('activities','2026-10-20','2026-10-21')").run();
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
  const ok = { read: async kind => kind === "daily" ? {totalSteps: 1} : [] };
  await runOne(env, { client: ok }); // daily summary
  await runOne(env, { client: ok }); // activity list
  stmt(env.DB, "UPDATE jobs SET done=0 WHERE kind='activities'").run();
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
    stmt(env.DB,"INSERT INTO jobs(kind,key,cycle) VALUES('activities',?,?)",day,day).run();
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
    return fail ? new Response(null, { status: 504 }) : Response.json([]);
  });
  await hosted.scheduled({}, env);
  assert.equal(requests, 0);
  assert.deepEqual(logs, [{ status: "seeded" }]);
  assert.equal((await stmt(env.DB, "SELECT count(*) AS n FROM jobs").first()).n, 42);
  await assert.rejects(hosted.scheduled({}, env), DeferredJobError);
  assert.equal(errors[0].status, "retry_scheduled");
  assert.equal(errors[0].kind, "daily");
  assert.equal(errors[0].httpStatus, 504);
  assert.equal(errors[0].attempt, 1);
  assert.equal(JSON.stringify(errors).includes("synthetic-private"), false);
  fail = false;
  await hosted.scheduled({}, env);
  assert.deepEqual(logs.at(-1), { status: "done", kind: "activities" });
  assert.equal((await stmt(env.DB, "SELECT done FROM jobs WHERE kind='daily' ORDER BY key DESC LIMIT 1").first()).done, 0);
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

for (const gap of [6, 7, 8, 10]) {
  test(`local catch-up after ${gap} days settles the last partial day and resumes history`, async (t) => {
    const { seedRecent, seedBackfill } =
      await import("../personal/collector.js");
    const { offsetDay } = await import("../personal/garmin.js");
    const env = { ...(await setup(t)), GARMIN_HISTORY_START: "2026-08-01" };
    const start = "2026-10-01";
    const client = {
      read: async (kind) => (kind === "activities" ? [] : { totalSteps: 0 }),
    };
    for (const n of [0, ...Array.from({ length: 6 }, (_, i) => gap + i)]) {
      const now = new Date(offsetDay(start, n) + "T04:00:00Z");
      await seedRecent(env, now);
      await seedBackfill(env, now);
      while ((await runOne(env, { client, now })).status === "done") {}
    }
    assert.equal(
      stmt(
        env.DB,
        "SELECT count(*) n FROM settings WHERE key LIKE 'catchup%'",
      ).first().n,
      0,
    );
    assert.ok(
      stmt(env.DB, "SELECT value FROM settings WHERE key='backfill'").first()
        .value < "2026-09-23",
    );
    assert.equal(
      stmt(
        env.DB,
        "SELECT count(*) n FROM jobs WHERE key>=? AND key<? AND cycle>key AND done=1",
        start,
        offsetDay(start, gap),
      ).first().n,
      gap * 6,
    );
  });
}

test("empty and damaged activity files recover without publishing invalid files", async (t) => {
  const { localVerify } = await import("../personal/local-store.js");
  const env = await setup(t);
  stmt(
    env.DB,
    "INSERT INTO jobs(kind,key,cycle) VALUES('file','13','2026-10-01')",
  ).run();
  let calls = 0;
  const client = {
    read: async () => new Response(++calls === 1 ? "" : "valid"),
  };
  const run = () =>
    runOne(env, { client, storeFile: localFile, checkFile: localVerify });
  await assert.rejects(run(), /empty response/);
  assert.equal(stmt(env.DB, "SELECT count(*) n FROM originals").first().n, 0);
  stmt(env.DB, "UPDATE jobs SET available=0").run();
  await run();
  const { object } = stmt(
    env.DB,
    "SELECT object FROM samples WHERE kind='file_download'",
  ).first();
  await writeFile(join(env.root, "objects", object), "wrong");
  await assert.rejects(run(), /verification failed/);
  assert.equal(
    stmt(env.DB, "SELECT done FROM jobs WHERE kind='file'").first().done,
    0,
  );
  assert.equal(
    stmt(env.DB, "SELECT count(*) n FROM samples WHERE kind='file'").first().n,
    0,
  );
  stmt(env.DB, "UPDATE jobs SET available=0").run();
  await run();
  await run();
  assert.equal(calls, 3);
  assert.notEqual(
    stmt(env.DB, "SELECT object FROM samples WHERE kind='file'").first().object,
    object,
  );
  assert.equal(
    stmt(env.DB, "SELECT count(*) n FROM jobs WHERE error IS NOT NULL").first()
      .n,
    0,
  );
});

test("a new client with another profile cannot write an activity list, including on upgrade", async (t) => {
  const env = await setup(t);
  const day = "2026-10-01";
  stmt(
    env.DB,
    "INSERT INTO jobs(kind,key,cycle) VALUES('daily',?,?)",
    day,
    day,
  ).run();
  await runOne(env, {
    client: { read: async () => ({ userProfileId: 11, totalSteps: 0 }) },
  });
  assert.equal(
    stmt(
      env.DB,
      "SELECT length(value) n FROM settings WHERE key='owner_sha256'",
    ).first().n,
    64,
  );
  stmt(env.DB, "DELETE FROM settings WHERE key='owner_sha256'").run();
  stmt(
    env.DB,
    "INSERT INTO jobs(kind,key,cycle) VALUES('activities',?,?)",
    day,
    day,
  ).run();
  const calls = [];
  await assert.rejects(
    runOne(env, {
      client: {
        read: async (kind) => {
          calls.push(kind);
          return { userProfileId: 22 };
        },
      },
    }),
    /account mismatch/,
  );
  assert.deepEqual(calls, ["daily"]);
  assert.equal(stmt(env.DB, "SELECT count(*) n FROM samples").first().n, 1);
});

test("a recent null response cannot refresh the archive but zero steps can", async (t) => {
  const env = await setup(t);
  const { archivePage } = await import("../personal/view.js");
  const now = new Date("2026-10-01T03:00:00Z");
  const sql =
    "INSERT OR REPLACE INTO samples VALUES('daily','2026-10-01',?,NULL,?)";
  for (const [raw, stale] of [
    [null, true],
    [{ totalSteps: 0 }, false],
  ]) {
    stmt(
      env.DB,
      sql,
      now.toISOString(),
      JSON.stringify(project("daily", raw)),
    ).run();
    const { freshness } = await archivePage(env, "", now);
    assert.equal(freshness.stale, stale);
    assert.equal(freshness.last_daily_fetch_at, now.toISOString());
  }
});

test("newest 35 dates first with complete backwards pagination and indexed coverage", async (t) => {
  const env = await setup(t);
  const { offsetDay } = await import("../personal/garmin.js");
  const dates = Array.from({ length: 73 }, (_, i) =>
    offsetDay("2026-01-01", i),
  );
  for (const day of dates) {
    stmt(
      env.DB,
      "INSERT INTO samples VALUES('daily',?,?,NULL,?)",
      day,
      day + "T04:00:00Z",
      JSON.stringify({ steps: 1, watch_sync_at: day + "T01:00:00" }),
    ).run();
  }
  await seed(env.DB, dates.at(-1), dates.at(-1));
  const fetchPage = async (query) =>
    (
      await serve(new Request("http://localhost/api/data?" + query), env)
    ).json();
  let page = await fetchPage("recent=1");
  assert.deepEqual(
    page.days.map((d) => d.day),
    dates.slice(-35),
  );
  assert.equal(page.freshness.pending_jobs, 6);
  assert.equal(page.freshness.daily_dates, 73);
  assert.equal(page.freshness.last_watch_sync_at, dates.at(-1) + "T01:00:00");
  const all = [...page.days];
  while (page.before) {
    page = await fetchPage("before=" + page.before);
    all.unshift(...page.days);
  }
  assert.deepEqual(
    all.map((d) => d.day),
    dates,
  );
  assert.deepEqual(
    (await fetchPage("")).days.map((d) => d.day),
    dates.slice(0, 31),
  );
});

test("shared archive metrics", async () => {
  const fixtures = JSON.parse(
    await readFile(
      new URL("../../tests/metric-fixtures.json", import.meta.url),
      "utf8",
    ),
  );
  for (const { daily, sleep, expected } of fixtures) {
    const actual = { ...project("daily", daily), ...project("sleep", sleep) };
    for (const [key, value] of Object.entries(expected))
      assert.equal(actual[key], value, key);
  }
});

test("collector-only rejects pages and data before attempting Access", async () => {
  const env = {
    COLLECTOR_ONLY: "1",
    get ACCESS_ISSUER() {
      throw new Error("viewer enabled");
    },
  };
  for (const path of ["/", "/app.js", "/api/data?recent=1"])
    assert.equal(
      (await hosted.fetch(new Request("https://test.invalid" + path), env))
        .status,
      403,
    );
});

test("check older summaries on upgrade and reject a new unidentified client", async (t) => {
  const env = await setup(t);
  for (const day of ["2026-10-01", "2026-10-02"]) {
    stmt(
      env.DB,
      "INSERT INTO jobs(kind,key,cycle) VALUES('daily',?,?)",
      day,
      day,
    ).run();
    await runOne(env, {
      client: { read: async () => ({ userProfileId: 5, calendarDate: day }) },
    });
  }
  const latest = stmt(
    env.DB,
    "SELECT object FROM samples ORDER BY key DESC LIMIT 1",
  ).first();
  await rm(join(env.root, "objects", latest.object));
  stmt(env.DB, "DELETE FROM settings WHERE key='owner_sha256'").run();
  stmt(
    env.DB,
    "INSERT INTO jobs(kind,key,cycle) VALUES('daily','2026-10-03','2026-10-03')",
  ).run();
  const now = new Date("2026-10-03T01:00:00Z");
  await assert.rejects(
    runOne(env, { now, client: { read: async () => null } }),
    /identity unavailable/,
  );
  assert.equal(stmt(env.DB, "SELECT count(*) n FROM samples").first().n, 2);
  stmt(env.DB, "DELETE FROM settings WHERE key='pause_until'").run();
  stmt(env.DB, "UPDATE jobs SET available=0").run();
  await assert.rejects(
    runOne(env, {
      now,
      client: {
        read: async (_, day) =>
          day === "2026-10-03" ? null : { userProfileId: 6 },
      },
    }),
    /account mismatch/,
  );
});

test("repeated missing downloads back off and a later recovery clears the repair count", async (t) => {
  const { localVerify } = await import("../personal/local-store.js");
  const env = await setup(t);
  stmt(
    env.DB,
    "INSERT INTO jobs(kind,key,cycle) VALUES('file','23','2026-01-01')",
  ).run();
  const client = { read: async () => new Response("file") };
  const run = () =>
    runOne(env, { client, storeFile: localFile, checkFile: localVerify });
  for (let i = 0; i < 3; i++) {
    stmt(env.DB, "UPDATE jobs SET available=0").run();
    await run();
    const row = stmt(
      env.DB,
      "SELECT object FROM samples WHERE kind='file_download'",
    ).first();
    await rm(join(env.root, "objects", row.object));
    await assert.rejects(run(), /verification failed/);
    assert.equal(stmt(env.DB, "SELECT count(*) n FROM originals").first().n, 0);
  }
  const job = stmt(
    env.DB,
    "SELECT done,available FROM jobs WHERE kind='file'",
  ).first();
  assert.equal(job.done, 0);
  assert.ok(job.available > Date.now() + 23 * 3600000);
  stmt(env.DB, "UPDATE jobs SET available=0").run();
  await run();
  await run();
  assert.equal(
    stmt(
      env.DB,
      "SELECT count(*) n FROM settings WHERE key LIKE 'repairs:%'",
    ).first().n,
    0,
  );
});

test("two empty days can still confirm the pinned profile", async (t) => {
  const env = await setup(t);
  const now = new Date("2026-10-03T01:00:00Z");
  stmt(
    env.DB,
    "INSERT INTO jobs(kind,key,cycle) VALUES('daily','2026-10-01','2026-10-01')",
  ).run();
  await runOne(env, {
    now,
    client: { read: async () => ({ userProfileId: 5 }) },
  });
  stmt(
    env.DB,
    "INSERT INTO jobs(kind,key,cycle) VALUES('daily','2026-10-03','2026-10-03')",
  ).run();
  const dates = [];
  const result = await runOne(env, {
    now,
    client: {
      read: async (_, day) => {
        dates.push(day);
        return day === "2026-10-01" ? { userProfileId: 5 } : null;
      },
    },
  });
  assert.equal(result.status, "done");
  assert.deepEqual(dates, ["2026-10-03", "2026-10-02", "2026-10-01"]);
});

test("another owner winning the first commit rolls back the losing job and pauses collection", async (t) => {
  const env = await setup(t);
  stmt(
    env.DB,
    "INSERT INTO jobs(kind,key,cycle) VALUES('daily','2026-10-01','2026-10-01')",
  ).run();
  await assert.rejects(
    runOne(env, {
      client: {
        read: async () => {
          stmt(
            env.DB,
            "INSERT INTO settings VALUES('owner_sha256',?)",
            "a".repeat(64),
          ).run();
          return { userProfileId: 5 };
        },
      },
    }),
    /account mismatch/,
  );
  assert.equal(stmt(env.DB, "SELECT count(*) n FROM samples").first().n, 0);
  assert.equal((await runOne(env)).status, "paused");
});

test("an idle schedule is distinguishable from pending work after redeployment", async (t) => {
  const env = { ...await setup(t), GARMIN_PERSONAL_API_KEY: "synthetic" };
  t.mock.method(console, "log", () => {});
  await hosted.scheduled({}, env);
  const idle = () => stmt(env.DB, "SELECT value FROM settings WHERE key='last_idle_at'").first();
  stmt(env.DB, "UPDATE jobs SET available=?", Date.now() + 3600000).run();
  await hosted.scheduled({}, env);
  assert.equal(idle(), undefined);
  stmt(env.DB, "UPDATE jobs SET done=1").run();
  await hosted.scheduled({}, env);
  assert.ok(idle().value);
});
