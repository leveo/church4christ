import type { APIRoute } from 'astro';
import { budgetCsv, budgetStatus } from '../../../../lib/expenseBudget';
import { BUDGET_COLUMNS, csvFile } from '../../../../lib/expenseModel';
import { currentBudgetYear, expenseDatabase, getExpenseSettings, isExpenseFinance } from '../../../../lib/expenseSettings';

export const prerender = false;

/** An example a church can type over. */
const TEMPLATE = csvFile([
  [...BUDGET_COLUMNS],
  ['100', 'Worship', '100-10', 'Music and licences', '1200.00'],
  ['100', 'Worship', '100-20', 'Sound equipment', '2500.00'],
  ['200', 'Children', '200-10', 'Curriculum', '900.00'],
]);

// ?template=1: the empty upload format. ?year=2027: that year's budget and spending, which can be uploaded again.
export const GET: APIRoute = async ({ url, locals }) => {
  if (!isExpenseFinance(locals.user)) return new Response('Forbidden', { status: 403 });
  let name = 'budget-template.csv';
  let body = TEMPLATE;
  if (!url.searchParams.has('template')) {
    const db = expenseDatabase(locals);
    const wanted = url.searchParams.get('year') ?? '';
    const year = /^2[01]\d{2}$/.test(wanted) ? Number(wanted) : currentBudgetYear(await getExpenseSettings(db));
    name = `budget-${year}.csv`;
    body = budgetCsv((await budgetStatus(db, year)).lines.filter((l) => l.active === 1));
  }
  return new Response(body, {
    headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="${name}"`, 'cache-control': 'no-store' },
  });
};
