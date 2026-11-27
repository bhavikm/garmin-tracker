// Writes synthetic menu bar fixtures for today and the previous 35 days, using the same
// invented model as the dashboard demo. No Garmin account or real data is involved.
//
//   node menubar/fixtures/demo.mjs data/menubar-demo
//   GARMIN_STATS_FIXTURE_DIR=data/menubar-demo menubar/.build/debug/GarminStats
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { calendarDay, offsetDay } from "../../cloud_dashboard/personal/garmin.js";
import { demoResponse } from "../../cloud_dashboard/personal/demo.js";

const out = process.argv[2];
if (!out) throw new Error("Usage: node menubar/fixtures/demo.mjs OUTPUT_DIR");
const now = new Date();
const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const today = calendarDay(now, zone);
const total = 400;
const write = (name, value) => writeFile(join(out, name), JSON.stringify(value) + "\n");

// Local midnight as a UTC instant, for heart-rate timestamps the app compares with "now".
function midnight(day) {
  const guess = Date.parse(day + "T00:00:00Z");
  const offset = new Date(guess).toLocaleString("en-US", { timeZone: zone, timeZoneName: "longOffset" });
  const match = offset.match(/GMT([+-]\d{2}):?(\d{2})?/);
  const minutes = match ? Number(match[1]) * 60 + Math.sign(Number(match[1]) || 1) * Number(match[2] || 0) : 0;
  return guess - minutes * 60000;
}
function heartRate(day, until) {
  const resting = demoResponse("daily", day, today, total).restingHeartRate ?? 55;
  const values = [];
  for (let t = midnight(day); t <= until; t += 120000) {
    const hour = (t - midnight(day)) / 3600000;
    const awake = hour > 6.8 && hour < 22.8;
    const wave = Math.sin(t / 900000) * 6;
    values.push([t, Math.round(awake ? resting + 16 + wave : resting - 2 + wave / 3)]);
  }
  return { calendarDate: day, heartRateValues: values };
}

await mkdir(out, { recursive: true, mode: 0o700 });
for (let i = 0; i <= 35; i++) {
  const day = offsetDay(today, -i);
  await write(`daily-${day}.json`, demoResponse("daily", day, today, total));
  const sleep = demoResponse("sleep", day, today, total);
  if (sleep) await write(`sleep-${day}.json`, sleep);
  const end = i === 0 ? now.getTime() - 4 * 60000 : midnight(offsetDay(day, 1)) - 60000;
  await write(`heart_rate-${day}.json`, heartRate(day, end));
}
// Today's daily summary should look like a day in progress, with a live Body Battery.
const daily = demoResponse("daily", today, today, total);
const hours = (now.getTime() - midnight(today)) / 3600000;
const battery = Math.round(Math.max(20, 92 - Math.max(0, hours - 7) * 4));
Object.assign(daily, {
  totalSteps: Math.round(Math.min(1, Math.max(0.02, (hours - 6) / 14)) * 11000),
  bodyBatteryMostRecentValue: battery,
  bodyBatteryHighestValue: Math.max(battery, daily.bodyBatteryHighestValue ?? 0),
  bodyBatteryLowestValue: Math.min(battery, daily.bodyBatteryLowestValue ?? 100),
});
await write(`daily-${today}.json`, daily);
console.log(out);
