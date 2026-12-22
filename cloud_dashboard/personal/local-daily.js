import { setTimeout as sleep } from "node:timers/promises";
import { DeferredJobError, runOne, stmt } from "./collector.js";

export async function drainDaily(env, options, wait = sleep) {
  let waitBudget = 10 * 60_000;
  let completed = 0;
  for (;;) {
    try {
      const result = await runOne(env, options);
      if (result.status === "done") completed++;
      if (result.status === "done" || result.status === "superseded") continue;
    } catch (error) {
      // Only swallow failures for which runOne has durably recorded a retry.
      // Stop when the disk is failing, since nothing else could be saved either.
      if (!(error instanceof DeferredJobError) || error.storage) throw error;
      console.error(error.message);
      continue;
    }
    const { retryAt } = await stmt(
      env.DB,
      `
      SELECT max(min(available), coalesce(
        (SELECT CAST(value AS INTEGER) FROM settings WHERE key='pause_until'), 0
      )) AS retryAt FROM jobs WHERE done=0 AND lease IS NULL
    `,
    ).first();
    if (retryAt === null) return completed;
    const delay = Math.max(1, retryAt - Date.now());
    if (delay > waitBudget) return completed;
    waitBudget -= delay;
    await wait(delay);
  }
}
