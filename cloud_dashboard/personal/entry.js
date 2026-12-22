// Initialize ICU during Worker startup, where the budget is separate from the
// 10 ms invocation limit. No clock, network request, secret, or measurement is
// used here. Local mode keeps importing the portable handler directly.
import { DurableObject, env } from "cloudflare:workers";
import { calendarDay, localHour } from "./garmin.js";
import worker from "./worker.js";

calendarDay(new Date(0), env.GARMIN_TIMEZONE);
localHour(new Date(0), env.GARMIN_TIMEZONE);

// Each unit is its own RPC call, so it keeps its own CPU budget. Four also stay below
// the Free plan's per-invocation query limit if those were counted together, and keep
// requests to Garmin modest.
const UNITS_PER_TICK = 4;

// A Free-plan Worker has a 10 ms invocation budget; SQLite-backed Durable
// Objects have 30 seconds. D1 and R2 remain the portable source of truth. The
// object exposes only an internal RPC method, never a public collection route.
export class GarminCollector extends DurableObject {
  async run() {
    return worker.scheduled({}, this.env);
  }
}

export default {
  fetch: worker.fetch,
  async scheduled(_event, env) {
    const collector = env.COLLECTOR.getByName("collector");
    for (let i = 0; i < UNITS_PER_TICK; i++) {
      // Idle, paused and superseded end the tick. A failure throws and ends it too.
      if (!["done", "seeded"].includes(await collector.run())) break;
    }
  },
};
