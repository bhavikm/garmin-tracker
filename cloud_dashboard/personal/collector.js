import {
  calendarDay,
  offsetDay,
  streams,
  validDay,
  garminClient,
  localHour,
  NoActivityFile,
} from "./garmin.js";
import { project } from "./projection.js";

export const stmt = (db, sql, ...args) => db.prepare(sql).bind(...args);
async function seedDates(db, days, cycle, again = false) {
  // One D1 statement reserves all endpoint/date pairs for a cycle. This keeps
  // first-run setup within the Free subrequest budget as well as the CPU budget.
  // Each cycle fetches a date once. `again` also requeues dates it already finished.
  const slots = (values) => values.map(() => "(?)").join(",");
  await stmt(
    db,
    `WITH days(day) AS (VALUES ${slots(days)}), streams(kind) AS (VALUES ${slots(streams)})
    INSERT INTO jobs(kind,key,cycle) SELECT kind,day,? FROM streams CROSS JOIN days WHERE true
    ON CONFLICT(kind,key) DO UPDATE SET cycle=excluded.cycle,done=0,attempts=0,error=NULL,available=0
    WHERE jobs.done=1 AND (jobs.cycle < excluded.cycle OR ?)`,
    ...days,
    ...streams,
    cycle,
    Number(again),
  ).run();
}
export async function seed(db, day, cycle, again = false) {
  if (!validDay(day) || !validDay(cycle))
    throw new Error("Invalid archive date");
  await seedDates(db, [day], cycle, again);
}
// Local hours after which today and yesterday are fetched again. The first pass of a
// day starts at midnight, before last night's sleep exists. The second catches late
// risers and watches that upload late.
const refreshHours = [9, 13];
export function refreshSlot(env, now) {
  const hour = localHour(now, env.GARMIN_TIMEZONE);
  const passed = refreshHours.findLast((h) => h <= hour) ?? 0;
  return (
    calendarDay(now, env.GARMIN_TIMEZONE) + "T" + String(passed).padStart(2, "0")
  );
}
const markRefreshed = (env, now) =>
  stmt(
    env.DB,
    "INSERT INTO settings VALUES('refreshed',?) ON CONFLICT(key) DO UPDATE SET value=max(value,excluded.value)",
    refreshSlot(env, now),
  ).run();
