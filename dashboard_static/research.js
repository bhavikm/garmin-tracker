// Shared by the dashboard and the offline weekly evidence builder.
(function (root, factory) {
  if (typeof module === "object" && module.exports)
    module.exports = factory(require("./insights.js"));
  else root.GarminResearch = factory(root.DashboardInsights);
})(globalThis, function (I) {
  "use strict";
  const { shift, days, value, median, quantile } = I;
  const labels = {
    steps: "Steps",
    sleep_hours: "Sleep (h)",
    overnight_hrv_ms: "Overnight HRV (ms)",
    stress: "Stress",
    resting_hr_bpm: "Resting heart rate (bpm)",
    sleep_score: "Sleep score",
    intensity_minutes: "Intensity (min)",
    busy_minutes: "Calendar (min)",
    high_c: "Daily high (°C)",
    rain_mm: "Precipitation (mm)",
  };
  const outcomes = [
    "sleep_hours",
    "sleep_score",
    "overnight_hrv_ms",
    "resting_hr_bpm",
    "stress",
    "steps",
  ];
  const features = [
    "steps",
    "sleep_hours",
    "overnight_hrv_ms",
    "stress",
    "resting_hr_bpm",
  ];
  const byDate = (rows) => new Map(rows.map((r) => [r.day, r]));
  function join(rows, context) {
    const index = byDate(rows);
    for (const [day, { busy_minutes, high_c, rain_mm }] of Object.entries(
      context,
    )) {
      // Compare work-calendar exposure on weekdays to reduce weekend confounding.
      const weekday = new Date(day).getUTCDay();
      index.set(day, {
        ...index.get(day),
        day,
        high_c,
        rain_mm,
        busy_minutes: weekday >= 1 && weekday <= 5 ? busy_minutes : null,
      });
    }
    return [...index.values()].sort((a, b) => a.day.localeCompare(b.day));
  }
  // Match on the same dimensions for every window. Follow-up values never
  // enter the distance and never influence which matches are selected.
  function twins(rows, end, width = 1, outcome = "sleep_hours") {
    const index = byDate(rows),
      start = shift(end, 1 - width);
    const history = rows.filter((r) => r.day < start);
    function profile(day) {
      const slice = days(shift(day, 1 - width), day).map((d) => index.get(d));
      const result = {};
      for (const k of features) {
        const xs = slice.map((r) => value(r, k)).filter(Number.isFinite);
        if (xs.length >= (width === 1 ? 1 : 5)) result[k] = median(xs);
      }
      return result;
    }
    const target = profile(end),
      scales = {};
    for (const k of Object.keys(target)) {
      const prior = history.map((r) => value(r, k)).filter(Number.isFinite);
      const scale = quantile(prior, 0.75) - quantile(prior, 0.25);
      if (prior.length >= 14 && scale > 0) scales[k] = scale;
    }
    const keys = Object.keys(scales),
      matches = [];
    if (keys.length >= 3) {
      const ranked = [];
      for (const { day } of history) {
        if (shift(day, 3) >= start) continue;
        const point = profile(day);
        if (!keys.every((k) => Number.isFinite(point[k]))) continue;
        const distance =
          keys.reduce(
            (s, k) => s + Math.abs(target[k] - point[k]) / scales[k],
            0,
          ) / keys.length;
        ranked.push({ day, point, distance });
      }
      for (const match of ranked.sort((a, b) => a.distance - b.distance)) {
        if (
          matches.some(
            (m) =>
              Math.abs(Date.parse(m.day) - Date.parse(match.day)) <
              (width + 3) * 86400000,
          )
        )
          continue;
        match.after = [1, 2, 3].map((n) =>
          value(index.get(shift(match.day, n)), outcome),
        );
        matches.push(match);
        if (matches.length === 5) break;
      }
    }
    const followup = [0, 1, 2].map((i) => {
      const observed = matches.map((m) => m.after[i]).filter(Number.isFinite);
      return {
        n: observed.length,
        median: observed.length >= 3 ? median(observed) : null,
      };
    });
    return { start, end, target, keys, matches, outcome, followup };
  }

  // Predefined questions keep the search small. Freeze direction on the
  // earlier window and check it on later, separate outcome dates.
  const questions = [
    ["sleep_hours", "stress", 0],
    ["sleep_hours", "steps", 0],
    ["busy_minutes", "stress", 0],
    ["busy_minutes", "steps", 0],
    ["rain_mm", "steps", 0],
    ["high_c", "steps", 0],
    ...[
      "busy_minutes",
      "high_c",
      "stress",
      "steps",
      "intensity_minutes",
    ].flatMap((x) =>
      [
        ["sleep_hours", 1],
        ["overnight_hrv_ms", 1],
        ["sleep_hours", 2],
      ].map(([y, lag]) => [x, y, lag]),
    ),
    ["steps", "resting_hr_bpm", 7],
    ["intensity_minutes", "resting_hr_bpm", 2],
  ];
  function scan(rows, end) {
    const split = shift(end, -89),
      start = shift(end, -269);
    return questions
      .map(([x, y, lag]) => {
        function windowStats(from, to) {
          const { rho, n } = I.relationship(
            rows,
            x,
            y,
            shift(from, lag),
            to,
            lag,
            "month",
          );
          return { from, to, n, rho };
        }
        const early = windowStats(start, shift(split, -1)),
          late = windowStats(split, end);
        const status =
          early.rho === null || Math.abs(early.rho) < 0.25
            ? "below threshold"
            : late.rho === null
              ? "awaiting data"
              : Math.abs(late.rho) < 0.2
                ? "weaker"
                : early.rho * late.rho < 0
                  ? "reversed"
                  : "repeated";
        return { id: [x, y, lag].join("/"), x, y, lag, early, late, status };
      })
      .sort((a, b) => Math.abs(b.early.rho) - Math.abs(a.early.rho));
  }
  function revisit(rows, end, previous = []) {
    const checks = scan(rows, end);
    const tracked = [];
    for (const check of checks) {
      const original = previous.find((p) => p.id === check.id);
      if (!original && check.status === "below threshold") continue;
      const { x, y, lag, id } = check;
      const first = original?.first ?? {
        end,
        rho: check.early.rho,
        n: check.early.n,
        from: check.early.from,
        to: check.early.to,
      };
      // An independent follow-up uses dates strictly after discovery.
      const { rho, n } = I.relationship(
        rows,
        x,
        y,
        shift(first.end, 1 + lag),
        end,
        lag,
        "month",
      );
      const verdict =
        rho === null
          ? "awaiting data"
          : Math.abs(rho) < 0.2
            ? "weaker"
            : rho * first.rho < 0
              ? "reversed"
              : "repeated";
      tracked.push({
        id,
        x,
        y,
        lag,
        first,
        prior: original?.latest ?? null,
        latest: { end, rho, n, verdict },
        rolling: check,
      });
    }
    return tracked;
  }

  function plan(start, weeks, random = Math.random) {
    // Same weekday, opposite assignment within each adjacent pair of weeks.
    const schedule = [];
    for (let i = 0; i < weeks * 7; i++) {
      const arm =
        i % 14 < 7
          ? random() < 0.5
            ? "A"
            : "B"
          : schedule[i - 7].arm === "A"
            ? "B"
            : "A";
      schedule.push({ day: shift(start, i), arm });
    }
    return schedule;
  }
  function evaluate(rows, trial, end) {
    const { start, schedule, outcome, lag } = trial;
    const index = byDate(rows);
    const read = (day) => (day <= end ? value(index.get(day), outcome) : null);
    const before = days(shift(start, -28), shift(start, -1))
      .map(read)
      .filter(Number.isFinite);
    const paired = [],
      adherent = [];
    let logged = 0,
      followed = 0;
    const observations = schedule.map((item) => {
      if (item.day <= end && item.log) logged++;
      if (item.day <= end && item.log === "yes") followed++;
      return read(shift(item.day, lag));
    });
    schedule.forEach((item, i) => {
      if (
        i % 14 >= 7 ||
        observations[i] === null ||
        observations[i + 7] === null
      )
        return;
      const delta =
        (item.arm === "B" ? 1 : -1) * (observations[i] - observations[i + 7]);
      paired.push(delta);
      if (item.log === "yes" && schedule[i + 7].log === "yes")
        adherent.push(delta);
    });
    const finished = shift(schedule.at(-1).day, lag) <= end;
    const positive = paired.filter((d) => d > 0).length,
      negative = paired.filter((d) => d < 0).length;
    // Exact two-sided sign test on non-ties under independent random assignments.
    const n = positive + negative;
    let p = 0,
      term = 2 ** -n;
    for (let i = 0; i <= Math.min(positive, negative); i++) {
      p += 2 * term;
      term *= (n - i) / (i + 1);
    }
    return {
      baseline: median(before),
      baselineN: before.length,
      logged,
      followed,
      finished,
      pairs: paired.length,
      adherentPairs: adherent.length,
      difference: finished && paired.length >= 5 ? median(paired) : null,
      adherentDifference:
        finished && adherent.length >= 5 ? median(adherent) : null,
      p: finished && n >= 5 ? Math.min(1, p) : null,
      positive,
      negative,
    };
  }
  return { labels, outcomes, join, twins, scan, revisit, plan, evaluate };
});
