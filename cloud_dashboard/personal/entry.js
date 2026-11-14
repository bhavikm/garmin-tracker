// Initialize ICU during Worker startup, where the budget is separate from the
// 10 ms invocation limit. No clock, network request, secret, or measurement is
// used here. Local mode keeps importing the portable handler directly.
import { DurableObject, env } from "cloudflare:workers";
import { calendarDay } from "./garmin.js";
import worker from "./worker.js";

calendarDay(new Date(0), env.GARMIN_TIMEZONE);

// A Free-plan Worker has a 10 ms invocation budget; SQLite-backed Durable
// Objects have 30 seconds. D1 and R2 remain the portable source of truth. The
// object exposes only an internal RPC method, never a public collection route.
export class GarminCollector extends DurableObject {
  async run() {
    await worker.scheduled({}, this.env);
  }
}

export default {
  fetch: worker.fetch,
  async scheduled(_event, env) {
    await env.COLLECTOR.getByName("collector").run();
  },
};
