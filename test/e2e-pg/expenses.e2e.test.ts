// Expenses end to end on the built Worker: a member's request with a receipt, two approval levels, payment, budget
// upload, and who may open what. Email is only recorded (no provider), and QuickBooks is not configured here.
import { env, SELF } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import type { AppDb } from '../../src/lib/appDb';
import { openDb, type DbEnv } from '../../src/lib/dbProvider';
import { mintSession, SESSION_COOKIE } from '../../src/lib/session';
import { todayInTz } from '../../src/lib/dates';
import { t } from '../../src/lib/i18n';
import { get as fetchPage, ORIGIN } from '../e2e/helpers';

const E2E_ENV = env as unknown as DbEnv & { SESSION_SECRET: string };
const ADMIN = 'admin@example.com';
const people = { admin: ADMIN, member: 'sarah.johnson@example.com', first: 'ben.wu@example.com', second: '', other: '' };
type Actor = keyof typeof people;
const cookies = {} as Record<Actor, string>;
const ids = {} as Record<Actor, number>;
const YEAR = Number(todayInTz().slice(0, 4));
const today = todayInTz();
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

async function withDb<T>(fn: (db: AppDb) => Promise<T>): Promise<T> {
  const opened = openDb(E2E_ENV);
  try { return await fn(opened.db); } finally { await opened.end(); }
}
const get = (path: string, cookie: string) => fetchPage(path, { cookie });
const page = async (path: string, actor: Actor) => {
  const res = await get(path, cookies[actor]);
  return { status: res.status, html: await res.text() };
};
const send = (path: string, actor: Actor, fields: Record<string, string> | [string, string][]) => {
  const body = new URLSearchParams(fields);
  return SELF.fetch(`${ORIGIN}${path}`, { method: 'POST', redirect: 'manual', headers: { cookie: cookies[actor], origin: ORIGIN, 'content-type': 'application/x-www-form-urlencoded' }, body });
};
/** Post one of the page's forms with the hidden fields it carries, such as the signatures an approver is asked for. */
const sendForm = async (path: string, actor: Actor, fields: Record<string, string>) => {
  const { html } = await page(path, actor);
  const hidden = [...html.matchAll(/<input type="hidden" name="(asked|revision)" value="([^"]*)"/g)].map((m): [string, string] => [m[1], m[2]]);
  return send(path, actor, [...new Map(hidden.map((h) => [h.join('='), h])).values(), ...Object.entries(fields)]);
};
const upload = (path: string, actor: Actor, fields: Record<string, string>, name: string, file: File) => {
  const body = new FormData();
  for (const [key, value] of Object.entries(fields)) body.set(key, value);
  body.set(name, file);
  return SELF.fetch(`${ORIGIN}${path}`, { method: 'POST', redirect: 'manual', headers: { cookie: cookies[actor], origin: ORIGIN }, body });
};
const statusOf = (id: number) => withDb(async (db) => (await db.prepare('SELECT status FROM expense_requests WHERE id = ?1').bind(id).first<{ status: string }>())?.status);

const ITEM: [string, string][] = [['item_date', today], ['item_description', 'Craft paper & glue'], ['item_amount', '620.40'], ['item_code', '200-10']];
const REQUEST: [string, string][] = [
  ['action', 'save'], ['kind', 'reimbursement'], ['purpose', 'Holiday club <materials>'], ['payee_name', 'Test Payee'], ['payee_address', ''],
  ['payment_method', 'check'], ['card_last4', ''], ['budget_year', String(YEAR)], ...ITEM,
];

beforeAll(async () => {
  await withDb(async (db) => {
    const { results } = await db.prepare(`SELECT id, email, session_epoch, is_admin FROM (SELECT id, email, session_epoch, finance AS is_admin, role FROM people WHERE active = 1 AND deleted_at IS NULL AND email IS NOT NULL) p WHERE role = 'member' OR email = ?1 ORDER BY id`)
      .bind(ADMIN).all<{ id: number; email: string; session_epoch: number }>();
    const spare = results.filter((r) => !Object.values(people).includes(r.email));
    people.second = spare[0].email;
    people.other = spare[1].email;
    for (const actor of Object.keys(people) as Actor[]) {
      const row = results.find((r) => r.email === people[actor]) ?? (await db.prepare('SELECT id, email, session_epoch FROM people WHERE email = ?1').bind(people[actor]).first<{ id: number; email: string; session_epoch: number }>())!;
      ids[actor] = row.id;
      const jwt = await mintSession(E2E_ENV.SESSION_SECRET, { id: row.id, email: row.email, sessionEpoch: row.session_epoch }, { authMethod: 'email_otp', authTime: Math.floor(Date.now() / 1000) });
      cookies[actor] = `${SESSION_COOKIE}=${jwt}`;
    }
    // Giving on; everything else as seeded. People keep only what their role gives them.
    await db.prepare('UPDATE people SET finance = 0 WHERE id <> ?1').bind(ids.admin).run();
  });
});

