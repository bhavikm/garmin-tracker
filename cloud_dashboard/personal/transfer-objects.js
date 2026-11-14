// Use a short-lived authenticated Wrangler binding to the selected private bucket.
// The production Worker, its Garmin key and its Access policy are not used.
import { getPlatformProxy } from "wrangler";
import { DatabaseSync } from "node:sqlite";
import { createWriteStream } from "node:fs";
import {
  mkdir,
  mkdtemp,
  open,
  readFile,
  writeFile,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createHash } from "node:crypto";
async function upload(bucket, key, path, sha256, bytes) {
  if (bytes <= 5 * 1024 * 1024) {
    await bucket.put(key, await readFile(path), {
      sha256,
      onlyIf: { etagDoesNotMatch: "*" },
    });
    return;
  }
  // New destinations use immutable keys and readers see the object only on completion.
  const file = await open(path, "r");
  const multipart = await bucket.createMultipartUpload(key);
  try {
    const parts = [];
    for (let offset = 0; offset < bytes; ) {
      const size = Math.min(5 * 1024 * 1024, bytes - offset),
        chunk = Buffer.allocUnsafe(size);
      let read = 0;
      while (read < size) {
        const { bytesRead } = await file.read(
          chunk,
          read,
          size - read,
          offset + read,
        );
        if (!bytesRead) throw new Error("Truncated source original");
        read += bytesRead;
      }
      parts.push(await multipart.uploadPart(parts.length + 1, chunk));
      offset += size;
    }
    await multipart.complete(parts);
  } catch (e) {
    await multipart.abort();
    throw e;
  } finally {
    await file.close();
  }
}
const [direction, source, root] = process.argv.slice(2);
if (!["get", "put"].includes(direction))
  throw new Error("Invalid transfer direction");
const cfg = JSON.parse(await readFile(source, "utf8"));
if (!/^[a-f0-9]{32}$/.test(cfg.account_id))
  throw new Error("Choose an explicit account");
const binding = cfg.r2_buckets.find((b) => b.binding === "ARCHIVE");
if (!binding?.bucket_name)
  throw new Error("Choose a named private archive bucket");
const temp = await mkdtemp(join(tmpdir(), "garmin-transfer-"));
const db = new DatabaseSync(join(root, "archive.sqlite"), { readOnly: true });
let session;
try {
  const configPath = join(temp, "wrangler.json");
  await writeFile(
    configPath,
    JSON.stringify({
      name: cfg.name,
      account_id: cfg.account_id,
      compatibility_date: cfg.compatibility_date,
      r2_buckets: [
        { binding: "ARCHIVE", bucket_name: binding.bucket_name, remote: true },
      ],
    }),
    { mode: 0o600 },
  );
  session = await getPlatformProxy({
    configPath,
    envFiles: [],
    persist: false,
    remoteBindings: true,
  });
  const bucket = session.env.ARCHIVE;
  for (const { object: key, sha256, bytes } of db
    .prepare("SELECT object,sha256,bytes FROM originals")
    .iterate()) {
    if (!/^v1\/((json|legacy)\/[a-f0-9]{64}|files\/\d+\/[a-f0-9-]{36})$/.test(key))
      throw new Error("Bad object key");
    const path = join(root, "objects", key);
    if (direction === "put") {
      // An immutable object already present after an interrupted restore must match.
      if (!(await bucket.head(key))) {
        await upload(bucket, key, path, sha256, bytes);
      }
    }
    const stored = await bucket.get(key);
    if (!stored) throw new Error("Missing remote original");
    if (direction === "get") {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      await pipeline(
        Readable.fromWeb(stored.body),
        createWriteStream(path, { flags: "wx", mode: 0o600 }),
      );
    } else {
      const hash = createHash("sha256");
      for await (const chunk of stored.body) hash.update(chunk);
      if (hash.digest("hex") !== sha256)
        throw new Error("Remote checksum mismatch");
    }
  }
} finally {
  db.close();
  try {
    await session?.dispose();
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
