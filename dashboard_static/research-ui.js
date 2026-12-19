"use strict";
window.ResearchUI = (() => {
  const R = window.GarminResearch,
    I = window.DashboardInsights;
  const $ = (id) => document.getElementById(id);
  const num = (x, d = 1) =>
    Number.isFinite(x)
      ? x.toLocaleString(undefined, { maximumFractionDigits: d })
      : "—";
  const metric = (k) => R.labels[k];
  const phrase = (k) =>
    ({
      sleep_hours: "longer sleep",
      busy_minutes: "more scheduled time",
      high_c: "warmer days",
      rain_mm: "more precipitation",
      intensity_minutes: "more intensity minutes",
      steps: "more steps",
      stress: "higher stress",
    })[k];
  const options = R.outcomes
    .map((k) => `<option value="${k}">${metric(k)}</option>`)
    .join("");
  const pair = (p) =>
    `${metric(p.x)} → ${metric(p.y)}${p.lag ? " · +" + p.lag + "d" : " · same day"}`;
  let current, esc, book, rows, end, local;
  function table(head, body) {
    return `<div class="research-scroll"><table><thead><tr>${head.map((x) => `<th>${x}</th>`).join("")}</tr></thead><tbody>${body.map((line) => `<tr>${line.map((x) => `<td>${x}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
  }
  function renderTwins() {
    const day = $("match-end").value;
    if (!day || day > end || day < (current.range.start || day)) {
      $("match-results").textContent =
        "Choose a date inside the archive before today.";
      return;
    }
    const width = Number($("match-width").value);
    const { keys, target, matches, outcome, followup } = R.twins(
      rows,
      day,
      width,
      $("match-outcome").value,
    );
    const line = (date, point, after) => [
      esc(date),
      ...keys.map((k) => num(point[k])),
      ...after.map((x) => num(x)),
    ];
    $("match-results").innerHTML = matches.length
      ? `<div class="research-summary">${followup.map((f, i) => `<div><span>${metric(outcome)} · +${i + 1}d</span><strong>${num(f.median)}</strong><small>Median · ${f.n} of ${matches.length} matches</small></div>`).join("")}</div>` +
        table(
          [
            width === 1 ? "Date" : "Week ending",
            ...keys.map(metric),
            "+1d",
            "+2d",
            "+3d",
          ],
          [
            line(day, target, [null, null, null]),
            ...matches.map((m) => line(m.day, m.point, m.after)),
          ],
        ) +
        `<p>Closest first. Medians require three readings. The last three columns show ${metric(outcome).toLowerCase()} on the following dates. A dash means unavailable or withheld for the target.</p>`
      : "<p>Too little comparable history. Choose another date or switch to a single day.</p>";
  }
  function patterns() {
    const checks = R.scan(rows, end);
    const found = checks.filter((c) => c.status !== "below threshold");
    const strongest = found.find((c) => c.status === "repeated");
    function direction({ y, early }) {
      const higher = early.rho > 0;
      if (y === "sleep_hours") return higher ? "longer sleep" : "shorter sleep";
      if (y === "steps") return higher ? "more steps" : "fewer steps";
      return (higher ? "higher " : "lower ") + metric(y);
    }
    const lead = strongest
      ? `<p class="research-lead">In both periods, ${phrase(strongest.x)} tended to go with ${direction(strongest)} ${strongest.lag === 0 ? "on the same day" : strongest.lag === 1 ? "the next day" : strongest.lag + " days later"}.</p>`
      : "";
    const stat = (s) => `${num(s.rho, 2)} <small>· ${s.n} pairs</small>`;
    const body = (items) =>
      table(
        ["Relationship", "Earlier 180 days", "Latest 90 days", "Result"],
        items.map((c) => [
          pair(c),
          stat(c.early),
          stat(c.late),
          `<span class="research-status">${c.status}</span>`,
        ]),
      );
    $("pattern-results").innerHTML =
      lead +
      `<p>${found.length} of ${checks.length} questions cleared the initial threshold. Each column shows Spearman ρ and the number of matched dates.</p>` +
      (found.length
        ? body(found)
        : "<p>No pattern has enough supporting data yet.</p>") +
      `<details><summary>Review all questions and thresholds</summary><p>Outcomes follow the first metric by the indicated days. Calendar comparisons include only weekdays. Values are centred within each outcome month with at least five pairs. Each window needs 30 pairs and variation. We flag |ρ| ≥ 0.25 in the earlier period and check direction at |ρ| ≥ 0.20 in the later period. These exploratory cutoffs do not establish significance or cause.</p>${body(checks)}</details>`;
    const memory = book.memory;
    $("research-memory").innerHTML = memory?.tracked.length
      ? `<p>Last weekly review through ${esc(memory.end)}. Follow-up uses dates after the first review. Each new review includes earlier follow-up observations.</p>` +
        table(
          [
            "Hypothesis",
            "First recorded",
            "Previous follow-up",
            "Latest follow-up",
            "Result",
          ],
          memory.tracked.map((t) => [
            pair(t),
            esc(t.first.end) + " · " + stat(t.first),
            t.prior ? stat(t.prior) : "—",
            stat(t.latest),
            esc(t.latest.verdict),
          ]),
        )
      : "<p>Weekly reports save hypotheses here and check them again as new observations arrive. Follow-up needs 30 new pairs with variation.</p>";
  }
  function renderNotebook() {
    const entries = Object.entries(book.agent?.entries || {});
    const host = $("agent-notes");
    if (!entries.length) {
      host.innerHTML =
        "<p>Weekly reviews and saved conversations will appear here. Each entry keeps its evidence and earlier interpretations.</p>";
      return;
    }
    const describe = (c) =>
      c.type === "prediction"
        ? `${c.day} · ${c.metric} between ${c.low} and ${c.high}`
        : `${metric(c.x) || c.x} → ${c.type === "change" ? "change in " : ""}${metric(c.y) || c.y} · +${c.lag}d · expected ${c.expect}`;
    const record = (r) => `<p>${esc(r.note)}</p>
      ${r.next ? `<p><b>Next</b> · ${esc(r.next)}</p>` : ""}
      <small>${esc(r.through)} · ${esc(r.origin)} · ${esc(r.state)}${r.review ? " · review " + esc(r.review) : ""}</small>
      ${r.source ? `<small>Source · ${esc(r.source.file)}</small>` : ""}`;
    function result(c) {
      return esc(
        `${c.end} · ${c.verdict} · ${"rho" in c ? "ρ " + num(c.rho, 2) + " over " + c.n + " pairs" : "observed " + num(c.observed, 2)}`,
      );
    }
    const list = entries
      .map(([id, i]) => {
        const r = i.revisions.at(-1);
        const c = i.checks.at(-1);
        const due =
          !["retired", "resolved"].includes(r.state) &&
          ((r.review && r.review <= end) ||
            i.checks.some(
              (v, n) =>
                v.end > r.through &&
                v.verdict !== "awaiting data" &&
                v.verdict !== i.checks[n - 1]?.verdict,
            ));
        return { id, i, r, c, due };
      })
      .sort(
        (a, b) =>
          Number(b.due) - Number(a.due) ||
          b.r.through.localeCompare(a.r.through),
      );
    host.innerHTML = `<div class="research-fields">
      <label>Search notebook<input id="agent-search" type="search" placeholder="Find a topic"></label>
      <label>Show<select id="agent-filter"><option value="">All entries</option><option value="due">Due for review</option>${[
        ...new Set(list.map((v) => v.i.kind)),
      ]
        .sort()
        .map((k) => `<option value="${esc(k)}">${esc(k)}</option>`)
        .join("")}</select></label>
      <span id="agent-count" role="status"></span></div><div id="agent-results"></div>`;
    function filter() {
      const term = $("agent-search").value.toLowerCase().trim(),
        kind = $("agent-filter").value;
      const visible = list.filter(
        ({ id, i, due }) =>
          (!kind || (kind === "due" ? due : i.kind === kind)) &&
          [
            id,
            i.title,
            ...i.revisions.flatMap((v) => [v.note, v.next, v.state]),
          ]
            .join(" ")
            .toLowerCase()
            .includes(term),
      );
      $("agent-count").textContent =
        `${visible.length} of ${list.length} entries`;
      $("agent-results").innerHTML = visible
        .map(
          ({ i, r, c, due }) => `
        <details class="agent-entry">
          <summary>${esc(i.title)} <span>${esc(i.kind)} · ${esc(r.state)}${due ? " · due" : ""}</span></summary>
          ${record(r)}
          ${
            i.check
              ? `<p><b>Follow-up</b> · ${esc(describe(i.check))}</p>
             <small>${c ? result(c) : "Waiting for a weekly review after " + esc(i.revisions[0].through)}</small>`
              : ""
          }
          ${i.revisions.length > 1 ? `<details><summary>Previous interpretations (${i.revisions.length - 1})</summary>${i.revisions.slice(0, -1).reverse().map(record).join("")}</details>` : ""}
          ${
            i.checks.length > 1
              ? `<details><summary>Earlier checks</summary>${i.checks
                  .slice(0, -1)
                  .reverse()
                  .map((v) => `<small>${result(v)}</small>`)
                  .join("")}</details>`
              : ""
          }
        </details>`,
        )
        .join("");
    }
    $("agent-filter").onchange = filter;
    $("agent-search").oninput = filter;
    filter();
  }
  function renderContext() {
    const dates = Object.keys(book.context)
      .sort()
      .filter((d) => d <= end);
    const fields = ["busy_minutes", "high_c", "rain_mm"];
    $("context-results").innerHTML = fields
      .map((k) => {
        const available = dates.filter((d) =>
          Number.isFinite(book.context[d][k]),
        );
        return `<div><span>${metric(k)}</span><strong>${available.length} days</strong><small>${available.length ? "Through " + esc(available.at(-1)) : "No import yet"}</small></div>`;
      })
      .join("");
    $("context-preview").innerHTML = dates.length
      ? table(
          ["Date", ...fields.map(metric)],
          dates
            .slice(-14)
            .reverse()
            .map((d) => [
              esc(d),
              ...fields.map((k) => num(book.context[d][k])),
            ]),
        )
      : "";
  }
  function renderTrials() {
    $("trial-list").innerHTML = book.trials
      .map((t) => {
        const s = R.evaluate(rows, t, end);
        const label = (item) => esc(item.arm === "A" ? t.a : t.b);
        const assignment = t.schedule.find(
          (item) => item.day === current.today,
        );
        const status = t.stopped
          ? "Stopped " + esc(t.stopped)
          : s.finished
            ? "Ended"
            : assignment
              ? "Today · " + label(assignment)
              : t.start > current.today
                ? "Scheduled"
                : "Awaiting outcome";
        const interpretation =
          s.p === null
            ? "Too few non-tied pairs for a test."
            : s.p < 0.05
              ? "The direction was consistent enough to stand out under random assignment."
              : "The observed direction could readily reflect random assignment.";
        const result =
          !s.finished || t.stopped
            ? ""
            : `<p><strong>Median B − A · ${s.difference === null ? "Insufficient paired data" : num(s.difference, 2)}</strong> across ${s.pairs} matched weekdays. B higher on ${s.positive}, lower on ${s.negative}. Exact sign test p = ${s.p === null ? "unavailable" : s.p.toPrecision(3)}. Followed both routines on ${s.adherentPairs} pairs · median difference ${num(s.adherentDifference, 2)}.</p><p>${interpretation} At least five pairs per estimate and five non-ties for the test. Missed routines, missing readings and effects that carry over can distort results.</p>`;
        const schedule = table(
          ["Date", "Assignment", "Followed?"],
          t.schedule.map((item) => [
            esc(item.day),
            item.arm + " · " + label(item),
            item.day > current.today || t.stopped
              ? esc(item.log || "—")
              : `<select aria-label="Followed on ${esc(item.day)}" data-trial="${esc(t.id)}" data-day="${esc(item.day)}"><option value="">Unlogged</option><option value="yes" ${item.log === "yes" ? "selected" : ""}>Yes</option><option value="no" ${item.log === "no" ? "selected" : ""}>No</option></select>`,
          ]),
        );
        return `<article class="research-trial"><strong>${status}</strong><h3>A · ${esc(t.a)} &nbsp; / &nbsp; B · ${esc(t.b)}</h3><p>${esc(t.start)} – ${esc(t.schedule.at(-1).day)} · ${metric(t.outcome)} ${t.lag ? "next day" : "same day"}</p>
      <p>Prior 28 days · median ${num(s.baseline)} (${s.baselineN} readings). Followed on ${t.schedule.filter((x) => x.log === "yes").length} of ${t.schedule.filter((x) => x.log).length} logged days. ${s.pairs} of ${t.schedule.length / 2} outcome pairs available.</p>
      ${result}<details data-plan="${esc(t.id)}"><summary>Schedule and adherence</summary>${schedule}
      ${!t.stopped && current.today <= t.schedule.at(-1).day ? `<button class="button button-secondary" data-stop="${esc(t.id)}">Stop experiment</button>` : ""}</details></article>`;
      })
      .join("");
  }
  async function getBook() {
    const response = await fetch("/api/research", { cache: "no-store" });
    if (!response.ok) throw Error();
    return response.json();
  }
  async function change(payload) {
    const msg = $("trial-message");
    const container = $("trial-list");
    const form = $("trial-form");
    const archive = current;
    container.inert = form.inert = true;
    msg.textContent = "Saving…";
    try {
      const response = await fetch("/api/research", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Garmin-Research": "1",
        },
        body: JSON.stringify(payload),
      });
      if (!response.ok) {
        renderTrials();
        msg.textContent =
          "Could not save. Check the dates and use two different routines.";
        return;
      }
      if (payload.action === "create") form.reset();
      const updated = await getBook();
      if (current !== archive) return;
      book = updated;
      renderTrials();
      const plan = [...container.querySelectorAll("details")].find(
        (d) => d.dataset.plan === payload.id,
      );
      if (plan && payload.action === "log") {
        plan.open = true;
        plan
          .querySelector(`[data-day="${payload.day}"]`)
          ?.focus({ preventScroll: true });
      }
      msg.textContent = "Saved locally.";
    } catch {
      renderTrials();
      msg.textContent =
        "Could not confirm the update. Refresh before trying again.";
    } finally {
      container.inert = form.inert = false;
    }
  }
  async function show(archive, escapeHTML) {
    if (current === archive) return;
    current = archive;
    esc = escapeHTML;
    end = I.shift(archive.today, -1);
    local =
      archive.provider === "personal" && archive.delivery?.mode === "local";
    const host = $("research-view");
    host.innerHTML = `<div class="section-toolbar"><h2>Personal research</h2><span class="insight-note">Through ${esc(end)} · ${esc(archive.timezone)}</span></div>
    <div class="research-stack">
    <section class="panel">
      <h3>Similar days and weeks</h3>
      <div class="research-fields">
        <label>Compare<select id="match-width"><option value="1">Single day</option><option value="7">Seven days</option></select></label>
        <label>Ending on<input type="date" id="match-end" max="${end}" min="${esc(archive.range.start)}" value="${end}"></label>
        <label>What followed<select id="match-outcome">${options}</select></label>
      </div>
      <div id="match-results"></div>
      <details><summary>How matching works</summary><p>We compare at least three metrics with 14 earlier readings and a nonzero interquartile range. Weekly medians require five days. Distances average absolute differences divided by each historical interquartile range. Matches and their three follow-up days never overlap. Closest available dates can still differ considerably.</p></details>
    </section>
    <section class="panel"><h3>Pattern discovery</h3><div id="pattern-results"></div></section>
    <section class="panel" id="research-local"><h3 id="agent-notebook" tabindex="-1">Agent notebook</h3>
      <p>Saved conclusions and open questions. Expand an entry to see what changed and what to check next.</p>
      <div id="agent-notes"></div>
      <details><summary>Weekly statistical screen</summary><div id="research-memory"></div></details></section>
    <section class="panel" id="research-trials">
      <h3>Experiments</h3><p>Compare two everyday routines. Each weekday gets one A and one B in random order across each pair of weeks. Choose next day for sleep after a routine. Results appear once the last outcome date has passed.</p>
      <form id="trial-form" class="research-fields">
      <label>Routine A<input name="a" required maxlength="100" placeholder="Usual evening"></label>
      <label>Routine B<input name="b" required maxlength="100" placeholder="Read before bed"></label>
      <label>Start<input name="start" type="date" required min="${archive.today}" max="${I.shift(archive.today, 365)}" value="${archive.today}"></label>
      <label>Weeks<select name="weeks"><option>2</option><option selected>4</option><option>6</option><option>8</option></select></label>
      <label>Outcome<select name="outcome">${options}</select></label>
      <label>Measure<select name="lag"><option value="1">Next day</option><option value="0">Same day</option></select></label>
      <button class="button button-primary">Start experiment</button>
      </form><p role="status" id="trial-message"></p><div id="trial-list"></div>
    </section>
    <section class="panel" id="research-context"><h3>Calendar and weather</h3>
      <div id="context-results" class="research-summary"></div>
      <p>${archive.synthetic ? "These calendar and weather values are invented. Rebuilding the demo resets your experiments." : 'Import with research_context.py on your computer. Outlook and calendar files supply timed busy minutes. Weather comes from <a href="https://open-meteo.com/" target="_blank" rel="noreferrer">Open-Meteo</a> (CC BY 4.0). Refresh after importing.'}</p>
      <details><summary>Recent context</summary><div id="context-preview"></div></details>
    </section>
    <p id="research-note"></p>
    <p>Partial and limited readings are excluded. Unknown wear is included. Shared inputs, weekday patterns and seasonal changes can affect results.</p></div>`;
    for (const id of ["research-local", "research-trials", "research-context"])
      $(id).hidden = true;
    $("research-note").textContent = local
      ? "Loading local research…"
      : "Open the local dashboard on your archive or Cloudflare mirror for weekly memory, experiments, calendar and weather.";
    book = { trials: [], context: {} };
    if (local) {
      try {
        const loaded = await getBook();
        if (current !== archive) return;
        book = loaded;
        for (const id of [
          "research-local",
          "research-trials",
          "research-context",
        ])
          $(id).hidden = false;
        $("research-note").textContent =
          "Research stays on this computer. The Garmin archive is unchanged.";
      } catch {
        if (current !== archive) return;
        $("research-note").textContent =
          "Local research unavailable. Check the archive timezone and refresh.";
      }
    }
    rows = R.join(archive.days, book.context);
    for (const id of ["match-width", "match-end", "match-outcome"])
      $(id).onchange = renderTwins;
    $("trial-form").onsubmit = (e) => {
      e.preventDefault();
      const data = Object.fromEntries(new FormData(e.target));
      change({
        ...data,
        action: "create",
        weeks: Number(data.weeks),
        lag: Number(data.lag),
      });
    };
    $("trial-list").onchange = (e) => {
      const { trial, day } = e.target.dataset;
      if (trial) change({ action: "log", id: trial, day, log: e.target.value });
    };
    $("trial-list").onclick = (e) => {
      const id = e.target.dataset.stop;
      if (id && confirm("Stop this experiment and keep its log?"))
        change({ action: "stop", id });
    };
    renderTwins();
    patterns();
    renderNotebook();
    renderContext();
    renderTrials();
    if (location.hash === "#agent-notebook" && !$("research-local").hidden) {
      $("agent-notebook").focus({preventScroll:true});
      $("research-local").scrollIntoView({block:"start"});
    }
  }
  return { show };
})();
