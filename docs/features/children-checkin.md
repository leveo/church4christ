# Children's check-in

## What it does

A touch-friendly **kiosk** — meant for a tablet at the check-in table — where a parent
finds their family, checks their kids in for the morning, and walks away with an
on-screen **pickup code**. No badges to print, no clipboard, and no separate
registration step: every child already recorded under a household in People is
check-in-able the moment this feature is turned on.

Behind the kiosk sits a small **admin console** at `/admin/children`, so your children's
ministry team can see who is in the room right now, glance back at attendance over the
last few months, and manage which events the kiosk offers.

It adds two things on top of the household records your site already had:

- **A self-serve kiosk.** A parent searches by their child's name or their own phone
  number, taps who they are dropping off, and gets a 4-character code that guards
  pickup. Siblings checked in together share one code. The kiosk uses an enabled site language
  and needs no parent account or sign-in — the tablet itself
  is the trusted device.
- **A staff console with real numbers.** A live roster of everyone checked in today, a
  12-week attendance chart, and simple event management (add a class, retire one,
  see who came each week) — all without leaving the browser.

## How your team uses it

**Checking a family in.** At the kiosk, a parent types a child's name — or, if it is
faster, their own phone number — and taps their household when it appears. They tap
each child being dropped off and press **Check in**. The kiosk hands back one code
for the children listed on that confirmation. Siblings arriving together share it.
Each submission draws from 923,521 possible four-character codes. Independent
draws can coincide. A returning child needs a different code from the previous
visit today, even if they switch events. If the kiosk asks you to try again, reopen the family page.
Keep each confirmation if you check children in separately. If a child is already
present, use the first confirmation or ask staff to look up the code on **Today**.

**Coming back the same day.** Open the household page again and select the returning
child. The kiosk gives you a new code. Returning to the same event replaces the
earlier pickup time on the daily roster. A different event keeps its own record.
If the kiosk asks you to reopen the page, check the list again before submitting.

![The kiosk: a parent finds their household by name or phone](../images/public/kiosk-search.png)

