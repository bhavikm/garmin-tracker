import {
  calendarDay,
  offsetDay,
  streams,
  validDay,
  garminClient,
} from "./garmin.js";
import { project } from "./projection.js";

export const stmt = (db, sql, ...args) => db.prepare(sql).bind(...args);
async function seedDates(db, days, cycle) {
  // One D1 statement reserves all endpoint/date pairs for a cycle. This keeps
  // first-run setup within the Free subrequest budget as well as the CPU budget.
  const slots = (values) => values.map(() => "(?)").join(",");
  await stmt(
    db,
    `WITH days(day) AS (VALUES ${slots(days)}), streams(kind) AS (VALUES ${slots(streams)})
    INSERT INTO jobs(kind,key,cycle) SELECT kind,day,? FROM streams CROSS JOIN days WHERE true
    ON CONFLICT(kind,key) DO UPDATE SET cycle=excluded.cycle,done=0,attempts=0,error=NULL,available=0
    WHERE jobs.done=1 AND jobs.cycle < excluded.cycle`,
    ...days,
    ...streams,
    cycle,
  ).run();
}
export async function seed(db, day, cycle) {
  if (!validDay(day) || !validDay(cycle))
    throw new Error("Invalid archive date");
  await seedDates(db, [day], cycle);
}
export async function seedRecent(env, now) {
  const today = calendarDay(now, env.GARMIN_TIMEZONE);
  const old = await stmt(
    env.DB,
    "SELECT value FROM settings WHERE key='recent'",
  ).first();
  if (old?.value === today) return false;
  if (old?.value && old.value < offsetDay(today, -7)) {
    await stmt(
      env.DB,
      "INSERT INTO settings VALUES('catchup',?) ON CONFLICT(key) DO UPDATE SET value=min(value,excluded.value)",
      offsetDay(old.value, 1),
    ).run();
  }
  await seedDates(
    env.DB,
    Array.from({ length: 7 }, (_, i) => offsetDay(today, -i)),
    today,
  );
  await stmt(
    env.DB,
    "INSERT INTO settings VALUES('recent',?) ON CONFLICT(key) DO UPDATE SET value=max(value,excluded.value)",
    today,
  ).run();
  return true;
}
// Gradually revisit dates missed during downtime and optionally work backwards
// through history. Only queue one historical date per tick; current dates sort first.
export async function seedBackfill(env, now) {
  const today = calendarDay(now, env.GARMIN_TIMEZONE);
  const missed = await stmt(
    env.DB,
    "SELECT value FROM settings WHERE key='catchup'",
  ).first();
  if (missed && missed.value < offsetDay(today, -6)) {
    await seed(env.DB, missed.value, today);
    await stmt(
      env.DB,
      "UPDATE settings SET value=? WHERE key='catchup' AND value=?",
      offsetDay(missed.value, 1),
      missed.value,
    ).run();
    return true;
  }
  if (missed)
    await stmt(
      env.DB,
      "DELETE FROM settings WHERE key='catchup' AND value=?",
      missed.value,
    ).run();
  const target = env.GARMIN_HISTORY_START;
  if (target && (!validDay(target) || target > today))
    throw new Error("Invalid history start");
  if (!target) return false;
  const state = await stmt(
    env.DB,
    "SELECT value FROM settings WHERE key='backfill'",
  ).first();
  const lower = target;
  const cursor = state?.value || offsetDay(today, -7);
  if (cursor < lower) return false;
  await seed(env.DB, cursor, today);
  await stmt(
    env.DB,
    "INSERT INTO settings VALUES('backfill',?) ON CONFLICT(key) DO UPDATE SET value=min(value,excluded.value)",
    offsetDay(cursor, -1),
  ).run();
  return true;
}
const hex = (bytes) =>
  [...new Uint8Array(bytes)]
    .map((n) => n.toString(16).padStart(2, "0"))
    .join("");
