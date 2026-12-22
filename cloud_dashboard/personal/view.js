import metrics from "./metrics.json" with { type: "json" };
import { calendarDay, validDay } from "./garmin.js";
import { stmt } from "./collector.js";

// Keep the original ascending API for existing readers. The dashboard can
// request the newest 35 dates first (enough for four complete calendar weeks).
export async function archivePage(env, after, now = new Date(), before = null) {
  const recent = before !== null;
  if (recent && (after || (before && !validDay(before))))
    throw new Error("Invalid date cursor");
  const limit = recent ? 35 : 31;
  if (after && !validDay(after)) throw new Error("Invalid date cursor");
  const db = env.DB,
    zone = env.GARMIN_TIMEZONE,
    today = calendarDay(now, zone);
  const rows = (
    await stmt(
      db,
      `SELECT kind,key,fetched,display FROM samples
    WHERE key IN (SELECT DISTINCT key FROM samples WHERE kind NOT IN ('file','file_download','legacy_archive') AND key${recent ? "<" : ">"}? ORDER BY key ${recent ? "DESC" : "ASC"} LIMIT ${limit})
    AND kind NOT IN ('file','file_download','legacy_archive') ORDER BY key,(kind!='legacy_day'),kind`,
      recent ? before || "~" : after,
    ).all()
  ).results;
  const { days, activities, hourly, fitness } = projectRows(rows, zone);
  const cursor =
    days.size === limit ? [...days.keys()].at(recent ? 0 : -1) : null;
  const page = {
    days: [...days.values()],
    activities: [...activities.values()],
    hourly,
    fitness,
    ...(recent ? { before: cursor } : { next: cursor }),
  };
  if (after || before) return page;
  const legacy = await stmt(
    db,
    "SELECT display FROM samples WHERE kind='legacy_archive' AND key='archive'",
  ).first();
  const history = legacy ? JSON.parse(legacy.display) : {};
  const { range, freshness } = await collectionStatus(env, now);
  if (recent && page.before === range.start) page.before = null;
  return {
    provider: "personal",
    ...(env.SYNTHETIC === true ? { synthetic: true } : {}),
    delivery: {
      mode: env.LOCAL ? "local" : "cloud",
      published_at: freshness.cloud_last_success_at,
    },
    timezone: zone,
    today,
    range,
    metrics: history.metrics || metrics,
    ...page,
    method_changes: history.method_changes || [],
    hourly_history: history.hourly_history,
    freshness,
    warnings: [
      ...(history.warnings || []).filter(
        (warning) => !warning.includes("cloud collection"),
      ),
      "Garmin Personal API summaries do not establish all-day stress or breathing sample coverage. Missing measurements are shown as gaps.",
    ],
  };
}

export async function collectionStatus(env, now = new Date()) {
  const db = env.DB,
    today = calendarDay(now, env.GARMIN_TIMEZONE);
  // Freshness follows the most recent successful collection of a recent daily
  // summary. A backfill or file download must never make recent data look fresh.
  const info = await stmt(
    db,
    `SELECT min(key) AS first,max(key) AS last,
    count(DISTINCT key) AS dates, count(*) FILTER (WHERE kind='daily') AS daily_dates,
    max(CASE WHEN kind='daily' AND key BETWEEN date(?,'-1 day') AND ? AND
      EXISTS (SELECT 1 FROM json_each(samples.display) WHERE type IN ('integer','real') AND key!='watch_sync_at')
      THEN fetched END) AS success,
    max(CASE WHEN kind='daily' THEN fetched END) AS last_fetch,
    max(CASE WHEN kind='daily' THEN json_extract(display,'$.watch_sync_at') END) AS watch
    FROM samples WHERE kind NOT IN ('file','file_download','legacy_archive')`,
    today,
    today,
  ).first();
  // Count only activities still listed. A marker can outlive an activity that was deleted
  // or moved to another date, and keeping it is harmless.
  const jobs = await stmt(
    db,
    `SELECT count(error) AS failures, count(*) FILTER (WHERE done=0) AS pending,
    CASE WHEN EXISTS (SELECT 1 FROM settings WHERE key LIKE 'no_file:%') THEN
      (SELECT count(DISTINCT json_extract(a.value,'$.id')) FROM samples s, json_each(s.display) a
      WHERE s.kind='activities' AND 'no_file:'||json_extract(a.value,'$.id') IN (SELECT key FROM settings)
      AND NOT EXISTS (SELECT 1 FROM samples f WHERE f.kind='file' AND f.key=json_extract(a.value,'$.id')))
    ELSE 0 END AS no_file FROM jobs`,
  ).first();
  const age = info.success ? (now - Date.parse(info.success)) / 3600000 : null;
  return {
    range: { start: info.first, end: info.last },
    freshness: {
      checked_at: now.toISOString(),
      last_daily_fetch_at: info.last_fetch,
      last_watch_sync_at: info.watch,
      cloud_last_success_at: info.success,
      cloud_success_age_hours: age,
      stale: age === null || age > 36,
      collection_failures: jobs.failures,
      pending_jobs: jobs.pending,
      activities_without_file: jobs.no_file,
      daily_dates: info.daily_dates,
      indexed_dates: info.dates,
    },
  };
}

// Input is ordered by date with legacy rows first, then Personal API overrides.
export function projectRows(rows, zone) {
  const days = new Map(),
    activities = new Map(),
    hourly = [],
    fitness = [];
  for (const { kind, key, fetched, display } of rows) {
    const data = JSON.parse(display);
    if (kind === "legacy_day") {
      days.set(key, data.day);
      for (const activity of data.activities)
        activities.set(activity.id, activity);
      hourly.push(...data.hourly);
      fitness.push(...data.fitness);
      continue;
    }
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
    const row = days.get(key);
    const partial = calendarDay(new Date(fetched), zone) <= key;
    if (kind === "activities") {
      // A current complete list supersedes the legacy list, including deletions.
      for (const [id, activity] of activities)
        if (activity.day === key) activities.delete(id);
      for (const activity of data) activities.set(activity.id, activity);
      row.activity_list_fetched = true;
      row.activity_list_count = data.length;
      row.activity_list_partial = partial;
    } else if (kind === "heart_rate") row.telemetry.heart_rate = data;
    else if (data) {
      for (const [k, v] of Object.entries(data)) {
        row[k] = v;
        row.partial_metrics = row.partial_metrics.filter(
          (metric) => metric !== k,
        );
        delete row.sources[k];
        delete row.quality[k];
        delete row.methods[k];
        if (v !== null && k !== "watch_sync_at") {
          row.sources[k] = "api";
          row.quality[k] = "unknown";
          if (partial) row.partial_metrics.push(k);
        }
      }
    }
  }
  return { days, activities, hourly, fitness };
}
