-- Church4Christ expenses demo seed. Postgres only, like all of Giving. scripts/db/seed-supabase.mjs loads it after
-- giving-seed.sql. The rules of that file apply: fictional content, dates relative to today and always with a
-- modifier, fixed ids, integer cents, and ';' only at the end of a statement.
--
-- Expenses, switched on for the demo: a small budget for the current calendar year, two approval levels, and one
-- request in each common state. No receipts are seeded, so the demo asks for one only from $500.
INSERT INTO settings (key, value) VALUES
  ('expenses.enabled', '1'),
  ('expenses.receipt_from_cents', '50000')
ON CONFLICT (key) DO NOTHING;

INSERT INTO expense_budget_lines (id, year, area_code, area_name, code, name, amount_cents, sort)
SELECT v.id, CAST(substr(date('now', 'start of day'), 1, 4) AS integer), v.area_code, v.area_name, v.code, v.name, v.amount_cents, v.id
FROM (VALUES
  (1, '100', 'Worship', '100-10', 'Music and instruments', 240000),
  (2, '200', 'Children', '200-10', 'Curriculum', 180000),
  (3, '200', 'Children', '200-20', 'Holiday club', 150000),
  (4, '300', 'Building', '300-10', 'Repairs', 600000),
  (5, '300', 'Building', '300-20', 'Utilities', 960000)
) AS v(id, area_code, area_name, code, name, amount_cents);

-- Ben signs for Children, David for everything else, and Alex from $500 as a second level.
INSERT INTO expense_approvers (id, area_code, line_code, level, min_amount_cents, person_id) VALUES
  (1, '', '', 1, 0, 2),
  (2, '200', '', 1, 0, 8),
  (3, '', '', 2, 50000, 1);

INSERT INTO expense_requests (id, number_year, number_seq, kind, person_id, purpose, payee_name, payment_method, budget_year, total_cents, status, signed_name, submitted_at, approved_at, paid_on, payment_reference, revision, created_at)
SELECT v.id, CAST(substr(date('now', 'start of day'), 1, 4) AS integer), v.id, v.kind, v.person_id, v.purpose, v.payee_name, v.payment_method,
       CAST(substr(date('now', 'start of day'), 1, 4) AS integer), v.total_cents, v.status, v.signed_name, datetime('now', v.submitted), CASE WHEN v.approved IS NOT NULL THEN datetime('now', v.approved) END,
       CASE WHEN v.paid IS NOT NULL THEN date('now', 'start of day', v.paid) END, v.reference, 'demo-' || v.id, datetime('now', v.submitted)
FROM (VALUES
  (1, 'reimbursement', 3, 'Craft supplies for the holiday club', 'Sarah Johnson', 'check', 8640, 'paid', 'Sarah Johnson', '-12 days', '-11 days', '-9 days', '2041'),
  (2, 'reimbursement', 3, 'Guitar strings and a music stand', 'Sarah Johnson', 'transfer', 5475, 'approved', 'Sarah Johnson', '-4 days', '-2 days', NULL, ''),
  (3, 'reimbursement', 10, 'Lesson books for the new term', 'Joshua Zhao', 'check', 21250, 'pending', 'Joshua Zhao', '-1 days', NULL, NULL, ''),
  (4, 'direct', 1, 'Electricity bill', 'Springfield Power', 'transfer', 41230, 'paid', '', '-6 days', '-6 days', '-6 days', '')
) AS v(id, kind, person_id, purpose, payee_name, payment_method, total_cents, status, signed_name, submitted, approved, paid, reference);

INSERT INTO expense_items (id, request_id, position, spent_on, description, amount_cents, line_code) VALUES
  (1, 1, 1, date('now', 'start of day', '-14 days'), 'Paper, paint and glue', 6140, '200-20'),
  (2, 1, 2, date('now', 'start of day', '-13 days'), 'Snacks for the helpers', 2500, '200-20'),
  (3, 2, 1, date('now', 'start of day', '-5 days'), 'Strings and music stand', 5475, '100-10'),
  (4, 3, 1, date('now', 'start of day', '-2 days'), 'Twenty lesson books', 21250, '200-10'),
  (5, 4, 1, date('now', 'start of day', '-6 days'), 'Monthly electricity', 41230, '300-20');

INSERT INTO expense_approvals (id, request_id, line_code, level, person_id, status, signed_name, created_at, decided_at) VALUES
  (1, 1, '200-20', 1, 8, 'approved', 'Ben Wu', datetime('now', '-12 days'), datetime('now', '-11 days')),
  (2, 2, '100-10', 1, 2, 'approved', 'David Chen', datetime('now', '-4 days'), datetime('now', '-2 days')),
  (3, 3, '200-10', 1, 8, 'pending', '', datetime('now', '-1 days'), NULL);

INSERT INTO expense_events (id, request_id, actor_person_id, action, created_at) VALUES
  (1, 1, 3, 'submitted', datetime('now', '-12 days')),
  (2, 1, 8, 'approved', datetime('now', '-11 days')),
  (3, 1, 1, 'paid', datetime('now', '-9 days')),
  (4, 2, 3, 'submitted', datetime('now', '-4 days')),
  (5, 2, 2, 'approved', datetime('now', '-2 days')),
  (6, 3, 10, 'submitted', datetime('now', '-1 days')),
  (7, 4, 1, 'recorded', datetime('now', '-6 days'));
