import { handle } from '@astrojs/cloudflare/handler';
import { getBackend, openDb } from './lib/dbProvider';
import type { EmailEnv } from './lib/email';
import { clearModuleCache } from './lib/modules';
import { runSteps, SCHEDULED_WORK, scheduleForCron, SCHEDULES } from './lib/scheduledJobs';

// Custom Worker entry (mirrors the reference stack): @astrojs/cloudflare@14 has
// no workerEntryPoint option; its stock entry is literally `{ fetch: handle }`.
// The scheduled handler runs the jobs registered in src/lib/scheduledJobs.ts for
// the cron expressions in config/schedules.json.
export default {
  fetch: (request, env, ctx) => handle(request, env, ctx),
  scheduled(controller, env, ctx) {
    // Crons can run in a warm isolate whose module cache predates an admin
    // toggle; clear it so each job's module check reads fresh state.
    clearModuleCache();
    const id = scheduleForCron(controller.cron);
    if (!id) {
      console.warn(`unhandled cron trigger: ${controller.cron}`);
      return;
    }
    const { backend } = SCHEDULES[id];
    const work = SCHEDULED_WORK[id];
    // Reads the var without opening a client.
    if (backend && getBackend(env as never) !== backend) {
      if (work.skipNote) console.log(work.skipNote);
      return;
    }
    const context = { env: env as unknown as EmailEnv, scheduledAt: new Date(controller.scheduledTime) };
    // waitUntil keeps the invocation alive until the jobs are done. One client per
    // run, closed after its last job (a no-op on D1).
    if (work.opensDb) {
      const { db, end } = openDb(env as never);
      ctx.waitUntil(runSteps(work.steps, { ...context, db }).finally(end));
    } else {
      ctx.waitUntil(runSteps(work.steps, context));
    }
  },
} satisfies ExportedHandler<Cloudflare.Env>;
