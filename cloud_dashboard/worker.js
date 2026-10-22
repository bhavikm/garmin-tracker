import { createRemoteJWKSet, jwtVerify } from "jose";

const assets = new Set([
  "/",
  "/index.html",
  "/app.js",
  "/summary.js",
  "/insights.js",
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

// The production entrypoint always verifies Access. Injection is only for synthetic tests.
export function createHandler(auth = authorize) {
  return async (request, env) => {
    if (!(await auth(request, env)))
      return json(
        { error: "Sign in through Cloudflare Access to view this dashboard." },
        403,
      );
    const url = new URL(request.url);
    if (request.method !== "GET" && request.method !== "HEAD")
      return json({ error: "This dashboard is read-only." }, 405);
    if (
      url.pathname.startsWith("/api/") &&
      (request.headers.get("Sec-Fetch-Site") === "cross-site" ||
        (request.headers.get("Origin") &&
          request.headers.get("Origin") !== url.origin))
    ) {
      return json({ error: "Cross-origin requests are not allowed." }, 403);
    }
    try {
      if (url.pathname === "/api/data") {
        const current = await env.ARCHIVE.get("dashboard/latest.json");
        if (!current)
          return json(
            {
              error: "The first dashboard snapshot has not been published yet.",
            },
            503,
          );
        const manifest = await current.json();
        if (
          manifest.version !== 1 ||
          !/^[a-f0-9]{64}$/.test(manifest.sha256 || "") ||
          manifest.snapshot !== `dashboard/snapshots/${manifest.sha256}.json`
        ) {
          return json(
            { error: "The dashboard snapshot manifest is invalid." },
            503,
          );
        }
        const object = await env.ARCHIVE.get(manifest.snapshot);
        if (!object)
          return json(
            { error: "The published dashboard snapshot is unavailable." },
            503,
          );
        // Stream the prepared JSON. No SQLite, FIT decoding, or large JSON parse on the free Worker.
        return reply(request.method === "HEAD" ? null : object.body, 200, {
          "Content-Type": "application/json; charset=utf-8",
          "X-Dashboard-Served-At": new Date().toISOString(),
        });
      }
      if (!assets.has(url.pathname)) return json({ error: "Not found." }, 404);
      const response = await env.ASSETS.fetch(request);
      return reply(
        request.method === "HEAD" ? null : response.body,
        response.status,
        {
          "Content-Type":
            response.headers.get("Content-Type") || "application/octet-stream",
        },
      );
    } catch {
      return json(
        {
          error: "The dashboard is temporarily unavailable. Try again shortly.",
        },
        503,
      );
    }
  };
}

export default { fetch: createHandler() };
