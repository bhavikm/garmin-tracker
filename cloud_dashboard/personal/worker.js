import { authorize, createHandler } from "../worker.js";
import { garminClient, calendarDay } from "./garmin.js";
import { archivePage } from "./view.js";
import { seedRecent, seedBackfill, runOne } from "./collector.js";

const assets = createHandler(async () => true);
const headers = {
  "Cache-Control": "private, no-store",
  "Content-Type": "application/json",
  "X-Content-Type-Options": "nosniff",
};
export async function serve(request, env) {
  const url = new URL(request.url);
  if (url.pathname !== "/api/data") return assets(request, env);
  if (!["GET", "HEAD"].includes(request.method))
    return new Response(null, { status: 405, headers });
  if (
    request.headers.get("Sec-Fetch-Site") === "cross-site" ||
    (request.headers.has("Origin") &&
      request.headers.get("Origin") !== url.origin)
  )
    return new Response(null, { status: 403, headers });
  try {
    const now = new Date(),
      page = await archivePage(env, url.searchParams.get("after") || "", now);
    return new Response(
      request.method === "HEAD" ? null : JSON.stringify(page),
      { headers: { ...headers, "X-Dashboard-Served-At": now.toISOString() } },
    );
  } catch {
    return Response.json(
      { error: "Archive unavailable. Check setup and sync status." },
      { status: 503, headers },
    );
  }
}
const warm = new WeakMap();
export default {
  async fetch(request, env) {
    if (!(await authorize(request, env)))
      return new Response(null, { status: 403, headers });
    return serve(request, env);
  },
  async scheduled(_event, env) {
    if (!env.GARMIN_PERSONAL_API_KEY) throw new Error("Garmin key missing");
    // Within one isolate, reuse the bearer until Garmin requests renewal. A new
    // binding environment (e.g. key rotation) gets its own client and schedule check.
    const session = warm.get(env) ?? {
      client: garminClient(env.GARMIN_PERSONAL_API_KEY),
    };
    const now = new Date(),
      today = calendarDay(now, env.GARMIN_TIMEZONE);
    if (session.day !== today) {
      await seedRecent(env, now);
      session.day = today;
    }
    warm.set(env, session);
    let result = await runOne(env, { client: session.client });
    if (result.status === "idle" && (await seedBackfill(env, new Date())))
      result = await runOne(env, { client: session.client });
    console.log(JSON.stringify(result)); // Operational status only. No dates, records, or account identifiers.
  },
};
