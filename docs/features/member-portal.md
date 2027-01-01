# Member portal

## What it does

**My Portal** is the signed-in home for members. It brings together household
profiles, groups, event registrations, serving, a personal calendar, giving, and
scoped prayer without creating a second member directory or a separate account.
Members use the same passwordless email link as the rest of Church4Christ: enter
the email already attached to their people record, open the link, and continue to
the page they requested. A direct sign-in starts at the opportunity hub when Portal is
enabled.

The portal itself is optional and runs on **both the default Cloudflare D1 database and
Supabase (Postgres)**. On D1 you get households, groups and protected group files, the
calendar, opportunity discovery, and church, group, and private prayers. The parts that
depend on Registration — event-scope prayers, event administrators, and **My events**
(registrations) — work on D1 too once an administrator enables Registration. When
Registration is off, those controls are hidden and no registration
data is read. Giving needs Supabase, and paid Registration needs Supabase. Portal declares soft `uses` of Volunteer Scheduling, Groups, and Learning,
not hard dependencies, so selecting Portal in a custom setup does not automatically
enable any of them.

## How members use it

### Start from one dashboard

The dashboard at `/my` greets the signed-in member and keeps their nearest actions
together. The complete composition pictured below uses **Portal + Volunteer Scheduling +
Groups**: Volunteer Scheduling owns `/my`, Calendar, and the serving data; Portal adds the
household, event, and prayer views; and Groups supplies the Groups card/tab and protected
file surface. Giving and Registration are separate switches that add their own tab or
registration details. Choose these modules explicitly in a custom setup—Portal's soft
`uses` do not select them for you.

![The signed-in dashboard for David Chen, with his household, group, prayer approval, event, and serving summary](../images/portal/dashboard.png)

![After passwordless sign-in, My Portal leads to household, groups and files, events, serving, calendar, giving, and prayer views, with prayer scopes from church-wide to private](../images/diagrams/member-portal-journey.png)

There is no portal password to distribute or reset. In production, a member opens
`/<locale>/signin`, requests a magic link, and follows it from their email. Local
development can use `AUTH_DEV_BYPASS_EMAIL` only while running `astro dev`; the
bypass is compiled out of production builds.

### Discover every enabled opportunity

`/my/opportunities` is the Portal-owned landing page. It combines the signed-in
member's current and pending participation with opportunities that are open to join or
apply for:

- public groups and Sunday school communities from **Groups**;
- published classes from **Learning**; and
- volunteer teams accepting applications from **Volunteer Scheduling**.

Each source appears only while its owning module is enabled. Current memberships,
enrolments, leadership roles, and pending or approved applications remain visible beside
the open choices, so members do not need to search separate directories. The page links
leaders to `/{locale}/manage` when they have resources they may administer.

![The opportunity hub keeps current participation and open choices together](../images/portal/member-opportunities.png)

### Let ministry leaders manage their own work

`/{locale}/manage` is an application-authenticated leader panel. Group administrators,
team leaders, and ministry leaders see only the groups, teams, schedules, and ministry
details assigned to them. Every read and write is checked again against the signed-in
person's resource-level authority. The optional Cloudflare Zero Trust policy may remain
limited to `/admin`; ministry leaders do not need a Zero Trust account to use this panel.

