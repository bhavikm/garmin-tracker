/* Pure, deterministic analysis. No network, storage, or inference of missing days. */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.DashboardInsights = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";
  const DAY = 86400000;
  const finite = (v) => typeof v === "number" && Number.isFinite(v);
  const shift = (day, n) =>
    new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY)
      .toISOString()
      .slice(0, 10);
  const days = (start, end) => {
    const n = Math.round((Date.parse(end) - Date.parse(start)) / DAY) + 1;
    return n > 0 && n <= 20000
      ? Array.from({ length: n }, (_, i) => shift(start, i))
      : [];
  };
  const quantile = (values, p) => {
    const a = values.filter(finite).sort((x, y) => x - y);
    if (!a.length) return null;
    const i = (a.length - 1) * p,
      lo = Math.floor(i);
    return a[lo] + (a[Math.ceil(i)] - a[lo]) * (i - lo);
  };
  const median = (values) => quantile(values, 0.5);
  const mean = (a) =>
    a.length ? a.reduce((s, v) => s + v, 0) / a.length : null;
  const allowedDay = (day, weekday = "all") => {
    const d = new Date(`${day}T00:00:00Z`).getUTCDay();
    return (
      weekday === "all" ||
      (weekday === "weekend" ? d === 0 || d === 6 : d > 0 && d < 6)
    );
  };
  function coverage(row, key, source = "all") {
    if (!finite(row?.[key])) return "missing";
    if (source !== "all" && row.sources?.[key] !== source) return "filtered";
    if (row.partial_metrics?.includes(key)) return "partial";
    return row.quality?.[key] || "unknown";
  }
  function value(row, key, options = {}) {
    const state = coverage(row, key, options.source);
    return ["observed", "unknown"].includes(state) ? row[key] : null;
  }
  function summarize(rows, key, options = {}) {
    const valid = rows.filter((r) => value(r, key, options) !== null);
    const values = valid.map((r) => r[key]);
    return {
      n: values.length,
      expected: rows.length,
      median: median(values),
      mean: mean(values),
      p25: quantile(values, 0.25),
      p75: quantile(values, 0.75),
      unknown: valid.filter(
        (r) => coverage(r, key, options.source) === "unknown",
      ).length,
      methods: [...new Set(valid.map((r) => r.methods?.[key]).filter(Boolean))],
      rows: valid,
    };
  }
  function previousYear(day, years) {
    const [y, m, d] = day.split("-").map(Number);
    const last = new Date(Date.UTC(y - years, m, 0)).getUTCDate();
    return `${y - years}-${String(m).padStart(2, "0")}-${String(Math.min(d, last)).padStart(2, "0")}`;
  }
  function compare(allRows, key, start, end, mode = "previous", options = {}) {
    const byDay = new Map(allRows.map((r) => [r.day, r]));
    const select = (a, b) =>
      days(a, b)
        .filter((d) => allowedDay(d, options.weekday))
        .map((d) => byDay.get(d) || { day: d });
    const target = summarize(select(start, end), key, options);
    const span = days(start, end).length;
    const windows =
      mode === "previous"
        ? [[shift(start, -span), shift(start, -1)]]
        : Array.from({ length: mode === "seasonal" ? 3 : 1 }, (_, i) => [
            previousYear(start, i + 1),
            previousYear(end, i + 1),
          ]);
    const references = windows.map(([a, b]) => ({
      start: a,
      end: b,
      ...summarize(select(a, b), key, options),
    }));
    const valid = references.filter(
      (r) => r.end < start && r.n >= Math.max(7, Math.ceil(r.expected * 0.7)),
    );
    const reference = summarize(
      valid.flatMap((r) => r.rows),
      key,
      options,
    );
    // Equal weight per year: richer years must not dominate the seasonal center.
    reference.median = median(valid.map((r) => r.median));
    const result = {
      target,
      reference,
      references,
      mode,
      comparable: false,
      delta: null,
      reason: "",
    };
    if (
      !span ||
      target.n <
        Math.max(Math.min(5, target.expected), Math.ceil(target.expected * 0.7))
    )
      result.reason =
        "Not enough complete target observations (at least 70% coverage required).";
    else if (valid.length < (mode === "seasonal" ? 2 : 1))
      result.reason =
        mode === "seasonal"
          ? "Need at least two prior seasonal windows with seven observations and 70% coverage each."
          : "Need at least seven reference observations, 70% coverage, and no overlap with this period.";
    else if (new Set([...target.methods, ...reference.methods]).size > 1)
      result.reason =
        "Measurement methods or reporting precision differ across these periods.";
    else {
      result.comparable = true;
      result.delta = target.median - reference.median;
    }
    return result;
  }
  function changes(rows, end, mode = "year") {
    const start = shift(end, -27);
    // A bounded set of distinct domains; no arbitrary pair search or clinical grading.
    const thresholds = {
      sleep_hours: 0.25,
      steps: 1000,
      resting_hr_bpm: 2,
      overnight_hrv_ms: 2,
      stress: 3,
    };
    return Object.entries(thresholds)
      .flatMap(([key, threshold]) => {
        const c = compare(rows, key, start, end, mode);
        if (!c.comparable || Math.abs(c.delta) < threshold) return [];
        let persistent = 0;
        for (let i = 0; i < 4; i++) {
          const a = shift(start, i * 7),
            b = shift(a, 6);
          const s = summarize(
            rows.filter((r) => r.day >= a && r.day <= b),
            key,
          );
          if (
            s.n >= 5 &&
            (s.median - c.reference.median) * Math.sign(c.delta) >=
              threshold / 2
          )
            persistent++;
        }
        return persistent >= 3
          ? [
              {
                key,
                ...c,
                start,
                end,
                persistent,
                size: Math.abs(c.delta) / threshold,
              },
            ]
          : [];
      })
      .sort((a, b) => b.size - a.size)
      .slice(0, 3);
  }
  function sleepHabits(rows, threshold = 7, options = {}) {
    const durations = rows
      .map((r) => value(r, "sleep_hours", options))
      .filter(finite);
    const bed = rows
      .map((r) => value(r, "bedtime_hour", options))
      .filter(finite);
    const wake = rows.map((r) => value(r, "wake_hour", options)).filter(finite);
    return {
      n: durations.length,
      below: durations.filter((v) => v < threshold).length,
      median: median(durations),
      bedtime: median(bed),
      wake: median(wake),
      bedtimeN: bed.length,
      wakeN: wake.length,
      spread:
        bed.length >= 7
          ? (quantile(bed, 0.75) - quantile(bed, 0.25)) * 60
          : null,
    };
  }
  function weeklyIntensity(rows, end, count = 4, options = {}) {
    const byDay = new Map(rows.map((r) => [r.day, r]));
    const sunday = shift(end, -new Date(`${end}T00:00:00Z`).getUTCDay());
    return Array.from({ length: count }, (_, i) => {
      const last = shift(sunday, -7 * (count - 1 - i)),
        first = shift(last, -6);
      const valid = days(first, last)
        .map((d) => byDay.get(d))
        .filter(
          (r) =>
            value(r, "moderate_minutes", options) !== null &&
            value(r, "vigorous_minutes", options) !== null,
        );
      const mod = valid.reduce((s, r) => s + r.moderate_minutes, 0),
        vig = valid.reduce((s, r) => s + r.vigorous_minutes, 0);
      return {
        start: first,
        end: last,
        n: valid.length,
        complete: valid.length === 7,
        moderate: valid.length ? mod : null,
        vigorous: valid.length ? vig : null,
        weighted: valid.length ? mod + 2 * vig : null,
      };
    });
  }
  function ranks(values) {
    const order = values.map((v, i) => ({ v, i })).sort((a, b) => a.v - b.v),
      result = [];
    for (let i = 0; i < order.length;) {
      let j = i + 1;
      while (j < order.length && order[j].v === order[i].v) j++;
      for (let k = i; k < j; k++) result[order[k].i] = (i + j - 1) / 2 + 1;
      i = j;
    }
    return result;
  }
  function correlation(x, y) {
    const mx = mean(x),
      my = mean(y);
    let xx = 0,
      yy = 0,
      xy = 0;
    x.forEach((v, i) => {
      xx += (v - mx) ** 2;
      yy += (y[i] - my) ** 2;
      xy += (v - mx) * (y[i] - my);
    });
    return xx && yy ? xy / Math.sqrt(xx * yy) : null;
  }
  function relationship(
    rows,
    x,
    y,
    start,
    end,
    lag = 0,
    adjust = "none",
    options = {},
  ) {
    const byDay = new Map(rows.map((r) => [r.day, r]));
    let pairs = days(start, end)
      .filter((d) => allowedDay(d, options.weekday))
      .flatMap((day) => {
        const xDay = shift(day, -lag),
          a = value(byDay.get(xDay), x, options),
          b = value(byDay.get(day), y, options);
        return a === null || b === null ? [] : [{ day, xDay, x: a, y: b }];
      });
    if (adjust === "month") {
      const groups = new Map();
      pairs.forEach((p) => {
        const k = p.day.slice(0, 7);
        if (!groups.has(k)) groups.set(k, []);
        groups.get(k).push(p);
      });
      pairs = [...groups.values()]
        .filter((g) => g.length >= 5)
        .flatMap((g) => {
          const mx = mean(g.map((p) => p.x)),
            my = mean(g.map((p) => p.y));
          return g.map((p) => ({
            ...p,
            rawX: p.x,
            rawY: p.y,
            x: p.x - mx,
            y: p.y - my,
          }));
        });
    }
    const rho =
      pairs.length >= 30
        ? correlation(
            ranks(pairs.map((p) => p.x)),
            ranks(pairs.map((p) => p.y)),
          )
        : null;
    return { pairs, rho, n: pairs.length };
  }
  return {
    shift,
    days,
    median,
    quantile,
    coverage,
    value,
    summarize,
    compare,
    changes,
    sleepHabits,
    weeklyIntensity,
    relationship,
    previousYear,
  };
});
