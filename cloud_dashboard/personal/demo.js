// Synthetic demo: builds a throwaway archive from generated Garmin-shaped responses and
// serves the real dashboard on loopback. No Garmin account, key or network access is used.
//
//   npm --prefix cloud_dashboard run demo              # build data/demo and serve
//   node personal/demo.js build                        # build only
//   GARMIN_DEMO_DAYS=60 PORT=8800 npm --prefix cloud_dashboard run demo
//
// Every value is invented. Use this mode for screenshots and trying the dashboard.
import { existsSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { calendarDay, offsetDay } from "./garmin.js";
import { runOne, seed, stmt } from "./collector.js";
import { localFile, localStore, localVerify } from "./local-store.js";
import { serveLocal } from "./local-server.js";

const project = fileURLToPath(new URL("../../", import.meta.url));
const MARKER = ".garmin-demo";

// Deterministic per-day randomness, so a given date always produces the same values.
function random(seedText) {
  let h = 2166136261;
  for (const c of seedText) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return () => {
    h = Math.imul(h ^ (h >>> 15), 2246822507);
    h = Math.imul(h ^ (h >>> 13), 3266489909);
    return ((h ^= h >>> 16) >>> 0) / 4294967296;
  };
}
const round = (n, places = 0) => Math.round(n * 10 ** places) / 10 ** places;
const clamp = (n, min, max) => Math.min(max, Math.max(min, n));
const epoch = (day) => Date.parse(day + "T00:00:00Z");

// One coherent day: sleep drives HRV and recovery, which drive stress and Body Battery.
export function demoDay(day, index, total) {
  const r = random("garmin-demo:" + day);
  const noise = (scale) => (r() + r() + r() - 1.5) * scale;
  const weekday = new Date(epoch(day)).getUTCDay();
  const weekend = weekday === 0 || weekday === 6;
  const progress = index / Math.max(1, total - 1); // fitness improves over the range
  const sleepHours = clamp(7.1 + (weekend ? 0.6 : 0) + noise(0.9), 4.6, 9.4);
  const sleepScore = Math.round(clamp(52 + (sleepHours - 5) * 9 + noise(6), 38, 97));
  const hrv = Math.round(clamp(44 + progress * 7 + (sleepScore - 75) * 0.35 + noise(5), 24, 80));
  const resting = Math.round(clamp(57 - progress * 3 - (hrv - 48) * 0.12 + noise(1.6), 46, 68));
  const stress = Math.round(clamp(33 - (sleepScore - 75) * 0.35 + (weekend ? -6 : 3) + noise(7), 12, 68));
  const batteryHigh = Math.round(clamp(sleepScore + 4 + noise(5), 35, 100));
  const vigorous = r() < (weekend ? 0.75 : 0.45) ? Math.round(15 + r() * 40) : Math.round(r() * 6);
  const moderate = Math.round(clamp(18 + noise(18) + (weekend ? 20 : 0), 0, 120));
  const steps = Math.round(clamp(7600 + progress * 1800 + (weekend ? 2600 : 0) + vigorous * 55 + noise(2600), 1800, 24000));
  const bedtime = 22.6 + (weekend ? 0.7 : 0) + noise(0.6);
  return { r, weekend, sleepHours, sleepScore, hrv, resting, stress, batteryHigh, vigorous, moderate, steps, bedtime };
}

const SPORTS = [
  { typeKey: "running", name: "Morning Run", speed: 2.9, hr: 148 },
  { typeKey: "cycling", name: "Afternoon Ride", speed: 7.2, hr: 132 },
  { typeKey: "lap_swimming", name: "Pool Swim", speed: 0.62, hr: 124 },
  { typeKey: "walking", name: "Lunch Walk", speed: 1.4, hr: 98 },
  { typeKey: "strength_training", name: "Strength", speed: 0, hr: 112 },
];

export function demoResponse(kind, day, today, total) {
  const index = total - 1 - Math.round((epoch(today) - epoch(day)) / 86400000);
  const d = demoDay(day, index, total);
  const isToday = day === today;
  // A few honest gaps: a forgotten charge night and a day the watch stayed on the desk.
  const r = random("gaps:" + day);
  const noSleep = r() < 0.04,
    unworn = r() < 0.02 && !isToday;
  const fraction = isToday ? 0.55 : 1;
  switch (kind) {
    case "daily":
      return {
        calendarDate: day,
        totalSteps: unworn ? 0 : Math.round(d.steps * fraction),
        dailyStepGoal: 9000,
        totalDistanceMeters: unworn ? 0 : Math.round(d.steps * fraction * 0.78),
        activeKilocalories: unworn ? 0 : Math.round(d.steps * fraction * 0.045 + d.vigorous * 9),
        floorsAscended: unworn ? 0 : Math.round(4 + d.r() * 14),
        restingHeartRate: unworn ? null : d.resting,
        lastSevenDaysAvgRestingHeartRate: unworn ? null : d.resting + 1,
        averageStressLevel: unworn ? -1 : d.stress,
        maxStressLevel: unworn ? -1 : Math.min(99, d.stress + 45),
        bodyBatteryHighestValue: unworn ? null : d.batteryHigh,
        bodyBatteryLowestValue: unworn ? null : Math.round(clamp(d.batteryHigh - 55 - d.stress * 0.3, 5, 60)),
        bodyBatteryMostRecentValue: unworn ? null : Math.round(clamp(d.batteryHigh - 30, 5, 100)),
        avgWakingRespirationValue: unworn ? null : round(14.2 + (d.r() - 0.5) * 1.6, 1),
        moderateIntensityMinutes: unworn ? 0 : Math.round(d.moderate * fraction),
        vigorousIntensityMinutes: unworn ? 0 : Math.round(d.vigorous * fraction),
        lastSyncTimestampGMT: new Date(epoch(day) + (isToday ? 10 : 21) * 3600000).toISOString().slice(0, 19),
      };
    case "sleep": {
      if (noSleep || unworn) return null;
      const start = epoch(offsetDay(day, -1)) + d.bedtime * 3600000;
      const seconds = Math.round(d.sleepHours * 3600);
      return {
        calendarDate: day,
        sleepTimeSeconds: seconds,
        sleepStartTimestampLocal: start,
        sleepEndTimestampLocal: start + seconds * 1000 + 25 * 60000,
        sleepScores: { overall: { value: d.sleepScore } },
        averageRespirationValue: round(13.4 + (d.r() - 0.5) * 1.4, 1),
        avgSleepStress: round(clamp(d.stress * 0.45 + (d.r() - 0.5) * 6, 5, 40), 1),
      };
    }
    case "hrv":
      if (noSleep || unworn) return null;
      return {
        hrvSummary: {
          calendarDate: day,
          lastNightAvg: d.hrv,
          weeklyAvg: d.hrv + Math.round((d.r() - 0.5) * 4),
          status: d.hrv > 46 ? "BALANCED" : "UNBALANCED",
        },
      };
    case "heart_rate": {
      if (unworn) return { calendarDate: day, heartRateValues: [] };
      const values = [];
      const end = isToday ? 13 * 60 : 24 * 60;
      for (let minute = 0; minute < end; minute += 2) {
        const hour = minute / 60;
        const awake = hour > 6.8 && hour < 22.8;
        const exercise = d.vigorous > 10 && hour > 7 && hour < 7 + d.vigorous / 60;
        const bpm = exercise ? 140 + d.r() * 20 : awake ? d.resting + 18 + d.r() * 22 : d.resting - 3 + d.r() * 6;
        // A short gap while charging, kept as a missing reading rather than zero.
        values.push([epoch(day) + minute * 60000, hour > 18 && hour < 18.5 ? null : Math.round(bpm)]);
      }
      return { calendarDate: day, heartRateValues: values };
    }
    case "spo2":
      if (noSleep || unworn) return null;
      return { calendarDate: day, averageSpO2: Math.round(95 + d.r() * 3), lowestSpO2: Math.round(89 + d.r() * 4) };
    case "activities": {
      if (unworn || (isToday && d.vigorous < 10)) return [];
      const rows = [];
      const count = d.vigorous > 10 ? (d.weekend && d.r() < 0.4 ? 2 : 1) : d.r() < 0.35 ? 1 : 0;
      for (let i = 0; i < count; i++) {
        const sport = d.vigorous > 10 ? SPORTS[Math.floor(d.r() * 3)] : SPORTS[3 + Math.floor(d.r() * 2)];
        const duration = sport.typeKey === "lap_swimming" ? 1800 + d.r() * 900 : 1500 + d.r() * 3000;
        const id = Number(day.replaceAll("-", "")) * 10 + i;
        const activity = {
          activityId: id,
          activityName: sport.name,
          startTimeLocal: `${day}T${String(7 + i * 9).padStart(2, "0")}:${String(Math.floor(d.r() * 50) + 10)}:00`,
          activityType: { typeKey: sport.typeKey },
          distance: sport.speed ? Math.round(duration * sport.speed * (0.9 + d.r() * 0.2)) : null,
          duration: Math.round(duration),
          averageHR: Math.round(sport.hr + (d.r() - 0.5) * 12),
        };
        if (sport.typeKey === "lap_swimming")
          Object.assign(activity, {
            poolLength: 2500,
            unitOfPoolLength: { unitKey: "meter" },
            averageSwolf: Math.round(38 + d.r() * 8),
            elapsedDuration: Math.round(duration + 240),
            movingDuration: Math.round(duration),
          });
        rows.push(activity);
      }
      return rows;
    }
    default:
      return null;
  }
}

export function demoClient(today, total, now = new Date()) {
  return {
    async read(kind, key) {
      if (kind === "file") {
        const bytes = new TextEncoder().encode("SYNTHETIC DEMO ACTIVITY " + key + "\n");
        return new Response(bytes, { headers: { "Content-Length": String(bytes.length) } });
      }
      const response = demoResponse(kind, key, today, total);
      // The fixture uses UTC clock times. A local calendar date can be ahead of UTC.
      if (kind === "daily" && Date.parse(response.lastSyncTimestampGMT + "Z") > now.getTime())
        response.lastSyncTimestampGMT = now.toISOString().slice(0, 19);
      return response;
    },
  };
}

export async function buildDemo(root, { days = 400, zone, now = new Date() } = {}) {
  if (existsSync(root)) {
    if (!existsSync(join(root, MARKER)))
      throw new Error(root + " exists and is not a demo archive; refusing to replace it");
    await rm(root, { recursive: true });
  }
  const store = await localStore(root);
  await writeFile(join(root, MARKER), "Synthetic Garmin Tracker demo archive. Safe to delete.\n");
  const today = calendarDay(now, zone);
  const env = { ...store, LOCAL: true, SYNTHETIC: true, GARMIN_TIMEZONE: zone };
  for (let i = days - 1; i >= 0; i--) await seed(env.DB, offsetDay(today, -i), today);
  const options = { client: demoClient(today, days, now), storeFile: localFile, checkFile: localVerify };
  let completed = 0;
  // runOne throws if a synthetic response is rejected, so a finished loop means a clean archive.
  for (;;) {
    const { status } = await runOne(env, options);
    if (status === "idle") break;
    if (status === "paused") throw new Error("Demo collection paused unexpectedly");
    completed++;
  }
  const pending = await stmt(env.DB, "SELECT count(*) AS n FROM jobs WHERE done=0").first();
  if (pending.n) throw new Error(pending.n + " demo jobs did not finish");
  const context = { timezone: zone, days: {} };
  for (let i = 1; i < days; i++) {
    const day = offsetDay(today, -i);
    const r = random("demo-context:" + day);
    context.days[day] = {
      busy_minutes: [0, 6].includes(new Date(day).getUTCDay()) ? 0 : Math.round(8 * r()) * 30,
      high_c: round(18 + 8 * Math.cos(i / 58) + r() * 8, 1),
      rain_mm: r() < 0.6 ? 0 : round(18 * r(), 1),
    };
  }
  await mkdir(join(root, "research"), { mode: 0o700 });
  await writeFile(join(root, "research/context.json"), JSON.stringify(context), { mode: 0o600 });
  return { env, store, completed, today };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = resolve(process.env.GARMIN_DEMO_DIR || resolve(project, "data/demo"));
  const zone = process.env.GARMIN_TIMEZONE || Intl.DateTimeFormat().resolvedOptions().timeZone;
  const days = Number(process.env.GARMIN_DEMO_DAYS || 400);
  try {
    const { env, store, completed } = await buildDemo(root, { days, zone });
    console.log(`Synthetic demo archive: ${days} days, ${completed} responses in ${root}`);
    try {
      if (process.argv[2] !== "build") await serveLocal({ ...env, researchRoot: root }, process.env.PORT, "Demo dashboard");
    } finally {
      store.close();
    }
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  }
}
