// Local only. The Garmin archive and the hosted Worker never accept research writes.
import { DatabaseSync } from "node:sqlite";
import { createHash, randomInt, randomUUID } from "node:crypto";
import {
  mkdirSync,
  existsSync,
  readFileSync,
  readdirSync,
  realpathSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import I from "../../dashboard_static/insights.js";
import R from "../../dashboard_static/research.js";
import { calendarDay, validDay, offsetDay } from "./garmin.js";
import { projectRows } from "./view.js";

const reports = fileURLToPath(
  new URL("../../data/reports/research", import.meta.url),
);
function readTrials(root, zone) {
  const path = join(root, "research", "experiments.sqlite");
  if (!existsSync(path)) return [];
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return db
      .prepare("SELECT data FROM trials WHERE zone=? ORDER BY rowid DESC")
      .all(zone)
      .map((r) => JSON.parse(r.data));
  } finally {
    db.close();
  }
}

export function changeTrial(
  root,
  zone,
  input,
  today = calendarDay(new Date(), zone),
) {
  const folder = join(root, "research");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(folder, "experiments.sqlite"));
  try {
    db.exec(
      "PRAGMA busy_timeout=3000; CREATE TABLE IF NOT EXISTS trials(id TEXT PRIMARY KEY,zone TEXT,data TEXT); BEGIN IMMEDIATE;",
    );
    if (input.action === "create") {
      const { a, b, lag, outcome, start, weeks } = input;
      if (
        ![a, b].every(
          (v) => typeof v === "string" && v.trim() && v.length <= 100,
        ) ||
        a.trim() === b.trim() ||
        ![0, 1].includes(lag) ||
        !R.outcomes.includes(outcome) ||
        !validDay(start) ||
        start < today ||
        start > offsetDay(today, 365) ||
        ![2, 4, 6, 8].includes(weeks)
      )
        throw Error("Invalid plan");
      const trial = {
        id: randomUUID(),
        a: a.trim(),
        b: b.trim(),
        outcome,
        lag,
        start,
        schedule: R.plan(start, weeks, () => randomInt(2)),
      };
      db.prepare("INSERT INTO trials VALUES (?,?,?)").run(
        trial.id,
        zone,
        JSON.stringify(trial),
      );
    } else {
      const { action, id, day, log } = input;
      const trial = JSON.parse(
        db
          .prepare("SELECT data FROM trials WHERE id=? AND zone=?")
          .get(id, zone).data,
      );
      const item = trial.schedule.find((r) => r.day === day);
      if (
        action === "stop" &&
        !trial.stopped &&
        today <= trial.schedule.at(-1).day
      )
        trial.stopped = today;
      else if (
        action === "log" &&
        !trial.stopped &&
        item &&
        day <= today &&
        ["yes", "no", ""].includes(log)
      )
        item.log = log;
      else throw Error("Invalid update");
      db.prepare("UPDATE trials SET data=? WHERE id=?").run(
        JSON.stringify(trial),
        id,
      );
    }
    db.exec("COMMIT");
  } finally {
    db.close();
  }
}

export function memoryPath(root, zone) {
  return join(
    reports,
    createHash("sha256")
      .update(JSON.stringify([realpathSync(root), zone]))
      .digest("hex"),
  );
}
export function notebook(
  root,
  zone,
  before = "9999-12-31",
  directory = memoryPath(root, zone),
) {
  const path = join(root, "research", "context.json");
  const context = existsSync(path)
    ? JSON.parse(readFileSync(path, "utf8"))
    : { timezone: zone, days: {} };
  if (context.timezone !== zone) throw Error("Wrong context timezone");
  const latest = existsSync(directory)
    ? readdirSync(directory)
        .filter(
          (n) => /^\d{4}-\d\d-\d\d\.json$/.test(n) && n.slice(0, 10) < before,
        )
        .sort()
        .at(-1)
    : null;
  const memory = latest
    ? JSON.parse(readFileSync(join(directory, latest), "utf8"))
    : null;
  const file = join(directory, "notebook.json");
  const agent = existsSync(file)
    ? JSON.parse(readFileSync(file, "utf8"))
    : { version: 1, entries: {} };
  if (agent.version !== 1 || !agent.entries)
    throw Error("Unknown notebook format");
  return {
    context: context.days,
    trials: readTrials(root, zone),
    memory,
    agent,
  };
}