![The leader panel exposes only the signed-in person's assigned resources](../images/portal/leader-panel.png)

The workflow below shows the boundary end to end: enabled modules contribute discoverable
opportunities, app authentication opens member and leader surfaces, resource-level checks
protect each management action, and the separate `/admin` area can keep its Zero Trust
policy.

![Member opportunity and leader authorization workflow](../images/diagrams/member-opportunity-workflow.png)

### Manage a household with clear responsibilities

Every linked member can edit their own profile on **My Household**. A household can
have up to two owners. An owner can edit another household member or dependent,
change that person's avatar, and promote another eligible linked adult to co-owner.
An owner cannot demote themselves; another owner or a site administrator must do
that. A non-owner cannot edit the other members.

![The Chen Family household, showing owner, adult, child, and self-service controls](../images/portal/household.png)

The portal page deliberately does not replace the core profile workflow. Creating a
household, editing its shared name/address/phone, adding or removing a dependent, and
leaving a household still happen at `/<locale>/profile`; **Manage in profile** links
there. The signed-in member's confirmed email-change request starts from My Household.

Giving follows the same responsibility boundary. A household owner sees the household
ledger and totals on My Giving; another adult sees only gifts tied to their own person
record.

### Join groups and use protected files

Portal groups are the same groups managed by the standalone [Groups](groups.md)
module. Members browse the existing directory, request to join public groups, and see
private groups only when they belong to them. Group administrators approve join
requests, maintain the roster, schedule meetings, and upload shared files from the
group management page.

![A members-only group file stored in local R2 and uploaded by Ben Wu](../images/portal/group-files.png)

The file bytes live in the `MEDIA` R2 bucket while the database (D1 or Postgres) stores the
group-scoped metadata. A download succeeds only for an active member of that group or an authorized
site administrator. Downloads are private, are never served from the public `/media/`
route, and are forced to download rather than render inline. Turning Groups off hides
the directory; turning Portal off removes the protected-file extension while preserving
its records and R2 objects.

### Follow events, serving, the calendar, and giving

**My Events** lists the member's existing registration records: those linked to the member, and those
without a linked person that carry the address of the account and were made while the account had it.
See [changes by the registrant](registration.md#changes-by-the-registrant). When the separate
Registration module is enabled, it also shows events currently open for registration
and links to the public registration flow. Each registration opens a page where the member can
see who is registered and, while the event is open and the church allows changes, edit names
and answers, remove one person, or cancel. Paid registrations are not refunded automatically;
the page tells the member to contact the office. The public Events module (`/events`) remains
a separate publishing feature. Paid Registration and online Giving use the configured Stripe mode (test
by default); the screenshot uses fictional test data, not a production charge.

![David Chen's registration history and events currently open for registration](../images/portal/events.png)

The serving dashboard and My Serving read the same teams, assignments, applications,
open slots, and history as Volunteer Scheduling. The personal calendar combines serving
assignments and blockouts with portal group meetings, plus the member's registrations
when Registration is enabled. Members can generate or rotate a private iCalendar token
for Google Calendar, Apple Calendar, or another calendar application.

Giving remains independently gated. When enabled, its own My Giving tab appears and
applies the household owner/member privacy rule described above. Switching Portal off
does not switch off Volunteer Scheduling, Registration, Giving, Groups, or the public
Events module; each keeps following its own setting and backend requirement.

### Share and moderate prayers by scope

A member chooses one of four scopes when posting:

- **Church** — any signed-in member can post; it enters the full site administrators'
  moderation queue and appears to portal members after approval.
- **Group** — only an active member of that group can post or read approved requests;
  that group's administrators or a full site administrator moderate it.
- **Event** — registrants (the people whose registration it is, as in **My Events**, unless it was declined or cancelled) and designated event administrators can post or read approved
  requests; event administrators or a full site administrator moderate it.
- **Private** — it is auto-approved but visible only to its author. It never enters a
  moderation queue.

![The Pending prayer tab with an event-scoped request and Approve, Reject, and Delete controls](../images/portal/prayer-moderation.png)

Authors can review every status under **Mine** and delete their own requests. Approvers
see only pending requests inside their authority: a group administrator cannot moderate
another group, an event administrator cannot moderate another event, and a limited admin
does not gain church-wide prayer access merely by having an admin role.

**With several campuses**, every prayer belongs to one campus and is shown only there. A group or event prayer takes the campus of its
group or event. A church prayer goes to the selected campus; a super administrator who works under **All campuses** chooses one in the form,
unless only one is active. If the choice is missing, nothing is saved and the form keeps what was typed. The same happens if another campus was selected in the meantime, except for private prayers. The prayer and the
name of its author are shown to the people above even if the author is not a member of that campus. Authors see their
private prayers under **Mine** whichever campus is selected.

This scoped portal prayer flow is separate from the public Prayer Wall intake module and
its admin board.

## Setting it up

### Production or guided setup

1. Follow [`docs/supabase-setup.md`](../supabase-setup.md) and run `npm run setup`.
   Choose **Full Church** for the complete composition pictured above (it includes Giving and
   Giving, so setup selects Supabase), or explicitly select **Member Portal +
   Volunteer Scheduling + Groups + Learning**. Portal's soft `uses` do not auto-enable the
   other three. A custom selection without Giving stays on D1 and writes the
   `DB` and `MEDIA` bindings; one with Giving selects Supabase and writes `HYPERDRIVE` and
   `MEDIA`. Setup runs the current migrations and records every module setting. Giving and
   Registration remain independently gated selections.
2. Configure the production `MEDIA` R2 bucket. Protected group-file rows in Postgres
   are not useful without the matching R2 objects.
3. Configure production email by following [Email & automation](email-automation.md).
   Passwordless sign-in and confirmed email changes need a working sender. The sender
   domain must be onboarded for Cloudflare Email Sending; `EMAIL_FROM` alone does not
   perform that onboarding.
4. In **Admin → Settings → Modules**, enable **Member Portal** and each related module
   the church intends to use. Giving (and paid Registration) remain Supabase-only and are
   enabled separately; without Registration the portal's event features stay hidden.
5. In **Admin → People**, put members in the correct households and designate no more
   than two eligible adult owners. In **Admin → Groups**, appoint group administrators.
   Designated event administrators are managed from the registration event.
6. Deploy, request a real passwordless sign-in link from `/<locale>/signin`, and verify
   one ordinary member, one household owner, one group administrator, one ministry or
   team leader, and one event administrator before inviting the congregation.

### Local fictional demo

The local demo uses the checked-in fictional seed. On Supabase it must use a dedicated test Postgres database—never a production database.
Set `SUPABASE_DB_URL` in the host shell without placing or echoing it in `.dev.vars`, then
run `npm run setup` in Local mode with demo data. That guided path is provider-aware: for a
Supabase selection it migrates and seeds Postgres, then stages, uploads, and verifies the
checked-in demo assets in local R2. Never select demo data for a production database.

For DB-only migration or seed troubleshooting, the existing commands are:

```bash
npm run db:migrate:supabase
npm run db:seed:supabase
```

`db:seed:supabase` loads the entire fictional development seed plus the Giving,
Registration, and Portal fixtures. It is for an isolated local/demo database only, never
production. After DB-only troubleshooting, rerun the same guided `npm run setup` Local
demo-data flow with the same choices so its provider-aware `seed-media` step verifies and
repairs the matching local R2 image and protected-file objects.

Start local development from the same host shell so Wrangler can build the local
Hyperdrive binding:

```bash
CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE="$SUPABASE_DB_URL" npm run dev
```

For a local identity-only check, set `AUTH_DEV_BYPASS_EMAIL` in that development
environment to one of the fictional seeded addresses. Do not use the bypass as a
production authentication mechanism.

Turning **Member Portal** off makes its navigation and owned routes return not found. It
does **not** delete people, households, owner flags, group files, prayer items, event
administrators, serving records, registrations, giving records, or R2 objects. Re-enable
the module to use the preserved portal data again.

## Route and module boundaries

The portal navigation is a composition of independently gated capabilities. A custom
selection does not follow soft `uses`: selecting Portal alone does not enable Volunteer
Scheduling, Groups, or Learning. The full opportunity composition therefore requires
Portal + Volunteer Scheduling + Groups + Learning. The table below matches
`config/capabilities.json` and
`src/components/PortalNav.astro`.

| Surface | Owning module | Behavior at the boundary |
|---|---|---|
| `/my`, `/my/blockouts`, `/my/calendar`, `/cal/*` | `serve` | Volunteer Scheduling must be selected for the dashboard and Calendar; Portal does not enable it automatically. Portal/group/registration records enrich these surfaces only when their modules are also enabled. |
| `/my/opportunities`, `/my/household`, `/my/events`, `/my/serving`, `/my/prayer`, `/email-change/*` | `portal` | Authenticated portal routes on either backend; `/my/events` shows a notice instead of registrations when Registration is off. Its `uses` of Groups, Learning, and Volunteer Scheduling are soft composition hints, not auto-enabled dependencies. |
| `/manage`, `/manage/ministries/*` | Portal / enabled opportunity modules | Application-authenticated, resource-scoped leader panel; it does not depend on Cloudflare Zero Trust. |
| `/groups/*`, `/signup/*`, `/attendance/*` | `groups` | Groups must be selected for the Groups card/tab and directory. It works on either backend; protected file panels/downloads additionally require Portal and R2. |
| `/events` and `/admin/events` | `events` | Public event and announcement publishing; independent from registration records shown in My Events. |
| `/register/*`, `/api/register/*`, `/admin/registration/*` | `registration` | Works on either backend (paid events need Supabase) and independently switched; enables the open-registration section and registered-event calendar marks. |
| `/my/giving`, `/give/checkout/*`, `/api/giving/*`, `/admin/giving/*` | `giving` | Supabase-only and independently switched; its PortalNav tab appears only while Giving is enabled. |
| Public Prayer Wall intake and `/admin/prayer-wall` | `prayer-wall` | Separate from Portal's Church/Group/Event/Private prayer scopes and moderation queue. |

## For developers

- **Capability and navigation contract:** `config/capabilities.json`,
  `src/lib/modules.ts`, `src/components/PortalNav.astro`, and
  `src/lib/routePolicy.ts`. Longest-prefix matching lets Portal or Giving own a
  specific `/my/...` route while Volunteer Scheduling continues to own `/my`.
- **Pages:** `src/pages/[locale]/my/{index,opportunities,household,events,serving,calendar,prayer,giving}.astro`,
  `src/pages/[locale]/manage/`, `src/pages/[locale]/profile.astro`, and
  `src/pages/[locale]/groups/[id].astro`.
- **Data and authorization:** `src/lib/portalDb.ts` (household owners and profile
  edits), `src/lib/groupFiles.ts` (validation, R2 metadata, and file ACL),
  `src/lib/prayerDb.ts` (scope eligibility and moderation), and
  `src/lib/calendar.ts` (combined calendar marks), plus
  `src/lib/memberOpportunities.ts` (module-aware opportunity composition).
- **Schema and demo:** `migrations-supabase/0009_member_portal.sql`,
  `seed/portal-seed.sql`, and `seed/portal-files/`.
- **Tests:** `test/portalDb.test.ts`, `test/groupFiles.test.ts`,
  `test/prayerDb.test.ts`, `test/calendar.test.ts`, `test/modules.test.ts`,
  `test/memberOpportunities.test.ts`, `test/memberOpportunityPages.test.ts`,
  `test/pg/portalSeed.test.ts`, `test/portalMediaSeed.test.ts`, and
  `test/e2e-pg/portal-prayer.e2e.test.ts`.
