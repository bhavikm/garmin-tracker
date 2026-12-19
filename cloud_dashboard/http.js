import { createRemoteJWKSet, jwtVerify } from "jose";

const assets = new Set([
  "/",
  "/index.html",
  "/app.js",
  "/summary.js",
  "/insights.js",
  "/research.js",
  "/research-ui.js",
  "/style.css",
]);
const keySets = new Map();
const securityHeaders = {
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
};

function reply(body, status = 200, headers = {}) {
  return new Response(body, {
    status,
    headers: { ...securityHeaders, ...headers },
  });
}

function json(value, status = 200) {
  return reply(JSON.stringify(value), status, {
    "Content-Type": "application/json; charset=utf-8",
  });
}

export async function authorize(request, env, resolver) {
  const issuer = env.ACCESS_ISSUER;
  if (
    !/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/.test(issuer || "") ||
    !env.ACCESS_AUD ||
    !env.ALLOWED_EMAIL
  )
    return false;
  const token = request.headers.get("Cf-Access-Jwt-Assertion");
  if (!token) return false;
  try {
    if (!resolver && !keySets.has(issuer)) {
      keySets.set(
        issuer,
        createRemoteJWKSet(new URL(`${issuer}/cdn-cgi/access/certs`)),
      );
    }
    const { payload } = await jwtVerify(
      token,
      resolver || keySets.get(issuer),
      {
        issuer,
        audience: env.ACCESS_AUD,
        algorithms: ["RS256"],
        requiredClaims: ["exp", "iat", "sub", "email"],
      },
    );
    return (
      payload.type === "app" &&
      typeof payload.email === "string" &&
      payload.email.toLowerCase() === env.ALLOWED_EMAIL.toLowerCase()
    );
  } catch {
    return false;
  }
}

// Authentication is performed by the hosted entrypoint before serving assets.
// Local mode uses this same allowlist behind its loopback request checks.
export async function serveAssets(request, env) {
  if (!["GET", "HEAD"].includes(request.method))
    return json({ error: "This dashboard is read-only." }, 405);
  const path = new URL(request.url).pathname;
  if (!assets.has(path)) return json({ error: "Not found." }, 404);
  try {
    const response = await env.ASSETS.fetch(request);
    return reply(request.method === "HEAD" ? null : response.body, response.status, {
      "Content-Type": response.headers.get("Content-Type") || "application/octet-stream",
    });
  } catch {
    return json({ error: "The dashboard is temporarily unavailable." }, 503);
  }
}