export async function researchRequest(req, res, root, zone) {
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("Content-Type", "application/json");
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (req.method === "POST") {
    if (
      req.headers.origin !== "http://" + req.headers.host ||
      req.headers["content-type"] !== "application/json" ||
      req.headers["x-garmin-research"] !== "1"
    ) {
      res.writeHead(403).end();
      return;
    }
    let text = "";
    req.setEncoding("utf8");
    for await (const fragment of req) {
      text += fragment;
      if (text.length > 4096) {
        res.writeHead(413).end();
        return;
      }
    }
    try {
      changeTrial(root, zone, JSON.parse(text));
    } catch {
      res.writeHead(400).end();
      return;
    }
    res.writeHead(204).end();
    return;
  }
  if (req.method !== "GET") {
    res.writeHead(405).end();
    return;
  }
  res.end(JSON.stringify(notebook(root, zone)));
}

// Only post-discovery dates qualify. A change test requires both endpoint
// readings and compares the exposure with the within-person difference.
export function followUps(entries, rows, end) {
  const results = [];
  const index = new Map(rows.map((row) => [row.day, row]));
  for (const [id, item] of Object.entries(entries)) {
    const check = item.check;
    const revisions = item.revisions.filter((r) => r.through <= end);
    if (
      !check ||
      !revisions.length ||
      ["resolved", "retired"].includes(revisions.at(-1).state)
    )
      continue;
    const start = I.shift(revisions[0].through, 1);
    if (start > end) continue;
    const result = { id, base: revisions.length, start, end };
    if (check.type === "prediction") {
      if (check.day > end || check.day < start) continue;
      const observed = I.value(index.get(check.day), check.metric);
      const verdict =
        observed === null
          ? "awaiting data"
          : observed >= check.low && observed <= check.high
            ? "within range"
            : "outside range";
      results.push({ ...result, observed, verdict });
      continue;
    }
    const { x, y, lag, expect } = check;
    const change = check.type === "change";
    const series = change
      ? rows.map((row) => {
          const past = I.value(index.get(I.shift(row.day, -lag)), y);
          const current = I.value(row, y);
          return {
            ...row,
            delta: past === null || current === null ? null : current - past,
          };
        })
      : rows;
    const { n, rho } = I.relationship(
      series,
      x,
      change ? "delta" : y,
      I.shift(start, lag),
      end,
      lag,
      "month",
    );
    const direction =
      rho === null
        ? null
        : Math.abs(rho) < 0.2
          ? "weak"
          : rho > 0
            ? "positive"
            : "negative";
    const verdict =
      direction === null
        ? "awaiting data"
        : expect === "unknown"
          ? direction
          : direction === expect
            ? "consistent"
            : direction === "weak"
              ? "weaker"
              : expect === "weak"
                ? "new association"
                : "reversed";
    results.push({ ...result, n, rho, verdict });
  }
  return results;
}

export function weekly(root, zone, end, directory = memoryPath(root, zone)) {
  const { context, trials, memory, agent } = notebook(
    root,
    zone,
    end,
    directory,
  );
  const db = new DatabaseSync(join(root, "archive.sqlite"), { readOnly: true });
  let rows;
  try {
    const raw = db
      .prepare(
        `SELECT kind,key,fetched,display FROM samples
       WHERE kind IN ('legacy_day','daily','sleep','hrv') AND key<=?
       ORDER BY key,(kind!='legacy_day'),kind`,
      )
      .all(end);
    rows = R.join([...projectRows(raw, zone).days.values()], context);
  } finally {
    db.close();
  }
  return {
    end,
    priorEnd: memory?.end ?? null,
    followUps: followUps(agent.entries, rows, end),
    tracked: R.revisit(rows, end, memory?.tracked),
    day: R.twins(rows, end),
    week: R.twins(rows, end, 7),
    experiments: trials
      .filter((t) => t.start <= end && !t.stopped)
      .map((t) => ({
        id: t.id,
        start: t.start,
        last: t.schedule.at(-1).day,
        outcome: t.outcome,
        lag: t.lag,
        ...R.evaluate(rows, t, end),
      })),
  };
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [root, zone, end] = process.argv.slice(2);
  if (!validDay(end)) throw Error("Invalid report date");
  console.log(
    JSON.stringify({
      directory: memoryPath(root, zone),
      report: weekly(root, zone, end),
    }),
  );
}
