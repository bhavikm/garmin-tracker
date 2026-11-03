// The display contract is shared by localhost and Cloudflare. Only derived fields reach the browser.
const value = (n, min = 0, max = Infinity) =>
  Number.isFinite(n) && n >= min && n <= max ? n : null;
const divide = (n, scale) => (n == null ? null : n / scale);
function sleepClock(ms, bedtime) {
  if (!Number.isFinite(ms) || ms <= 0) return null;
  const date = new Date(ms);
  const hours = date.getUTCHours() + date.getUTCMinutes() / 60;
  return bedtime && hours < 12 ? hours + 24 : hours;
}
function swimSummary(a) {
  if (a.activityType?.typeKey !== "lap_swimming") return null;
  const pool = value(a.poolLength, 1);
  const unit = a.unitOfPoolLength?.unitKey;
  return {
    source: "activity_summary",
    pool_length_m:
      pool === null
        ? null
        : unit === "meter"
          ? pool
          : unit === "yard"
            ? pool * 0.9144
            : null,
    swolf: value(a.averageSwolf, 1),
    elapsed_minutes: divide(value(a.elapsedDuration), 60),
    moving_minutes: divide(value(a.movingDuration), 60),
  };
}
export function project(kind, raw) {
  const v = raw ?? {};
  switch (kind) {
    case "daily": {
      const moderate = value(v.moderateIntensityMinutes),
        vigorous = value(v.vigorousIntensityMinutes);
      return {
        steps: value(v.totalSteps),
        resting_hr_bpm: value(v.restingHeartRate, 1),
        stress: value(v.averageStressLevel, 0, 100),
        body_battery_high: value(v.bodyBatteryHighestValue, 0, 100),
        body_battery_low: value(v.bodyBatteryLowestValue, 0, 100),
        waking_respiration: value(v.avgWakingRespirationValue, 1),
        moderate_minutes: moderate,
        vigorous_minutes: vigorous,
        intensity_minutes:
          moderate == null || vigorous == null ? null : moderate + 2 * vigorous,
        watch_sync_at: v.lastSyncTimestampGMT ?? null,
      };
    }
    case "sleep":
      return {
        sleep_hours: divide(value(v.sleepTimeSeconds, 1), 3600),
        sleep_score: value(v.sleepScores?.overall?.value, 0, 100),
        sleep_respiration: value(
          v.averageRespirationValue ?? v.averageRespiration,
          1,
        ),
        sleep_stress: value(v.avgSleepStress, 0, 100),
        bedtime_hour: sleepClock(v.sleepStartTimestampLocal, true),
        wake_hour: sleepClock(v.sleepEndTimestampLocal, false),
      };
    case "hrv":
      return { overnight_hrv_ms: value(v.hrvSummary?.lastNightAvg, 1) };
    case "heart_rate": {
      const series = v.heartRateValues;
      return Array.isArray(series)
        ? {
            rows: series.length,
            usable: series.filter((row) => value(row?.[1], 1) !== null).length,
          }
        : null;
    }
    case "activities":
      return raw.map((a) => ({
        id: String(a.activityId),
        day: a.startTimeLocal.slice(0, 10),
        name: a.activityName,
        sport: a.activityType?.typeKey,
        distance_km: divide(value(a.distance), 1000),
        duration_minutes: divide(value(a.duration), 60),
        average_hr_bpm: value(a.averageHR, 1),
        source: "api",
        swim: swimSummary(a),
      }));
    default:
      return null;
  }
}