async function saveJson(bucket, raw) {
  const bytes = new TextEncoder().encode(JSON.stringify(raw));
  const sha = hex(await crypto.subtle.digest("SHA-256", bytes));
  const key = "v1/json/" + sha;
  await bucket.put(key, bytes, { sha256: sha });
  return { key, sha, size: bytes.byteLength };
}
export async function saveFile(bucket, id, body, length) {
  // Each attempt is independent. R2 computes SHA-256 while streaming and the
  // subsequent GET verifies the persisted bytes before the reference is committed.
  const key = "v1/files/" + id + "/" + crypto.randomUUID();
  // Use one native digest for short files, including chunked Garmin responses.
  // Probe only a bounded prefix. Larger files continue streaming through the same reader.
  const reader = body.getReader(),
    prefix = [];
  let size = 0;
  while (size <= 256 * 1024) {
    const { value, done } = await reader.read();
    if (done) {
      if (!size) throw new Error("Empty activity file");
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of prefix) {
        bytes.set(chunk, offset);
        offset += chunk.length;
      }
      const sha = hex(await crypto.subtle.digest("SHA-256", bytes));
      await bucket.put(key, bytes, { sha256: sha });
      return { key, sha, size };
    }
    prefix.push(value);
    size += value.length;
  }
  const digest = new crypto.DigestStream("SHA-256");
  const hash = digest.getWriter();
  async function* chunks() {
    for (const chunk of prefix) {
      await hash.write(chunk);
      yield chunk;
    }
    for (;;) {
      const { value: chunk, done } = await reader.read();
      if (done) break;
      size += chunk.length;
      await hash.write(chunk);
      yield chunk;
    }
    await hash.close();
  }
  // R2 requires a known-length stream for put(). Some Garmin responses are chunked.
  async function write() {
    if (length && Number.isSafeInteger(Number(length)) && Number(length) > 0) {
      const fixed = new FixedLengthStream(Number(length));
      const writer = fixed.writable.getWriter();
      async function copy() {
        try {
          for await (const chunk of chunks()) await writer.write(chunk);
          await writer.close();
        } catch (e) {
          await writer.abort(e);
          throw e;
        }
      }
      await Promise.all([copy(), bucket.put(key, fixed.readable)]);
      return;
    }
    const multipart = await bucket.createMultipartUpload(key);
    const parts = [],
      buffer = new Uint8Array(5 * 1024 * 1024);
    let used = 0;
    try {
      for await (const chunk of chunks()) {
        let offset = 0;
        while (offset < chunk.length) {
          const count = Math.min(buffer.length - used, chunk.length - offset);
          buffer.set(chunk.subarray(offset, offset + count), used);
          used += count;
          offset += count;
          if (used === buffer.length) {
            parts.push(await multipart.uploadPart(parts.length + 1, buffer));
            used = 0;
          }
        }
      }
      if (used)
        parts.push(
          await multipart.uploadPart(
            parts.length + 1,
            buffer.subarray(0, used),
          ),
        );
      if (!parts.length) throw new Error("Empty file");
      await multipart.complete(parts);
    } catch (error) {
      await multipart.abort();
      throw error;
    }
  }
  await write();
  const sha = hex(await digest.digest);
  return { key, sha, size };
}

async function verifyFile(bucket, stored) {
  const object = await bucket.get(stored.key);
  if (!object || object.size !== stored.size)
    throw new Error("Stored file size mismatch");
  let sha;
  if (object.size <= 1024 * 1024) {
    sha = hex(
      await crypto.subtle.digest(
        "SHA-256",
        await new Response(object.body).arrayBuffer(),
      ),
    );
  } else {
    const digest = new crypto.DigestStream("SHA-256"),
      writer = digest.getWriter();
    for await (const chunk of object.body) await writer.write(chunk);
    await writer.close();
    sha = hex(await digest.digest);
  }
  if (sha !== stored.sha) throw new Error("Stored file checksum mismatch");
}

export class DeferredJobError extends Error {
  constructor(message, details) {
    super(message);
    this.details = details;
  }
}

