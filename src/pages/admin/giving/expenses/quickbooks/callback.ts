import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';
import { expenseCampusId, expenseDatabase, getExpenseSettings, isExpenseFinance } from '../../../../../lib/expenseSettings';
import { quickbooksConfig, type QuickbooksEnv } from '../../../../../lib/quickbooks';
import { finishConnect } from '../../../../../lib/quickbooksSync';

export const prerender = false;

// Intuit sends the person back here after they choose a company. finishConnect() checks the single-use state.
export const GET: APIRoute = async ({ url, locals, redirect }) => {
  const user = locals.user;
  if (!isExpenseFinance(user)) return new Response(null, { status: 403 });
  const config = quickbooksConfig(env as unknown as QuickbooksEnv);
  if (!config) return new Response(null, { status: 404 });
  const back = (query: string) => redirect(`/admin/giving/expenses/quickbooks?${query}`, 303);
  const get = (name: string) => (url.searchParams.get(name) ?? '').slice(0, 1000);
  if (get('error')) return back('error=denied');
  const db = expenseDatabase(locals);
  const result = await finishConnect(db, config, {
    personId: user.id, campusId: expenseCampusId(locals), state: get('state'), code: get('code'), realmId: get('realmId'),
    currency: (await getExpenseSettings(db)).currency,
  });
  return back(result.ok ? 'connected=1' : `error=${result.error}`);
};
