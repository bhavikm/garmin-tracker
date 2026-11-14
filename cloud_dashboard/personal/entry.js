// Initialize ICU during Worker startup, where the budget is separate from the
// 10 ms invocation limit. No clock, network request, secret, or measurement is
// used here. Local mode keeps importing the portable handler directly.
import { env } from "cloudflare:workers";
import { calendarDay } from "./garmin.js";

calendarDay(new Date(0), env.GARMIN_TIMEZONE);

export { default } from "./worker.js";
