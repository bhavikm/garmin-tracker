// Rebuild derived activity views without collecting again or changing originals.
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { project } from "./projection.js";

export async function activityUpdates(root) {
  const db = new DatabaseSync(resolve(root, "archive.sqlite"), { readOnly: true });
  try {
    const updates = [];
    const rows = db.prepare(
      `SELECT s.key,s.fetched,s.object,s.display,o.sha256,o.bytes FROM samples s
       LEFT JOIN originals o ON o.object=s.object WHERE s.kind='activities' ORDER BY s.key`,
    ).all();
    for (const row of rows) {
      if (
        !/^[a-f0-9]{64}$/.test(row.sha256) ||
        row.object !== "v1/json/" + row.sha256
      )
        throw new Error("Invalid activity original reference");
      const raw = await readFile(resolve(root, "objects", row.object));
      if (
        raw.length !== row.bytes ||
        createHash("sha256").update(raw).digest("hex") !== row.sha256
      )
        throw new Error("Activity original checksum mismatch");
      const display = JSON.stringify(project("activities", JSON.parse(raw)));
      if (display !== row.display)
        updates.push({
          sql: "UPDATE samples SET display=? WHERE kind='activities' AND key=? AND fetched=? AND object=? AND display=?",
          params: [display, row.key, row.fetched, row.object, row.display],
        });
    }
    return updates;
  } finally {
    db.close();
  }
}

export function updateSql(updates) {
  const quote = (value) => "'" + value.replaceAll("'", "''") + "'";
  return updates.map(({ sql, params }) => {
    let index = 0;
    return sql.replaceAll("?", () => quote(params[index++])) + ";";
  }).join("\n") + "\n";
}

export function applyUpdates(root, updates) {
  const db = new DatabaseSync(resolve(root, "archive.sqlite"));
  try {
    db.exec("PRAGMA busy_timeout=5000; BEGIN IMMEDIATE");
    let changed = 0;
    for (const { sql, params } of updates)
      changed += Number(db.prepare(sql).run(...params).changes);
    db.exec("COMMIT");
    return changed;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  } finally {
    db.close();
  }
}

async function main() {
  process.umask(0o077);
  const [root, mode, path, ...extra] = process.argv.slice(2);
  if (
    !root || extra.length ||
    (mode && mode !== "--apply" && mode !== "--sql") ||
    (mode === "--sql" ? !path : path)
  )
    throw new Error("Usage: node reproject.js ARCHIVE_ROOT [--apply | --sql NEW_PRIVATE_FILE]");
  const updates = await activityUpdates(root);
  if (mode === "--sql")
    await writeFile(path, updateSql(updates), { flag: "wx", mode: 0o600 });
  const changed = mode === "--apply" ? applyUpdates(root, updates) : 0;
  console.log(JSON.stringify({ candidates: updates.length, changed, sql_written: mode === "--sql" }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