describe('expenses', () => {
  it('stay invisible to members until finance turns them on', async () => {
    expect((await page('/en/my/expenses', 'member')).status).toBe(404);
    expect((await page('/en/my/approvals', 'member')).status).toBe(404);
    expect((await page('/en/my/giving', 'member')).html).not.toContain('/en/my/expenses');
    const admin = await page('/admin/giving/expenses', 'admin');
    expect(admin.status).toBe(200);
    expect(admin.html).toContain(t('en', 'expenses.offNotice'));
  });

  it('keep every finance page away from members', async () => {
    for (const path of ['', '/new', '/budget', '/budget.csv', '/export.csv', '/approvers', '/settings', '/quickbooks', '/quickbooks/callback', '/1']) {
      expect((await get(`/admin/giving/expenses${path}`, cookies.member)).status, path).toBe(403);
    }
  });

  it('take a budget file only after a preview', async () => {
    const csv = 'Area Code,Area Name,Code,Name,Amount\n200,Children,200-10,Curriculum,"1,000.00"\n300,Building,300-10,Repairs,5000\n';
    const file = () => new File([csv], 'budget.csv', { type: 'text/csv' });
    const preview = await upload('/admin/giving/expenses/budget', 'admin', { action: 'preview', year: String(YEAR) }, 'file', file());
    const html = await preview.text();
    expect(preview.status).toBe(200);
    expect(html).toContain('$6,000.00');
    expect(await withDb((db) => db.prepare('SELECT COUNT(*) AS n FROM expense_budget_lines').first<{ n: number }>())).toMatchObject({ n: 0 });
    expect((await send('/admin/giving/expenses/budget', 'admin', { action: 'apply', year: String(YEAR), csv })).status).toBe(303);
    // A line by hand keeps the name of its area.
    expect((await send('/admin/giving/expenses/budget', 'admin', { action: 'line', year: String(YEAR), area_code: '200', area_name: '', line_code: '200-20', line_name: 'Games', amount: '50' })).status).toBe(303);
    const budget = await page(`/admin/giving/expenses/budget?year=${YEAR}`, 'admin');
    expect(budget.html).toContain('200-20 · Games');
    expect(budget.html).toContain('Children');
    const bad = await upload('/admin/giving/expenses/budget', 'admin', { action: 'preview', year: String(YEAR) }, 'file', new File(['a,b\n1,2\n'], 'x.csv'));
    expect(await bad.text()).toContain(t('en', 'expenses.import.columns'));
  });

  it('are switched on and get approvers', async () => {
    expect((await send('/admin/giving/expenses/settings', 'admin', { enabled: 'on', instructions: 'Ask the office <first>.', receipt: '25', month: '1', notify: '' })).status).toBe(303);
    const add = (scope: [string, string], level: string, person: number, min = '') =>
      send('/admin/giving/expenses/approvers', 'admin', { action: 'add', scope: JSON.stringify(scope), level, person: String(person), min_amount: min });
    expect((await add(['200', ''], '1', ids.first)).status).toBe(303);
    expect((await add(['', ''], '2', ids.second, '500')).status).toBe(303);
    expect((await add(['999', ''], '1', ids.first)).status).toBe(200);
    const rules = await page('/admin/giving/expenses/approvers', 'admin');
    expect(rules.html).toContain('$500.00');
    // Building has nobody at level 1.
    expect(rules.html).toContain(t('en', 'expenses.uncovered', { areas: 'Building' }));
    expect((await page('/en/my/expenses', 'member')).html).toContain(t('en', 'expenses.mineEmpty'));
    expect((await page('/en/my/giving', 'first')).html).toContain('/en/my/approvals');
    expect((await page('/en/my/giving', 'member')).html).not.toContain('/en/my/approvals');
  });

  let id = 0;
  it('go from form to receipt to submission', async () => {
    const form = await page('/en/my/expenses/new', 'member');
    expect(form.html).toContain('Ask the office &lt;first&gt;.');
    expect(form.html).toContain('200-10 · Curriculum');
    // "More rows" keeps what was typed and saves nothing.
    const more = await send('/en/my/expenses/new', 'member', [['action', 'more'], ...REQUEST.slice(1)]);
    const moreHtml = await more.text();
    expect(more.status).toBe(200);
    expect(moreHtml).toContain('Craft paper');
    expect((moreHtml.match(/name="item_amount"/g) ?? []).length).toBeGreaterThan(4);
    const invalid = await (await send('/en/my/expenses/new', 'member', REQUEST.map(([k, v]) => [k, k === 'item_amount' ? 'lots' : v]))).text();
    expect(invalid).toContain(t('en', 'errors.amountInvalid').replace(/'/g, '&#39;'));

    const saved = await send('/en/my/expenses/new', 'member', REQUEST);
    expect(saved.status).toBe(303);
    id = Number(/expenses\/(\d+)/.exec(saved.headers.get('location')!)![1]);
    const here = `/en/my/expenses/${id}`;
    expect((await page(`/admin/giving/expenses/${id}`, 'admin')).status).toBe(404); // a draft is private
    const early = await send(here, 'member', { action: 'submit', signed_name: 'Test Member' });
    expect(await early.text()).toContain(t('en', 'expenses.problem.no_receipt'));
    const fake = await upload(here, 'member', { action: 'upload' }, 'files', new File(['<script>'], 'receipt.png', { type: 'image/png' }));
    expect(await fake.text()).toContain(t('en', 'expenses.err.fileType'));
    expect((await upload(here, 'member', { action: 'upload' }, 'files', new File([PNG], 'receipt "1".png', { type: 'image/png' }))).status).toBe(303);
    expect((await send(here, 'member', { action: 'submit', signed_name: 'Test Member' })).headers.get('location')).toContain('submitted=1');
    expect(await statusOf(id)).toBe('pending');
    const shown = await page(here, 'member');
    expect(shown.html).toContain('Holiday club &lt;materials&gt;');
    expect(shown.html).toContain(`${YEAR}-0001`);
  });

  it('open receipts only for the people concerned', async () => {
    const file = await withDb((db) => db.prepare('SELECT id FROM expense_files WHERE request_id = ?1').bind(id).first<{ id: number }>());
    const path = `/en/my/expenses/${id}/files/${file!.id}`;
    const res = await get(path, cookies.member);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/png');
    expect(res.headers.get('content-disposition')).toMatch(/^inline;/);
    expect(res.headers.get('cache-control')).toContain('no-store');
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(PNG);
    expect((await get(path, cookies.first)).status).toBe(200);
    expect((await get(path, cookies.admin)).status).toBe(200);
    // Level 2 has not been asked yet.
    expect((await get(path, cookies.second)).status).toBe(404);
    expect((await get(path, cookies.other)).status).toBe(404);
    expect((await get(`/en/my/expenses/${id}`, cookies.other)).status).toBe(404);
    expect((await get(`/en/my/approvals/${id}`, cookies.other)).status).toBe(404);
    expect((await get(`/en/my/approvals/${id}`, cookies.member)).status).toBe(404);
  });

  it('are signed level by level, and internal notes stay internal', async () => {
    const first = await page(`/en/my/approvals/${id}`, 'first');
    expect(first.html).toContain(t('en', 'expenses.budgetAfter', { code: '200-10', amount: '$379.60' }));
    expect((await send(`/en/my/approvals/${id}`, 'first', { action: 'note', note: 'secret remark' })).status).toBe(303);
    expect((await sendForm(`/en/my/approvals/${id}`, 'first', { action: 'approve', signed_name: '', note: '' })).status).toBe(200);
    expect((await sendForm(`/en/my/approvals/${id}`, 'first', { action: 'approve', signed_name: 'First Person', note: '' })).status).toBe(303);
    expect(await statusOf(id)).toBe('pending');
    expect((await page('/en/my/approvals', 'second')).html).toContain(`/en/my/approvals/${id}`);
    expect((await sendForm(`/en/my/approvals/${id}`, 'second', { action: 'approve', signed_name: 'Second Person', note: '' })).status).toBe(303);
    expect(await statusOf(id)).toBe('approved');
    expect((await page(`/en/my/expenses/${id}`, 'member')).html).not.toContain('secret remark');
    expect((await page(`/admin/giving/expenses/${id}`, 'admin')).html).toContain('secret remark');
  });

  it('are paid, counted against the budget and exported', async () => {
    // A form without the revision of the page is an old one.
    expect(await (await send(`/admin/giving/expenses/${id}`, 'admin', { action: 'pay', paid_on: today, method: 'check', reference: '1' })).text()).toContain(t('en', 'expenses.problem.conflict'));
    const future = await send(`/admin/giving/expenses/${id}`, 'admin', { action: 'pay', paid_on: '2199-01-01', method: 'check', reference: '1042' });
    expect(await future.text()).toContain(t('en', 'expenses.err.futureDate'));
    expect((await sendForm(`/admin/giving/expenses/${id}`, 'admin', { action: 'pay', paid_on: today, method: 'check', reference: '1042' })).status).toBe(303);
    expect(await statusOf(id)).toBe('paid');
    expect((await page(`/admin/giving/expenses/budget?year=${YEAR}`, 'admin')).html).toContain('$379.60');
    const csv = await (await get(`/admin/giving/expenses/export.csv?status=paid`, cookies.admin)).text();
    expect(csv).toContain(`${YEAR}-0001,paid,reimbursement`);
    expect(csv).toContain('620.40,USD');
    const again = await (await get(`/admin/giving/expenses/budget.csv?year=${YEAR}`, cookies.admin)).text();
    expect(again).toContain('200,Children,200-10,Curriculum,1000.00,620.40,0.00,0.00,379.60');
    // Undo is possible while nothing went to QuickBooks.
    expect((await send(`/admin/giving/expenses/${id}`, 'admin', { action: 'undo' })).status).toBe(303);
    expect(await statusOf(id)).toBe('approved');
  });

  it('ask finance when no rule fits, and come back to the member for changes', async () => {
    const saved = await send('/en/my/expenses/new', 'member', REQUEST.map(([k, v]) => [k, k === 'item_code' ? '300-10' : k === 'item_amount' ? '12.00' : v]));
    const next = Number(/expenses\/(\d+)/.exec(saved.headers.get('location')!)![1]);
    // A receipt of a draft is the member's own, also for finance.
    expect((await upload(`/en/my/expenses/${next}`, 'member', { action: 'upload' }, 'files', new File([PNG], 'draft.png'))).status).toBe(303);
    const own = await withDb((db) => db.prepare('SELECT id FROM expense_files WHERE request_id = ?1').bind(next).first<{ id: number }>());
    expect((await get(`/en/my/expenses/${next}/files/${own!.id}`, cookies.admin)).status).toBe(404);
    expect((await send(`/en/my/expenses/${next}`, 'member', { action: 'remove_file', file: String(own!.id) })).status).toBe(303);
    // Under the receipt limit: no receipt needed.
    expect((await send(`/en/my/expenses/${next}`, 'member', { action: 'submit', signed_name: 'Test Member' })).status).toBe(303);
    expect(await statusOf(next)).toBe('unrouted');
    const admin = `/admin/giving/expenses/${next}`;
    expect((await page(admin, 'admin')).html).toContain(t('en', 'expenses.unroutedHint'));
    expect((await send(admin, 'admin', { action: 'assign', person: String(ids.admin) })).status).toBe(200);
    expect((await send(admin, 'admin', { action: 'assign', person: String(ids.other) })).status).toBe(303);
    expect((await sendForm(`/en/my/approvals/${next}`, 'other', { action: 'return', signed_name: '', note: '' })).status).toBe(200);
    expect((await sendForm(`/en/my/approvals/${next}`, 'other', { action: 'return', signed_name: '', note: 'Which room?' })).status).toBe(303);
    expect(await statusOf(next)).toBe('needs_info');
    const back = await page(`/en/my/expenses/${next}`, 'member');
    expect(back.html).toContain('Which room?');
    expect((await page(`/en/my/expenses/${next}/edit`, 'member')).html).toContain('value="12.00"');
    expect((await send(`/en/my/expenses/${next}/edit`, 'member', REQUEST)).status).toBe(303);
    expect((await send(`/en/my/expenses/${next}`, 'member', { action: 'withdraw' })).status).toBe(303);
    expect(await statusOf(next)).toBe('withdrawn');
  });

  it('record what the church paid itself, and explain QuickBooks without keys', async () => {
    const res = await send('/admin/giving/expenses/new', 'admin', [
      ['action', 'save'], ['payee_name', 'Water works'], ['purpose', 'Water bill'], ['paid_on', today], ['method', 'transfer'], ['reference', ''], ['budget_year', String(YEAR)],
      ['item_date', today], ['item_description', 'Quarterly bill'], ['item_amount', '80'], ['item_code', '300-10'],
    ]);
    expect(res.status).toBe(303);
    const detail = await page(res.headers.get('location')!.split('?')[0], 'admin');
    expect(detail.status).toBe(200);
    expect(detail.html).toContain('Water bill');
    const list = await page(`/admin/giving/expenses?q=water`, 'admin');
    expect(list.html).toContain('Water works');
    expect(list.html).not.toContain('Holiday club');
    expect((await page('/admin/giving/expenses/quickbooks', 'admin')).html).toContain(t('en', 'expenses.qbo.notSetUp'));
    expect((await get('/admin/giving/expenses/quickbooks/callback?code=x&state=y&realmId=1', cookies.admin)).status).toBe(404);
  });

  it('render every page in another language', async () => {
    for (const [path, actor] of [['/zh/my/expenses', 'member'], ['/zh/my/expenses/new', 'member'], [`/zh/my/expenses/${id}`, 'member'], ['/zh/my/approvals', 'first'], [`/zh/my/approvals/${id}`, 'first']] as [string, Actor][]) {
      const { status, html } = await page(path, actor);
      expect(status, path).toBe(200);
      expect(html, path).not.toMatch(/expenses\.[a-z]+[.\w]*</);
    }
  });
});
