// The annual budget and how much of it is spent. PostgreSQL only, like all of Giving.
import type { AppDb } from './appDb';
import { centsToDecimal } from './givingExport';
import { BUDGET_COLUMNS, csvFile, type ApprovalRule, type BudgetLineInput } from './expenseModel';

export interface BudgetLine {
  id: number; year: number; area_code: string; area_name: string; code: string; name: string; amount_cents: number; sort: number; active: number;
}
/** A budget line with what is booked to it. `available` is what is left once approved requests are paid. */
export interface BudgetLineStatus extends BudgetLine {
  paid_cents: number; approved_cents: number; pending_cents: number; available_cents: number;
}

/** Years that have a budget, newest first. */
export async function budgetYears(db: AppDb): Promise<number[]> {
  const { results } = await db.prepare('SELECT DISTINCT year FROM expense_budget_lines WHERE active = 1 ORDER BY year DESC').all<{ year: number }>();
  return results.map((r) => r.year);
}

export async function listBudgetLines(db: AppDb, year: number): Promise<BudgetLine[]> {
  const { results } = await db
    .prepare(`SELECT id, year, area_code, area_name, code, name, amount_cents, sort, active FROM expense_budget_lines
              WHERE year = ?1 AND active = 1 ORDER BY sort, code`)
    .bind(year)
    .all<BudgetLine>();
  return results;
}

/**
 * Budget against spending. Inactive lines are listed while something is booked to them. Spending without a code, or
 * with a code that is not in this year's budget, is returned in `unassigned`, so the totals always add up.
 */
export async function budgetStatus(
  db: AppDb,
  year: number,
): Promise<{ lines: BudgetLineStatus[]; unassigned: { paid_cents: number; approved_cents: number; pending_cents: number } }> {
  const [budget, spending] = await Promise.all([
    db.prepare(`SELECT id, year, area_code, area_name, code, name, amount_cents, sort, active FROM expense_budget_lines
                WHERE year = ?1 ORDER BY sort, code`).bind(year).all<BudgetLine>(),
    db.prepare(`SELECT i.line_code AS code,
                       SUM(CASE WHEN r.status = 'paid' THEN i.amount_cents ELSE 0 END) AS paid_cents,
                       SUM(CASE WHEN r.status = 'approved' THEN i.amount_cents ELSE 0 END) AS approved_cents,
                       SUM(CASE WHEN r.status IN ('pending','unrouted','needs_info') THEN i.amount_cents ELSE 0 END) AS pending_cents
                FROM expense_items i JOIN expense_requests r ON r.id = i.request_id
                WHERE r.budget_year = ?1 AND r.status IN ('paid','approved','pending','unrouted','needs_info')
                GROUP BY i.line_code`).bind(year).all<{ code: string; paid_cents: number; approved_cents: number; pending_cents: number }>(),
  ]);
  const byCode = new Map(spending.results.map((s) => [s.code, s]));
  const none = { paid_cents: 0, approved_cents: 0, pending_cents: 0 };
  const lines = budget.results.flatMap((line) => {
    const spent = byCode.get(line.code);
    byCode.delete(line.code);
    if (line.active !== 1 && !spent) return [];
    const { paid_cents, approved_cents, pending_cents } = spent ?? none;
    return [{ ...line, paid_cents, approved_cents, pending_cents, available_cents: line.amount_cents - paid_cents - approved_cents }];
  });
  const unassigned = [...byCode.values()].reduce(
    (sum, s) => ({
      paid_cents: sum.paid_cents + s.paid_cents,
      approved_cents: sum.approved_cents + s.approved_cents,
      pending_cents: sum.pending_cents + s.pending_cents,
    }),
    none,
  );
  return { lines, unassigned };
}

/** Budget rows written per statement. */
const UPSERT_ROWS = 100;

/** What an upload would change, for the preview. */
export async function compareBudget(db: AppDb, year: number, lines: readonly BudgetLineInput[]): Promise<{
  added: BudgetLineInput[]; changed: { line: BudgetLineInput; before: number }[]; removed: BudgetLine[]; totalCents: number;
}> {
  const current = new Map((await listBudgetLines(db, year)).map((l) => [l.code, l]));
  const added: BudgetLineInput[] = [];
  const changed: { line: BudgetLineInput; before: number }[] = [];
  for (const line of lines) {
    const old = current.get(line.code);
    if (!old) added.push(line);
    else if (old.amount_cents !== line.amountCents || old.name !== line.name || old.area_code !== line.areaCode || old.area_name !== line.areaName) {
      changed.push({ line, before: old.amount_cents });
    }
    current.delete(line.code);
  }
  return { added, changed, removed: [...current.values()], totalCents: lines.reduce((sum, l) => sum + l.amountCents, 0) };
}

