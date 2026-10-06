/* Garmin Archive. Health observations stay in memory; only view preferences persist. */
"use strict";
(() => {
  const $ = (id) => document.getElementById(id);
  const DAY = 86400000;
  const PAGE_SIZE = 12;
  const STORE_KEY = "garmin-archive-preferences-v2";
  const summaries = window.DashboardSummary;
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
  };
  let state = { ...DEFAULTS };
  let archive = null;
  let overviewEntries = [];
  let detailRowsCache = new Map();
  let detailOpen = false;
  let recordPage = 0;
  let activityPage = 0;
  let refreshing = false;
  let plotTips = [];
  let resizeTimer;
  const number = new Intl.NumberFormat("en-AU");
  const dateFormat = new Intl.DateTimeFormat("en-AU", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  });
  const shortDate = new Intl.DateTimeFormat("en-AU", {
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
    `${number.format(n)} ${word}${n === 1 ? "" : "s"}`;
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
    ({
      steps: "steps",
      bpm: "bpm",
      hours: "hrs",
      breaths_per_minute: "br/min",
      breaths_per_min: "br/min",
      "breaths/min": "br/min",
      score: "pts",
      points: "pts",
    })[m?.unit] ||
    m?.unit ||
    "";
  const formatValue = (value, m, withUnit = false) => {
    if (!isValue(value)) return "—";
    const precision = Math.max(0, Math.min(3, Number(m?.decimals) || 0));
    return (
      new Intl.NumberFormat("en-AU", {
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
      const saved = JSON.parse(localStorage.getItem(STORE_KEY) || "null");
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
      tab: ["overview", "explore", "activities"],
    })) {
      if (!options.includes(state[key])) state[key] = DEFAULTS[key];
    }
    if (!allMetrics().some((m) => m.key === state.metric))
      state.metric = "steps";
    ["x", "y", "weekdayMetric"].forEach((key) => {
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
    ["overview", "explore", "activities"].forEach((tab) => {
      $(`${tab}-view`).hidden = state.tab !== tab;
    });
    const controlsHost = $(`${state.tab}-controls`);
    if ($("detail-controls").parentElement !== controlsHost)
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
        : `${prettyDay(state.start, true)} – ${prettyDay(state.end)}`;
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
      `${rangeName} · ${plural(rows.length, "eligible day")} · ${state.partial ? "Partial days included" : "Partial days excluded"} · Melbourne dates`;
    $("activity-count").textContent = number.format(
      filteredActivities(false).length,
    );
    if (state.tab === "overview") renderOverview(rows);
    if (state.tab === "explore") renderExplore(rows);
    if (state.tab === "activities") renderActivities();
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
  function renderTiles() {
    const anchor = addDays(archive.today, -1);
    $("snapshot-date").textContent = `Yesterday · ${prettyDay(anchor)}`;
    $("snapshot-note").textContent =
      "Averages end yesterday · counts show observed days · select a tile for detail";
    $("metric-grid").innerHTML = overviewEntries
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
    $("metric-grid")
      .querySelectorAll("[data-metric]")
      .forEach((button) => {
        button.addEventListener("click", () => {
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
  function renderOverview(rows) {
    renderTiles();
    if (!detailOpen) return;
    const selected = metric();
    const summary = stats(rows, selected.key);
    $("metric-heading").textContent = selected.label;
    $("summary-cards").innerHTML =
      summaryCard(
        "Daily average",
        averageFormat(summary.mean, selected),
        `${plural(summary.count, "observed day")}${summary.partial ? ` · ${summary.partial} partial` : ""}`,
        true,
        summary.count ? unitText(selected) : "",
      ) +
      summaryCard(
        "Coverage",
        `${number.format(summary.count)} / ${number.format(summary.eligible)}`,
        "Days with usable values",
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
    $("trend-subtitle").textContent = activityMetric(selected.key)
      ? "Daily totals of recorded activities. Unknown days stay missing; a recorded zero is not a claim of no movement."
      : state.bucket === "day"
        ? `${selected.label} · ${unitText(selected)}`
        : "Mean of observed daily values · weeks start Monday";
    $("partial-legend").hidden = !summary.partial;
    trendChart(bucketRows(rows, selected.key), selected);
    renderRecords(rows, selected);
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
    return new Intl.NumberFormat("en-AU", {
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
      content += `<line class="gridline" x1="${left}" x2="${width - right}" y1="${y(value)}" y2="${y(value)}"/><text x="${left - 11}" y="${y(value) + 4}" text-anchor="end">${niceAxis(value)}</text>`;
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
    return { label: "Observed", css: "", detail: "Observation available" };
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
    $("day-details").innerHTML = `<table><tbody>${allMetrics()
      .map((m) => {
        const coverage = coverageLabel(row, m.key);
        return `<tr><td>${escapeHTML(m.label)}</td><td>${escapeHTML(formatValue(row[m.key], m, true))}</td><td>${escapeHTML(sourceLabel(sourceFor(row, m.key)))}<br><span class="badge ${coverage.css}">${escapeHTML(coverage.label)}</span></td></tr>`;
      })
      .join("")}</tbody></table>`;
    $("day-dialog").showModal();
  }
  function renderExplore(rows) {
    const xMetric = metric(state.x),
      yMetric = metric(state.y);
    const pairs = rows
      .map((row) => ({
        day: row.day,
        x: observation(row, state.x),
        y: observation(row, state.y),
        partial: isPartial(row, state.x) || isPartial(row, state.y),
      }))
      .filter((point) => point.x !== null && point.y !== null);
    scatterChart(pairs, xMetric, yMetric);
    const pairedCount = `${plural(pairs.length, "paired day")} of ${rows.length} eligible`;
    if (pairs.length < 5)
      $("correlation-note").textContent =
        `${pairedCount}. At least 5 paired observations are needed to describe an association; more data gives a steadier picture.`;
    else if (state.x === state.y)
      $("correlation-note").textContent =
        `${pairedCount}. Choose two different metrics to explore a relationship.`;
    else {
      const avgX = mean(pairs.map((p) => p.x)),
        avgY = mean(pairs.map((p) => p.y));
      const xx = sum(pairs.map((p) => (p.x - avgX) ** 2)),
        yy = sum(pairs.map((p) => (p.y - avgY) ** 2));
      const r =
        xx && yy
          ? sum(pairs.map((p) => (p.x - avgX) * (p.y - avgY))) /
            Math.sqrt(xx * yy)
          : null;
      $("correlation-note").textContent =
        r === null
          ? `${pairedCount}. One metric has no variation, so a correlation cannot be calculated.`
          : `${pairedCount}. Pearson r = ${r.toFixed(2)}: ${Math.abs(r) < 0.2 ? "little linear association in this slice" : `a ${Math.abs(r) < 0.5 ? "modest" : Math.abs(r) < 0.75 ? "moderate" : "strong"} ${r > 0 ? "positive" : "negative"} linear association in this slice`}. This is descriptive${pairs.length < 30 ? "; the sample is small" : ""}, not evidence of cause and effect.`;
    }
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
      content += `<line class="gridline" x1="${left}" x2="${width - right}" y1="${y(yv)}" y2="${y(yv)}"/><text x="${left - 10}" y="${y(yv) + 4}" text-anchor="end">${niceAxis(yv)}</text><text x="${x(xv)}" y="${height - bottom + 21}" text-anchor="middle">${niceAxis(xv)}</text>`;
    }
    content += `<text class="axis-label" x="${left + innerW / 2}" y="${height - 5}" text-anchor="middle">${escapeHTML(xMetric.label)}${unitText(xMetric) ? ` (${escapeHTML(unitText(xMetric))})` : ""}</text><text class="axis-label" transform="translate(12 ${top + innerH / 2}) rotate(-90)" text-anchor="middle">${escapeHTML(yMetric.label)}${unitText(yMetric) ? ` (${escapeHTML(unitText(yMetric))})` : ""}</text>`;
    points.forEach((point) => {
      const text = `${prettyDay(point.day)}\n${xMetric.label}: ${formatValue(point.x, xMetric, true)}\n${yMetric.label}: ${formatValue(point.y, yMetric, true)}${point.partial ? "\nIncludes partial data" : ""}`;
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
              (!state.search ||
                `${activity.name || ""} ${activity.sport || ""}`
                  .toLowerCase()
                  .includes(state.search.toLowerCase())))),
      )
      .sort((a, b) => b.day.localeCompare(a.day));
  }
  function renderActivities() {
    const activities = filteredActivities();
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
            `<tr><td><span class="table-muted">${escapeHTML(prettyDay(activity.day))}</span><p class="activity-name" title="${escapeHTML(activity.name || "Untitled activity")}">${escapeHTML(activity.name || "Untitled activity")}</p></td><td>${escapeHTML(sportLabel(activity.sport))}</td><td>${isValue(activity.distance_km) ? `${number.format(Math.round(activity.distance_km * 100) / 100)} km` : "—"}</td><td>${isValue(activity.duration_minutes) ? `${number.format(Math.round(activity.duration_minutes * 10) / 10)} min` : "—"}</td><td>${isValue(activity.average_hr_bpm) ? `${number.format(Math.round(activity.average_hr_bpm))} bpm` : "—"}</td><td class="table-muted">${escapeHTML(sourceLabel(activity.source))}</td></tr>`,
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
    const date = new Date(value);
    if (!Number.isFinite(date.getTime())) return String(value);
    try {
      return new Intl.DateTimeFormat("en-AU", {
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
    const problems = fresh.stale || fresh.refresh_error || fresh.cache_only;
    $("freshness-dot").classList.toggle("warning", Boolean(problems));
    $("freshness-label").textContent = fresh.stale
      ? "Cloud collection is overdue"
      : fresh.cache_only || fresh.refresh_error
        ? "Showing the local cache"
        : "Your local archive";
    const fields = [
      ["R2 archive checked", formatTimestamp(fresh.checked_at)],
      ["Last cloud collection", formatTimestamp(fresh.cloud_last_success_at)],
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
      ["Calendar dates indexed", number.format(archive.days.length)],
      [
        "Collection status",
        fresh.stale
          ? "Stale / overdue"
          : fresh.cloud_last_success_at
            ? "Recent cloud collection"
            : "No successful collection timestamp",
      ],
    ];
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
        ? "The last cloud collection is overdue. See collection details below for freshness and gaps."
        : fresh.cache_only
          ? "Showing the stored local cache. Use Refresh from R2 to check for newer archive data."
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
    ["x-metric", "y-metric", "weekday-metric"].forEach((id) => {
      $(id).innerHTML = options;
    });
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
            : `The local archive request failed (${response.status}).`,
      );
    return payload;
  }
  async function loadData() {
    try {
      const payload = await readResponse(
        await fetch("/api/data", {
          cache: "no-store",
          credentials: "same-origin",
        }),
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
          "The archive response is incomplete. Check the local dashboard server logs.",
        );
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
      normalizePreferences();
      populateOptions();
      $("dashboard").hidden = false;
      $("error-panel").hidden = true;
      renderFreshness();
      update();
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
    }
  }
  async function refreshArchive() {
    if (refreshing) return;
    refreshing = true;
    $("refresh").disabled = true;
    $("refresh").classList.add("busy");
    $("refresh").querySelector("span").textContent = "Refreshing archive…";
    $("status").className = "status-panel";
    $("status").textContent = "Checking R2 for the latest stored data…";
    try {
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
        `R2 refresh failed. ${archive ? "Your existing local view remains available. " : ""}${error.message}`;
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
      button.addEventListener("click", () => {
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
      update();
    });
    $("refresh").addEventListener("click", refreshArchive);
    $("retry").addEventListener("click", loadData);
    $("export-csv").addEventListener("click", csvExport);
    $("close-detail").addEventListener("click", () => $("day-dialog").close());
    $("close-detail-panel").addEventListener("click", () => {
      detailOpen = false;
      update(false);
      $("metric-grid")
        .querySelector(`[data-metric="${state.metric}"]`)
        ?.focus({ preventScroll: true });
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
  bindEvents();
  loadData();
})();
