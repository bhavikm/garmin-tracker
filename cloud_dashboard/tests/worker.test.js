import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPair, SignJWT } from "jose";
import { authorize, serveAssets } from "../http.js";
import worker, { serve } from "../personal/worker.js";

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

test("assets are allowlisted and never read archive objects", async () => {
  let assetReads = 0;
  const config = {
    get ARCHIVE() { throw new Error("Archive must not be accessed"); },
    ASSETS: { fetch: async () => {
      assetReads++;
      return new Response("html", {headers: {"Content-Type": "text/html"}});
    } },
  };
  for (const path of ["/raw/file", "/.env", "/api/hourly", "/api/refresh", "/reports/daily.md"]) {
    assert.equal((await serve(req(path), config)).status, 404);
  }
  assert.equal(assetReads, 0);
  const html = await serve(req("/"), config);
  assert.equal(await html.text(), "html");
  assert.match(html.headers.get("Content-Security-Policy"), /frame-ancestors 'none'/);
  assert.match(html.headers.get("Cache-Control"), /no-store/);
  const head = await serve(req("/", undefined, {method: "HEAD"}), config);
  assert.equal(await head.text(), "");
  assert.equal((await serve(req("/", undefined, {method: "POST"}), config)).status, 405);
});

test("current data route rejects writes and cross-origin requests before storage", async () => {
  for (const options of [
    { method: "POST" },
    { headers: {Origin: "https://attacker.example"} },
    { headers: {"Sec-Fetch-Site": "cross-site"} },
  ]) {
    const response = await serve(req("/api/data", undefined, options), {});
    assert.equal(response.status, options.method ? 405 : 403);
  }
});

test("asset failures redact internal errors", async () => {
  const response = await serveAssets(req("/"), {ASSETS: {
    fetch: async () => {throw new Error("secret/path");},
  }});
  assert.equal(response.status, 503);
  assert.doesNotMatch(await response.text(), /secret/);
});
