// Regenerates the README dashboard screenshots from the synthetic demo. No real data is used.
//
//   PORT=8799 GARMIN_TIMEZONE=UTC npm --prefix cloud_dashboard run demo   # in one terminal
//   node scripts/dashboard-screenshots.mjs http://127.0.0.1:8799 docs/images
//
// Uses an installed Chrome/Chromium in headless mode over the DevTools protocol (set CHROME
// to its executable if it is not in the default macOS location). Node 22+ provides WebSocket.
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const [base = "http://127.0.0.1:8799", out = "docs/images"] = process.argv.slice(2);
const chrome =
  process.env.CHROME || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

const profile = await mkdtemp(join(tmpdir(), "garmin-shots-"));
const browser = spawn(
  chrome,
  [
    "--headless=new",
    "--remote-debugging-port=0",
    "--hide-scrollbars",
    "--lang=en-US",
    "--user-data-dir=" + profile,
  ],
  { stdio: ["ignore", "ignore", "pipe"] },
);
const endpoint = await new Promise((done, fail) => {
  let text = "";
  browser.stderr.on("data", (chunk) => {
    text += chunk;
    const match = text.match(/DevTools listening on (ws:\/\/\S+)/);
    if (match) done(match[1]);
  });
  browser.once("exit", () => fail(new Error("Chrome exited: " + text)));
});

const socket = new WebSocket(endpoint);
await new Promise((done) => socket.addEventListener("open", done, { once: true }));
let nextId = 0;
const pending = new Map();
socket.addEventListener("message", ({ data }) => {
  const message = JSON.parse(data);
  if (message.id && pending.has(message.id)) {
    const { done, fail } = pending.get(message.id);
    pending.delete(message.id);
    message.error ? fail(new Error(message.error.message)) : done(message.result);
  }
});
const send = (method, params = {}, sessionId) =>
  new Promise((done, fail) => {
    const id = ++nextId;
    pending.set(id, { done, fail });
    socket.send(JSON.stringify({ id, method, params, sessionId }));
  });

const { targetId } = await send("Target.createTarget", { url: "about:blank" });
const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
const page = (method, params) => send(method, params, sessionId);
const evaluate = async (expression) =>
  (await page("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })).result
    .value;

async function open(width, height) {
  await page("Emulation.setDeviceMetricsOverride", {
    width,
    height,
    deviceScaleFactor: 2,
    mobile: width < 600,
  });
  await page("Page.navigate", { url: base + "/" });
  await sleep(200);
  // Start every capture from the default view, not the previous capture's saved tab.
  await evaluate("localStorage.clear()");
  await page("Page.reload");
  await sleep(300);
  for (let i = 0; i < 100; i++) {
    await sleep(100);
    if (await evaluate("document.querySelectorAll('#metric-grid > *').length > 0")) break;
  }
  await sleep(400);
}
// Captures one element (or the viewport), clipped to its page position. `until` ends the
// crop at the bottom of another element, so long panels can be trimmed.
async function shot(name, selector, padding = 0, until = null) {
  const box = await evaluate(`(() => {
    const el = ${selector ? `document.querySelector(${JSON.stringify(selector)})` : "null"};
    if (!el) return { x: 0, y: scrollY, width: innerWidth, height: innerHeight };
    const r = el.getBoundingClientRect();
    const end = ${until ? `document.querySelector(${JSON.stringify(until)})` : "null"};
    const bottom = end ? end.getBoundingClientRect().bottom : r.bottom;
    return { x: r.left + scrollX, y: r.top + scrollY, width: r.width, height: bottom - r.top };
  })()`);
  const clip = {
    x: Math.max(0, box.x - padding),
    y: Math.max(0, box.y - padding),
    width: box.width + 2 * padding,
    height: box.height + 2 * padding,
    scale: 1,
  };
  const { data } = await page("Page.captureScreenshot", {
    format: "png",
    clip,
    captureBeyondViewport: true,
  });
  await writeFile(join(out, name), Buffer.from(data, "base64"));
  console.log(join(out, name));
}
const choose = (selector, value) =>
  evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    el.value = ${JSON.stringify(value)};
    el.dispatchEvent(new Event("change", { bubbles: true }));
  })()`).then(() => sleep(400));
const click = (selector) =>
  evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`).then(() => sleep(500));

try {
  await mkdir(out, { recursive: true });
  await page("Page.enable");
  await page("Runtime.enable");

  await open(1280, 900);
  await shot("dashboard-overview.png");

  await click("#metric-grid > :nth-child(6)"); // Overnight HRV
  await click('#detail-controls [data-period="month"]');
  await evaluate("document.querySelector('#detail-panel').scrollIntoView()");
  await shot("dashboard-metric-detail.png", "#detail-panel", 12, "#detail-panel .trend-panel");

  await click('[data-tab="explore"]');
  await click('#explore-view [data-period="all"]');
  await choose("#x-metric", "sleep_score");
  await choose("#y-metric", "overnight_hrv_ms");
  await choose("#relationship-lag", "0");
  await shot("dashboard-explore.png", "#explore-view", 12, "#explore-view .weekday-panel");

  await click('[data-tab="activities"]');
  await click('#activities-view [data-period="month"]');
  // The activity log only: the demo's swims have no active time, so the swim panel is blank.
  await shot(
    "dashboard-activities.png",
    "#activities-view > section:last-child",
    12,
    "#activities-view tbody tr:nth-child(6)",
  );

  await click('[data-tab="coverage"]');
  await click('#coverage-view [data-period="month"]');
  await choose("#coverage-metric", "sleep_score");
  await shot("dashboard-coverage.png", "#coverage-view", 12);

  await click('#coverage-calendar [data-day]:not([disabled]):nth-last-child(3)');
  await shot("dashboard-day-detail.png", "#day-dialog[open]", 0);

  await open(390, 844);
  await shot("dashboard-mobile.png");
} finally {
  socket.close();
  browser.kill();
  await new Promise((done) => (browser.exitCode === null ? browser.once("exit", done) : done()));
  await rm(profile, { recursive: true, force: true, maxRetries: 5 });
}