export async function requeueCurrent(env, now) {
  const today = calendarDay(now, env.GARMIN_TIMEZONE);
  await seedDates(env.DB, [today, offsetDay(today, -1)], today, true);
  await markRefreshed(env, now);
}
// Scheduled version of requeueCurrent: at most once per refresh hour.
export async function seedRefresh(env, now) {
  const last = await stmt(
    env.DB,
    "SELECT value FROM settings WHERE key='refreshed'",
  ).first();
  if (last && last.value >= refreshSlot(env, now)) return false;
  await requeueCurrent(env, now);
  return true;
}
export async function seedRecent(env, now) {
  const today = calendarDay(now, env.GARMIN_TIMEZONE);
  const old = await stmt(
    env.DB,
    "SELECT value FROM settings WHERE key='recent'",
  ).first();
  if (old?.value === today) return false;
  if (old?.value && old.value <= offsetDay(today, -7)) {
    // The previous run's own day may still be partial. Freeze the missed
    // interval so a once-daily local run can actually reach its end.
    await env.DB.batch([
      stmt(
        env.DB,
        "INSERT INTO settings VALUES('catchup',?) ON CONFLICT(key) DO UPDATE SET value=min(value,excluded.value)",
        old.value,
      ),
      stmt(
        env.DB,
        "INSERT INTO settings VALUES('catchup_end',?) ON CONFLICT(key) DO UPDATE SET value=max(value,excluded.value)",
        offsetDay(today, -7),
      ),
    ]);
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
  await markRefreshed(env, now);
  return true;
}
// Gradually revisit dates missed during downtime and optionally work backwards
// through history. Only queue one historical date per tick; current dates sort first.
export async function seedBackfill(env, now) {
  const today = calendarDay(now, env.GARMIN_TIMEZONE);
  const missed = await stmt(
    env.DB,
    "SELECT value, (SELECT value FROM settings WHERE key='catchup_end') AS last FROM settings WHERE key='catchup'",
  ).first();
  if (missed) {
    // Upgrade the original cursor, which had no fixed end.
    const last = missed.last ?? offsetDay(today, -7);
    if (!missed.last)
      await stmt(
        env.DB,
        "INSERT OR IGNORE INTO settings VALUES('catchup_end',?)",
        last,
      ).run();
    let day = missed.value;
    // Skip already queued or settled dates when gaps overlap. Bound work per tick.
    for (let i = 0; day <= last && i < 7; i++) {
      const { n } = await stmt(
        env.DB,
        "SELECT count(*) AS n FROM jobs WHERE key=? AND (done=0 OR cycle>key)",
        day,
      ).first();
      const next = offsetDay(day, 1);
      if (n < streams.length) await seed(env.DB, day, today);
      await stmt(
        env.DB,
        "UPDATE settings SET value=? WHERE key='catchup' AND value=?",
        next,
        day,
      ).run();
      if (n < streams.length) return true;
      day = next;
    }
    if (day <= last) return true;
    await env.DB.batch([
      stmt(
        env.DB,
        "DELETE FROM settings WHERE key='catchup' AND value=? AND (SELECT value FROM settings WHERE key='catchup_end')=?",
        day,
        last,
      ),
      stmt(
        env.DB,
        "DELETE FROM settings WHERE key='catchup_end' AND NOT EXISTS(SELECT 1 FROM settings WHERE key='catchup')",
      ),
    ]);
  }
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
// Responses are stored by content, so days without data share one object. R2 accepts one
// write per second to a key, and a tick can collect several such days faster than that.
const written = new WeakMap();
async function putOnce(bucket, key, bytes, sha) {
  if (!written.has(bucket)) written.set(bucket, new Map());
  const recent = written.get(bucket);
  const now = Date.now();
  for (const [old, at] of recent) if (now - at >= 2000) recent.delete(old);
  if (recent.has(key)) return;
  await bucket.put(key, bytes, { sha256: sha });
  recent.set(key, Date.now());
}
async function saveJson(bucket, raw) {
  const bytes = new TextEncoder().encode(JSON.stringify(raw));
  const sha = hex(await crypto.subtle.digest("SHA-256", bytes));
  const key = "v1/json/" + sha;
  await putOnce(bucket, key, bytes, sha);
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

export class DamagedDownload extends Error {}

async function verifyFile(bucket, stored) {
  const object = await bucket.get(stored.key);
  if (!object || object.size !== stored.size)
    throw new DamagedDownload("Stored file size mismatch");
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
  if (sha !== stored.sha)
    throw new DamagedDownload("Stored file checksum mismatch");
}

// Errors from this computer's disk, which every other job would hit too.
const diskErrors = new Set(
  "EACCES EPERM EROFS ENOSPC EDQUOT EIO EMFILE ENOTDIR".split(" "),
);
export class DeferredJobError extends Error {
  constructor(message, details, cause) {
    super(message);
    this.details = details;
    this.storage = diskErrors.has(cause?.code);
  }
}

const verifiedClients = new WeakMap();
class OwnerMismatch extends Error {}
class IdentityUnavailable extends Error {}

async function ownerTag(raw) {
  const id = raw?.userProfileId;
  if (!(
    Number.isSafeInteger(id) ||
    (typeof id === "string" && /^\d+$/.test(id))
  ))
    return null;
  const bytes = new TextEncoder().encode("garmin-profile:" + id);
  return hex(await crypto.subtle.digest("SHA-256", bytes));
}

async function previousOwner(env) {
  const saved = await stmt(
    env.DB,
    "SELECT value FROM settings WHERE key='owner_sha256'",
  ).first();
  if (saved) return saved.value;
  // On upgrade, use a previously archived summary before accepting a new key.
  const { results } = await stmt(
    env.DB,
    "SELECT s.object FROM samples s JOIN originals o USING(object) WHERE s.kind='daily' AND o.bytes>4 ORDER BY s.key DESC LIMIT 7",
  ).all();
  let damaged = false;
  for (const row of results) {
    try {
      const object = await env.ARCHIVE.get(row.object);
      if (object) {
        const tag = await ownerTag(await new Response(object.body).json());
        if (tag) return tag;
      } else damaged = true;
    } catch (error) {
      if (!(error instanceof SyntaxError) && error.code !== "ENOENT")
        throw error;
      damaged = true;
    }
  }
  if (damaged) throw new IdentityUnavailable();
  return null;
}

async function confirmOwner(client, expected, today, alreadyRead) {
  // Two consecutive empty days are common after a watch has been offline.
  for (let i = 0; i < 7; i++) {
    const day = offsetDay(today, -i);
    if (day === alreadyRead) continue;
    let summary;
    try {
      summary = await client.read("daily", day);
    } catch (error) {
      // Other jobs need this same check, so they would all repeat the failed request.
      error.shared = true;
      throw error;
    }
    const tag = await ownerTag(summary);
    if (!tag) continue;
    if (tag !== expected) throw new OwnerMismatch();
    return tag;
  }
  throw new IdentityUnavailable();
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
    ORDER BY (kind IN ('verify','file')) DESC,key DESC,(kind='daily') DESC,kind LIMIT 1) RETURNING *`,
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
  let stage = "Garmin request",
    pending;
  try {
    let owner = null,
      stored,
      display = null;
    const sampleKind =
      kind === "file" ? "file_download" : kind === "verify" ? "file" : kind;
    if (kind === "verify") {
      stage = "file verification";
      pending = await stmt(
        db,
        "SELECT s.object AS key,o.sha256 AS sha,o.bytes AS size FROM samples s JOIN originals o ON o.object=s.object WHERE s.kind='file_download' AND s.key=?",
        key,
      ).first();
      if (!pending) throw new DamagedDownload("Pending download missing");
      await checkFile(env.ARCHIVE, pending);
      stored = pending;
    } else {
      client ??= garminClient(env.GARMIN_PERSONAL_API_KEY);
      const checked = verifiedClients.get(client);
      const bound = checked?.db === db ? checked.owner : null;
      const expected = bound ?? (await previousOwner(env));
      // Check a new session before writing even an activity list or file.
      const today = calendarDay(now, env.GARMIN_TIMEZONE);
      if (expected && !bound && kind !== "daily")
        owner = await confirmOwner(client, expected, today);
      let raw;
      try {
        raw = await client.read(kind, key);
      } catch (error) {
        // The owner check for the next job would start with this same summary.
        if (expected && !bound && kind === "daily" && key === today)
          error.shared = true;
        throw error;
      }
      if (kind === "daily") {
        owner = await ownerTag(raw);
        if (expected && !bound && !owner)
          owner = await confirmOwner(client, expected, today, key);
        if (expected && owner && owner !== expected) throw new OwnerMismatch();
      }
      owner ??= bound;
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
    if (owner && verifiedClients.get(client)?.db !== db)
      // A competing first writer with a different owner must roll back the batch.
      writes.unshift(
        fenced(
          "INSERT INTO settings SELECT 'owner_sha256',? WHERE" +
            guard +
            " ON CONFLICT(key) DO UPDATE SET value=NULL WHERE value<>excluded.value",
          owner,
        ),
      );
    if (kind === "verify")
      writes.push(
        fenced(
          "DELETE FROM settings WHERE key=? AND" + guard,
          "repairs:" + key,
        ),
      );
    if (kind === "file")
      writes.push(
        fenced("DELETE FROM settings WHERE key=? AND" + guard, "no_file:" + key),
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
            // Look again for a file Garmin did not have the last time this list was read.
            "INSERT INTO jobs(kind,key,cycle) SELECT 'file',value,? FROM json_each(?) WHERE" +
              guard +
              " ON CONFLICT(kind,key) DO UPDATE SET cycle=excluded.cycle,done=0,attempts=0,error=NULL,available=0" +
              " WHERE jobs.done=1 AND EXISTS(SELECT 1 FROM settings WHERE settings.key='no_file:'||jobs.key)" +
              // Archive sync can deliver the file from another installation.
              " AND NOT EXISTS(SELECT 1 FROM samples WHERE samples.kind='file' AND samples.key=jobs.key)",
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
    if (owner && results.at(-1).meta.changes)
      verifiedClients.set(client, { db, owner });
    return {
      status: results.at(-1).meta.changes ? "done" : "superseded",
      kind,
    };
  } catch (e) {
    // Garmin has no file for some activities. Record that and move on, unless this
    // replaces a damaged download, which shows that a file did exist.
    if (
      e instanceof NoActivityFile &&
      !(await stmt(
        db,
        "SELECT 1 FROM settings WHERE key=?",
        "repairs:" + key,
      ).first())
    ) {
      const results = await db.batch([
        fenced(
          "INSERT OR REPLACE INTO settings SELECT ?,? WHERE" + guard,
          "no_file:" + key,
          now.toISOString(),
        ),
        stmt(
          db,
          "UPDATE jobs SET done=1,lease=NULL,error=NULL WHERE kind=? AND key=? AND lease=?",
          kind,
          key,
          lease,
        ),
      ]);
      return {
        status: results.at(-1).meta.changes ? "done" : "superseded",
        kind,
        file: "none",
      };
    }
    // A competing client can establish ownership between the read and commit.
    const mismatch =
      e instanceof OwnerMismatch ||
      (stage === "index commit" &&
        /NOT NULL constraint failed: settings.value/i.test(e.message));
    const auth = [401, 403].includes(e.status) || mismatch;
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
    const code = mismatch
      ? "Garmin account mismatch"
      : e instanceof IdentityUnavailable
        ? "Garmin identity unavailable"
        : e.status
          ? "Garmin HTTP " + e.status
          : stage + " failed" + (detail ? " (" + detail + ")" : "");
    let retry = Date.now() + delay * 1000;
    const writes = [
      fenced(
        "INSERT OR REPLACE INTO settings SELECT 'last_failure_at',? WHERE" +
          guard,
        new Date().toISOString(),
      ),
    ];
    if (
      auth ||
      e.shared ||
      e.status === 429 ||
      e instanceof IdentityUnavailable
    )
      writes.push(
        fenced(
          "INSERT INTO settings SELECT 'pause_until',? WHERE" +
            guard +
            " ON CONFLICT(key) DO UPDATE SET value=max(CAST(value AS INTEGER),CAST(excluded.value AS INTEGER))",
          String(retry),
        ),
      );
    let stopVerification = false;
    if (kind === "verify" && e instanceof DamagedDownload) {
      // Retry temporary read errors in place. Only proven damage warrants a
      // new download. Quarantine only the unverified pointer so a damaged
      // download cannot block backup or sync. Never delete stored bytes or
      // remove an object referenced by a verified file or other revision.
      if (pending) {
        writes.push(
          fenced(
            "INSERT OR IGNORE INTO settings SELECT ?,? WHERE" + guard,
            "damaged:" + pending.key,
            JSON.stringify(pending),
          ),
          fenced(
            "DELETE FROM samples WHERE kind='file_download' AND key=? AND object=? AND" +
              guard,
            key,
            pending.key,
          ),
          fenced(
            "DELETE FROM revisions WHERE kind='file_download' AND key=? AND object=? AND" +
              guard,
            key,
            pending.key,
          ),
          fenced(
            "DELETE FROM originals WHERE object=? AND NOT EXISTS (SELECT 1 FROM revisions WHERE object=?) " +
              "AND NOT EXISTS (SELECT 1 FROM samples WHERE object=?) AND" +
              guard,
            pending.key,
            pending.key,
            pending.key,
          ),
        );
      }
      stopVerification = true;
      const counter = "repairs:" + key;
      // The job lease fences this activity's counter. Keep the log and queue in sync.
      const repairs = await stmt(
        db,
        "SELECT value FROM settings WHERE key=?",
        counter,
      ).first();
      if (Number(repairs?.value) >= 2) retry = Date.now() + 86400000;
      writes.push(
        fenced(
          "INSERT INTO settings SELECT ?,1 WHERE" +
            guard +
            " ON CONFLICT(key) DO UPDATE SET value=value+1",
          counter,
        ),
        // After two fast replacements back off to one attempt per day.
        fenced(
          "UPDATE jobs SET done=0,available=?,attempts=0,error=? WHERE kind='file' AND key=? AND done=1 AND" +
            guard,
          retry,
          code,
          key,
        ),
      );
    }
    writes.push(
      stmt(
        db,
        "UPDATE jobs SET lease=NULL,available=?,error=?,done=? WHERE kind=? AND key=? AND lease=?",
        retry,
        stopVerification ? null : code,
        Number(stopVerification),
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
    }, e);
  }
}
