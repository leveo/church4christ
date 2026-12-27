import type { APIRoute } from 'astro';
import { todayInTz } from '../../../../lib/dates';
import { centsToDecimal } from '../../../../lib/givingExport';
import { listForExport, requestNumber } from '../../../../lib/expenseDb';
import { csvFile } from '../../../../lib/expenseModel';
import { expenseDatabase, isExpenseFinance } from '../../../../lib/expenseSettings';
import { expenseFilter } from '../../../../lib/expenseUi';
import { recordGivingAudit } from '../../../../lib/givingAudit';

export const prerender = false;

// One row per expense line, with the filters of the list. Column names are fixed English: spreadsheets and the
// quickbooks-expenses plugin read them.
export const GET: APIRoute = async ({ url, locals }) => {
  const user = locals.user;
  if (!isExpenseFinance(user)) return new Response('Forbidden', { status: 403 });
  const db = expenseDatabase(locals);
  const rows = await listForExport(db, expenseFilter(url.searchParams));
  await recordGivingAudit(db, { actorPersonId: user.id, action: 'expenses_exported', refId: rows.length });
  const body = csvFile([
    ['number', 'status', 'kind', 'requester', 'payee', 'purpose', 'budget_year', 'area', 'line_code', 'line_name', 'spent_on', 'description', 'amount', 'currency', 'submitted', 'paid_on', 'method', 'reference'],
    ...rows.map((r) => [
      requestNumber(r), r.status, r.kind, r.requester_name, r.payee_name, r.purpose, r.budget_year, r.area_name, r.line_code, r.line_name, r.spent_on,
      r.description, centsToDecimal(r.amount_cents), r.currency.toUpperCase(), r.submitted_at?.slice(0, 10) ?? '', r.paid_on, r.payment_method, r.payment_reference,
    ]),
  ]);
  return new Response(body, {
    headers: {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="expenses-${todayInTz()}.csv"`,
      'cache-control': 'no-store',
    },
  });
};
