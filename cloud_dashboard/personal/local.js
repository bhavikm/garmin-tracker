import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { garminClient, calendarDay, offsetDay, validDay } from "./garmin.js";
import { seed, seedRecent, seedBackfill, runOne, stmt } from "./collector.js";
import { localStore, localFile, localVerify } from "./local-store.js";
import { drainDaily } from "./local-daily.js";
import { serve } from "./worker.js";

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
          await seed(env.DB, day, today);
      } else await seedRecent(env, new Date());
      if (!from) await seedBackfill(env, new Date());
      const options = { client, storeFile: localFile, checkFile: localVerify };
      let completed = 0;
      if (command === "daily-sync") {
        completed = await drainDaily(env, options);
      } else {
        for (;;) {
          const r = await runOne(env, options);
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
          jobs: store.DB.prepare(
            "SELECT kind,done,count(*) AS count,max(error) AS error FROM jobs GROUP BY kind,done",
          ).all().results,
          latest: store.DB.prepare(
            "SELECT max(fetched) AS fetched FROM samples WHERE kind='daily'",
          ).first()?.fetched,
        }),
      );
    } else if (command === "serve") {
      const port = Number(process.env.PORT || 8766);
      const mime = {
        html: "text/html",
        css: "text/css",
        js: "text/javascript",
      };
      env.ASSETS = {
        async fetch(req) {
          const name = new URL(req.url).pathname.slice(1) || "index.html";
          // serve() permits only the existing dashboard asset allowlist.
          return new Response(
            await readFile(resolve(project, "dashboard_static", name)),
            { headers: { "Content-Type": mime[name.split(".").at(-1)] } },
          );
        },
      };
      const server = createServer(async (req, res) => {
        try {
          const port = server.address().port;
          const host = req.headers.host;
          if (
            !["127.0.0.1:" + port, "localhost:" + port].includes(host) ||
            (req.headers.origin && req.headers.origin !== "http://" + host) ||
            req.headers["sec-fetch-site"] === "cross-site" ||
            !req.url.startsWith("/") ||
            req.url.startsWith("//")
          ) {
            res.writeHead(403);
            res.end();
            return;
          }
          if (!["HEAD", "GET"].includes(req.method)) {
            res.writeHead(405);
            res.end();
            return;
          }
          const reply = await serve(
            new Request("http://" + host + req.url, {
              method: req.method,
              headers: req.headers,
            }),
            env,
          );
          res.writeHead(reply.status, Object.fromEntries(reply.headers));
          res.end(Buffer.from(await reply.arrayBuffer()));
        } catch {
          res.writeHead(500);
          res.end();
        }
      });
      await new Promise((done, fail) => {
        server.once("error", (error) => {
          if (error.code === "EADDRINUSE" && !process.env.PORT) {
            server.once("error", fail);
            server.listen(0, "127.0.0.1");
          } else fail(error);
        });
        server.once("close", done);
        server.listen(port, "127.0.0.1", () =>
          console.log("Dashboard http://127.0.0.1:" + server.address().port),
        );
      });
    } else
      throw new Error("Use sync [YYYY-MM-DD [YYYY-MM-DD]], serve or status");
  } finally {
    store.close();
  }
}
main().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
