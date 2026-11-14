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
  if(typeof hosted.scheduled!=="function") throw new Error("Missing hosted scheduler");
  export default { async fetch(req,env) {
    if(new URL(req.url).pathname!=="/exercise") return serve(req,env);
    const official=garminClient("example",async(url,init)=>{
      const req=new Request(url,init);
      if(req.method==="POST") return new Response("example.bearer.value");
      return Response.json({totalSteps:500});
    });
    const client={read:async(kind,key)=>{
      if(kind==="activities") return [{activityId:10,startTimeLocal:"2026-10-20T00:00:00"},{activityId:11,startTimeLocal:"2026-10-20T01:00:00"}];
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
    bindings: { GARMIN_TIMEZONE: "UTC" },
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
  console.log(
    "workerd D1, R2 known-length and chunked checksum/read-back and dashboard passed",
  );
} finally {
  await mf.dispose();
}
