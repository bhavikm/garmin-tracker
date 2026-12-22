import { collectionStatus } from "./view.js";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { garminClient, calendarDay, offsetDay, validDay } from "./garmin.js";
import {
  DeferredJobError,
  requeueCurrent,
  seed,
  seedRecent,
  seedBackfill,
  runOne,
  stmt,
} from "./collector.js";
import { localStore, localFile, localVerify } from "./local-store.js";
import { drainDaily } from "./local-daily.js";
import { serveLocal } from "./local-server.js";

process.umask(0o077);
const project = fileURLToPath(new URL("../../", import.meta.url));
for (const path of ["data/personal/settings.env", ".env"]) {
  try {
    process.loadEnvFile(resolve(project, path));
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
}
const root = resolve(
  process.env.GARMIN_PERSONAL_DIR || resolve(project, "data/personal"),
);
const zone =
  process.env.GARMIN_TIMEZONE ||
  Intl.DateTimeFormat().resolvedOptions().timeZone;
const [command, from, to] = process.argv.slice(2);
async function main() {
  if (command === "serve-mirror") {
    if (!from || to) throw Error("Use serve-mirror PATH_TO_PULLED_ARCHIVE");
    const mirror = resolve(from);
    const receipt = JSON.parse(await readFile(resolve(mirror, "sync-status.json"), "utf8"));
    if (!receipt.timezone) throw Error("Missing mirror timezone");
    calendarDay(new Date(), receipt.timezone);
    const store = await localStore(mirror, { readOnly: true });
    try {
      await serveLocal(
        { DB: store.DB, LOCAL: true, GARMIN_TIMEZONE: receipt.timezone, researchRoot: mirror },
        process.env.PORT,
      );
    } finally {
      store.close();
    }
    return;
  }
  const store = await localStore(root);
  const env = {
    ...store,
    LOCAL: true,
    GARMIN_TIMEZONE: zone,
    GARMIN_HISTORY_START: process.env.GARMIN_HISTORY_START,
    GARMIN_PERSONAL_API_KEY: process.env.GARMIN_PERSONAL_API_KEY,
  };
  try {
    if (command === "sync" || command === "daily-sync") {
      const client = garminClient(env.GARMIN_PERSONAL_API_KEY);
      const today = calendarDay(new Date(), zone);
      if (from) {
        if (
          !validDay(from) ||
          !validDay(to ?? from) ||
          from > (to ?? from) ||
          (to ?? from) > today
        )
          throw new Error("Use a valid non-future YYYY-MM-DD range");
        for (let day = from; day <= (to ?? from); day = offsetDay(day, 1))
          await seed(env.DB, day, today, true);
      } else {
        await seedRecent(env, new Date());
        // Today may already be collected, by an earlier run or a named range. Fetch it
        // and yesterday again for newer readings. Dates still queued are unaffected.
        await requeueCurrent(env, new Date());
      }
      if (!from) await seedBackfill(env, new Date());
      const options = { client, storeFile: localFile, checkFile: localVerify };
      let completed = 0;
      if (command === "daily-sync") {
        completed = await drainDaily(env, options);
      } else {
        for (;;) {
          let r;
          try {
            r = await runOne(env, options);
          } catch (error) {
            // The retry is saved. One failed response must not hold up the rest.
            if (!(error instanceof DeferredJobError) || error.storage)
              throw error;
            console.error(error.message);
            continue;
          }
          if (r.status === "idle") break;
          if (r.status === "paused")
            throw new Error("Garmin requests paused after upstream error");
          completed++;
        }
      }
      const remaining = await stmt(
        env.DB,
        "SELECT count(*) AS n FROM jobs WHERE done=0",
      ).first();
      console.log(JSON.stringify({ completed, pending: remaining.n }));
      if (remaining.n) process.exitCode = 1;
    } else if (command === "status") {
      console.log(
        JSON.stringify({
          ...(await collectionStatus(env)),
          jobs: store.DB.prepare(
            "SELECT kind,done,count(*) AS count,max(error) AS error FROM jobs GROUP BY kind,done",
          ).all().results,
          latest: store.DB.prepare(
            "SELECT max(fetched) AS fetched FROM samples WHERE kind='daily'",
          ).first()?.fetched,
        }),
      );
    } else if (command === "serve") {
      await serveLocal({ ...env, researchRoot: root }, process.env.PORT);
    } else
      throw new Error("Use sync [YYYY-MM-DD [YYYY-MM-DD]], serve, serve-mirror PATH or status");
  } finally {
    store.close();
  }
}
main().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