export async function runOne(
  env,
  {
    now = new Date(),
    client,
    storeFile = saveFile,
    checkFile = verifyFile,
  } = {},
) {
  const db = env.DB,
    ms = now.getTime(),
    lease = crypto.randomUUID();
  const job = await stmt(
    db,
    `UPDATE jobs SET lease=?,available=?,attempts=attempts+1 WHERE rowid=(
    SELECT rowid FROM jobs WHERE done=0 AND available<=? AND NOT EXISTS(SELECT 1 FROM settings WHERE key='pause_until' AND CAST(value AS INTEGER)>?)
    ORDER BY (kind IN ('verify','file')) DESC,key DESC,kind LIMIT 1) RETURNING *`,
    lease,
    ms + 16 * 60000,
    ms,
    ms,
  ).first();
  if (!job) {
    const paused = await stmt(
      db,
      "SELECT value FROM settings WHERE key='pause_until'",
    ).first();
    return { status: Number(paused?.value) > ms ? "paused" : "idle" };
  }
  const { kind, key } = job;
  // Fence all writes against the claim in the same D1/SQLite transaction.
  const guard =
    " EXISTS(SELECT 1 FROM jobs WHERE kind=? AND key=? AND lease=?)";
  const fenced = (sql, ...args) => stmt(db, sql, ...args, kind, key, lease);
  let stage = "Garmin request";
  try {
    let stored,
      display = null;
    const sampleKind =
      kind === "file" ? "file_download" : kind === "verify" ? "file" : kind;
    if (kind === "verify") {
      stage = "file verification";
      const pending = await stmt(
        db,
        "SELECT s.object AS key,o.sha256 AS sha,o.bytes AS size FROM samples s JOIN originals o ON o.object=s.object WHERE s.kind='file_download' AND s.key=?",
        key,
      ).first();
      if (!pending) throw new Error("Pending download missing");
      await checkFile(env.ARCHIVE, pending);
      stored = pending;
    } else {
      client ??= garminClient(env.GARMIN_PERSONAL_API_KEY);
      const raw = await client.read(kind, key);
      stage = "archive write";
      if (kind === "file")
        stored = await storeFile(
          env.ARCHIVE,
          key,
          raw.body,
          raw.headers.get("content-encoding")
            ? null
            : raw.headers.get("content-length"),
        );
      else {
        stored = await saveJson(env.ARCHIVE, raw);
        stage = "projection";
        display = project(kind, raw);
      }
    }
    const writes = [
      fenced(
        "INSERT OR IGNORE INTO originals SELECT ?,?,? WHERE" + guard,
        stored.key,
        stored.sha,
        stored.size,
      ),
      fenced(
        "INSERT OR IGNORE INTO revisions SELECT ?,?,? WHERE" + guard,
        sampleKind,
        key,
        stored.key,
      ),
      fenced(
        "INSERT OR REPLACE INTO samples SELECT ?,?,?,?,? WHERE" + guard,
        sampleKind,
        key,
        now.toISOString(),
        stored.key,
        JSON.stringify(display),
      ),
    ];
    if (kind === "file")
      writes.push(
        fenced(
          "INSERT INTO jobs(kind,key,cycle) SELECT 'verify',?,? WHERE" +
            guard +
            " ON CONFLICT(kind,key) DO UPDATE SET done=0,lease=NULL,available=0,attempts=0,error=NULL",
          key,
          job.cycle,
        ),
      );
    if (kind === "activities") {
      if (display.length)
        writes.push(
          fenced(
            "INSERT OR IGNORE INTO jobs(kind,key,cycle) SELECT 'file',value,? FROM json_each(?) WHERE" +
              guard,
            job.cycle,
            JSON.stringify(display.map((a) => a.id)),
          ),
        );
    }
    writes.push(
      stmt(
        db,
        "UPDATE jobs SET done=1,lease=NULL,error=NULL WHERE kind=? AND key=? AND lease=?",
        kind,
        key,
        lease,
      ),
    );
    stage = "index commit";
    const results = await db.batch(writes);
    return {
      status: results.at(-1).meta.changes ? "done" : "superseded",
      kind,
    };
  } catch (e) {
    const auth = [401, 403].includes(e.status);
    const delay = Math.max(
      e.retryAfter || 0,
      auth ? 3600 : Math.min(86400, 60 * 2 ** Math.min(job.attempts, 10)),
    );
    const detail = [
      [/known.length|FixedLengthStream|expected.*bytes/i, "length mismatch"],
      [/redirect/i, "redirect"],
      [/inter-transformstream/i, "stream pipe"],
      [/limit|exceeded/i, "runtime limit"],
      [/checksum/i, "checksum mismatch"],
      [/token format/i, "token format"],
      [/empty/i, "empty response"],
      [/network|fetch failed/i, "network"],
      [/multipart/i, "multipart upload"],
      [/stream|reader|writer/i, "stream error"],
      [/json|unexpected token/i, "response format"],
    ].find(([pattern]) => pattern.test(e.message))?.[1];
    const code = e.status
      ? "Garmin HTTP " + e.status
      : stage + " failed" + (detail ? " (" + detail + ")" : "");
    const retry = Date.now() + delay * 1000;
    const writes = [];
    if (auth || e.status === 429)
      writes.push(
        fenced(
          "INSERT INTO settings SELECT 'pause_until',? WHERE" +
            guard +
            " ON CONFLICT(key) DO UPDATE SET value=max(CAST(value AS INTEGER),CAST(excluded.value AS INTEGER))",
          String(retry),
        ),
      );
    writes.push(
      stmt(
        db,
        "UPDATE jobs SET lease=NULL,available=?,error=? WHERE kind=? AND key=? AND lease=?",
        retry,
        code,
        kind,
        key,
        lease,
      ),
    );
    await db.batch(writes);
    throw new DeferredJobError(code, {
      kind,
      stage,
      httpStatus: e.status ?? null,
      attempt: job.attempts,
      retryAt: new Date(retry).toISOString(),
    });
  }
}
