/* Pure calendar summaries, shared by the browser dashboard and synthetic tests. */
(function (root, factory) {
  const summary = factory();
  if (typeof module === "object" && module.exports) module.exports = summary;
  else root.DashboardSummary = summary;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const ACTIVITY_METRICS = Object.freeze(
    [
      {
        key: "activity_count",
        label: "Recorded activities",
        unit: "activities",
        category: "Activities",
        decimals: 0,
        source_kind: "activity",
      },
      {
        key: "activity_distance_km",
        label: "Activity distance",
        unit: "km",
        category: "Activities",
        decimals: 1,
        source_kind: "activity",
      },
      {
        key: "activity_duration_minutes",
        label: "Activity duration",
        unit: "min",
        category: "Activities",
        decimals: 0,
        source_kind: "activity",
      },
    ].map(Object.freeze),
  );
  const DAY_MS = 86400000;
  const POSITIVE_METRICS = new Set([
    "resting_hr_bpm",
    "sleep_hours",
    "overnight_hrv_ms",
    "waking_respiration",
    "sleep_respiration",
  ]);
  const SCORE_METRICS = new Set([
    "stress",
    "sleep_score",
    "body_battery_high",
    "body_battery_low",
  ]);

  function calendarDay(value) {
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value))
      return null;
    const timestamp = Date.parse(`${value}T00:00:00Z`);
    return Number.isFinite(timestamp) &&
      new Date(timestamp).toISOString().slice(0, 10) === value
      ? value
      : null;
  }

  function windowDays(anchorDay, count) {
    const end = Date.parse(`${anchorDay}T00:00:00Z`);
    return Array.from({ length: count }, (_, index) =>
      new Date(end - (count - index - 1) * DAY_MS).toISOString().slice(0, 10),
    );
  }

  function number(value) {
    return typeof value === "number" && Number.isFinite(value) && value >= 0
      ? value
      : null;
  }

  function metricValue(row, key) {
    const value = number(row?.[key]);
    if (value === null || (POSITIVE_METRICS.has(key) && value === 0))
      return null;
    return SCORE_METRICS.has(key) && value > 100 ? null : value;
  }

  function isPartial(row, key) {
    return (
      Array.isArray(row?.partial_metrics) && row.partial_metrics.includes(key)
    );
  }

  function uniqueActivities(archive) {
    const records = new Map();
    (Array.isArray(archive?.activities) ? archive.activities : []).forEach(
      (activity, index) => {
        if (!activity || !calendarDay(activity.day)) return;
        const hasId =
          activity.id !== undefined &&
          activity.id !== null &&
          activity.id !== "";
        const key = hasId ? `id:${activity.id}` : `row:${index}`;
        const old = records.get(key);
        if (!old || (old.source !== "api" && activity.source === "api"))
          records.set(key, activity);
      },
    );
    return [...records.values()];
  }

  function activityDays(archive, source = "all") {
    if (!["all", "api", "export"].includes(source))
      throw new RangeError("Unknown activity source");
    const days = new Map();
    for (const row of Array.isArray(archive?.days) ? archive.days : []) {
      if (calendarDay(row?.day)) days.set(row.day, row);
    }
    const recordsByDay = new Map();
    for (const activity of uniqueActivities(archive)) {
      if (!days.has(activity.day))
        days.set(activity.day, { day: activity.day });
      if (!recordsByDay.has(activity.day)) recordsByDay.set(activity.day, []);
      recordsByDay.get(activity.day).push(activity);
    }
    return [...days.keys()].sort().map((day) => {
      const coverage = days.get(day);
      const allRecords = recordsByDay.get(day) || [];
      const records =
        source === "all"
          ? allRecords
          : allRecords.filter(
              (row) => (row.source === "export" ? "export" : "api") === source,
            );
      const listCount = number(coverage.activity_list_count);
      const listObserved =
        coverage.activity_list_fetched === true && Number.isInteger(listCount);
      const knownEmpty =
        records.length === 0 &&
        source !== "export" &&
        listObserved &&
        listCount === 0;
      const hasValues = records.length > 0 || knownEmpty;
      const partial =
        coverage.activity_list_partial === true ||
        (listObserved && allRecords.length < listCount);
      const sources = new Set(
        records.map((row) => (row.source === "export" ? "export" : "api")),
      );
      const sourceLabel =
        sources.size > 1 ? "mixed" : sources.values().next().value || "api";
      const row = {
        day,
        activity_count:
          records.length > 0 ? records.length : knownEmpty ? 0 : null,
        activity_distance_km: null,
        activity_duration_minutes: null,
        sources: {},
        partial_metrics: [],
      };
      for (const [metric, field] of [
        ["activity_distance_km", "distance_km"],
        ["activity_duration_minutes", "duration_minutes"],
      ]) {
        // Unknown fields must not silently turn a day's total into a partial sum.
        const values = records.map((activity) => number(activity[field]));
        row[metric] =
          hasValues && values.every((value) => value !== null)
            ? values.reduce((total, value) => total + value, 0)
            : null;
      }
      for (const metric of ACTIVITY_METRICS) {
        if (row[metric.key] !== null) {
          row.sources[metric.key] = sourceLabel;
          if (partial) row.partial_metrics.push(metric.key);
        }
      }
      return row;
    });
  }

  function average(rows, days, key) {
    const values = days
      .map((day) => rows.get(day))
      .filter(
        (row) => !isPartial(row, key) && row?.quality?.[key] !== "limited",
      )
      .map((row) => metricValue(row, key))
      .filter((value) => value !== null);
    return {
      mean: values.length
        ? values.reduce((sum, value) => sum + value, 0) / values.length
        : null,
      n: values.length,
      expected: days.length,
    };
  }

  function buildOverview(archive, anchorDay) {
    if (!calendarDay(anchorDay))
      throw new RangeError("A valid calendar anchor day is required");
    const healthRows = new Map(
      (Array.isArray(archive?.days) ? archive.days : [])
        .filter((row) => calendarDay(row?.day))
        .map((row) => [row.day, row]),
    );
    const activityRows = new Map(
      activityDays(archive).map((row) => [row.day, row]),
    );
    const healthMetrics = Array.isArray(archive?.metrics)
      ? archive.metrics
      : [];
    const week = windowDays(anchorDay, 7);
    const month = windowDays(anchorDay, 28);
    return [...healthMetrics, ...ACTIVITY_METRICS].map((metric) => {
      const rows =
        metric.source_kind === "activity" ? activityRows : healthRows;
      const latestRow = rows.get(anchorDay);
      const latest = metricValue(latestRow, metric.key);
      return {
        metric,
        day: anchorDay,
        latest,
        latestPartial: latest !== null && isPartial(latestRow, metric.key),
        week: average(rows, week, metric.key),
        month: average(rows, month, metric.key),
        points: week.map((day) => {
          const row = rows.get(day);
          const value = metricValue(row, metric.key);
          return {
            day,
            value,
            partial: value !== null && isPartial(row, metric.key),
          };
        }),
      };
    });
  }

  // Garmin files a night under the date you woke up, so last night belongs to today.
  // Kept apart from the overview tiles, whose averages end yesterday. `overview` is
  // buildOverview's result for yesterday.
  function lastNight(archive, overview) {
    const today = calendarDay(archive?.today);
    if (!today) return null;
    const row = (archive.days || []).find((day) => day.day === today);
    const usual = new Map(
      overview.map((entry) => [entry.metric.key, entry.month]),
    );
    const readings = ["sleep_hours", "sleep_score", "overnight_hrv_ms"].map(
      (key) => ({
        key,
        value: metricValue(row, key),
        usual: usual.get(key) || { mean: null, n: 0, expected: 28 },
      }),
    );
    return {
      day: today,
      recorded: readings.some((reading) => reading.value !== null),
      readings,
    };
  }

  // Week, month and similar views reopen on the newest days. Only a custom range
  // keeps its saved dates.
  function reopenedView(saved) {
    if (!saved || typeof saved !== "object" || saved.period === "custom")
      return saved;
    const { start, end, ...view } = saved;
    return view;
  }

  // When a new day begins on an open page, a view of the newest days moves with it,
  // whether it ended today or yesterday. Returns the new end, or null to stay put.
  function movedEnd(view, before, after) {
    if (!calendarDay(before) || !calendarDay(after) || after <= before)
      return null;
    if (view.period === "custom") return null;
    if (view.end === before) return after;
    return view.end === windowDays(before, 2)[0]
      ? windowDays(after, 2)[0]
      : null;
  }

  function canPrepareHourly(payload) {
    const history = payload?.hourly_history;
    return Boolean(
      payload &&
      payload.provider !== "personal" &&
      payload.delivery?.mode !== "cloud" &&
      history?.available &&
      !(history.files > 0),
    );
  }

  function currentCloudSnapshot(payload, servedAt) {
    if (payload.delivery?.mode !== "cloud") return payload;
    const now = new Date(servedAt);
    if (!servedAt || !Number.isFinite(now.getTime()))
      throw new Error("Missing dashboard server time. Reload the page.");
    const fresh = payload.freshness || {};
    const last = Date.parse(fresh.cloud_last_success_at || "");
    const published = Date.parse(payload.delivery.published_at || "");
    const age = Number.isFinite(last)
      ? Math.max(0, (now - last) / 3600000)
      : null;
    const publicationAge = Number.isFinite(published)
      ? Math.max(0, (now - published) / 3600000)
      : null;
    const collectionWarning =
      "No successful cloud collection within 36 hours; cached data may be stale.";
    const warnings = (payload.warnings || []).filter(
      (w) => w !== collectionWarning,
    );
    if (age === null || age > 36) warnings.push(collectionWarning);
    if (publicationAge === null || publicationAge > 36)
      warnings.push(
        "Dashboard publication is overdue; displayed data may be behind the archive.",
      );
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: payload.timezone || "Australia/Melbourne",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(now);
    const part = (type) => parts.find((p) => p.type === type).value;
    return {
      ...payload,
      today: `${part("year")}-${part("month")}-${part("day")}`,
      freshness: {
        ...fresh,
        cloud_success_age_hours: age,
        stale: age === null || age > 36,
        publication_stale: publicationAge === null || publicationAge > 36,
      },
      warnings,
    };
  }

  return Object.freeze({
    ACTIVITY_METRICS,
    buildOverview,
    activityDays,
    lastNight,
    reopenedView,
    movedEnd,
    canPrepareHourly,
    currentCloudSnapshot,
  });
});
