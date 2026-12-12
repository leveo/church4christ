// The cron triggers a deployment must declare, from the same file the Worker's
// job registry (src/lib/scheduledJobs.ts) reads.
import schedules from '../../config/schedules.json' with { type: 'json' };

/** Cron expressions for one database provider, in the order wrangler.jsonc lists them. */
export function scheduledCrons(database) {
  return Object.values(schedules)
    .filter(({ backend }) => backend === undefined || backend === database)
    .map(({ cron }) => cron);
}
