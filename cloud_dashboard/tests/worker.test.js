import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPair, SignJWT } from "jose";
import worker, { authorize, createHandler } from "../worker.js";

const env = {
  ACCESS_ISSUER: "https://garmin-test.cloudflareaccess.com",
  ACCESS_AUD: "dashboard",
  ALLOWED_EMAIL: "owner@example.com",
};
const { privateKey, publicKey } = await generateKeyPair("RS256");
async function signed(changes = {}, key = privateKey) {
  return new SignJWT({ type: "app", email: env.ALLOWED_EMAIL, ...changes })
    .setProtectedHeader({ alg: "RS256" })
    .setIssuer(env.ACCESS_ISSUER)
    .setAudience(env.ACCESS_AUD)
    .setSubject("owner")
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(key);
}
const req = (path = "/", token, options = {}) =>
  new Request(`https://dashboard.example${path}`, {
    ...options,
    headers: {
      ...(token ? { "Cf-Access-Jwt-Assertion": token } : {}),
      ...options.headers,
    },
  });

test("missing configuration, missing token and spoofed identity fail closed before storage", async () => {
  for (const config of [{}, env]) {
    const result = await worker.fetch(
      req("/api/data", undefined, {
        headers: { "Cf-Access-Authenticated-User-Email": env.ALLOWED_EMAIL },
      }),
      config,
    );
    assert.equal(result.status, 403);
    assert.match(result.headers.get("Cache-Control"), /no-store/);
  }
});

test("only a correctly signed app token for this user, issuer and audience is accepted", async () => {
  assert.equal(await authorize(req("/", await signed()), env, publicKey), true);
  assert.equal(
    await authorize(
      req("/", await signed({ email: "other@example.com" })),
      env,
      publicKey,
    ),
    false,
  );
  assert.equal(
    await authorize(
      req("/", await signed({ type: "service" })),
      env,
      publicKey,
    ),
    false,
  );
  assert.equal(
    await authorize(
      req("/", await signed()),
      { ...env, ACCESS_AUD: "other" },
      publicKey,
    ),
    false,
  );
  assert.equal(
    await authorize(
      req("/", await signed()),
      { ...env, ACCESS_ISSUER: "https://other.cloudflareaccess.com" },
      publicKey,
    ),
    false,
  );
  const expired = await new SignJWT({ email: env.ALLOWED_EMAIL, type: "app" })
    .setProtectedHeader({ alg: "RS256" })
    .setIssuer(env.ACCESS_ISSUER)
    .setAudience(env.ACCESS_AUD)
    .setSubject("owner")
    .setIssuedAt(1)
    .setExpirationTime(2)
    .sign(privateKey);
  assert.equal(await authorize(req("/", expired), env, publicKey), false);
  const other = await generateKeyPair("RS256");
  assert.equal(
    await authorize(
      req("/", await signed({}, other.privateKey)),
      env,
      publicKey,
    ),
    false,
  );
});

test("authenticated requests only read the published dashboard; originals and report routes are inaccessible", async () => {
  const reads = [];
  const hash = "a".repeat(64);
  const handler = createHandler(async () => true);
  const config = {
    ARCHIVE: {
      async get(key) {
        reads.push(key);
        if (key === "dashboard/latest.json")
          return {
            json: async () => ({
              version: 1,
              sha256: hash,
              snapshot: `dashboard/snapshots/${hash}.json`,
            }),
          };
        return { body: '{"days":[],"private":"synthetic"}' };
      },
    },
    ASSETS: {
      fetch: async () =>
        new Response("html", { headers: { "Content-Type": "text/html" } }),
    },
  };
  const response = await handler(req("/api/data"), config);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).private, "synthetic");
  assert.ok(response.headers.get("X-Dashboard-Served-At"));
  assert.equal(response.headers.has("Access-Control-Allow-Origin"), false);
  assert.match(
    response.headers.get("Content-Security-Policy"),
    /frame-ancestors 'none'/,
  );
  assert.deepEqual(reads, [
    "dashboard/latest.json",
    `dashboard/snapshots/${hash}.json`,
  ]);
  for (const path of [
    "/auth/garmin_tokens.enc",
    "/reports/daily.md",
    "/raw/file",
    "/.env",
    "/api/hourly",
  ]) {
    assert.equal((await handler(req(path), config)).status, 404);
  }
  assert.equal(reads.length, 2);
  assert.equal(
    (await handler(req("/api/refresh", undefined, { method: "POST" }), config))
      .status,
    405,
  );
  assert.equal(
    (
      await handler(
        req("/api/data", undefined, {
          headers: { Origin: "https://attacker.example" },
        }),
        config,
      )
    ).status,
    403,
  );
  const html = await handler(req("/"), config);
  assert.equal(html.status, 200);
  assert.match(html.headers.get("Cache-Control"), /no-store/);
  assert.equal(
    (
      await handler(
        req("/", undefined, { headers: { "Sec-Fetch-Site": "cross-site" } }),
        config,
      )
    ).status,
    200,
  );
});

test("malformed manifests cannot redirect reads into private archive keys", async () => {
  const reads = [];
  const handler = createHandler(async () => true);
  const result = await handler(req("/api/data"), {
    ARCHIVE: {
      get: async (key) => {
        reads.push(key);
        return {
          json: async () => ({
            version: 1,
            sha256: "a".repeat(64),
            snapshot: "auth/garmin_tokens.enc",
          }),
        };
      },
    },
  });
  assert.equal(result.status, 503);
  assert.deepEqual(reads, ["dashboard/latest.json"]);
});

test("storage errors are redacted and missing data is reported unavailable", async () => {
  const handler = createHandler(async () => true);
  for (const get of [
    async () => null,
    async () => {
      throw new Error("secret/path");
    },
  ]) {
    const response = await handler(req("/api/data"), { ARCHIVE: { get } });
    assert.equal(response.status, 503);
    assert.doesNotMatch(await response.text(), /secret/);
  }
});