/** Make the uploaded lines the budget of the year. All or nothing; lines that are not in the file become inactive. */
export async function replaceBudget(db: AppDb, year: number, lines: readonly BudgetLineInput[]): Promise<void> {
  const upserts = [];
  for (let start = 0; start < lines.length; start += UPSERT_ROWS) {
    const chunk = lines.slice(start, start + UPSERT_ROWS);
    upserts.push(
      db.prepare(`INSERT INTO expense_budget_lines (year, area_code, area_name, code, name, amount_cents, sort)
                  VALUES ${chunk.map(() => '(?, ?, ?, ?, ?, ?, ?)').join(', ')}
                  ON CONFLICT (campus_id, year, code) DO UPDATE SET area_code = excluded.area_code, area_name = excluded.area_name,
                    name = excluded.name, amount_cents = excluded.amount_cents, sort = excluded.sort, active = 1, updated_at = datetime('now')`)
        .bind(...chunk.flatMap((l, index) => [year, l.areaCode, l.areaName, l.code, l.name, l.amountCents, start + index])),
    );
  }
  await db.batch([
    db.prepare(`UPDATE expense_budget_lines SET active = 0, updated_at = datetime('now') WHERE year = ?1 AND active = 1`).bind(year),
    ...upserts,
  ]);
}

/** Add or change one line by hand. An area that exists keeps its name unless a new one is given. */
export async function saveBudgetLine(db: AppDb, year: number, line: BudgetLineInput): Promise<void> {
  const last = await db.prepare('SELECT COALESCE(MAX(sort), 0) AS sort FROM expense_budget_lines WHERE year = ?1').bind(year).first<{ sort: number }>();
  await db.batch([
    db.prepare(`INSERT INTO expense_budget_lines (year, area_code, area_name, code, name, amount_cents, sort)
                VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
                ON CONFLICT (campus_id, year, code) DO UPDATE SET area_code = excluded.area_code, area_name = excluded.area_name,
                  name = excluded.name, amount_cents = excluded.amount_cents, active = 1, updated_at = datetime('now')`)
      .bind(year, line.areaCode, line.areaName, line.code, line.name, line.amountCents, (last?.sort ?? 0) + 1),
    db.prepare('UPDATE expense_budget_lines SET area_name = ?1 WHERE year = ?2 AND area_code = ?3').bind(line.areaName, year, line.areaCode),
  ]);
}

export async function removeBudgetLine(db: AppDb, year: number, code: string): Promise<void> {
  await db.prepare(`UPDATE expense_budget_lines SET active = 0, updated_at = datetime('now') WHERE year = ?1 AND code = ?2`).bind(year, code).run();
}

/** Budget against spending as CSV. The first columns are the upload format, so the file can be edited and uploaded again. */
export function budgetCsv(lines: readonly BudgetLineStatus[]): string {
  return csvFile([
    [...BUDGET_COLUMNS, 'paid', 'approved_unpaid', 'awaiting_approval', 'available'],
    ...lines.map((l) => [
      l.area_code, l.area_name, l.code, l.name,
      ...[l.amount_cents, l.paid_cents, l.approved_cents, l.pending_cents, l.available_cents].map(centsToDecimal),
    ]),
  ]);
}

// ── who approves ─────────────────────────────────────────────────────────────

export interface ApproverRow {
  id: number; area_code: string; line_code: string; level: number; min_amount_cents: number; person_id: number; display_name: string; email: string | null; usable: number;
}

/** Every rule, with whether its person can still sign in. Someone who left the campus is not in its `people` at all. */
export async function listApprovers(db: AppDb): Promise<ApproverRow[]> {
  const { results } = await db
    .prepare(`SELECT a.id, a.area_code, a.line_code, a.level, a.min_amount_cents, a.person_id, COALESCE(p.display_name, '—') AS display_name, p.email,
                     CASE WHEN p.active = 1 AND p.deleted_at IS NULL AND p.email IS NOT NULL THEN 1 ELSE 0 END AS usable
              FROM expense_approvers a LEFT JOIN people p ON p.id = a.person_id
              ORDER BY a.area_code, a.line_code, a.level, a.min_amount_cents, p.display_name`)
    .all<ApproverRow>();
  return results;
}

/** Every rule, for planApprovals(). A person who left stays in, so that their level is not skipped. */
export const approvalRules = (rows: readonly ApproverRow[]): ApprovalRule[] =>
  rows.map((r) => ({
    areaCode: r.area_code, lineCode: r.line_code, level: r.level, minAmountCents: r.min_amount_cents, personId: r.person_id, usable: r.usable === 1,
  }));

export async function addApprover(db: AppDb, rule: ApprovalRule): Promise<void> {
  await db
    .prepare(`INSERT INTO expense_approvers (area_code, line_code, level, min_amount_cents, person_id) VALUES (?1, ?2, ?3, ?4, ?5)
              ON CONFLICT (campus_id, area_code, line_code, level, person_id) DO UPDATE SET min_amount_cents = excluded.min_amount_cents`)
    .bind(rule.areaCode, rule.lineCode, rule.level, rule.minAmountCents, rule.personId)
    .run();
}

export async function removeApprover(db: AppDb, id: number): Promise<void> {
  await db.prepare('DELETE FROM expense_approvers WHERE id = ?1').bind(id).run();
}
