// Integration smoke invoked with npm run test:runtime. The worker runs inside workerd.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

const result = await build({
  stdin: {
    contents: `
  import {garminClient} from "./personal/garmin.js";
  import {seed,runOne} from "./personal/collector.js";
  import {serve} from "./personal/worker.js";
  import hosted from "./personal/entry.js";
  export {GarminCollector} from "./personal/entry.js";
  const originalFetch=fetch;
  globalThis.fetch=async(url,init)=>{
    if(String(url).startsWith("https://personal.connectapi.garmin.com/")) {
      if(init.method==="POST") return new Response("synthetic.bearer");
      return Response.json(String(url).includes("activitylist")?[]:{totalSteps:500});
    }
    return originalFetch(url,init);
  };
  if(typeof hosted.scheduled!=="function") throw new Error("Missing hosted scheduler");
  export default { async fetch(req,env) {
    if(new URL(req.url).pathname==="/tick") {
      await hosted.scheduled({},env);
      return new Response("ok");
    }
    if(new URL(req.url).pathname==="/hosted") return hosted.fetch(req,env);
    if(new URL(req.url).pathname!=="/exercise") return serve(req,env);
    const official=garminClient("example",async(url,init)=>{
      const req=new Request(url,init);
      if(req.method==="POST") return new Response("example.bearer.value");
      return Response.json({totalSteps:500});
    });
    const client={read:async(kind,key)=>{
      if(kind==="activities") return [
        {activityId:10,startTimeLocal:"2026-10-20T00:00:00",activityType:{typeKey:"lap_swimming"},poolLength:5000,unitOfPoolLength:{unitKey:"meter"}},
        {activityId:11,startTimeLocal:"2026-10-20T01:00:00",activityType:{typeKey:"lap_swimming"},poolLength:2286,unitOfPoolLength:{unitKey:"yard"}}
      ];
      if(kind==="file") return new Response(new Uint8Array(5*1024*1024+17),{headers:key==="10"?{"Content-Length":String(5*1024*1024+17)}:{}});
      return kind==="daily"?official.read(kind,key):null;
    }};
    await seed(env.DB,"2026-10-20","2026-10-21");
    for(let i=0;i<12;i++){if((await runOne(env,{client})).status==="idle") break;}
    return Response.json((await env.DB.prepare("select sha256,bytes from originals where object in (select object from samples where kind='file')").all()).results);
  } }`,
    resolveDir: process.cwd(),
  },
  bundle: true,
  external: ["cloudflare:workers"],
  format: "esm",
  platform: "browser",
  write: false,
});
const mf = new Miniflare(
  convertV4MiniflareOptions({
    modules: true,
    compatibilityDate: "2026-10-22",
    script: result.outputFiles[0].text,
    d1Databases: ["DB"],
    r2Buckets: ["ARCHIVE"],
    durableObjects: { COLLECTOR: { className: "GarminCollector", useSQLite: true } },
    bindings: { GARMIN_TIMEZONE: "UTC", GARMIN_PERSONAL_API_KEY: "synthetic" },
  }),
);
try {
  const db = await mf.getD1Database("DB");
  for (const sql of (
    await readFile("personal/migrations/0001_archive.sql", "utf8")
  )
    .split(";")
    .filter((v) => v.trim()))
    await db.prepare(sql).run();
  const a = await mf.dispatchFetch("https://test.invalid/exercise");
  if (!a.ok) throw new Error((await a.text()).slice(0, 1000));
  const verified = await a.json();
  assert.equal(verified.length, 2);
  assert.equal(verified[0].sha256, verified[1].sha256);
  assert.equal(verified[0].bytes, 5*1024*1024+17);
  const p = await (
    await mf.dispatchFetch("https://test.invalid/api/data")
  ).json();
  assert.equal(p.days[0].steps, 500);
  assert.equal(p.activities.length, 2);
  assert.deepEqual(p.activities.map((a) => a.swim.pool_length_m), [50, 22.86]);
  assert.equal((await mf.dispatchFetch("https://test.invalid/hosted")).status, 403);
  // One tick seeds the queue, then collects three responses in separate RPC calls.
  const before = (await db.prepare("SELECT count(*) AS n FROM jobs WHERE done=1").first()).n;
  const tick = await mf.dispatchFetch("https://test.invalid/tick");
  assert.equal(tick.status, 200, await tick.text());
  assert.equal((await db.prepare("SELECT count(*) AS n FROM jobs WHERE done=1").first()).n, before + 3);
  assert.equal((await db.prepare("SELECT count(*) AS n FROM jobs WHERE kind='daily' AND done=1 AND key=?")
    .bind(new Date().toISOString().slice(0,10)).first()).n, 1);
  console.log(
    "workerd D1, R2 checksums, dashboard authorization and scheduled Durable Object RPC passed",
  );
} finally {
  await mf.dispose();
}
