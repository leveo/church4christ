# Groups (small groups with events and attendance)

## What it does

**Groups** gives your church a home for its small groups — a Bible-study circle, a young-adults
gathering, a prayer partnership. Each group has a name, a description, and one or more **group
admins** who run it day to day, so the site admin sets a group up once and then hands the keys
over.

- **A public directory, with private groups too.** A group can be **public** — listed in the
  groups directory and visible to anyone, signed in or not — or **private**, in which case it is
  hidden from everyone but its own members. A private group's page behaves exactly like a page
  that does not exist, so nobody can discover it by guessing addresses.
- **Joining is a request, not a free-for-all.** A visitor who finds a public group signs in (or
  creates an account with just a name and an email, confirmed with a six-digit code sent by email)
  and taps **Request to join**. The group admin approves or declines each request.
- **Members without accounts still count.** A group admin searches first; the search finds only
  active profiles. If it finds nobody, add the person by name only. That always works, also for a
  second group. An email that already belongs to somebody adds no member. A phone number may not be
  recognized and can create a second profile for the same person. Somebody who should sign in
  creates an account first, or a super administrator
  [invites them from their profile](people-households.md#invite-somebody-to-sign-in): signing up later
  with an email that was already entered here does not give an account at once. Somebody who is in the
  group by name only has no profile yet: once they can sign in, add them through the search and remove the
  entry with only the name. If their email or phone was entered in a group, an inactive profile may be
  there already: do not add a second one, see **What the office can do** below.
- **Routine events, on a schedule.** Weekly meeting? Every-other-week dinner? Monthly hike?
  Group admins create **routine events** with a recurrence, and the site materializes the
  calendar of upcoming occurrences automatically.
- **Attendance, without homework.** Turn on **attendance tracking** for a routine event and,
  when a meeting ends, every group admin gets an email with a link to a simple checklist — tick
  who came, done. The link works for three days and only opens that one meeting's sheet.
- **Special events ride on Registration.** For an event that is open to sign-ups beyond the
  group — a retreat, an outreach dinner — the group links or creates an event in the
  [Registration](registration.md) module instead of duplicating it, so sign-ups, questions,
  capacity, and payment all work exactly as they do everywhere else. (This section appears
  when the Registration module is on. Free events work on the default database; paid events
  need the Supabase backend and Stripe, as they do in Registration itself.)
- **History on the profile.** A member's profile — their own view and the admin's person page —
  shows their group memberships, their attendance from tracked meetings, and their Registration
  sign-ups, so a pastor can see someone's involvement at a glance.

## How your team uses it

**Setting up a group (site admin).** Groups are created from **Admin → Groups**: a name, a
description, and public or private. From the group's page the site admin searches people and
assigns one or more **group admins**. On a site with several campuses, a group belongs to one campus: while **All campuses** is
selected, the page asks for the campus first. That is the whole setup — everything after this point is
the group admin's job.

![The admin Groups page: create a group, set it public or private, and assign group admins](../images/admin/groups.png)

**Running a group (group admin).** A group admin opens their group and follows **Manage
group** to a single page with everything: the member roster (add by search or by typing a
name, remove, promote another admin), pending join requests with Approve/Reject buttons, the
public/private switch, and the group's routine events. No admin-area access is needed — a
group admin is an ordinary member with extra rights over their own group only.

**When a new person is not added.** Some contact details need a check before a new person can be created
from them. The page then says that the person was **not added** and keeps what was typed. Staff are not notified. The group admin can:

- look in the member list, then search for the person by **name** and add them from there. A second email
  address is not searched, the name is. Search for one part of the name, because a profile made from a form is
  stored in small letters and without punctuation;
- correct the email or phone and add the person again;
- clear both the email and the phone. The person is then a name-only member, without a profile;
- ask the church office.

A phone number without its country code is not accepted. The form says so next to the number and keeps what was
typed.

After 30 new people with an email or phone number within an hour, counted over all groups, a group admin waits up to
an hour, adds the person by name only, or adds an existing person by search; for staff who manage groups the number is 300.

**What the office can do.** The search on the group page finds only people who are **active** in the campus of the
group. Two kinds of profile are therefore left out.

*The profile is still inactive.* That is the case for somebody whom a group (also this one, earlier) or the newcomer
form added:

1. A super administrator signs out and signs in again. The form in step 4 is shown only for ten minutes after that.
2. On a site with several campuses, choose **All campuses**. With one campus selected, People leaves out the
   profiles that a form created and nobody activated yet, also those of that campus.
3. Open **Admin → People**, find the person by one part of the name, and check that it is the same person. Go on
   only if the email of the profile is a placeholder that starts with `provisional+` and ends with
   `@identity.invalid`. A profile with a real address was deactivated by somebody, and activating it lets that
   person sign in again.
4. Tick **Active** under **Access & status** and choose **Update flags**.

The person is now active in the campus where the profile was created, and is added to no other. If **Active** is already
ticked, but the person is missing in that campus, an earlier version activated them in the main campus only: choose
**Update flags** again. They also stay a member of the main campus; if they do not belong there, end that membership under
**Admin → Campuses**. The admins of a group in that campus can find the person by name. Activating a profile with a
placeholder address does not let the person sign in.

*The person belongs to another campus only.* A super administrator opens **Admin → Campuses**, chooses the campus of the
group, confirms their own email address if the page asks for it, and saves the person under **Campus roles** with the role **Member** and **Active membership** ticked. Do this only for
somebody who is not listed there yet, because saving replaces an existing role. The person then belongs to both campuses.
An inactive profile of another campus needs both: activate it first, then add it to the campus of the group.

If there is no profile to add, for example because the contact belongs to a household or to a deleted profile, or if
none of this fits, add the person by name only.

**Joining a group (member or visitor).** The **Groups** link in the site navigation lists
every public group. Opening one shows its description, its upcoming gatherings, and who leads
it. A signed-in visitor can request to join on the spot; a signed-out one is invited to sign
in or create an account first — a name and an email is all it takes, and a six-digit
code arrives by email to confirm it. Members see their own groups — including private ones — at
the top of the directory.

![The public groups directory, listing every public group](../images/groups/directory.png)

**Finding people.** The search on the manage page and on the admin page of a group takes at least two letters
of a name (one character is enough for Chinese, Japanese and Korean names) or one complete email address. Part of
an address finds nobody. It lists up to 20 active people of the group's campus. Each has a shortened address, such
as `e***@example.com`; when the part before the @ has up to four characters, none of it is shown. If two people with
the same name look alike, search for the complete address. Staff see the same short form here; whole addresses are
in **Admin → People** for those who may open it. After 60 searches within ten minutes, wait ten minutes and search again.
Profiles of children are not listed: people who are a **child** in their household, or whose birthday is less than 18
years ago. A profile with neither is treated as an adult, so record one of the two. Only people the search can
list can be added as an existing person. Add somebody new with the form below the search on the manage page, and a
child by name only.

**Tracking attendance.** When creating a routine event, the group admin ticks **Track
attendance**. After each occurrence ends, the hourly background job mails every group admin a
tracker link. The page lists every member — admins included — with a checkbox each; save, and
the record is kept. Missed the email? A signed-in group admin can open the same sheet from
the manage page's attendance history at any time, until the group is deleted. The emailed link expires after 72 hours and
can be used more than once within that window, so a mistake can be corrected. It stops working earlier when the person
no longer leads the group, when the group is deleted, or when the person's account is switched off.

**Special events.** On the manage page (when Registration is available), a group admin links
an existing registration event or creates a new free one — title, dates, location — and the
event appears both on the group's public page and on the site-wide `/register` list. Pricing,
custom questions, and the roster are managed by staff in the Registration admin as usual.

**Who sees what.**

- The **directory and public group pages** are open to everyone; a public group shows its
  description, schedule, leader names, and member count — the full member list is visible
  only to the group's own members.
- **Private groups** are invisible to non-members everywhere: directory, page, and search.
- The **manage page** opens only for that group's admins and site admins; anyone else sees
  "not found," the same as a page that does not exist.
- The **attendance sheet** opens from an emailed tracker link, or in a signed-in session for
  an admin with the Groups grant, that group's active group admin, or a super-admin. The
  aggregate Service Attendance grant does not grant this group or per-person access.

## How it fits together

A site admin creates the group and appoints its admins. The group admin manages the roster
and join requests, schedules routine events, and — when a tracked meeting ends — receives the
attendance email from the hourly cron, whose link opens the checklist. Special events hand
off to the Registration module, and both attendance and registrations flow back onto each
member's profile as activity history.

## For developers

- **Module:** `groups` in `src/lib/modules.ts` — public prefixes `/groups`, `/signup`,
  `/attendance`; admin prefix `/admin/groups` (site-admin route class); soft `uses` of
  `people` and `registration`. Works on both backends, including the Registration link-up,
  which appears only when the `registration` module is on.
- **Schema:** `migrations/0006_groups.sql` and `migrations-supabase/0005_groups.sql` —
  `groups`, `group_members` (nullable `person_id` = name-only member, the household-dependents
  precedent), `group_join_requests` (partial unique index on pending), `group_events` +
  materialized `group_event_occurrences` (the `ensureWeeklyPlans` precedent, generalized to
  none/weekly/biweekly/monthly), `group_attendance`, and `group_attendance_tokens` (a
  dedicated token table because `tokens.purpose`'s CHECK cannot be altered in SQLite). The
  `group_reg_events` link table comes from `migrations-supabase/0005_groups.sql` on Postgres
  and from `migrations/0050_registration_d1.sql` on D1.
- **Data layer:** `src/lib/groupDb.ts` (groups, membership, join requests, people search,
  profile activity), `src/lib/groupEventDb.ts` (events + occurrence generation),
  `src/lib/groupAttendance.ts` (tokens, attendance upsert, the cron pass),
  `src/lib/groupRegDb.ts` (Registration links). Form parsing in
  `src/lib/groupForms.ts` / `groupEventForms.ts`.
- **Attendance links:** minted by the hourly cron (`0 * * * *` in `config/schedules.json` →
  `sendAttendanceEmails` in `src/lib/scheduledJobs.ts`), which first tops up occurrences (+35 days), then
  atomically claims each just-ended tracked occurrence (`attendance_email_sent_at`) so a
  concurrent pass can never double-send, then emails every group admin through the
  `sendEmail` choke point (kind `attendance`). If the provider refuses a message, that admin's
  unused token is deleted and the claim is released, so the next hourly pass mails only the
  admins who still have no token; retries stop 24 hours after the meeting ended. Tokens are 32 random bytes, stored only as a
  SHA-256 hash, bound to (occurrence, admin), and expire after 72 hours; they are multi-use
  within that window by design (an attendance sheet needs corrections), with first use stamped
  for audit. The tracker page (`/attendance/<token>`) re-verifies the token and that the person still leads the group on every request, and
  a session variant (`/attendance/o/<id>`) accepts a signed-in group admin instead.
- **Authorization:** group admins are ordinary members; their console lives on the public-side
  `/groups/<id>/manage` page with in-page checks (site admin or `isGroupAdmin`), never the
  `console` route class — and unauthorized viewers get the same 404 a private group gives.
  Every mutating action on the manage page is scoped to the group's own rows. For session
  attendance overrides, `canRecordAttendance` accepts only an actor with the Groups grant,
  the occurrence group's active group admin, or a super-admin. An Attendance grant does not
  grant the Groups checklist or a person's Groups attendance history. Token attendance is
  unchanged: the hashed 72-hour emailed token stays multi-use so corrections remain possible.
- **Tests:** `test/groupDb.test.ts`, `test/groupEventDb.test.ts`, `test/groupAttendance.test.ts`,
  `test/groupForms.test.ts`, `test/groupEventForms.test.ts` (workers project),
  `test/pg/groupRegDb.test.ts` and the `groupDb`/`groupEventDb` blocks in
  `test/pg/parity.test.ts` (Postgres), the group link-up cases in
  `test/shared/regBuilderCases.ts` (D1 and Postgres), `test/e2e/groups.e2e.test.ts` (built worker), and
  `test/e2e/groupNotAddedCases.ts` (built worker, D1 and Postgres).
  See [Modules](modules.md) for the on/off behavior.
