import { DamagedDownload } from "./collector.js";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readFile, rename, stat, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

export async function localStore(root, { readOnly = false } = {}) {
  if (!readOnly) await mkdir(root, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(root, "archive.sqlite"), { readOnly });
  db.exec("PRAGMA busy_timeout=5000");
  if (!readOnly) {
    db.exec("PRAGMA journal_mode=WAL;");
    db.exec(
      await readFile(
        new URL("./migrations/0001_archive.sql", import.meta.url),
        "utf8",
      ),
    );
  }
  function prepare(sql, args = []) {
    return {
      bind: (...values) => prepare(sql, values),
      first: () => db.prepare(sql).get(...args),
      all: () => ({ results: db.prepare(sql).all(...args) }),
      run: () => ({ meta: { changes: db.prepare(sql).run(...args).changes } }),
    };
  }
  const DB = {
    prepare,
    batch(statements) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const results = statements.map((s) => s.run());
        db.exec("COMMIT");
        return results;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
  };
  function path(key) {
    if (
      !/^v1\/((json|legacy)\/[a-f0-9]{64}|files\/\d+\/[a-f0-9-]{36})$/.test(key)
    )
      throw new Error("Invalid archive object");
    return join(root, "objects", key);
  }
  const ARCHIVE = {
    async put(key, body, options = {}) {
      const file = path(key),
        temp = file + "." + crypto.randomUUID() + ".tmp";
      await mkdir(dirname(file), { recursive: true, mode: 0o700 });
      const hash = createHash("sha256");
      try {
        const source =
          body instanceof ReadableStream
            ? Readable.fromWeb(body)
            : Readable.from([body]);
        await pipeline(
          source,
          new Transform({
            transform(chunk, _enc, cb) {
              hash.update(chunk);
              cb(null, chunk);
            },
          }),
          createWriteStream(temp, { flags: "wx", mode: 0o600 }),
        );
        const sha = hash.digest("hex");
        if (options.sha256 && options.sha256 !== sha)
          throw new Error("Local object checksum mismatch");
        if (!(await stat(temp)).size) throw new Error("Empty activity file");
        await rename(temp, file);
        return sha;
      } finally {
        await unlink(temp).catch((e) => {
          if (e.code !== "ENOENT") throw e;
        });
      }
    },
    async get(key) {
      const file = path(key);
      return {
        size: (await stat(file)).size,
        body: Readable.toWeb(createReadStream(file)),
      };
    },
  };
  return { DB, ARCHIVE, close: () => db.close() };
}

export async function localFile(bucket, id, body) {
  const key = "v1/files/" + id + "/" + crypto.randomUUID();
  const sha = await bucket.put(key, body);
  const file = await bucket.get(key);
  await file.body.cancel();
  if (!file.size) throw new Error("Empty activity file");
  return { key, sha, size: file.size };
}
export async function localVerify(bucket, stored) {
  let file;
  const check = createHash("sha256");
  try {
    file = await bucket.get(stored.key);
    for await (const bytes of file.body) check.update(bytes);
  } catch (error) {
    if (error.code === "ENOENT")
      throw new DamagedDownload("Stored file missing");
    throw error;
  }
  if (
    !file.size ||
    file.size !== stored.size ||
    check.digest("hex") !== stored.sha
  )
    throw new DamagedDownload("Local file verification failed");
}