![The kiosk's pickup code, shown once right after check-in](../images/public/kiosk-code.png)

**Picking a child up.** Later, the same household screen on the kiosk shows who is
still checked in. Entering the code checks a child out. If a parent has lost the code,
a staff member can check that child out from the **Today** tab in the admin console
instead — no code needed there, since staff can see who is standing in front of them.

After ten wrong codes for one family on one internet connection, the kiosk asks that
family to see a staff member until the next ten-minute mark. Other families keep using
the same tablet, and staff can check the child out from **Today** at any time.

If a check-in on **Today** changed after the page was opened, for example because the
child was picked up and came back, **Check out** leaves the new visit alone and asks
staff to check the refreshed list.

**Running the room, as an admin.** The **Dashboard** tab shows this week's count, a
4-week average, how many different children came this month, and a 12-week bar chart
of attendance so a trend (or a dip) is easy to spot. The **Today** tab is the live
roster — every check-in today, its pickup code, and check-in/check-out times, with a
one-click staff checkout. Under **All campuses** the dashboard and roster include
campuses that were switched off, so a child who is still there can be checked out.

![The admin dashboard: stat cards and the 12-week attendance chart](../images/admin/children-dashboard.png)

![Today's live roster, with pickup codes and staff checkout](../images/admin/children-today.png)

**Managing events.** The **Events** tab is where you add a class or service (a name,
and optionally which weekday it runs — leave the weekday blank for something offered
every day). Deactivating an event takes it off the kiosk without touching its history;
past check-ins stay exactly as they were.

**Setting up the kiosk device.** With one active campus, the kiosk opens directly,
even if you are signed in as a super admin. With several active campuses, follow
the campus link from **All campuses**, choose a campus and press **Switch campus**
to return to its kiosk. The **Kiosk** tab shows that campus’s URL and a copy button. If a tablet is lost or a device is retired, **regenerating** the link
immediately shuts out the old one — the new URL is the only way in from then on. The tab
also shows a QR code for the same link, so a tablet can open it by scanning instead of typing.

**On a phone.** The kiosk and the admin console both work at phone width. On the **Today**
tab each check-in becomes a card with the child's name, the large pickup code, the in and out
times, and a full-width **Check out** button, so staff can release a child from a phone
without scrolling sideways. The kiosk keeps its search box at the top of the screen and asks
the phone keyboard for a search key rather than a return key.

![Today's roster as cards on a phone](../images/mobile/children-today.png)

## How it fits together

Every child already living under a household in People can walk up to the kiosk and
check in — there is nothing separate to register. The kiosk and the admin console both
read and write the same check-ins: the kiosk checks a child in (and lets a parent check
them out with the code), while the admin console watches the room live, charts
attendance, and lets staff override a checkout. A long, unguessable token in the kiosk's
own URL is the only thing gating it — no parent sign-in — and regenerating that token
is how a lost or stolen device gets cut off.

[Service Attendance](service-attendance.md) can optionally link service types to these
check-in events and derive a distinct child total from historical check-ins. A child who
visited two linked rooms on the same service date is deduplicated, while checkout state and
an event's current active flag do not rewrite history. Turning Children off hides the link
editor and the Children's kiosk/admin surfaces, but Service Attendance historical reports
remain readable and continue deriving totals from the existing links and check-ins.

![Households feed the kiosk; the kiosk and the admin console share one set of check-ins](../images/diagrams/children-checkin.svg)

## For developers

- **Schema:** migration `migrations/0007_children_checkin.sql` adds `checkin_events`
  (name, optional `weekday` 0–6 where NULL means every day, `active`) and `checkins`
  (one row per child per event per day: `child_name` and `security_code` are snapshotted
  at check-in so history survives a rename, a unique index on
  `(event_id, household_member_id, checkin_date)` makes a repeat check-in idempotent).
  Children are the same `household_members` rows (`role = 'child'`) introduced by the
  People module — nothing new to create per child.
- **Service-attendance integration:** migration `migrations/0013_service_attendance.sql`
  (with PostgreSQL parity) adds append/close effective links from service types to check-in
  events. Attendance reports count `DISTINCT household_member_id` directly from historical
  check-ins and deliberately do not filter current household membership, event activity, or
  checkout state.
- **Data library:** `src/lib/checkinDb.ts` — `searchHouseholds` (name-substring mode
  under 4 digits, phone-digit mode at 4+, matching either the household phone or an
  adult member's own phone; only households with at least one child ever match),
  `checkInChildren` (checks household membership and saves the selected children in
  one campus batch, with a fresh code for the admissions on that confirmation),
  `checkOutChild` (parent path, requires the code), `staffCheckOut` (admin path,
  no code to enter; the form carries the roster's code and time to name the visit),
  `todayRoster`, and `weeklyStats` (a zero-filled 12-week series plus a
  per-event breakdown for the admin dashboard).
- **Kiosk token:** `src/lib/kioskToken.ts` — a 32-character random hex value stored as
  a single settings row (`children.kiosk_token`); `ensureKioskToken` creates one on
  first use, `regenerateKioskToken` replaces it. The token is the entire gate: the kiosk
  pages in `src/pages/kiosk/[token]/` compare `Astro.params.token` against the stored
  value and 404 on any mismatch, with no session involved.
- **Pickup limit:** `src/lib/pickupLimit.ts` counts wrong codes per household and
  connection in the existing `newcomer_rate_limits` table, keyed with the kiosk token.
  A correct code gives its try back, and a repeated pickup is answered before the limit.
- **Reused member ids:** SQLite can give a removed member's id to the next one. Forms
  that name a household member also send its `created_at`, and the write is refused when
  the row under that id is a different one.
- **Weekday convention:** `0 = Sunday` everywhere — the SQL `CHECK`, the kiosk's
  `getUTCDay()` weekday lookup, and the `admin.children.weekday.*` i18n keys all agree.
- **Module gating:** module key `children` (`src/lib/modules.ts`) owns public prefix
  `/kiosk` and admin prefix `/admin/children`; `/admin/children` is additionally in
  `routePolicy.ts`'s `ADMIN_ONLY` list, so only admins reach the console even with the
  module on. Turning the module off 404s both the kiosk and the admin console. See
  [Modules](modules.md).
- **Admin console:** `src/pages/admin/children/index.astro` is a single page with four
  `?tab=` views (dashboard/today/events/kiosk), mirroring the same-page-POST +
  303-redirect pattern used elsewhere in admin. The weekly chart is a hand-rolled inline
  SVG bar chart (`src/components/admin/children/WeeklyCheckinChart.astro`, token colors
  only) with a screen-reader-only table mirroring the same data.
- **Tests:** `test/checkinDb.test.ts` (search modes, check-in/check-out, roster, weekly
  stats, security code generation) and `test/kioskToken.test.ts` (token creation,
  idempotency, regeneration); end-to-end coverage in `test/e2e/children.e2e.test.ts`
  (a bad token 404s, the full kiosk search-to-pickup-code flow, admin-only access to the
  console, and the module-off 404 for both surfaces).
