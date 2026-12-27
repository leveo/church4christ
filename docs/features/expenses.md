# Expenses (reimbursements, approvals and budget)

> **Part of [Giving](giving.md), and off until finance turns it on.** Like Giving it needs the
> Supabase (Postgres) database. This site records who asked for money, who agreed, and what was
> paid. It never moves money: finance writes the check or makes the transfer as before.

## What it does

A volunteer buys craft paper for the holiday club and wants the money back. **Expenses** takes
that from the receipt to the books:

1. The member fills in a form, attaches the receipts, and signs by typing their name.
2. The people who look after that part of the budget are asked, one level after the other.
3. Finance pays and records the date and the check number.
4. The amount counts against the budget and, if you like, goes to QuickBooks Online.

What is included:

- **Three kinds of expense.** A **reimbursement**, a **church card** purchase that still needs a
  receipt and approval, and a **direct payment** that finance records itself, such as the water
  bill.
- **Budget upload.** A CSV file with areas and lines. The page shows what would be added, changed
  and removed before anything is saved.
- **Expense tracking.** For each budget line: budgeted, paid, approved, waiting, and what is left.
  The list can be filtered and exported.
- **Approval in up to five levels**, with different people for each area or line and amounts from
  which a level is needed.
- **Receipts.** PDF and image files that only the people concerned can open.
- **Questions and history.** Approvers and finance can ask, send a request back, or leave an
  internal note. Every step is kept with name and time.
- **Email** to the next approver, to the member, and to finance, in each person's language. Finance
  means the address in the settings, else everyone with the finance flag or the Giving area, else
  the super admins.
- **QuickBooks Online**, optional: [see below](#quickbooks-online).

Bank account numbers are never asked for or stored. If you pay by transfer, keep the details at
your bank. For a church card, only the last four digits are recorded.

## How your team uses it

### Set it up (finance)

Open **Giving → Expenses**. People with the finance flag and admins with the Giving area can use
these pages.

1. **Budget.** Choose the year and upload a CSV. **Download a template** gives you the columns:

   ```csv
   Area Code,Area Name,Code,Name,Amount
   200,Children,200-10,Curriculum,"1,000.00"
   300,Building,300-10,Repairs,5000
   ```

   An **area** is a part of the budget one group looks after. A **line** has its own code and
   amount. The file is the whole budget of that year: lines that are not in it are removed, and
   the preview lists them. Money already booked to a removed line stays visible. Single lines can
   also be added or changed by hand. Without a budget everything still works; finance then sees
   requests without a code.
2. **Approvers.** Add a person with a level, for everything, one area, or one line. See the
   [rules](#who-has-to-approve). The page warns about areas that nobody at level 1 looks after.
3. **Settings.** Write a few words for the form, choose from which total a receipt is needed, the
   first month of your budget year, and where finance gets its email. Then turn expenses on.

After that members see **My expenses** in their menu, and approvers see **Expense approvals**.

### Ask for money back (members)

**My expenses → New expense** asks what it was for, who is paid and how, and one row per purchase
with date, description, amount and budget line. Save, add the receipts, sign, and submit. A
request gets a number such as `2026-0014`. It can be withdrawn until all approvals are in. If it
is sent back, it can be changed and submitted again, and everybody signs again.

### Approve

The email leads to **Expense approvals**. The page shows the request, the receipts, who has signed, and
what the budget line has left. Approve with your name, send it back with a question, or decline
with a reason.

### Pay and close (finance)

Approved requests are listed first. After paying, enter the date, the method and the check number.
**Undo the payment record** takes a mistake back as long as nothing was sent to QuickBooks. Finance can also
move a row to another budget line, attach internal files, and choose an approver when no rule
fits.

## Who has to approve

- **The narrowest rule wins.** For each level the rule for the line is used, else the one for its
  area, else the one for everything.
- **One of them is enough.** Several people at the same level are all asked, and any of them can
  sign.
- **Levels go in order**, and each level needs another person than the levels before.
- **Amounts.** A level can start at an amount, for example a second signature from $500. The total
  of the request counts, not the single row.
- **Nobody approves their own request.** If the only approver is the person asking, the next wider
  rule is used. If nobody is left, for example because the only approver of a level has left the
  church, or if no rule fits, finance chooses somebody, but not themselves or the person asking.
  A level is never skipped.
- **Several areas in one request** each need their own approvers.
- **Changing the rules** affects requests that are submitted later. For a waiting request, finance
  can use **Apply the approval rules again**.
- **What you saw is what you sign.** If the request changed while the page was open, the answer is
  refused and the page shows the new state.

## Who can see what

| Who | Sees |
| --- | --- |
| The person asking | Their own requests, receipts and messages, never internal notes or files |
| An approver | Requests they are or were asked about |
| Finance | Everything that was submitted; a draft stays private |
| Everybody else | Nothing; an address they guess answers "not found" |

Files are kept in the private part of the media bucket and are sent only through a page that
checks this table. In a church with several campuses, each campus has its own budget, approvers
and QuickBooks company.

## QuickBooks Online

There are two separate ways, and both are optional:

- **The built-in connection** sends each paid expense to QuickBooks as an expense or check, by
  hand or automatically.
- **A plugin for Claude Code and Codex** prepares the budget file from QuickBooks and compares the
  two sets of books.

Setup for both is in [QuickBooks Online](../quickbooks.md).

## Setting it up

1. Giving must be on; see [its setup](giving.md#setting-it-up).
2. Apply the migration `migrations-supabase/0050_giving_expenses.sql` (`npm run db:migrate:supabase`).
3. Turn expenses on under **Giving → Expenses → Settings**.

No binding, schedule or secret is needed without QuickBooks. Receipts use the existing R2 bucket,
and email uses the existing sender. Turning expenses off hides the member pages and keeps all
records.

> Tests use invented records and a mocked mailer. Check the emails with a small request of your
> own before you announce it.

## For developers

- **Pages:** `/my/expenses`, `/my/approvals`, and `/admin/giving/expenses`, all owned by the
  `giving` module. Each page checks `expenses.enabled` itself, because it is a setting and not a
  module.
- **Schema:** `expense_budget_lines`, `expense_approvers`, `expense_requests`, `expense_items`,
  `expense_files`, `expense_approvals`, `expense_events`, and four `expense_quickbooks*` tables.
  Money is integer cents.
- **Libraries:** `expenseModel.ts` (forms, budget CSV, and the approval plan, without a database),
  `expenseDb.ts` (every change of a request), `expenseBudget.ts`, `expenseFiles.ts`,
  `expenseNotify.ts`, `expenseSettings.ts`, `quickbooks.ts` (the API), and `quickbooksSync.ts`.
- **Status changes** go through one function that compares and replaces the request's `revision`,
  so two people who decide at the same time cannot both win.
- **Merging people:** someone with expense requests or approver rules blocks a merge until these
  are resolved, because a merged person could otherwise sign their own request.
- **Tests:** `test/expenseModel.test.ts`, `test/pg/expenses.test.ts`, and
  `test/e2e-pg/expenses.e2e.test.ts`. QuickBooks is replaced by a local double in all of them.
