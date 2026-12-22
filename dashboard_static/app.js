/* Garmin Archive. Health observations stay in memory; only view preferences persist. */
"use strict";
(() => {
  const $ = (id) => document.getElementById(id);
  const DAY = 86400000;
  const PAGE_SIZE = 12;
  const STORE_KEY = "garmin-archive-preferences-v2";
  const summaries = window.DashboardSummary;
  const insights = window.DashboardInsights;
  const DEFAULTS = {
    period: "week",
    start: "",
    end: "",
    weekday: "all",
    source: "all",
    partial: false,
    metric: "steps",
    bucket: "day",
    chart: "line",
    tab: "overview",
    x: "sleep_hours",
    y: "resting_hr_bpm",
    weekdayMetric: "steps",
    sport: "all",
    search: "",
    comparison: "year",
    changesComparison: "year",
    sleepReference: "7",
    lag: "1",
    adjustment: "none",
    pool: "all",
    coverageMetric: "steps",
  };
  let state = { ...DEFAULTS };
  let archive = null;
  let overviewEntries = [];
  let detailRowsCache = new Map();
  let detailOpen = false;
  let recordPage = 0;
  let activityPage = 0;
  let coveragePage = 0;
  let preparingHourly = false;
  let refreshing = false;
  let loading = false;
  let plotTips = [];
  let resizeTimer;
  const number = new Intl.NumberFormat(undefined);
  const dateFormat = new Intl.DateTimeFormat(undefined, {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  });
  const shortDate = new Intl.DateTimeFormat(undefined, {
    day: "numeric",
    month: "short",
    timeZone: "UTC",
  });
  const weekdays = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
  const escapeHTML = (value) =>
    String(value ?? "").replace(
      /[&<>"']/g,
      (c) =>
        ({
          "&": "&amp;",
          "<": "&lt;",
          ">": "&gt;",
          '"': "&quot;",
          "'": "&#39;",
        })[c],
    );
  const validDay = (value) =>
    typeof value === "string" &&
    /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(`${value}T00:00:00Z`)) &&
    new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
  const parseDay = (day) => new Date(`${day}T00:00:00Z`);
  const iso = (date) => date.toISOString().slice(0, 10);
  const addDays = (day, count) =>
    iso(new Date(parseDay(day).getTime() + count * DAY));
  const dayCount = (start, end) =>
    Math.round((parseDay(end) - parseDay(start)) / DAY) + 1;
  const prettyDay = (day, short = false) =>
    validDay(day)
      ? (short ? shortDate : dateFormat).format(parseDay(day))
      : "Not available";
  const isValue = (value) =>
    typeof value === "number" && Number.isFinite(value);
  const sum = (values) => values.reduce((a, b) => a + b, 0);
  const mean = (values) => (values.length ? sum(values) / values.length : null);
  const plural = (n, word) =>
    `${number.format(n)} ${n !== 1 && word === "activity" ? "activities" : word + (n === 1 ? "" : "s")}`;
  const allMetrics = () => [...archive.metrics, ...summaries.ACTIVITY_METRICS];
  const metric = (key = state.metric) =>
    allMetrics().find((m) => m.key === key) || archive.metrics[0];
  const activityMetric = (key) =>
    summaries.ACTIVITY_METRICS.some((m) => m.key === key);
  const averageFormat = (value, m) =>
    formatValue(
      value,
      m.key === "activity_count"
        ? { ...m, decimals: 2 }
        : m.key === "activity_duration_minutes"
          ? { ...m, decimals: 1 }
          : m,
    );
  const unitText = (m) =>
    m?.unit === "clock"
      ? ""
      : {
          steps: "steps",
          bpm: "bpm",
          hours: "hrs",
          breaths_per_minute: "br/min",
          breaths_per_min: "br/min",
          "breaths/min": "br/min",
          score: "pts",
          points: "pts",
        }[m?.unit] ||
        m?.unit ||
        "";
  const formatValue = (value, m, withUnit = false) => {
    if (!isValue(value)) return "—";
    if (m?.unit === "clock") {
      const minutes = ((Math.round(value * 60) % 1440) + 1440) % 1440;
      return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
    }
    const precision = Math.max(0, Math.min(3, Number(m?.decimals) || 0));
    return (
      new Intl.NumberFormat(undefined, {
        maximumFractionDigits: precision,
        minimumFractionDigits: precision,
      }).format(value) + (withUnit && unitText(m) ? ` ${unitText(m)}` : "")
    );
  };
  function dateSequence(start, end) {
    if (!validDay(start) || !validDay(end) || end < start) return [];
    const count = dayCount(start, end);
    if (count > 20000) return [];
    return Array.from({ length: count }, (_, i) => addDays(start, i));
  }
  function eligibleDay(day) {
    if (!validDay(day) || day < state.start || day > state.end) return false;
    const weekday = parseDay(day).getUTCDay();
    return (
      state.weekday === "all" ||
      (state.weekday === "weekend"
        ? weekday === 0 || weekday === 6
        : weekday > 0 && weekday < 6)
    );
  }
  function sourceFor(row, key) {
    const source = row?.sources?.[key];
    return typeof source === "string" ? source : null;
  }
  function isPartial(row, key) {
    return (
      Array.isArray(row?.partial_metrics) && row.partial_metrics.includes(key)
    );
  }
  function observation(row, key) {
    if (!row || !isValue(row[key])) return null;
    if (state.source !== "all" && sourceFor(row, key) !== state.source)
      return null;
    if (!state.partial && isPartial(row, key)) return null;
    return row[key];
  }
  function allDayRows() {
    if (!detailRowsCache.has(state.source)) {
      const rows = new Map(archive.days.map((row) => [row.day, row]));
      for (const activity of summaries.activityDays(archive, state.source)) {
        const row = rows.get(activity.day) || { day: activity.day };
        rows.set(activity.day, {
          ...row,
          ...activity,
          sources: { ...row.sources, ...activity.sources },
          partial_metrics: [
            ...(row.partial_metrics || []),
            ...(activity.partial_metrics || []),
          ],
        });
      }
      detailRowsCache.set(state.source, rows);
    }
    return detailRowsCache.get(state.source);
  }
  function rowsForSlice() {
    const byDay = allDayRows();
    return dateSequence(state.start, state.end)
      .filter(eligibleDay)
      .map((day) => byDay.get(day) || { day });
  }
  function stats(rows, key) {
    const included = rows
      .map((row) => ({
        day: row.day,
        value: observation(row, key),
        partial: isPartial(row, key),
      }))
      .filter((row) => row.value !== null);
    const values = included.map((row) => row.value);
    const low = included.reduce(
      (a, b) => (a === null || b.value < a.value ? b : a),
      null,
    );
    const high = included.reduce(
      (a, b) => (a === null || b.value > a.value ? b : a),
      null,
    );
    return {
      mean: mean(values),
      count: values.length,
      eligible: rows.length,
      total: sum(values),
      low,
      high,
      partial: included.filter((row) => row.partial).length,
    };
  }
  function savePreferences() {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify(state));
    } catch (_) {
      /* Private browsing can disable storage. */
    }
  }
  function loadPreferences() {
    try {
      const saved = summaries.reopenedView(
        JSON.parse(localStorage.getItem(STORE_KEY) || "null"),
      );
      if (saved && typeof saved === "object") {
        Object.keys(DEFAULTS).forEach((key) => {
          if (typeof saved[key] === typeof DEFAULTS[key])
            state[key] = saved[key];
        });
      }
    } catch (_) {
      /* Invalid preferences are safely replaced. */
    }
  }
  function normalizePreferences() {
    for (const [key, options] of Object.entries({
      period: ["day", "week", "month", "year", "all", "custom"],
      weekday: ["all", "weekday", "weekend"],
      source: ["all", "api", "export"],
      bucket: ["day", "week", "month"],
      chart: ["line", "bar"],
      tab: ["overview", "explore", "activities", "coverage", "research"],
      comparison: ["previous", "year", "seasonal"],
      changesComparison: ["previous", "year", "seasonal"],
      sleepReference: ["7", "7.5", "8"],
      lag: ["0", "1", "2", "7"],
      adjustment: ["none", "month"],
      pool: ["all", "25", "50"],
    })) {
      if (!options.includes(state[key])) state[key] = DEFAULTS[key];
    }
    if (!allMetrics().some((m) => m.key === state.metric))
      state.metric = "steps";
    ["x", "y", "weekdayMetric", "coverageMetric"].forEach((key) => {
      if (!archive.metrics.some((m) => m.key === state[key]))
        state[key] = archive.metrics[0].key;
    });
    if (
      !validDay(state.start) ||
      !validDay(state.end) ||
      state.start > state.end ||
      dayCount(state.start, state.end) > 20000
    )
      setPeriod(state.period === "custom" ? "month" : state.period, false);
    if (state.end > archive.today) {
      state.end = archive.today;
      if (state.start > state.end) state.start = state.end;
    }
    if (state.period === "all") {
      state.start = archive.range.start || addDays(archive.today, -30);
      state.end = archive.range.end || addDays(archive.today, -1);
    }
  }
  function setPeriod(period, rerender = true) {
    state.period = period;
    if (period === "all") {
      state.start = archive.range.start || addDays(archive.today, -30);
      state.end = archive.range.end || addDays(archive.today, -1);
    } else if (period !== "custom") {
      const end = validDay(state.end) ? state.end : addDays(archive.today, -1);
      const length = { day: 1, week: 7, month: 30, year: 365 }[period];
      state.end = end;
      state.start = addDays(end, 1 - length);
    }
    if (rerender) update();
  }
  function update(resetPages = true) {
    if (resetPages) {
      recordPage = 0;
      activityPage = 0;
      coveragePage = 0;
    }
    savePreferences();
    render();
  }
  function syncControls() {
    document
      .querySelectorAll("[data-period]")
      .forEach((el) =>
        el.setAttribute(
          "aria-pressed",
          String(el.dataset.period === state.period),
        ),
      );
    document
      .querySelectorAll("[data-chart]")
      .forEach((el) =>
        el.setAttribute(
          "aria-pressed",
          String(el.dataset.chart === state.chart),
        ),
      );
    document
      .querySelectorAll("[data-tab]")
      .forEach((el) =>
        el.setAttribute("aria-pressed", String(el.dataset.tab === state.tab)),
      );
    ["overview", "explore", "activities", "coverage", "research"].forEach((tab) => {
      $(`${tab}-view`).hidden = state.tab !== tab;
    });
    const controlsHost = $(`${state.tab}-controls`);
    if (controlsHost && $("detail-controls").parentElement !== controlsHost)
      controlsHost.append($("detail-controls"));
    $("detail-panel").hidden = !detailOpen;
    for (const [id, key] of Object.entries({
      "date-start": "start",
      "date-end": "end",
      "weekday-filter": "weekday",
      "source-filter": "source",
      "metric-select": "metric",
      "bucket-select": "bucket",
      "x-metric": "x",
      "y-metric": "y",
      "weekday-metric": "weekdayMetric",
      "sport-filter": "sport",
      "activity-search": "search",
      "comparison-mode": "comparison",
      "changes-comparison": "changesComparison",
      "sleep-reference": "sleepReference",
      "relationship-lag": "lag",
      "relationship-adjust": "adjustment",
      "pool-filter": "pool",
      "coverage-metric": "coverageMetric",
    }))
      $(id).value = state[key];
    $("partial-filter").checked = state.partial;
    $("date-start").max = state.end;
    $("date-end").min = state.start;
    $("date-end").max = archive.today;
    $("previous").disabled = state.period === "all";
    $("next").disabled = state.period === "all" || state.end >= archive.today;
    $("range-label").textContent =
      state.start === state.end
        ? prettyDay(state.start)
        : rangeText(state.start, state.end);
  }
  function render() {
    if (!archive) return;
    hideTooltip();
    plotTips = [];
    syncControls();
    const rows = rowsForSlice();
    const rangeName = {
      day: "1 day",
      week: "7 days",
      month: "30 days",
      year: "365 days",
      all: "Full archive",
      custom: "Custom range",
    }[state.period];
    $("slice-note").textContent =
      `${rangeName} · ${plural(rows.length, "eligible day")} · ${state.partial ? "Partial days included" : "Partial days excluded"} · ${escapeHTML(archive.timezone)} dates`;
    $("load-history").hidden = !archive.before;
    $("changes-panel").hidden = Boolean(archive.before);
    $("fitness-panel").hidden = Boolean(archive.before);
    $("activity-count").hidden = Boolean(archive.before);
    $("activity-count").textContent = number.format(
      filteredActivities(false).length,
    );
    if (state.tab === "overview") renderOverview(rows);
    if (state.tab === "explore") renderExplore(rows);
    if (state.tab === "activities") renderActivities();
    if (state.tab === "coverage") renderCoverage(rows);
    if (state.tab === "research") window.ResearchUI.show(archive, escapeHTML);
    bindPlotTooltips();
  }
  function summaryCard(label, value, note, primary = false, unit = "") {
    return `<article class="summary-card${primary ? " primary" : ""}"><p class="summary-label">${escapeHTML(label)}</p><p class="summary-value">${escapeHTML(value)}${unit ? `<span class="unit">${escapeHTML(unit)}</span>` : ""}</p><p class="summary-note">${escapeHTML(note)}</p></article>`;
  }
  function sparkline(entry) {
    const points = entry.points;
    const values = points.map((p) => p.value).filter(isValue);
    const width = 220,
      height = 34,
      pad = 4;
    if (!values.length)
      return `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="No observations in the last seven days"><line class="spark-baseline" x1="4" x2="216" y1="27" y2="27"/><text x="110" y="20" text-anchor="middle">No observations</text></svg>`;
    const range = domain(values);
    const x = (i) => pad + (i / 6) * (width - 2 * pad);
    const y = (value) =>
      height -
      pad -
      ((value - range.min) / (range.max - range.min)) * (height - 2 * pad);
    const segments = [];
    let segment = [];
    points.forEach((point, i) => {
      if (!isValue(point.value)) {
        if (segment.length) segments.push(segment);
        segment = [];
      } else segment.push(`${x(i).toFixed(2)},${y(point.value).toFixed(2)}`);
    });
    if (segment.length) segments.push(segment);
    let content = segments
      .filter((part) => part.length > 1)
      .map(
        (part) => `<polyline class="spark-path" points="${part.join(" ")}"/>`,
      )
      .join("");
    points.forEach((point, i) => {
      if (!isValue(point.value)) return;
      const tip = svgTip(
        `${prettyDay(point.day)}\n${entry.metric.label}: ${formatValue(point.value, entry.metric, true)}${point.partial ? "\nPartial observation; excluded from averages" : ""}`,
      );
      content += `<circle class="spark-point${point.partial ? " partial-point" : ""}" cx="${x(i)}" cy="${y(point.value)}" r="2.4"/><circle class="spark-hit" cx="${x(i)}" cy="${y(point.value)}" r="9" data-tip="${tip}"><title>${escapeHTML(plotTips[tip])}</title></circle>`;
    });
    return `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="Last seven days: ${values.length} observations; gaps are missing data">${content}</svg>`;
  }
  function renderLastNight() {
    const night = summaries.lastNight(archive, overviewEntries);
    const panel = $("last-night");
    panel.hidden =
      !night || (!night.recorded && archive.provider !== "personal");
    if (panel.hidden) return;
    $("last-night-date").textContent = prettyDay(night.day);
    $("last-night-values").innerHTML = night.recorded
      ? night.readings
          .map(({ key, value, usual }) => {
            const m = metric(key);
            return compactStat(
              m.label,
              formatValue(value, m, true),
              usual.n
                ? `28-day average ${averageFormat(usual.mean, m)} · ${usual.n}/${usual.expected} nights`
                : "No 28-day average yet",
            );
          })
          .join("")
      : "";
    $("last-night-note").textContent = night.recorded
      ? "Collected today, so Garmin may still revise it. Averages end yesterday."
      : "No sleep collected for last night yet. It appears after your watch syncs and the next collection runs.";
  }
  function renderTiles() {
    const anchor = addDays(archive.today, -1);
    $("snapshot-date").textContent = `Yesterday · ${prettyDay(anchor)}`;
    $("snapshot-note").textContent =
      "Averages end yesterday · exclude partial / limited coverage · select a tile for detail";
    for (const id of ["metric-grid", "extra-metric-grid"]) {
      const extra = new Set([
        "bedtime_hour",
        "wake_hour",
        "moderate_minutes",
        "vigorous_minutes",
        "intensity_minutes",
        "awake_stress",
        "sleep_stress",
      ]);
      $(id).innerHTML = overviewEntries
        .filter(
          (entry) =>
            entry.metric.key !== "vo2_max" &&
            extra.has(entry.metric.key) === (id === "extra-metric-grid"),
        )
        .map((entry) => {
          const m = entry.metric;
          const active = detailOpen && state.metric === m.key;
          const dailyLabel = entry.latestPartial
            ? "Yesterday · partial"
            : "Yesterday";
          const average = (period, label) =>
            `<div class="tile-average"><span class="tile-average-label">${label}</span><strong>${escapeHTML(averageFormat(period.mean, m))}</strong><span class="tile-average-count">${period.n}/${period.expected} days</span></div>`;
          return `<button type="button" class="metric-tile${activityMetric(m.key) ? " activity-tile" : ""}" data-metric="${escapeHTML(m.key)}" aria-pressed="${active}" aria-expanded="${active}" aria-controls="detail-panel"><div class="tile-header"><p class="category">${escapeHTML(m.category)}</p><h3>${escapeHTML(m.label)}</h3></div><div class="tile-latest${entry.latestPartial ? " partial-value" : ""}"><strong>${escapeHTML(formatValue(entry.latest, m))}</strong><span class="unit">${isValue(entry.latest) ? escapeHTML(unitText(m)) : ""}</span><span class="tile-date">${dailyLabel}</span></div><div class="tile-averages">${average(entry.week, "7d avg")}${average(entry.month, "28d avg")}</div><div class="tile-sparkline">${sparkline(entry)}</div><div class="tile-footnote"><span>Last 7 days</span><span>${entry.latest === null ? "No value yesterday" : entry.latestPartial ? "Partial value" : "View detail ↗"}</span></div></button>`;
        })
        .join("");
      $(id)
        .querySelectorAll("[data-metric]")
        .forEach((button) => {
          button.addEventListener("click", async () => {
            if (archive.before && !(await loadData(true))) return;
            state.metric = button.dataset.metric;
            detailOpen = true;
            update();
            $("detail-panel").scrollIntoView({
              behavior: window.matchMedia("(prefers-reduced-motion: reduce)")
                .matches
                ? "auto"
                : "smooth",
              block: "start",
            });
          });
        });
    }
  }
  const analysisOptions = () => ({
    source: state.source,
    weekday: state.weekday,
  });
  const rangeText = (a, b) =>
    `${prettyDay(a, a.slice(0, 4) === b.slice(0, 4))} – ${prettyDay(b)}`;
  function compactStat(label, value, note = "") {
    return `<div class="compact-stat"><span>${escapeHTML(label)}</span><strong>${escapeHTML(value)}</strong><small>${escapeHTML(note)}</small></div>`;
  }
  function difference(value, m) {
    if (!isValue(value)) return "—";
    if (m.unit === "clock")
      return `${Math.abs(Math.round(value * 60))} min ${value < 0 ? "earlier" : "later"}`;
    return `${value > 0 ? "+" : ""}${formatValue(value, m, true)}`;
  }
  function openMetric(key, start, end) {
    state.metric = key;
    state.tab = "overview";
    if (start && end) {
      state.start = start;
      state.end = end;
      state.period = "custom";
    }
    detailOpen = true;
    update();
    $("detail-panel").scrollIntoView({ block: "start", behavior: "auto" });
    $("metric-select").focus({ preventScroll: true });
  }
  function renderInsightsOverview() {
    const end = addDays(archive.today, -1),
      start = addDays(end, -27);
    const rows = archive.days.filter((r) => r.day >= start && r.day <= end);
    $("changes-period").textContent =
      `28 days · ${rangeText(start, end)} · all sources`;
    const changes = insights.changes(
      archive.days,
      end,
      state.changesComparison,
    );
    $("changes-cards").innerHTML =
      changes
        .map((c) => {
          const m = metric(c.key);
          return `<button class="change-card" type="button" data-change="${escapeHTML(c.key)}"><span>${escapeHTML(m.label)}</span><strong>${escapeHTML(difference(c.delta, m))}</strong><p>${escapeHTML(formatValue(c.target.median, m, true))} vs ${escapeHTML(formatValue(c.reference.median, m, true))} median</p><small>${c.target.n}/28 target days · ${c.reference.n} reference days · ${c.persistent}/4 weekly blocks</small><span class="change-link">Inspect comparison ↗</span></button>`;
        })
        .join("") ||
      `<p class="insight-empty">No sustained change meets the display rules with enough comparable data. This can reflect limited coverage; it is not a health assessment.</p>`;
    $("changes-cards")
      .querySelectorAll("[data-change]")
      .forEach((el) =>
        el.addEventListener("click", () => {
          state.comparison = state.changesComparison;
          state.source = "all";
          state.weekday = "all";
          state.partial = false;
          openMetric(el.dataset.change, start, end);
        }),
      );
    const sleep = insights.sleepHabits(rows, Number(state.sleepReference));
    $("sleep-habits").innerHTML =
      compactStat(
        `Below ${state.sleepReference} hours`,
        sleep.n ? `${sleep.below} / ${sleep.n} nights` : "—",
        `${sleep.n}/28 usable duration records`,
      ) +
      compactStat(
        "Median bedtime",
        formatValue(sleep.bedtime, metric("bedtime_hour")),
        `${sleep.bedtimeN} nights`,
      ) +
      compactStat(
        "Median wake time",
        formatValue(sleep.wake, metric("wake_hour")),
        `${sleep.wakeN} nights`,
      ) +
      compactStat(
        "Bedtime spread",
        isValue(sleep.spread) ? `${Math.round(sleep.spread)} min` : "—",
        "Middle 50% · needs 7 nights",
      );
    $("weekly-intensity").innerHTML = insights
      .weeklyIntensity(archive.days, end)
      .map(
        (w) =>
          `<div class="intensity-row"><span>${escapeHTML(prettyDay(w.start, true))}<small>to ${escapeHTML(prettyDay(w.end, true))}</small></span><strong>${isValue(w.weighted) ? number.format(Math.round(w.weighted)) : "—"}<small>weighted min</small></strong><span>${w.n}/7 days<small>${w.complete ? `${Math.round(w.moderate)} mod · ${Math.round(w.vigorous)} vig` : "Incomplete · observed total"}</small></span></div>`,
      )
      .join("");
    const fitness = (archive.fitness || []).filter((r) => r.day <= end).at(-1);
    $("fitness-summary").innerHTML = compactStat(
      "Latest recorded estimate",
      formatValue(fitness?.value, metric("vo2_max"), true),
      fitness
        ? `Updated ${prettyDay(fitness.day)} · ${dayCount(fitness.day, end) - 1} days before yesterday`
        : "No dated estimates available",
    );
    $("fitness-detail").disabled = !fitness;
  }
  function renderComparison(selected) {
    const c = insights.compare(
      [...allDayRows().values()],
      selected.key,
      state.start,
      state.end,
      state.comparison,
      analysisOptions(),
    );
    const middle = (s) =>
      s.n
        ? `Middle 50%: ${formatValue(s.p25, selected)}–${formatValue(s.p75, selected)}`
        : "No usable observations";
    $("comparison-summary").innerHTML =
      compactStat(
        "Selected median",
        formatValue(c.target.median, selected, true),
        `${c.target.n}/${c.target.expected} usable days · ${middle(c.target)}`,
      ) +
      compactStat(
        "Reference median",
        formatValue(c.reference.median, selected, true),
        `${c.reference.n} usable days · ${middle(c.reference)}`,
      ) +
      compactStat(
        "Difference",
        c.comparable ? difference(c.delta, selected) : "Not comparable",
        c.comparable ? "Selected minus reference median" : c.reason,
      );
    $("comparison-note").textContent =
      `Partial and limited-coverage days are always excluded from comparisons. Wear coverage is unknown on ${c.target.unknown} target and ${c.reference.unknown} reference days; these remain included. Ranges describe variation in observations, not confidence intervals.${state.comparison === "seasonal" ? " Seasonal center gives each eligible year equal weight; its range pools their observations." : ""}`;
    $("comparison-windows").innerHTML = c.references
      .map(
        (r) =>
          `<span>${escapeHTML(rangeText(r.start, r.end))}: ${r.n}/${r.expected} days${r.end >= state.start ? " · overlaps target, excluded" : r.n < Math.max(7, Math.ceil(r.expected * 0.7)) ? " · insufficient coverage, excluded" : ""}</span>`,
      )
      .join("");
    const earliest =
      c.references[0]?.start < state.start
        ? c.references.at(-1).start
        : state.start;
    $("method-changes").textContent = (archive.method_changes || [])
      .filter(
        (m) =>
          m.metrics.includes(selected.key) &&
          m.day >= earliest &&
          m.day <= state.end,
      )
      .map((m) => `${prettyDay(m.day)}: ${m.label}.`)
      .join(" ");
  }
  const coverageNames = {
    observed: "Observed",
    unknown: "Wear unknown",
    limited: "Limited coverage",
    partial: "Partial day",
    missing: "Missing",
    filtered: "Filtered source",
  };
  function renderCoverage(rows) {
    const months = [...new Set(rows.map((r) => r.day.slice(0, 7)))].reverse();
    coveragePage = Math.min(
      coveragePage,
      Math.max(0, Math.ceil(months.length / 12) - 1),
    );
    const visible = months
      .slice(coveragePage * 12, (coveragePage + 1) * 12)
      .reverse();
    const selected = metric(state.coverageMetric),
      counts = {};
    rows.forEach((r) => {
      const c = insights.coverage(r, selected.key, state.source);
      counts[c] = (counts[c] || 0) + 1;
    });
    $("coverage-legend").innerHTML = Object.entries(coverageNames)
      .map(
        ([key, label]) =>
          `<span><i class="coverage-swatch cov-${key}"></i>${label} <strong>${counts[key] || 0}</strong></span>`,
      )
      .join("");
    $("coverage-note").textContent =
      `${selected.label} · ${plural(rows.length, "eligible day")} in selected range · select a date to inspect the stored values.`;
    const byDay = new Map(rows.map((r) => [r.day, r]));
    $("coverage-calendar").innerHTML =
      visible
        .map((month) => {
          const first = `${month}-01`,
            last = iso(
              new Date(
                Date.UTC(
                  Number(month.slice(0, 4)),
                  Number(month.slice(5, 7)),
                  0,
                ),
              ),
            );
          const blanks = (parseDay(first).getUTCDay() + 6) % 7;
          return `<section class="calendar-month"><h3>${escapeHTML(new Intl.DateTimeFormat(undefined, { month: "long", year: "numeric", timeZone: "UTC" }).format(parseDay(first)))}</h3><div class="calendar-days">${weekdays.map((d) => `<span class="calendar-weekday">${d[0]}</span>`).join("")}${"<span></span>".repeat(blanks)}${dateSequence(
            first,
            last,
          )
            .map((day) => {
              if (!byDay.has(day))
                return `<span class="calendar-outside">${Number(day.slice(8))}</span>`;
              const r = byDay.get(day),
                c = insights.coverage(r, selected.key, state.source);
              const title = `${prettyDay(day)} · ${coverageNames[c]} · ${formatValue(r[selected.key], selected, true)}`;
              return `<button type="button" class="calendar-day cov-${c}" data-day="${day}" title="${escapeHTML(title)}" aria-label="${escapeHTML(title)}">${Number(day.slice(8))}</button>`;
            })
            .join("")}</div></section>`;
        })
        .join("") ||
      `<p class="insight-empty">No calendar days match this slice.</p>`;
    $("coverage-calendar")
      .querySelectorAll("[data-day]")
      .forEach((b) =>
        b.addEventListener("click", () => showDay(b.dataset.day)),
      );
    $("coverage-page-label").textContent = visible.length
      ? `${visible[0]} – ${visible.at(-1)} · ${months.length} months in range`
      : "No months";
    $("coverage-previous").disabled = (coveragePage + 1) * 12 >= months.length;
    $("coverage-next").disabled = coveragePage === 0;
  }
  function renderHourly() {
    const hours = (archive.hourly || []).filter(
      (h) =>
        eligibleDay(h.day) &&
        !h.partial &&
        (state.source === "all" || h.source === state.source),
    );
    const recorded = (archive.hourly || []).map((h) => h.day).sort();
    const history = archive.hourly_history || {};
    $("hourly-scope").textContent = recorded.length
      ? `Available hourly records: ${rangeText(recorded[0], recorded.at(-1))} · gaps may occur`
      : archive.provider === "personal"
        ? "The Personal API does not provide the all-day stress samples for this chart."
        : "Hourly records have not been prepared for this archive.";
    $("prepare-hourly").hidden = !summaries.canPrepareHourly(archive);
    $("prepare-hourly").disabled = preparingHourly;
    $("prepare-hourly").textContent = preparingHourly
      ? "Preparing local history…"
      : "Prepare local hourly history";
    const groups = Array.from({ length: 24 }, (_, hour) => {
      const values = hours.filter((h) => h.hour === hour).map((h) => h.value);
      return {
        hour,
        n: values.length,
        value: values.length >= 3 ? insights.median(values) : null,
      };
    });
    $("hourly-chart").innerHTML = groups
      .map((g) => {
        const title = `${String(g.hour).padStart(2, "0")}:00 · ${g.n} days · ${isValue(g.value) ? `${Math.round(g.value)} stress points` : "insufficient data"}`;
        return `<div class="hour-column" title="${escapeHTML(title)}" tabindex="0" aria-label="${escapeHTML(title)}"><span class="hour-count">${g.n}</span><div class="hour-track">${isValue(g.value) ? `<div class="hour-bar" style="height:${g.value}%"></div>` : ""}</div><span>${g.hour % 3 === 0 ? String(g.hour).padStart(2, "0") : ""}</span></div>`;
      })
      .join("");
    if (!preparingHourly)
      $("hourly-status").textContent =
        `${plural(new Set(hours.map((h) => h.day)).size, "day")} contribute to this slice; counts above each hour show eligible days. ${history.files ? `Prepared history examined ${history.files} indexed monitoring files (bounded to the latest 1,000 by filename sequence); ${history.errors || 0} decode failures. This is not exhaustive historical coverage.` : archive.provider === "personal" || archive.delivery?.mode === "cloud" ? "Historical detail is shown when included in an imported archive." : "Historical detail can be prepared locally from the original export."}`;
  }
  async function prepareHourly() {
    if (preparingHourly || !summaries.canPrepareHourly(archive)) return;
    preparingHourly = true;
    renderHourly();
    $("hourly-status").textContent =
      "Decoding a bounded set of local FIT files. This can take a moment…";
    try {
      await readResponse(
        await fetch("/api/hourly", {
          method: "POST",
          headers: { "X-Dashboard-Request": "1" },
          credentials: "same-origin",
        }),
      );
      preparingHourly = false;
      await loadData();
    } catch (error) {
      $("hourly-status").textContent = error.message;
    } finally {
      preparingHourly = false;
      $("prepare-hourly").disabled = false;
      $("prepare-hourly").textContent = "Prepare local hourly history";
    }
  }
  function renderOverview(rows) {
    renderLastNight();
    renderTiles();
    renderInsightsOverview();
    if (!detailOpen) return;
    const selected = metric();
    const summary = stats(rows, selected.key);
    $("metric-heading").textContent = selected.label;
    $("summary-cards").innerHTML =
      summaryCard(
        selected.key === "vo2_max" ? "Update average" : "Daily average",
        averageFormat(summary.mean, selected),
        `${plural(summary.count, "observed day")}${summary.partial ? ` · ${summary.partial} partial` : ""}`,
        true,
        summary.count ? unitText(selected) : "",
      ) +
      summaryCard(
        "Coverage",
        `${number.format(summary.count)} / ${number.format(summary.eligible)}`,
        "Days displayed with current filters",
      ) +
      summaryCard(
        "Low",
        formatValue(summary.low?.value, selected),
        summary.low ? prettyDay(summary.low.day, true) : "No value",
        false,
        summary.low ? unitText(selected) : "",
      ) +
      summaryCard(
        "High",
        formatValue(summary.high?.value, selected),
        summary.high ? prettyDay(summary.high.day, true) : "No value",
        false,
        summary.high ? unitText(selected) : "",
      );
    $("trend-title").textContent = {
      day: "Daily observations",
      week: "Weekly averages",
      month: "Monthly averages",
    }[state.bucket];
    $("trend-subtitle").textContent =
      selected.key === "vo2_max"
        ? "Only dated Garmin estimates; gaps between updates stay empty. Grouped values average the observed updates."
        : selected.key === "awake_stress"
          ? "Available from historical export summaries; newer API days may have no awake-stress value. Grouped values average observed days."
          : selected.unit === "clock"
            ? "Recorded local clock time · grouped values average observed nights"
            : activityMetric(selected.key)
              ? "Daily totals of recorded activities. Unknown days stay missing; a recorded zero is not a claim of no movement."
              : state.bucket === "day"
                ? `${selected.label} · ${unitText(selected)}`
                : "Mean of observed daily values · weeks start Monday";
    $("partial-legend").hidden = !summary.partial;
    trendChart(bucketRows(rows, selected.key), selected);
    renderRecords(rows, selected);
    renderComparison(selected);
  }
  function bucketRows(rows, key) {
    const groups = new Map();
    const allDates = dateSequence(state.start, state.end);
    const byDay = new Map(rows.map((row) => [row.day, row]));
    allDates.forEach((day) => {
      const date = parseDay(day);
      const bucket =
        state.bucket === "month"
          ? `${day.slice(0, 7)}-01`
          : state.bucket === "week"
            ? addDays(day, -((date.getUTCDay() + 6) % 7))
            : day;
      if (!groups.has(bucket))
        groups.set(bucket, {
          day: bucket,
          start: day,
          end: day,
          values: [],
          partial: false,
          expected: 0,
        });
      const group = groups.get(bucket);
      group.end = day;
      if (!eligibleDay(day)) return;
      group.expected++;
      const row = byDay.get(day);
      const value = observation(row, key);
      if (value !== null) {
        group.values.push(value);
        group.partial ||= isPartial(row, key);
      }
    });
    return Array.from(groups.values()).map((group) => ({
      ...group,
      value: mean(group.values),
      count: group.values.length,
    }));
  }
  function chartEmpty(container, title, description) {
    $(container).innerHTML =
      `<div class="empty-state"><strong>${escapeHTML(title)}</strong><p>${escapeHTML(description)}</p></div>`;
  }
  function chartDimensions(id) {
    const el = $(id);
    return {
      width: Math.max(
        280,
        el.clientWidth - (window.innerWidth <= 600 ? 14 : 36),
      ),
      height: Math.max(210, el.clientHeight - 12),
    };
  }
  function domain(values, fromZero = false) {
    let min = Math.min(...values),
      max = Math.max(...values);
    if (fromZero) min = Math.min(0, min);
    const delta = max - min;
    if (!delta) {
      max += Math.max(1, Math.abs(max) * 0.08);
      min -= fromZero ? 0 : Math.max(1, Math.abs(min) * 0.08);
    } else {
      max += delta * 0.13;
      if (!fromZero) min -= delta * 0.13;
    }
    if (Math.min(...values) >= 0) min = Math.max(0, min);
    return { min, max };
  }
  function niceAxis(value) {
    if (Math.abs(value) >= 10000) return `${(value / 1000).toFixed(0)}k`;
    if (Math.abs(value) >= 1000)
      return `${(value / 1000).toFixed(1).replace(/\.0$/, "")}k`;
    return new Intl.NumberFormat(undefined, {
      maximumFractionDigits: Math.abs(value) < 10 ? 1 : 0,
    }).format(value);
  }
  function svgTip(text) {
    plotTips.push(text);
    return plotTips.length - 1;
  }
  function trendChart(points, selected) {
    const values = points.map((p) => p.value).filter(isValue);
    if (!values.length) {
      chartEmpty(
        "trend-chart",
        "No observations in this slice",
        "Try a wider period, another source, or include partial days.",
      );
      return;
    }
    const { width, height } = chartDimensions("trend-chart");
    const left = 45,
      right = 19,
      top = 22,
      bottom = 35;
    const innerW = width - left - right,
      innerH = height - top - bottom;
    const range = domain(values, state.chart === "bar");
    const x = (i) =>
      left +
      (points.length <= 1 ? innerW / 2 : (i / (points.length - 1)) * innerW);
    const y = (value) =>
      top + ((range.max - value) / (range.max - range.min)) * innerH;
    const baseline = top + innerH;
    let content = `<defs><linearGradient id="trend-fill" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#7b9bff" stop-opacity=".14"/><stop offset="100%" stop-color="#7b9bff" stop-opacity=".01"/></linearGradient></defs>`;
    for (let i = 0; i <= 4; i++) {
      const value = range.min + ((range.max - range.min) * i) / 4;
      content += `<line class="gridline" x1="${left}" x2="${width - right}" y1="${y(value)}" y2="${y(value)}"/><text x="${left - 11}" y="${y(value) + 4}" text-anchor="end">${selected.unit === "clock" ? formatValue(value, selected) : niceAxis(value)}</text>`;
    }
    const tickCount = Math.min(points.length, width < 500 ? 4 : 7);
    const tickIndices = [
      ...new Set(
        Array.from({ length: tickCount }, (_, i) =>
          Math.round((i * (points.length - 1)) / Math.max(1, tickCount - 1)),
        ),
      ),
    ];
    tickIndices.forEach((index) => {
      content += `<text x="${x(index)}" y="${height - 8}" text-anchor="${index === 0 && points.length > 1 ? "start" : index === points.length - 1 && points.length > 1 ? "end" : "middle"}">${escapeHTML(prettyDay(points[index].start, true))}</text>`;
    });
    if (state.chart === "line") {
      const segments = [];
      let segment = [];
      points.forEach((point, index) => {
        if (point.value === null) {
          if (segment.length) segments.push(segment);
          segment = [];
        } else segment.push([x(index), y(point.value)]);
      });
      if (segment.length) segments.push(segment);
      segments.forEach((part) => {
        const path = part
          .map(
            (position, index) =>
              `${index ? "L" : "M"}${position[0].toFixed(2)},${position[1].toFixed(2)}`,
          )
          .join(" ");
        if (part.length > 1)
          content += `<path class="area-path" d="${path} L${part.at(-1)[0]},${baseline} L${part[0][0]},${baseline} Z"/><path class="trend-path" d="${path}"/>`;
      });
    }
    points.forEach((point, index) => {
      if (point.value === null) return;
      const dateLabel =
        point.start === point.end
          ? prettyDay(point.start)
          : `${prettyDay(point.start, true)} – ${prettyDay(point.end)}`;
      const text = `${dateLabel}\n${selected.label}: ${state.bucket === "day" ? formatValue(point.value, selected, true) : `${averageFormat(point.value, selected)} ${unitText(selected)} average`}\n${point.count} of ${point.expected} eligible days${point.partial ? " · Includes partial data" : ""}`;
      const tip = svgTip(text);
      if (state.chart === "bar") {
        const barWidth = Math.max(
          1,
          Math.min(35, (innerW / points.length) * 0.66),
        );
        content += `<rect class="chart-bar${point.partial ? " partial-point" : ""}" x="${x(index) - barWidth / 2}" y="${y(point.value)}" width="${barWidth}" height="${Math.max(1, baseline - y(point.value))}" rx="2" data-tip="${tip}" tabindex="0" aria-label="${escapeHTML(text)}"><title>${escapeHTML(text)}</title></rect>`;
      } else {
        content += `<circle class="point${point.partial ? " partial-point" : ""}" cx="${x(index)}" cy="${y(point.value)}" r="${points.length > 160 ? 2 : points.length > 50 ? 2.7 : 4}"/><circle class="hit-area" cx="${x(index)}" cy="${y(point.value)}" r="${Math.min(12, Math.max(6, (innerW / points.length) * 0.48))}" data-tip="${tip}" tabindex="0" aria-label="${escapeHTML(text)}"><title>${escapeHTML(text)}</title></circle>`;
      }
    });
    $("trend-chart").innerHTML =
      `<svg class="chart-svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeHTML(selected.label)} trend with ${values.length} observed ${escapeHTML(state.bucket)} points. Missing data creates gaps.">${content}</svg>`;
  }
  function coverageLabel(row, key) {
    if (!isValue(row[key]))
      return {
        label: "Missing",
        css: "missing",
        detail: "No stored observation",
      };
    if (state.source !== "all" && sourceFor(row, key) !== state.source)
      return {
        label: "Filtered source",
        css: "missing",
        detail: "Excluded by source filter",
      };
    if (isPartial(row, key))
      return {
        label: state.partial ? "Partial · included" : "Partial · excluded",
        css: "partial",
        detail: "A partial observation is stored",
      };
    const quality = insights.coverage(row, key, state.source);
    return {
      label: coverageNames[quality] || "Observed",
      css: quality === "limited" ? "partial" : "",
      detail:
        "Observation available; wear coverage is separate from collection time",
    };
  }
  function sourceLabel(source) {
    return source === "api"
      ? "API collection"
      : source === "export"
        ? "Garmin export"
        : source === "mixed"
          ? "API + export"
          : "—";
  }
  function pagination(id, total, page, onChange) {
    const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
    $(id).innerHTML =
      `<span>${total ? `${number.format(page * PAGE_SIZE + 1)}–${number.format(Math.min(total, (page + 1) * PAGE_SIZE))} of ${number.format(total)} records` : "0 records"}</span><div class="pagination-controls"><button type="button" class="icon-button" data-page="previous" aria-label="Previous records" ${page <= 0 ? "disabled" : ""}>←</button><button type="button" class="icon-button" data-page="next" aria-label="Next records" ${page >= pages - 1 ? "disabled" : ""}>→</button></div>`;
    $(id)
      .querySelectorAll("[data-page]")
      .forEach((button) =>
        button.addEventListener("click", () =>
          onChange(page + (button.dataset.page === "next" ? 1 : -1)),
        ),
      );
  }
  function renderRecords(rows, selected) {
    const sorted = [...rows].reverse();
    recordPage = Math.min(
      recordPage,
      Math.max(0, Math.ceil(sorted.length / PAGE_SIZE) - 1),
    );
    $("record-metric-heading").textContent = selected.label;
    $("records-body").innerHTML =
      sorted
        .slice(recordPage * PAGE_SIZE, (recordPage + 1) * PAGE_SIZE)
        .map((row) => {
          const coverage = coverageLabel(row, selected.key);
          const value = observation(row, selected.key);
          return `<tr><td class="table-date">${escapeHTML(prettyDay(row.day))}</td><td class="${value === null ? "table-muted" : ""}">${escapeHTML(formatValue(value, selected, true))}</td><td class="table-muted">${escapeHTML(sourceLabel(sourceFor(row, selected.key)))}</td><td><span class="badge ${coverage.css}">${escapeHTML(coverage.label)}</span></td><td><button type="button" class="detail-button" data-day="${escapeHTML(row.day)}" aria-label="View details for ${escapeHTML(prettyDay(row.day))}">View day ↗</button></td></tr>`;
        })
        .join("") ||
      `<tr><td colspan="5" class="table-empty"><div class="empty-state"><strong>No days match this slice</strong><p>Change the date range or day-of-week filter.</p></div></td></tr>`;
    $("records-body")
      .querySelectorAll("[data-day]")
      .forEach((button) =>
        button.addEventListener("click", () => showDay(button.dataset.day)),
      );
    pagination("records-pagination", sorted.length, recordPage, (page) => {
      recordPage = page;
      renderRecords(rows, selected);
    });
  }
  function showDay(day) {
    const row = allDayRows().get(day) || { day };
    $("detail-date").textContent = prettyDay(day);
    $("detail-sync").textContent = row.watch_sync_at
      ? `Watch last synced: ${formatTimestamp(row.watch_sync_at)}`
      : "Watch sync time is unavailable for this day.";
    if (
      isValue(row.wear?.valid_stress_minutes) &&
      isValue(row.wear?.off_wrist_minutes)
    )
      $("detail-sync").textContent +=
        ` Export coverage: ${number.format(row.wear.valid_stress_minutes)} valid stress minutes; ${number.format(row.wear.off_wrist_minutes)} off-wrist minutes.`;
    $("day-details").innerHTML = `<table><tbody>${allMetrics()
      .map((m) => {
        const coverage = coverageLabel(row, m.key);
        return `<tr><td>${escapeHTML(m.label)}</td><td>${escapeHTML(formatValue(row[m.key], m, true))}</td><td>${escapeHTML(sourceLabel(sourceFor(row, m.key)))}<br><span class="badge ${coverage.css}">${escapeHTML(coverage.label)}</span></td></tr>`;
      })
      .join("")}</tbody></table>`;
    $("day-dialog").showModal();
  }
  function renderExplore(rows) {
    const axisMetric = (key) =>
      state.adjustment === "month"
        ? {
            ...metric(key),
            label: `${metric(key).label} deviation`,
            unit: metric(key).unit === "clock" ? "h" : metric(key).unit,
          }
        : metric(key);
    const xMetric = axisMetric(state.x),
      yMetric = axisMetric(state.y);
    const result = insights.relationship(
      archive.days,
      state.x,
      state.y,
      state.start,
      state.end,
      Number(state.lag),
      state.adjustment,
      analysisOptions(),
    );
    const { pairs, rho } = result;
    scatterChart(pairs, xMetric, yMetric);
    $("relationship-description").textContent =
      `${metric(state.x).label}${state.lag !== "0" ? ` ${state.lag} calendar day(s) earlier` : " on the same day"} → ${metric(state.y).label}. Dates and weekday filters apply to the vertical metric; earlier values may fall before the slice. Missing dates are never bridged.`;
    const pairedCount = `${plural(pairs.length, "paired day")} of ${rows.length} eligible`;
    $("correlation-note").textContent =
      `${pairedCount}. ${state.x === state.y && state.lag === "0" ? "Choose two different metrics." : pairs.length < 30 ? "At least 30 pairs are required to display a correlation." : rho === null ? "Correlation is undefined because a metric has no variation." : `Spearman ρ = ${rho.toFixed(2)} (rank association).`} ${state.adjustment === "month" ? "Both values are centered within each outcome calendar month; months with fewer than five pairs are excluded. This reduces monthly drift but does not fully control seasonality." : "Raw patterns can reflect seasonality and long-term trends."} Partial and limited-coverage days are always excluded. Consecutive days are not independent, and Garmin scores may share inputs. This does not establish causation.`;
    const chosen = metric(state.weekdayMetric);
    $("weekday-subtitle").textContent = `${chosen.label} · observed averages`;
    const groups = weekdays.map((day, index) => {
      const values = rows
        .filter((row) => (parseDay(row.day).getUTCDay() + 6) % 7 === index)
        .map((row) => observation(row, chosen.key))
        .filter(isValue);
      return { day, value: mean(values), n: values.length };
    });
    const max = Math.max(1, ...groups.map((group) => group.value ?? 0));
    $("weekday-chart").innerHTML = groups
      .map(
        (group) =>
          `<div class="weekday-row" aria-label="${escapeHTML(`${group.day}: ${formatValue(group.value, chosen, true)}, ${group.n} observed days`)}"><span>${group.day}</span><div class="weekday-track">${group.value !== null ? `<div class="weekday-fill" style="width:${Math.max(0, (group.value / max) * 100)}%"></div>` : ""}</div><div class="weekday-number">${escapeHTML(formatValue(group.value, chosen))}<span>n=${group.n}</span></div></div>`,
      )
      .join("");
    renderHourly();
  }
  function scatterChart(points, xMetric, yMetric) {
    if (!points.length) {
      chartEmpty(
        "scatter-chart",
        "No paired observations",
        "Choose other metrics or broaden this slice to find days with both values.",
      );
      return;
    }
    const { width, height } = chartDimensions("scatter-chart");
    const left = 54,
      right = 19,
      top = 20,
      bottom = 56;
    const innerW = width - left - right,
      innerH = height - top - bottom;
    const xRange = domain(points.map((p) => p.x)),
      yRange = domain(points.map((p) => p.y));
    const x = (value) =>
      left + ((value - xRange.min) / (xRange.max - xRange.min)) * innerW;
    const y = (value) =>
      top + ((yRange.max - value) / (yRange.max - yRange.min)) * innerH;
    let content = "";
    for (let i = 0; i <= 4; i++) {
      const xv = xRange.min + ((xRange.max - xRange.min) * i) / 4,
        yv = yRange.min + ((yRange.max - yRange.min) * i) / 4;
      content += `<line class="gridline" x1="${left}" x2="${width - right}" y1="${y(yv)}" y2="${y(yv)}"/><text x="${left - 10}" y="${y(yv) + 4}" text-anchor="end">${yMetric.unit === "clock" ? formatValue(yv, yMetric) : niceAxis(yv)}</text><text x="${x(xv)}" y="${height - bottom + 21}" text-anchor="middle">${xMetric.unit === "clock" ? formatValue(xv, xMetric) : niceAxis(xv)}</text>`;
    }
    content += `<text class="axis-label" x="${left + innerW / 2}" y="${height - 5}" text-anchor="middle">${escapeHTML(xMetric.label)}${unitText(xMetric) ? ` (${escapeHTML(unitText(xMetric))})` : ""}</text><text class="axis-label" transform="translate(12 ${top + innerH / 2}) rotate(-90)" text-anchor="middle">${escapeHTML(yMetric.label)}${unitText(yMetric) ? ` (${escapeHTML(unitText(yMetric))})` : ""}</text>`;
    points.forEach((point) => {
      const text = `${metric(state.x).label} · ${prettyDay(point.xDay)}: ${formatValue(point.rawX ?? point.x, metric(state.x), true)}\n${metric(state.y).label} · ${prettyDay(point.day)}: ${formatValue(point.rawY ?? point.y, metric(state.y), true)}${state.adjustment === "month" ? `\nMonthly deviations: ${formatValue(point.x, xMetric, true)}, ${formatValue(point.y, yMetric, true)}` : ""}`;
      const tip = svgTip(text);
      content += `<circle class="scatter-point" cx="${x(point.x)}" cy="${y(point.y)}" r="${points.length > 600 ? 3.5 : 5.5}" ${point.partial ? 'style="fill:#e7b76b"' : ""} data-tip="${tip}" tabindex="0" aria-label="${escapeHTML(text)}"><title>${escapeHTML(text)}</title></circle>`;
    });
    $("scatter-chart").innerHTML =
      `<svg class="chart-svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="Scatter plot comparing ${escapeHTML(xMetric.label)} and ${escapeHTML(yMetric.label)} on ${points.length} paired days">${content}</svg>`;
  }
  function filteredActivities(includeActivityFilters = true) {
    return archive.activities
      .filter(
        (activity) =>
          eligibleDay(activity.day) &&
          (state.source === "all" || activity.source === state.source) &&
          (!includeActivityFilters ||
            ((state.sport === "all" || activity.sport === state.sport) &&
              (state.pool === "all" ||
                activity.swim?.pool_length_m === Number(state.pool)) &&
              (!state.search ||
                `${activity.name || ""} ${activity.sport || ""}`
                  .toLowerCase()
                  .includes(state.search.toLowerCase())))),
      )
      .sort((a, b) => b.day.localeCompare(a.day));
  }
  function pace(seconds) {
    if (!isValue(seconds)) return "—";
    const rounded = Math.round(seconds);
    return `${Math.floor(rounded / 60)}:${String(rounded % 60).padStart(2, "0")} /100 m`;
  }
  function swimDetails(activity) {
    if (activity.sport !== "lap_swimming") return "";
    const s = activity.swim;
    if (!s)
      return '<small class="swim-unavailable">Active-time detail unavailable</small>';
    const mins = (v) => (isValue(v) ? `${v.toFixed(1)} min` : "—");
    return `<details class="swim-details"><summary>Swim detail · ${s.pool_length_m ? `${escapeHTML(s.pool_length_m)} m pool` : "pool unknown"}</summary><dl>${Object.entries(
      {
        ...(s.source === "activity_summary"
          ? { "Moving time": mins(s.moving_minutes) }
          : { "Active time": mins(s.active_minutes) }),
        "Timer time": mins(s.timer_minutes),
        "Elapsed time": mins(s.elapsed_minutes),
        "Rest / pauses": mins(s.rest_minutes),
        "Active pace": pace(s.active_pace_seconds_100m),
        SWOLF: s.swolf ?? "—",
        Source:
          s.source === "activity_summary"
            ? "Garmin activity summary"
            : "Matched FIT session",
      },
    )
      .map(([k, v]) => `<dt>${k}</dt><dd>${escapeHTML(v)}</dd>`)
      .join("")}</dl></details>`;
  }
  function renderSwimSummary(activities) {
    const swims = activities.filter((a) => a.sport === "lap_swimming");
    $("swim-panel").hidden = !swims.length;
    const detailed = swims.filter((a) => a.swim);
    const pools = [
      ...new Set(detailed.map((a) => a.swim.pool_length_m).filter(isValue)),
    ];
    const samePool =
      pools.length === 1 &&
      detailed.every((a) => a.swim.pool_length_m === pools[0]);
    $("swim-note").textContent =
      `${detailed.length}/${swims.length} swims have ${archive.provider === "personal" ? "activity summary detail" : "matched FIT detail"}. ${samePool ? `${pools[0]} m pool; session distances may differ.` : "Choose a pool length to compare active pace and SWOLF within the same pool size."}`;
    const values = (key) => detailed.map((a) => a.swim[key]).filter(isValue);
    const active = values("active_minutes"),
      paces = values("active_pace_seconds_100m"),
      swolf = values("swolf");
    $("swim-summary").innerHTML =
      compactStat(
        "Median active time",
        active.length ? `${insights.median(active).toFixed(1)} min` : "—",
        `${active.length} sessions`,
      ) +
      compactStat(
        "Median active pace",
        samePool ? pace(insights.median(paces)) : "Select a pool",
        `${paces.length} sessions with active time & distance`,
      ) +
      compactStat(
        "Median SWOLF",
        samePool && swolf.length ? insights.median(swolf).toFixed(1) : "—",
        "Same pool length required",
      );
  }
  function renderActivities() {
    const activities = filteredActivities();
    renderSwimSummary(activities);
    const distances = activities.map((a) => a.distance_km).filter(isValue);
    const durations = activities.map((a) => a.duration_minutes).filter(isValue);
    $("activity-summary").innerHTML =
      summaryCard(
        "Recorded activities",
        number.format(activities.length),
        `${plural(new Set(activities.map((a) => a.day)).size, "day")} with an activity`,
        true,
      ) +
      summaryCard(
        "Observed distance",
        distances.length
          ? number.format(Math.round(sum(distances) * 10) / 10)
          : "—",
        `${distances.length} of ${activities.length} activities have distance`,
        false,
        distances.length ? "km" : "",
      ) +
      summaryCard(
        "Observed duration",
        durations.length ? number.format(Math.round(sum(durations))) : "—",
        `${durations.length} of ${activities.length} activities have duration`,
        false,
        durations.length ? "min" : "",
      );
    $("activity-note").textContent =
      `${plural(activities.length, "activity")} match the date, day, source and activity filters. The partial-day filter applies to daily metrics only.`;
    activityPage = Math.min(
      activityPage,
      Math.max(0, Math.ceil(activities.length / PAGE_SIZE) - 1),
    );
    $("activities-body").innerHTML =
      activities
        .slice(activityPage * PAGE_SIZE, (activityPage + 1) * PAGE_SIZE)
        .map(
          (activity) =>
            `<tr><td><span class="table-muted">${escapeHTML(prettyDay(activity.day))}</span><p class="activity-name" title="${escapeHTML(activity.name || "Untitled activity")}">${escapeHTML(activity.name || "Untitled activity")}</p>${swimDetails(activity)}</td><td>${escapeHTML(sportLabel(activity.sport))}</td><td>${isValue(activity.distance_km) ? `${number.format(Math.round(activity.distance_km * 100) / 100)} km` : "—"}</td><td>${isValue(activity.duration_minutes) ? `${number.format(Math.round(activity.duration_minutes * 10) / 10)} min` : "—"}</td><td>${isValue(activity.average_hr_bpm) ? `${number.format(Math.round(activity.average_hr_bpm))} bpm` : "—"}</td><td class="table-muted">${escapeHTML(sourceLabel(activity.source))}</td></tr>`,
        )
        .join("") ||
      `<tr><td colspan="6" class="table-empty"><div class="empty-state"><strong>No recorded activities in this slice</strong><p>Try a wider date range or another activity filter. An empty log does not mean there was no exercise.</p></div></td></tr>`;
    pagination(
      "activities-pagination",
      activities.length,
      activityPage,
      (page) => {
        activityPage = page;
        renderActivities();
      },
    );
  }
  function sportLabel(value) {
    return typeof value === "string" && value
      ? value
          .replace(/_/g, " ")
          .replace(/\b\w/g, (letter) => letter.toUpperCase())
      : "Unspecified";
  }
  function formatTimestamp(value) {
    if (!value) return "Not recorded";
    const date = new Date(
      typeof value === "string" &&
        /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?$/.test(value)
        ? value + "Z"
        : value,
    );
    if (!Number.isFinite(date.getTime())) return String(value);
    try {
      return new Intl.DateTimeFormat(undefined, {
        day: "numeric",
        month: "short",
        year: "numeric",
        hour: "numeric",
        minute: "2-digit",
        timeZoneName: "short",
        timeZone: archive.timezone,
      }).format(date);
    } catch (_) {
      return date.toISOString();
    }
  }
  function renderFreshness() {
    const fresh = archive.freshness || {};
    const cloud = archive.delivery?.mode === "cloud";
    $("privacy-label").textContent = archive.synthetic
      ? "Synthetic demo"
      : cloud ? "Private" : "Local";
    const failed = Array.isArray(fresh.collection_failures)
      ? fresh.collection_failures.length
      : fresh.collection_failures || 0;
    const problems =
      failed ||
      fresh.stale ||
      fresh.publication_stale ||
      fresh.refresh_error ||
      fresh.cache_only;
    $("freshness-dot").classList.toggle("warning", Boolean(problems));
    $("freshness-label").textContent = fresh.stale
      ? "Collection is overdue"
      : failed
        ? "Collection errors recorded"
        : fresh.cache_only || fresh.refresh_error
          ? "Showing the local cache"
          : fresh.publication_stale
            ? "Dashboard update is overdue"
            : cloud
              ? "Your private cloud archive"
              : "Your local archive";
    const fields = [
      [
        archive.provider === "personal"
          ? "Archive checked"
          : "R2 archive checked",
        formatTimestamp(fresh.checked_at),
      ],
      [
        archive.provider === "personal"
          ? "Usable recent summary"
          : "Last collection",
        formatTimestamp(fresh.cloud_last_success_at),
      ],
      ...(archive.provider === "personal"
        ? [
            [
              "Last daily request completed",
              formatTimestamp(fresh.last_daily_fetch_at),
            ],
            ["Latest watch sync", formatTimestamp(fresh.last_watch_sync_at)],
            ["Pending jobs", fresh.pending_jobs ?? "Unknown"],
            ["Collection errors", failed],
            ["Daily responses", fresh.daily_dates ?? "Unknown"],
          ]
        : []),
      [
        "Collection age",
        isValue(fresh.cloud_success_age_hours)
          ? `${number.format(Math.round(fresh.cloud_success_age_hours * 10) / 10)} hours`
          : "Unknown",
      ],
      [
        "Stored date range",
        `${prettyDay(archive.range.start)} – ${prettyDay(archive.range.end)}`,
      ],
      [
        "Calendar dates indexed",
        number.format(fresh.indexed_dates ?? archive.days.length),
      ],
      [
        "Collection status",
        fresh.stale
          ? "Stale / overdue"
          : fresh.cloud_last_success_at
            ? "Recent collection"
            : "No successful collection timestamp",
      ],
    ];
    if (cloud)
      fields.unshift([
        "Dashboard published",
        formatTimestamp(archive.delivery.published_at),
      ]);
    $("freshness-details").innerHTML = fields
      .map(
        ([key, value]) =>
          `<dt>${escapeHTML(key)}</dt><dd>${escapeHTML(value)}</dd>`,
      )
      .join("");
    const warnings = [...(archive.warnings || [])];
    if (fresh.refresh_error)
      warnings.push(`R2 refresh: ${fresh.refresh_error}`);
    if (fresh.cache_only)
      warnings.push(
        "This view is using the local cache; a current R2 refresh has not been confirmed.",
      );
    if (Array.isArray(fresh.collection_failures))
      fresh.collection_failures.forEach((failure) =>
        warnings.push(
          typeof failure === "string"
            ? failure
            : `${failure.day || failure.date || "Collection"}: ${failure.error || failure.message || "Collection failure recorded"}`,
        ),
      );
    else if (fresh.collection_failures)
      warnings.push(
        `${fresh.collection_failures} collection failure(s) recorded.`,
      );
    $("warnings-list").innerHTML = [...new Set(warnings)]
      .map((warning) => `<li>${escapeHTML(warning)}</li>`)
      .join("");
    $("warnings-list").hidden = !warnings.length;
    $("timezone").textContent = archive.timezone;
    $("status").className = `status-panel${problems ? " warning" : ""}`;
    $("status").textContent = fresh.refresh_error
      ? `Refresh unavailable; showing cached data. ${fresh.refresh_error}`
      : fresh.stale
        ? "No recent usable daily summary. Check collection details for freshness and gaps."
        : failed
          ? `${failed} collection error(s) recorded. Check collection details below.`
          : fresh.publication_stale
            ? "The dashboard update is overdue. The last published view is shown below."
            : fresh.cache_only
              ? "Showing the stored local cache. Use Refresh from R2 to check for newer archive data."
              : cloud
                ? `Updated ${formatTimestamp(archive.delivery.published_at)} · Refresh loads the latest published dashboard.`
                : `Archive checked ${formatTimestamp(fresh.checked_at)} · Latest stored day ${prettyDay(archive.range.end)}`;
  }
  function bindPlotTooltips() {
    document.querySelectorAll("[data-tip]").forEach((point) => {
      const show = (event) => {
        const rect = point.getBoundingClientRect();
        const tip = $("chart-tooltip");
        tip.textContent = plotTips[Number(point.dataset.tip)] || "";
        tip.hidden = false;
        const x = event.clientX || rect.left + rect.width / 2,
          y = event.clientY || rect.top;
        tip.style.left = `${Math.max(10, Math.min(window.innerWidth - tip.offsetWidth - 10, x + 12))}px`;
        tip.style.top = `${Math.max(10, Math.min(window.innerHeight - tip.offsetHeight - 10, y - tip.offsetHeight - 12))}px`;
      };
      point.addEventListener("pointermove", show);
      point.addEventListener("pointerleave", hideTooltip);
      point.addEventListener("focus", show);
      point.addEventListener("blur", hideTooltip);
    });
  }
  function hideTooltip() {
    $("chart-tooltip").hidden = true;
  }
  function csvExport() {
    const rows = rowsForSlice();
    const headers = [
      "day",
      ...allMetrics().flatMap((m) => [
        m.key,
        `${m.key}_source`,
        `${m.key}_coverage`,
      ]),
    ];
    const quote = (value) => `"${String(value ?? "").replace(/"/g, '""')}"`;
    const data = [
      headers,
      ...rows.map((row) => [
        row.day,
        ...allMetrics().flatMap((m) => [
          observation(row, m.key) ?? "",
          sourceFor(row, m.key) || "",
          coverageLabel(row, m.key).label,
        ]),
      ]),
    ];
    const blob = new Blob(
      [data.map((row) => row.map(quote).join(",")).join("\r\n")],
      { type: "text/csv;charset=utf-8" },
    );
    const url = URL.createObjectURL(blob),
      link = document.createElement("a");
    link.href = url;
    link.download = `garmin-slice-${state.start}-to-${state.end}.csv`;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  function populateOptions() {
    const options = archive.metrics
      .map(
        (m) =>
          `<option value="${escapeHTML(m.key)}">${escapeHTML(m.label)}</option>`,
      )
      .join("");
    ["x-metric", "y-metric", "weekday-metric", "coverage-metric"].forEach(
      (id) => {
        $(id).innerHTML = options;
      },
    );
    $("metric-select").innerHTML = allMetrics()
      .map(
        (m) =>
          `<option value="${escapeHTML(m.key)}">${escapeHTML(m.label)}</option>`,
      )
      .join("");
    const sports = [
      ...new Set(
        archive.activities
          .map((a) => a.sport)
          .filter((value) => typeof value === "string" && value),
      ),
    ].sort();
    $("sport-filter").innerHTML =
      `<option value="all">All activities</option>` +
      sports
        .map(
          (sport) =>
            `<option value="${escapeHTML(sport)}">${escapeHTML(sportLabel(sport))}</option>`,
        )
        .join("");
    if (state.sport !== "all" && !sports.includes(state.sport))
      state.sport = "all";
  }
  async function readResponse(response) {
    let payload;
    try {
      payload = await response.json();
    } catch (_) {
      throw new Error(
        `The local server returned an unreadable response (${response.status}).`,
      );
    }
    if (!response.ok)
      throw new Error(
        typeof payload.error === "string"
          ? payload.error
          : typeof payload.message === "string"
            ? payload.message
            : `The archive request failed (${response.status}).`,
      );
    return payload;
  }
  async function loadData(full = false) {
    if (loading) return false;
    loading = true;
    $("refresh").disabled = true;
    $("load-history").disabled = true;
    try {
      const response = await fetch("/api/data?recent=1", {
        cache: "no-store",
        credentials: "same-origin",
      });
      if (response.redirected || response.status === 403)
        throw new Error(
          "Your session has expired or access was denied. Reload this page to sign in.",
        );
      const payload = summaries.currentCloudSnapshot(
        await readResponse(response),
        response.headers.get("X-Dashboard-Served-At"),
      );
      // Only an initial overview can use the recent subset. Keep a full
      // view intact during refresh and never publish partially loaded history.
      const needsHistory =
        full || state.tab !== "overview" || (archive && !archive.before);
      while (payload.before && needsHistory) {
        const cursor = payload.before;
        $("status").textContent =
          `Loading history before ${prettyDay(cursor)}…`;
        const page = await readResponse(
          await fetch("/api/data?before=" + encodeURIComponent(cursor), {
            cache: "no-store",
            credentials: "same-origin",
          }),
        );
        if (
          !("before" in page) ||
          (page.before && (!validDay(page.before) || page.before >= cursor))
        )
          throw new Error("Invalid archive page.");
        payload.days.unshift(...page.days);
        payload.activities.push(...page.activities);
        payload.hourly.unshift(...page.hourly);
        payload.fitness.unshift(...page.fitness);
        payload.before = page.before;
      }
      while (payload.provider === "personal" && payload.next) {
        const cursor = payload.next;
        const page = await readResponse(
          await fetch("/api/data?after=" + encodeURIComponent(cursor), {
            cache: "no-store",
            credentials: "same-origin",
          }),
        );
        if (page.next && page.next <= cursor)
          throw new Error("Invalid archive page.");
        payload.days.push(...page.days);
        payload.activities.push(...page.activities);
        payload.hourly.push(...(page.hourly || []));
        payload.fitness.push(...(page.fitness || []));
        payload.next = page.next;
      }
      if (payload.provider === "personal")
        payload.activities.sort(
          (a, b) => b.day.localeCompare(a.day) || b.id.localeCompare(a.id),
        );
      const validRange =
        (validDay(payload.range?.start) && validDay(payload.range?.end)) ||
        (payload.range?.start === null && payload.range?.end === null);
      if (
        !Array.isArray(payload.days) ||
        !Array.isArray(payload.metrics) ||
        !payload.metrics.length ||
        !validDay(payload.today) ||
        !validRange
      )
        throw new Error(
          "The archive response is incomplete. Try refreshing the dashboard.",
        );
      const newEnd =
        archive && summaries.movedEnd(state, archive.today, payload.today);
      archive = {
        ...payload,
        activities: Array.isArray(payload.activities) ? payload.activities : [],
        warnings: Array.isArray(payload.warnings) ? payload.warnings : [],
        timezone: payload.timezone || "Australia/Melbourne",
      };
      detailRowsCache = new Map();
      overviewEntries = summaries.buildOverview(
        archive,
        addDays(archive.today, -1),
      );
      if (newEnd) {
        state.end = newEnd;
        setPeriod(state.period, false);
      }
      normalizePreferences();
      populateOptions();
      $("dashboard").hidden = false;
      $("error-panel").hidden = true;
      renderFreshness();
      update();
      return true;
    } catch (error) {
      if (archive) {
        $("status").className = "status-panel error";
        $("status").textContent =
          `Could not reload the archive. Existing view remains available. ${error.message}`;
      } else {
        $("status").textContent = "No archive data loaded.";
        $("status").className = "status-panel error";
        $("error-message").textContent = error.message;
        $("error-panel").hidden = false;
      }
      return false;
    } finally {
      loading = false;
      $("refresh").disabled = false;
      $("load-history").disabled = false;
    }
  }
  async function refreshArchive() {
    if (refreshing) return;
    refreshing = true;
    $("refresh").disabled = true;
    $("refresh").classList.add("busy");
    $("refresh").querySelector("span").textContent = "Refreshing archive…";
    $("status").className = "status-panel";
    $("status").textContent =
      "Checking the archive for the latest stored data…";
    try {
      if (
        archive &&
        archive.delivery?.mode !== "cloud" &&
        archive?.provider !== "personal"
      )
        await readResponse(
          await fetch("/api/refresh", {
            method: "POST",
            headers: { "X-Dashboard-Request": "1" },
            credentials: "same-origin",
          }),
        );
      await loadData();
    } catch (error) {
      $("status").className = "status-panel error";
      $("status").textContent =
        `Refresh failed. ${archive ? "Your existing view remains available. " : ""}${error.message}`;
      if (!archive) {
        $("error-message").textContent = error.message;
        $("error-panel").hidden = false;
      }
    } finally {
      refreshing = false;
      $("refresh").disabled = false;
      $("refresh").classList.remove("busy");
      $("refresh").querySelector("span").textContent = "Refresh";
    }
  }
  function bindEvents() {
    document
      .querySelectorAll("[data-period]")
      .forEach((button) =>
        button.addEventListener("click", () =>
          setPeriod(button.dataset.period),
        ),
      );
    document.querySelectorAll("[data-chart]").forEach((button) =>
      button.addEventListener("click", () => {
        state.chart = button.dataset.chart;
        update(false);
      }),
    );
    document.querySelectorAll("[data-tab]").forEach((button) =>
      button.addEventListener("click", async () => {
        if (
          archive.before &&
          button.dataset.tab !== "overview" &&
          !(await loadData(true))
        )
          return;
        state.tab = button.dataset.tab;
        update(false);
      }),
    );
    ["previous", "next"].forEach((id) =>
      $(id).addEventListener("click", () => {
        const direction = id === "previous" ? -1 : 1;
        const length = dayCount(state.start, state.end);
        let end = addDays(state.end, length * direction);
        if (end > archive.today) end = archive.today;
        state.end = end;
        state.start = addDays(end, 1 - length);
        update();
      }),
    );
    ["date-start", "date-end"].forEach((id) =>
      $(id).addEventListener("change", () => {
        const start = $("date-start").value,
          end = $("date-end").value;
        if (
          !validDay(start) ||
          !validDay(end) ||
          end < start ||
          end > archive.today ||
          dayCount(start, end) > 20000
        ) {
          $(id).setCustomValidity(
            "Choose a valid date range ending today or earlier (up to 20,000 days).",
          );
          $(id).reportValidity();
          return;
        }
        $("date-start").setCustomValidity("");
        $("date-end").setCustomValidity("");
        state.start = start;
        state.end = end;
        state.period = "custom";
        update();
      }),
    );
    for (const [id, key] of Object.entries({
      "weekday-filter": "weekday",
      "source-filter": "source",
      "metric-select": "metric",
      "bucket-select": "bucket",
      "x-metric": "x",
      "y-metric": "y",
      "weekday-metric": "weekdayMetric",
      "sport-filter": "sport",
      "comparison-mode": "comparison",
      "changes-comparison": "changesComparison",
      "sleep-reference": "sleepReference",
      "relationship-lag": "lag",
      "relationship-adjust": "adjustment",
      "pool-filter": "pool",
      "coverage-metric": "coverageMetric",
    }))
      $(id).addEventListener("change", () => {
        state[key] = $(id).value;
        update();
      });
    $("activity-search").addEventListener("input", () => {
      state.search = $("activity-search").value;
      activityPage = 0;
      savePreferences();
      renderActivities();
    });
    $("partial-filter").addEventListener("change", () => {
      state.partial = $("partial-filter").checked;
      update();
    });
    $("reset").addEventListener("click", () => {
      state.weekday = "all";
      state.source = "all";
      state.partial = false;
      state.sport = "all";
      state.search = "";
      state.pool = "all";
      update();
    });
    $("refresh").addEventListener("click", refreshArchive);
    $("prepare-hourly").addEventListener("click", prepareHourly);
    $("fitness-detail").addEventListener("click", () =>
      openMetric("vo2_max", archive.range.start, archive.range.end),
    );
    $("coverage-previous").addEventListener("click", () => {
      coveragePage++;
      renderCoverage(rowsForSlice());
    });
    $("coverage-next").addEventListener("click", () => {
      coveragePage--;
      renderCoverage(rowsForSlice());
    });
    $("retry").addEventListener("click", () => loadData());
    $("load-history").addEventListener("click", () => loadData(true));
    $("export-csv").addEventListener("click", csvExport);
    $("close-detail").addEventListener("click", () => $("day-dialog").close());
    $("close-detail-panel").addEventListener("click", () => {
      detailOpen = false;
      update(false);
      (
        document.querySelector(`[data-metric="${state.metric}"]`) ||
        $("fitness-detail")
      ).focus({ preventScroll: true });
    });
    $("day-dialog").addEventListener("click", (event) => {
      if (event.target === $("day-dialog")) {
        const r = event.target.getBoundingClientRect();
        if (
          event.clientX < r.left ||
          event.clientX > r.right ||
          event.clientY < r.top ||
          event.clientY > r.bottom
        )
          event.target.close();
      }
    });
    window.addEventListener("resize", () => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        if (archive) render();
      }, 120);
    });
    window.addEventListener("scroll", hideTooltip, { passive: true });
  }
  loadPreferences();
  if (["#research", "#agent-notebook"].includes(location.hash)) state.tab = "research";
  bindEvents();
  loadData();
})();
