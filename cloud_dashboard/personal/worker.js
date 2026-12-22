import { authorize, serveAssets } from "../http.js";
import { garminClient, calendarDay } from "./garmin.js";
import { archivePage } from "./view.js";
import {
  DeferredJobError,
  stmt,
  seedRecent,
  seedRefresh,
  refreshSlot,
  seedBackfill,
  runOne,
} from "./collector.js";

const headers = {
  "Cache-Control": "private, no-store",
  "Content-Type": "application/json",
  "X-Content-Type-Options": "nosniff",
};
export async function serve(request, env) {
  const url = new URL(request.url);
  if (url.pathname !== "/api/data") return serveAssets(request, env);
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
      before =
        url.searchParams.get("before") ??
        (url.searchParams.has("recent") ? "" : null),
      page = await archivePage(
        env,
        url.searchParams.get("after") || "",
        now,
        before,
      );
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
    if (env.COLLECTOR_ONLY === "1" || !(await authorize(request, env)))
      return new Response(null, { status: 403, headers });
    return serve(request, env);
  },
  // Does one unit of work and returns its status, so the caller can decide to continue.
  async scheduled(_event, env) {
    if (!env.GARMIN_PERSONAL_API_KEY) throw new Error("Garmin key missing");
    // Within one isolate, reuse the bearer until Garmin requests renewal. A new
    // binding environment (e.g. key rotation) gets its own client and schedule check.
    const session = warm.get(env) ?? {
      client: garminClient(env.GARMIN_PERSONAL_API_KEY),
    };
    const now = new Date(),
      today = calendarDay(now, env.GARMIN_TIMEZONE),
      slot = refreshSlot(env, now);
    if (session.day !== today) {
      const seeded = await seedRecent(env, now);
      session.day = today;
      warm.set(env, session);
      if (seeded) {
        // Queue bookkeeping and upstream collection each get their own CPU budget.
        console.log(JSON.stringify({ status: "seeded" }));
        return "seeded";
      }
    }
    if (session.slot !== slot) {
      const seeded = await seedRefresh(env, now);
      session.slot = slot;
      if (seeded) {
        warm.set(env, session);
        console.log(JSON.stringify({ status: "seeded" }));
        return "seeded";
      }
    }
    warm.set(env, session);
    try {
      let result = await runOne(env, { client: session.client });
      if (result.status === "idle" && (await seedBackfill(env, new Date())))
        result = { status: "seeded" };
      // A redeployed, up-to-date installation may have no requests due for hours.
      if (result.status === "idle")
        await stmt(
          env.DB,
          "INSERT OR REPLACE INTO settings SELECT 'last_idle_at',? WHERE NOT EXISTS (SELECT 1 FROM jobs WHERE done=0)",
          now.toISOString(),
        ).run();
      console.log(JSON.stringify(result));
      return result.status;
    } catch (error) {
      // Only emit allowlisted operational fields after the retry was persisted.
      // Keep the failed invocation visible; an upstream outage is not a success.
      if (error instanceof DeferredJobError)
        console.error(
          JSON.stringify({ status: "retry_scheduled", ...error.details }),
        );
      throw error;
    }
  },
};
