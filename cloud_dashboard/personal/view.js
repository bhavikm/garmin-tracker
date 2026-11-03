import metrics from "./metrics.json" with { type: "json" };
import { calendarDay, validDay } from "./garmin.js";
import { stmt } from "./collector.js";

export async function archivePage(env, after, now = new Date()) {
  if (after && !validDay(after)) throw new Error("Invalid date cursor");
  const db = env.DB,
    zone = env.GARMIN_TIMEZONE,
    today = calendarDay(now, zone);
  const rows = (
    await stmt(
      db,
      `SELECT kind,key,fetched,display FROM samples
    WHERE key IN (SELECT DISTINCT key FROM samples WHERE kind NOT IN ('file','file_download') AND key>? ORDER BY key LIMIT 31)
    AND kind NOT IN ('file','file_download') ORDER BY key,kind`,
      after,
    ).all()
  ).results;
  const days = new Map(),
    activities = [];
  for (const { kind, key, fetched, display } of rows) {
    if (!days.has(key))
      days.set(key, {
        day: key,
        sources: {},
        partial_metrics: [],
        quality: {},
        methods: {},
        telemetry: {},
        wear: { state: "unknown" },
        sleep_quality: "unknown",
        activity_list_fetched: false,
        activity_list_count: null,
      });
    const row = days.get(key),
      data = JSON.parse(display);
    const partial = calendarDay(new Date(fetched), zone) <= key;
    if (kind === "activities") {
      activities.push(...data);
      row.activity_list_fetched = true;
      row.activity_list_count = data.length;
      row.activity_list_partial = partial;
    } else if (kind === "heart_rate") row.telemetry.heart_rate = data;
    else if (data) {
      for (const [k, v] of Object.entries(data)) {
        row[k] = v;
        if (v !== null && k !== "watch_sync_at") {
          row.sources[k] = "api";
          if (partial) row.partial_metrics.push(k);
        }
      }
    }
  }
  const cursor = days.size === 31 ? [...days.keys()].at(-1) : null;
  if (after) return { days: [...days.values()], activities, next: cursor };
  // Freshness follows the most recent successful collection of a recent daily
  // summary. A backfill or file download must never make recent data look fresh.
  const info = await stmt(
    db,
    `SELECT min(key) AS first,max(key) AS last,
    max(CASE WHEN kind='daily' AND key>=date(?,'-1 day') THEN fetched END) AS success
    FROM samples WHERE kind NOT IN ('file','file_download')`,
    today,
  ).first();
  const failed = await stmt(
    db,
    "SELECT count(*) AS n FROM jobs WHERE error IS NOT NULL",
  ).first();
  const age = info.success ? (now - Date.parse(info.success)) / 3600000 : null;
  return {
    provider: "personal",
    delivery: {
      mode: env.LOCAL ? "local" : "cloud",
      published_at: info.success,
    },
    timezone: zone,
    today,
    range: { start: info.first, end: info.last },
    metrics,
    days: [...days.values()],
    activities,
    next: cursor,
    fitness: [],
    hourly: [],
    method_changes: [],
    freshness: {
      checked_at: now.toISOString(),
      cloud_last_success_at: info.success,
      cloud_success_age_hours: age,
      stale: age === null || age > 36,
      collection_failures: failed.n,
    },
    warnings: [
      "Garmin Personal API summaries do not establish all-day stress or breathing sample coverage. Missing measurements are shown as gaps.",
    ],
  };
}
