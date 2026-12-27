// Email about expense requests. Best effort: a message that cannot be sent never undoes what was saved, and every
// notice is also visible in the portal or in the finance pages.
import type { AppDb } from './appDb';
import { sendEmail, type EmailEnv } from './email';
import { emailLanguagesFor } from './emailLocales';
import { bilingualEmail } from './notify';
import { formatCents } from './money';
import { requestNumber } from './expenseModel';
import type { ExpenseRequest } from './expenseDb';
import { getExpenseSettings } from './expenseSettings';

/** Dictionary keys are expenses.email.<kind>Subject and expenses.email.<kind>Body. */
type NoticeKind = 'asked' | 'returned' | 'declined' | 'approved' | 'paid' | 'message' | 'unrouted' | 'toPay';
interface Recipient { email: string | null; display_name: string; lang: string | null }

const origin = (env: EmailEnv) => (env.APP_ORIGIN ?? '').replace(/\/+$/, '');

async function send(env: EmailEnv, db: AppDb, request: ExpenseRequest, kind: NoticeKind, to: readonly Recipient[], path: (lang: string) => string, note = ''): Promise<void> {
  for (const person of to) {
    if (!person.email) continue;
    try {
      const langs = await emailLanguagesFor(db, person.lang);
      const built = bilingualEmail({
        subjectKey: `expenses.email.${kind}Subject`,
        bodyKey: `expenses.email.${kind}Body`,
        vars: {
          name: person.display_name,
          number: requestNumber(request),
          amount: formatCents(request.total_cents, request.currency),
          purpose: request.purpose,
          requester: request.requester_name,
          note,
        },
        link: `${origin(env)}${path(langs[0])}`,
        linkLabelKey: 'expenses.email.open',
        langs,
      });
      await sendEmail(env, db, { to: person.email, toName: person.display_name, kind: `expense_${kind}`, detail: requestNumber(request), ...built });
    } catch (error) {
      console.error(`expense notice ${kind} failed`, error instanceof Error ? error.message : 'unknown');
    }
  }
}

const requesterOf = (r: ExpenseRequest): Recipient => ({ email: r.requester_email, display_name: r.requester_name, lang: r.requester_lang });

async function peopleByIds(db: AppDb, ids: readonly number[]): Promise<Recipient[]> {
  if (ids.length === 0) return [];
  const { results } = await db
    .prepare(`SELECT email, display_name, lang FROM people WHERE active = 1 AND deleted_at IS NULL AND id IN (${ids.map(() => '?').join(',')})`)
    .bind(...ids)
    .all<Recipient>();
  return results;
}

/** Whoever works on the finance pages of the campus: the finance flag or the Giving area, else the super admins. */
async function financeTeam(db: AppDb, campusId: number): Promise<Recipient[]> {
  const { notifyEmail } = await getExpenseSettings(db);
  if (notifyEmail) return [{ email: notifyEmail, display_name: '', lang: null }];
  const { results } = await db
    .prepare(`SELECT p.email, p.display_name, p.lang, p.super_admin,
                     CASE WHEN m.finance = 1 OR (m.role = 'admin' AND ',' || m.admin_areas || ',' LIKE '%,giving,%') THEN 1 ELSE 0 END AS team
              FROM people p JOIN campus_memberships m ON m.person_id = p.id AND m.campus_id = ?1 AND m.active = 1
              WHERE p.active = 1 AND p.deleted_at IS NULL AND p.email IS NOT NULL
                AND (p.super_admin = 1 OR m.finance = 1 OR m.role = 'admin')`)
    .bind(campusId)
    .all<Recipient & { super_admin: number; team: number }>();
  const team = results.filter((r) => r.team === 1);
  return team.length > 0 ? team : results.filter((r) => r.super_admin === 1);
}

const adminPath = (id: number) => () => `/admin/giving/expenses/${id}`;
const approvalPath = (id: number) => (lang: string) => `/${lang}/my/approvals/${id}`;
const requestPath = (id: number) => (lang: string) => `/${lang}/my/expenses/${id}`;

/** After a submission, a signature, or a new approver: tell whoever has to act now. */
export async function notifyProgress(env: EmailEnv, db: AppDb, request: ExpenseRequest, asked: readonly number[]): Promise<void> {
  if (request.status === 'pending') await send(env, db, request, 'asked', await peopleByIds(db, asked), approvalPath(request.id));
  else if (request.status === 'unrouted') await send(env, db, request, 'unrouted', await financeTeam(db, request.campus_id), adminPath(request.id));
  else if (request.status === 'approved') {
    await send(env, db, request, 'approved', [requesterOf(request)], requestPath(request.id));
    await send(env, db, request, 'toPay', await financeTeam(db, request.campus_id), adminPath(request.id));
  }
}

export const notifyRequester = (env: EmailEnv, db: AppDb, request: ExpenseRequest, kind: 'returned' | 'declined' | 'paid' | 'message', note = ''): Promise<void> =>
  send(env, db, request, kind, [requesterOf(request)], requestPath(request.id), note);

/** A message from the member reaches the people who are waiting for it: the approvers asked now, else finance. */
export async function notifyReviewers(env: EmailEnv, db: AppDb, request: ExpenseRequest, note: string): Promise<void> {
  const waiting = await db.prepare(`SELECT DISTINCT person_id FROM expense_approvals WHERE request_id = ?1 AND status = 'pending'`).bind(request.id).all<{ person_id: number }>();
  if (waiting.results.length > 0) await send(env, db, request, 'message', await peopleByIds(db, waiting.results.map((w) => w.person_id)), approvalPath(request.id), note);
  else await send(env, db, request, 'message', await financeTeam(db, request.campus_id), adminPath(request.id), note);
}
