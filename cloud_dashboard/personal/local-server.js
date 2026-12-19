// Loopback-only HTTP server for the shared dashboard, used by `local.js serve` and the demo.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { researchRequest } from "./research.js";
import { serve } from "./worker.js";

const project = fileURLToPath(new URL("../../", import.meta.url));
const mime = { html: "text/html", css: "text/css", js: "text/javascript" };

// Resolves when the server closes. An explicit port is required to be free; without one,
// 8766 is preferred and any free port is used instead.
export async function serveLocal(env, requestedPort, label = "Dashboard") {
  const port = Number(requestedPort || 8766);
  env.ASSETS = {
    async fetch(req) {
      const name = new URL(req.url).pathname.slice(1) || "index.html";
      // serve() permits only the existing dashboard asset allowlist.
      return new Response(
        await readFile(resolve(project, "dashboard_static", name)),
        { headers: { "Content-Type": mime[name.split(".").at(-1)] } },
      );
    },
  };
  const server = createServer(async (req, res) => {
    try {
      const port = server.address().port;
      const host = req.headers.host;
      if (
        !["127.0.0.1:" + port, "localhost:" + port].includes(host) ||
        (req.headers.origin && req.headers.origin !== "http://" + host) ||
        req.headers["sec-fetch-site"] === "cross-site" ||
        !req.url.startsWith("/") ||
        req.url.startsWith("//")
      ) {
        res.writeHead(403);
        res.end();
        return;
      }
      if (req.url === "/api/research" && env.researchRoot) {
        await researchRequest(req, res, env.researchRoot, env.GARMIN_TIMEZONE);
        return;
      }
      if (!["HEAD", "GET"].includes(req.method)) {
        res.writeHead(405);
        res.end();
        return;
      }
      const reply = await serve(
        new Request("http://" + host + req.url, {
          method: req.method,
          headers: req.headers,
        }),
        env,
      );
      res.writeHead(reply.status, Object.fromEntries(reply.headers));
      res.end(Buffer.from(await reply.arrayBuffer()));
    } catch {
      res.writeHead(500);
      res.end();
    }
  });
  await new Promise((done, fail) => {
    server.once("error", (error) => {
      if (error.code === "EADDRINUSE" && !requestedPort) {
        server.once("error", fail);
        server.listen(0, "127.0.0.1");
      } else fail(error);
    });
    server.once("close", done);
    server.once("listening", () =>
      console.log(label + " http://127.0.0.1:" + server.address().port),
    );
    server.listen(port, "127.0.0.1");
  });
}
