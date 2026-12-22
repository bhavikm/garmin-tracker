const host = "https://personal.connectapi.garmin.com";
const tokenPath =
  "/personalapitoken-service/personal-api/personal-api-key/token";
export const streams = [
  "daily",
  "sleep",
  "hrv",
  "heart_rate",
  "spo2",
  "activities",
];
const paths = {
  daily: (day) => "/usersummary-service/usersummary/daily?calendarDate=" + day,
  sleep: (day) => "/sleep-service/sleep/dailySleep?date=" + day,
  hrv: (day) => "/hrv-service/hrv/" + day,
  heart_rate: (day) => "/wellness-service/wellness/dailyHeartRate?date=" + day,
  spo2: (day) => "/wellness-service/wellness/daily/spo2acclimation/" + day,
};
export function validDay(s) {
  return (
    /^\d{4}-\d{2}-\d{2}$/.test(s) &&
    Number.isFinite(Date.parse(s)) &&
    new Date(s).toISOString().slice(0, 10) === s
  );
}
const formatters = new Map();
export function calendarDay(time, zone) {
  if (!formatters.has(zone))
    formatters.set(
      zone,
      new Intl.DateTimeFormat("en-CA", {
        timeZone: zone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }),
    );
  return formatters.get(zone).format(time);
}
const hours = new Map();
export function localHour(time, zone) {
  if (!hours.has(zone))
    hours.set(
      zone,
      new Intl.DateTimeFormat("en-GB", {
        timeZone: zone,
        hour: "2-digit",
        hourCycle: "h23",
      }),
    );
  return Number(hours.get(zone).format(time));
}
export function offsetDay(day, n) {
  return new Date(Date.parse(day) + n * 86400000).toISOString().slice(0, 10);
}
export class ApiFailure extends Error {
  constructor(status, retryAfter = 0) {
    super("Garmin HTTP " + status);
    this.status = status;
    this.retryAfter = retryAfter;
  }
}
// Garmin has no file for this activity. Separate from a 404 on login or other paths.
export class NoActivityFile extends ApiFailure {
  constructor() {
    super(404);
  }
}
function checked(response) {
  if (!response.ok) {
    const retry = response.headers.get("retry-after");
    const seconds = Number(retry);
    throw new ApiFailure(
      response.status,
      Number.isFinite(seconds)
        ? seconds
        : Math.max(0, (Date.parse(retry) - Date.now()) / 1000) || 0,
    );
  }
  return response;
}
export function garminClient(key, request = fetch) {
  if (!key) throw new Error("Garmin key missing");
  let token;
  async function login() {
    const response = checked(
      await request(host + tokenPath, {
        method: "POST",
        redirect: "manual",
        headers: { Authorization: "ApiKey " + key },
      }),
    );
    const body = (await response.text()).trim();
    let value = body;
    if (body.startsWith("{") || body.startsWith('"')) {
      const json = JSON.parse(body);
      value =
        typeof json === "string"
          ? json
          : (json.access_token ?? json.accessToken);
    }
    if (typeof value !== "string" || !/^[\w.+/=~-]+$/.test(value))
      throw new Error("Unexpected token format");
    return value;
  }
  async function exchange() {
    try {
      return await login();
    } catch (error) {
      // Every request needs a login, so the collector pauses them all after this.
      error.shared = true;
      throw error;
    }
  }
  async function get(path) {
    token ??= await exchange();
    const run = () =>
      request(host + path, {
        redirect: "manual",
        headers: { Authorization: "Bearer " + token },
      });
    let r = await run();
    if (r.status === 401) {
      token = await exchange();
      r = await run();
    }
    return r;
  }
  return {
    async read(kind, key) {
      if (kind === "file") {
        if (!/^\d+$/.test(key)) throw new Error("Invalid activity ID");
        const download = await get("/download-service/files/activity/" + key);
        if (download.status === 404) throw new NoActivityFile();
        const response = checked(download);
        if (!response.body || response.status === 204)
          throw new Error("Empty activity file");
        return response;
      }
      if (!validDay(key)) throw new Error("Invalid Garmin date");
      if (kind === "activities") {
        const rows = [],
          seen = new Set();
        for (let start = 0; ; start += 100) {
          const r = checked(
            await get(
              "/activitylist-service/activities/search/activities?" +
                new URLSearchParams({
                  startDate: key,
                  endDate: key,
                  start: String(start),
                  limit: "100",
                }),
            ),
          );
          const page = await r.json();
          if (!Array.isArray(page)) throw new Error("Invalid activity list");
          for (const activity of page) {
            const id = String(activity.activityId);
            if (
              !/^\d+$/.test(id) ||
              seen.has(id) ||
              activity.startTimeLocal?.slice(0, 10) !== key
            )
              throw new Error("Invalid activity page");
            seen.add(id);
            rows.push(activity);
          }
          if (page.length < 100) return rows;
        }
      }
      const r = await get(paths[kind](key));
      if (r.status === 204 || r.status === 404) return null;
      const value = await checked(r).json();
      if (value !== null && (typeof value !== "object" || Array.isArray(value)))
        throw new Error("Invalid daily response");
      const date = value?.calendarDate ?? value?.hrvSummary?.calendarDate;
      if (date && date !== key) throw new Error("Garmin date mismatch");
      return value;
    },
  };
}
