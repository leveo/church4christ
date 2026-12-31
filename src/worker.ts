import { handle } from '@astrojs/cloudflare/handler';
import { blockedSubmission, isFrameworkRefusal } from './lib/blockedSubmission';
import { getBackend, openDb } from './lib/dbProvider';
import type { EmailEnv } from './lib/email';
import { getLocaleSettings, LEGACY_LOCALE_SETTINGS } from './lib/localeSettings';
import { clearModuleCache } from './lib/modules';
import { runSteps, SCHEDULED_WORK, scheduleForCron, SCHEDULES } from './lib/scheduledJobs';

// Custom Worker entry (mirrors the reference stack): @astrojs/cloudflare@14 has
// no workerEntryPoint option; its stock entry is literally `{ fetch: handle }`.
// The scheduled handler runs the jobs registered in src/lib/scheduledJobs.ts for
// the cron expressions in config/schedules.json.
export default {
  fetch: async (request, env, ctx) => {
    const response = await handle(request, env, ctx);
    if (!isFrameworkRefusal(request, response)) return response;
    // Still refused: only the words change, in the languages this site offers.
    const { db, end } = openDb(env as never);
    const locales = await getLocaleSettings(db).catch(() => LEGACY_LOCALE_SETTINGS);
    ctx.waitUntil(end());
    return blockedSubmission(request, locales);
  },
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
