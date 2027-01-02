# People & households (member management)

## What it does

Most church tools only know the people who serve. This one knows everyone. **Member
management** gives every person in your congregation a profile — not just the volunteers
on a rota — so a first-time visitor, a faithful attender who has never signed up for
anything, and a long-time member are all first-class records you can care for.

It adds four things on top of the plain contact list your site already had:

- **A profile everyone can fill in.** Signed-in members can add their own birthday and
  address, review the ministries they are interested in, and see their serving history —
  without an admin typing it for them.
- **Households, including children who don't need accounts.** A family shares one
  **household** card with a name, address, and phone. Adults each have their own sign-in,
  but children are added as **name-only** entries — no email, no login — so you can record
  a whole family without inventing fake accounts for the kids.
- **A membership journey.** Every person carries a status that tracks where they are with
  your church: **Visitor** &#8594; **Regular attender** &#8594; **Member**, plus
  **Inactive** for someone who has drifted away. It is a gentle, honest picture of your
  congregation, and only an admin can set it — it is never something a person changes about
  themselves.
- **Pastoral notes, kept private.** Admins can keep quiet, pastoral notes on a person — a
  visit, a prayer request, a season of care. These are **admin-only**: ministry leaders,
  even the leader of a team that person serves on, never see them.

And because non-serving members matter too, the module connects people to serving from
both directions. Members can browse an **opportunity board** and apply to any open team
themselves; and leaders or admins can **reach out first** with a warm "Invite to serve"
email that is logged, so no one falls through the cracks.

## How your team uses it

**A member's own profile and household.** When someone signs in and opens their profile,
they can fill in their birthday and address and manage their family's household card:
create one (they become its primary contact), edit the name, address, and phone, and add
or remove name-only family members like children. Leaving a household is one click. If they were the
last adult in it, or the last member with an account, the household closes for everyone:

- **Deleted:** the household entries of family members without earlier check-ins.
- **Kept:** the names of family members with earlier check-ins, those check-ins, and the household's name,
  address and phone number. They no longer appear in the member pages, the kiosk search or the exports. Accounts
  are kept too.

The website has no tool for deleting what is kept. If a family asks for that, see
[When a family asks you to delete its data](children-checkin.md#when-a-family-asks-you-to-delete-its-data).

![A member's household card on their profile](../images/public/profile-household.png)

**Finding somewhere to serve.** The **opportunity board** at `/serve/opportunities`
gathers every open place to serve onto one page: teams that are accepting applications
(with their ministry and open positions) and upcoming serving dates that still need
someone. Each one has an **Apply** button that drops the member straight into the team's
application. It is the single "where can I help?" page you can point anyone to.

![The serving opportunities board](../images/serve/opportunities.png)

**Managing a person, as an admin.** The admin people directory (`/admin/people`) gains
filters — by membership status, whether someone is serving, and whether they have a
household — so you can answer real questions like "who are our regular attenders who have
never served?" Opening a person shows the full picture: their household (assign, create,
link, set who is the primary adult), their **pastoral notes** timeline, their serving
applications, and the birthday, address, status, and joined-on date. The notes panel says
plainly on its face that leaders never see it.

![An admin's view of a person, with household and pastoral notes](../images/admin/person-detail.png)

### Keeping an adult in the household

Staff cannot remove the last adult of a household, or make them a child, while the household has
other members. Nothing is changed, and the page says what to do: add or link another adult first, or
remove the children one by one. A child without an account has **Remove** next to their name on the
page of any member with an account. A family member with earlier check-ins stays in the household for the
history, so in that case link another adult.

A person's profile can always be deleted. If only children are left, the household and its children
stay. **People** then lists it under **Households without an adult**, with the children's names, for
staff who manage people. To settle it, open the page of an adult who belongs to the household and
link them there. An adult who leaves on their own profile page closes the household, as the page says.

### CSV import for admins

Admins with full People access can open `/admin/people/import`, download the canonical
`church4christ-people-import.csv` template from
`/admin/people/import/template.csv`, select a completed UTF-8 CSV, and choose **Preview**.
You can select several files at once, such as all parts of an export. The page takes them in name
order: preview one, review it, commit it, and the next preview opens by itself. Every file keeps its
own limits, its own warnings to acknowledge, and its own atomic commit. The page stops at a file that
has an error or whose result is unknown; preview it again or skip it. Files already imported stay.
Keep the page open until the list is finished, because the selection is lost when you leave.

Use the downloaded template rather than renaming or omitting columns: the header contract
is exactly these 18 fields (the template keeps them in this order):

```csv
record_type,display_name,email,first_name,last_name,phone,language,membership_status,birthday,joined_on,address,active,household_key,household_name,household_address,household_phone,household_role,household_primary
```

The limit for each file is 256 KiB, 200 data rows, and 100 households. The two record types work
as follows:

- A `person` row creates a person profile without a sign-in. `display_name` and a valid, unique
  `email` are required. Optional values include names, phone, `language` (any
  [supported language code](../i18n.md), such as `en` or `zh`),
  `membership_status` (`visitor`, `regular`, `member`, or `inactive`), `YYYY-MM-DD` dates,
  address, and `active` (`true` or `false`). `active` marks the
  profile as current; it does not give the person a sign-in. The imported application role is always `member`.
  See [Imported people and sign-in](#imported-people-and-sign-in).
- A `dependent` row creates a name-only household member, not a person or sign-in. It
  requires `display_name` and `household_key`; person fields such as email, phone,
  language, membership status, dates, address, and active must stay blank.
- `household_key` is an import-local grouping key (`a-z`, `0-9`, `.`, `_`, or `-`, up to
  64 characters). It never identifies or attaches to an existing household. Every key
  needs a household name and at least one `person` row. Within each key there must be
  **exactly one** `person` whose `household_role` is `adult` and whose
  `household_primary` is `true`; that row is the primary contact. Other person rows use
  an explicit `adult` or `child` role and `household_primary=false`. Dependents cannot be
  primary. If household name, address, or phone is repeated on several rows for the same
  key, the non-empty values must agree.

This is deliberately a **create-only** operation. It does not update or merge people,
revive soft-deleted people, change an existing person's email, attach rows to an existing
household, grant admin/team privileges, or send email. An imported email conflicts whether
the matching existing person is live and active, inactive, or soft-deleted. A same-name
**live** household is a warning, not an attachment rule: acknowledging the warning creates
a new, separate household. Review possible duplicates before continuing.

Preview parses and preflights the CSV without writing any people, households, or
memberships. Commit does not trust the preview response: the server reparses the uploaded
file and reruns current database preflight checks before writing. Parser or email-conflict
errors block the import; warnings must be explicitly acknowledged. A repeated or stale
submission is checked again and conflicts instead of updating existing rows.

All writes are one atomic database operation on both D1 and PostgreSQL: either every
person, household, and membership is committed, or none is. The importer never chunks a
file into partial commits. On D1 the preflight queries grow with the directory and the batch with
the file; see [D1 capacity for People CSV imports](../deploy.md#d1-capacity-for-people-csv-imports)
before you import thousands of people. Pricing and limits can change, so the
current [Cloudflare D1 limits](https://developers.cloudflare.com/d1/platform/limits/) are
authoritative.

To bring people over from Planning Center with an AI agent, see
[Move people out of Planning Center](../planning-center-mcp.md). Its converter produces files in
this format. Somebody who is later deleted in Planning Center stays in People; see
[When somebody is deleted in Planning Center](member-identity.md#when-somebody-is-deleted-in-planning-center).

#### Saved source-column mappings

When another system's CSV does not use the canonical 18-column layout, an admin with full
People access can open `/admin/people/import/map`. Upload the current UTF-8 CSV, inspect its
normalized headers and row count, then select an existing profile or draft a new mapping.
Every canonical field must explicitly use one source column, an allowlisted constant, or an
empty value. The six enum fields also support explicit source-token translations. Preview
validates the current CSV without writing People data; commit reloads the saved profile,
retransforms the current CSV, and performs a fresh database preflight.

Profiles are immutable, create-only records. Exact normalized header order is part of the
contract, so renamed, reordered, added, or missing columns report header drift and require a
new profile or a corrected file. A profile stores only its name, expected headers, exhaustive
field mappings, allowlisted constants, explicit enum translations, creator, and timestamp. It
does not store upload bytes, source rows, sample values, or inferred matches. Do not put member
data in column labels because expected headers must be retained for drift detection.

The mapping source limit is 256 KiB, 200 data rows, 128 source columns, and 5,000 Unicode code
points per cell. The multipart request envelope is capped at 320 KiB, including the file and
bounded mapping configuration, and one installation can retain at most 100 profiles. After
transformation, the result still has to satisfy the canonical 18-column import contract.

Mapped import is the same **create-only** operation as canonical import. It does not merge,
update, or revive People, does not attach to an existing household, and does not elevate an
imported person beyond the safe `member` application role. Existing-email conflicts block the
operation; same-name household warnings require explicit acknowledgement and still create a
separate household. Commit is one atomic write and sends no email.

#### Imported people and sign-in

An imported person cannot sign in, whether `active` is `true` or `false`. The same is true for a person whom staff
add under **People**. The profile holds an email address that nobody has confirmed, and families often share one.

- **Sign-in** sends nothing to such an address. **Account recovery** can send a code, but the page then says only that
  the request was received. It does not open the profile.
- **Sign-up** with the same address sends a code. After the code, the page says that an email with the next step will follow.
  A super administrator then decides under [Sign-ups to check](#sign-ups-to-check). This is how an imported person gets access to
  their profile.
- **Sign-up with another address works.** It creates a separate account. The
  church then has two profiles for this person: the imported one with its household and history, and the new one, which
  can sign in. The two [cannot be merged yet](member-identity.md#merging-two-profiles-does-not-work-yet); that page says what to do instead.
  So ask people to sign up with the address that the church has, or [send them an invitation](#invite-somebody-to-sign-in).

Do not delete the imported profile to free its address: a deleted profile keeps it.

- **The church can invite the person** from the profile, see [below](#invite-somebody-to-sign-in). That is the shortest way for
  staff and helpers.

#### Invite somebody to sign in

A super administrator can let somebody from **People** sign in, whichever features are on. Nobody needs the sign-up page for it.

**When the feature People & Households is off,** the admin menu has no entry **People**. The page is still there: open `/admin/people`
on your site. Or turn the feature on in **Settings → Modules**; then the entry is in the menu.

1. Add the person under **People** with their own email address and save. Give no role yet.
2. Open the profile. Under **Security** is **Invitation to sign in**. Like changing a role, this needs a confirmation of
   your own email address in the last ten minutes; the page has the button for it.
3. Read the address, tick that it belongs to this person, and choose **Send invitation to sign in**.
4. The person opens the link in the email and presses **Confirm and sign in**. Opening the link alone changes nothing.
5. Now give the role or the rights, in the profile or under **Campuses**.

The link works once, for seven days. **Send again** makes the earlier link invalid, and **Withdraw invitation** ends it. The
site allows as many invitations in a short time as sign-in emails, see [Fraud safeguards](member-identity.md#fraud-safeguards):
about twelve from one browser in 15 minutes. To invite more people, wait and go on later.

**Who cannot be invited.** The page gives the reason and says what to do first:

- a profile with an application role above member, with admin areas or finance access, in any campus, also in a membership that has ended,
- somebody who leads a team, group, ministry, fellowship, course or event, or has open follow-up tasks; a role that has ended does
  not count, but the coordinator of an archived community does,
- the default assignee of a workflow template, because it gives them new tasks. **Workflows** shows the assignee of each
  template, for the campus and for each community: choose **Pause** there, and **Enable** after the person has confirmed. A
  template in a closed campus, in an archived community, or in a campus without Groups counts as well, because it can be used
  again later: open the campus or the community, or switch Groups on, and pause it,
- a child or a person under 18,
- a profile that is not active, has no usable address, or is in no open campus,
- an address that several profiles use, that another account has confirmed, or that was used for an account recovery,
- a profile or an address with an open account recovery, or with a sign-up that waits under [Sign-ups to check](#sign-ups-to-check).

If the person had follow-up tasks before, the page says so. After the confirmation they see them under **My follow-up tasks**,
with the names of the people they are about and the notes.

Rights come after the confirmation because a mistyped address would otherwise give them to a stranger. All of this is
checked again when the person presses the button: somebody who got a role in between cannot use the link until the
role is removed.

**Shared family addresses.** If the person is in a household with others, or a household uses the same address, the page names
it. Ask the person, then confirm that they read this mailbox and may sign in with it. Everybody who reads it can then sign in as this
person. An own address is better.

**What ends an invitation.** Changing the address, switching the profile off, deleting or merging it, an account recovery, and a
sign-up with the same address. After that only a new invitation helps. Correcting the name does not end it.

**What stops the link for a while.** A role, a right or something to lead, a workflow template with this person as the default
assignee, a birthday under 18, a household that was not confirmed when the invitation was sent, a campus that was closed or that the person left, and a sender who is no super administrator any more. The profile then says that
the link does not work at the moment. If you undo the change within the seven days, the same link works again; to be sure that it
does not, withdraw the invitation.

A link that does not work always shows the same page and never says why.

**A mistyped address.** As long as nobody has confirmed the address, **Correct the email address** replaces it. The new address must be
free: no profile may have it or have had it. This also works for a profile without a usable address, for example with the
placeholder after **Different person**; then the earlier address can no longer be put back. The old address stays known as one that this profile used earlier, so a sign-up with it
still waits for a decision.

**Without an email provider**, or a setting that it needs, the page says that the site cannot send invitations. If the
provider refuses the email, the page says so, and the link is not valid. On your own computer, `npm run dev` prints the email with its link in the terminal.

#### Sign-ups to check

**People → Sign-ups to check** lists people who confirmed an email address that the church already knows: a profile uses it or
used it before, or a household or a Planning Center record has it. Only super administrators see the page, and a decision needs
a confirmation of their own email address in the last ten minutes. Several requests from one address are one row and get one
decision. Event registrations and gifts are not in the list, because they do not ask for an account.

Ask the person first, for example by phone. The same name or address proves nothing: families share addresses, and old
addresses are given to new people. When a family shares an address, whoever reads that mailbox also sees the event registrations
that were made with it after the account confirmed the address.

The page shows what each profile holds. Look at these points before you choose **Same person**, because it cannot be taken back:

- **Inactive.** Staff switched this profile off. Find out why first: the decision makes it active again, and the person can
  sign in. A profile that was only made from a visitor card or a group is not marked.
- **Manages the household.** The person can change the other members and sees the gifts of the whole household.
- **Follow-up tasks.** The person sees their own tasks under **My follow-up tasks**, also completed ones, with the names of the
  people they are about and the notes.
- **No birthday is stored.** Make sure that this is an adult.

If the profile is switched off, or its membership ends, while the page is open, nothing is stored and the page asks you to check again.

| Decision | What happens |
| --- | --- |
| **Same person** | The person can sign in and sees everything in the profile: household, children, gifts and registrations. The confirmed address becomes the address of the profile; another address stays on it as a contact. An ended membership in the campus of the request becomes active again. This decision cannot be taken back. |
| **Different person: new account** | The person gets a new, empty account. The profile keeps everything else but loses the address, and shows a placeholder address that no email reaches. |
| **Decline** | No account is made. The email asks the person to use their own address or to contact the church office. |
| **Close and ask to sign up again** | Offered when nothing uses the address any more. The email has a link to start again. Without Groups and Serving, or when the campus is closed, it asks the person to contact the church office. |
| **Add the campus to the account** | Offered when the address has an account, but not in the campus where the person signed up. The account becomes an ordinary member there, without any rights, also when an earlier membership there was made inactive. Not possible while the person still leads something or has an open follow-up task there, or while the profile has rights and the campus is the main campus: remove them first. Without this decision only **Decline** is left. |
| **Close** | Offered when the address has an account by now that works in this campus. No email is sent. |

After the first two decisions and after **Add the campus to the account**, volunteer applications that came with the newest name go to their teams.

**Requests from several campuses.** Under **All campuses** one decision closes the requests of all campuses. The person can then
sign in in every campus that was asked for with the newest name. A request with another name adds no campus.

**Not possible now.** The page says why, and what to do:

- **Same person** needs exactly one profile that is not deleted or merged. A profile with admin or finance rights, or whose
  person leads something, must lose that role first; give it again afterwards. Deleted teams and groups do not count.
  Rights can also belong to a membership in another campus, even an ended one: remove those under **Campus management**.
- **Same person** also needs every open follow-up task of the profile to be given to somebody else first, under **Workflows** of
  its campus. Completed tasks and templates with this person as default assignee are only shown.
- **Same person** and **Different person** are refused when the profile has a confirmed email address or an open account
  recovery. A confirmed address means that the owner can sign in with it. If that profile is not active, set it to
  active when it is the same person. If it was deleted, neither it nor the address can be used again: decline.
- **Same person** is refused for a child: the household role is **Child**, or the birthday is less than 18 years ago. A
  parent who uses the address gets a new account.
- An address that an account recovery has reserved stays reserved until the recovery ends. After a successful recovery no
  other account can have it: decline, and ask for another address.
- After a large change, for example an import, the page can say that the directory is still being prepared. A profile with the
  address could then be missing, so no decision is offered. Reload the page; each time it gets further.
- When more than ten profiles use the address, decline and ask for another address.
- A profile or an account of another campus is decided under **All campuses**.

**Putting an address back.** Open the decision under **Recently decided**. This works while nothing belongs to the new account
(an event registration that only has the same address does not count):
it is closed, and the earlier profile has its address again. Later the address stays with the new account.

Every decision is in the identity audit history, with the numbers of the profile and the address but not the address itself.
For **Same person** it also keeps whether the profile was active and could sign in before.

### Portable CSV exports for admins

Admins with full People access can open `/admin/people/export` from the People directory.
The server takes a read snapshot and prepares numbered UTF-8 CSV downloads that use the
same exact 18-field header as the importer:

```csv
record_type,display_name,email,first_name,last_name,phone,language,membership_status,birthday,joined_on,address,active,household_key,household_name,household_address,household_phone,household_role,household_primary
```

Each part is limited to 200 data rows, 100 households, and 256 KiB including the header.
One export can contain at most 300 parts, 30,000 data rows (people and name-only dependents
together), and 16 MiB of CSV, from at most 8 MiB of stored text. That covers a church of 20,000
people. The limits exist because the server builds and checks the whole export in memory for each
request: at 20,000 people that took about 0.5 seconds of CPU time and about 70 MB of memory in a
local measurement, and a Worker has 128 MB. Choose **Download all parts (ZIP)** when there is more
than one part. It builds the export once, and all its parts come from the same moment; parts
downloaded one by one each read the directory again, so a change in between can move a person to a
part you already saved. A
household is atomic and is never split between parts. If a single household cannot fit, a
household has no live adult primary, or another bounded integrity or portability check
fails, discovery reports `repair_required` and emits no partial CSV. Cells beginning with
a spreadsheet formula prefix receive a leading apostrophe through the shared CSV safety
encoder. Canonical and mapped import remove that one apostrophe when `=`, `+`, `-`, or `@`
follows it, so an unchanged file stores the original text, such as a phone number that
starts with `+`.

The standard export contains current live records for active and inactive people, their
live household membership, and live name-only dependents. It deliberately excludes
pastoral notes, application roles, admin permissions, security/session data, and internal IDs.
D1 reads it as one four-query transactional snapshot; PostgreSQL reads the same four
projections in a repeatable-read transaction. Every download is private, `no-store`, and
requires either full People-area permission or super-admin access.

Export and import are portable, but the importer remains **create-only**. Exported email
addresses collide with their source installation, so an exported part can be imported
without conflicts only into a clean target (or after an operator has separately resolved
every collision). Import does not merge, restore, or update records.

Pastoral notes use a separate sensitive flow at `/admin/people/export-notes`. It is
super-admin only, requires an explicit `EXPORT PASTORAL NOTES` acknowledgement, and emits
the exact columns:

```csv
person_ref,person_email,author_attribution,body,created_at
```

The notes export includes at most 5,000 notes, all live and attached to live subjects, and
at most 5,000 live People in its bounded ordering projection and 10 MiB total. It uses the
subject's current email for operator matching and preserves the historical
author-attribution text even if that account changed or was removed. `person_ref` follows
canonical People order while remaining notes-local; it is a file-local label only, not a
database foreign key or a join key for another export. Only People who actually have
exported notes receive a reference, so their notes-local numbers have no gaps.
There is no notes importer in this release.

A successful notes POST appends one `audit_events` record with the actor, time, action kind,
and numeric counts for people and notes. The audit event contains no email, note body,
filename, or CSV content. If the audit append fails, the request fails closed and returns no
CSV. The confirmation GET only renders the warning and performs neither a notes read nor an
audit write. On D1, notes generation uses a three-query snapshot plus one audit insert;
PostgreSQL uses the equivalent repeatable-read snapshot and audit insert.

**Reaching out.** From a person's page, an admin (or a team leader, from their own leader
view) can click **Invite to serve**, pick a team, and send a warm, localized email
inviting that person to apply. Admins can invite active people to any team of their campus; a leader can invite to
teams they lead, when the page of that team suggests the person. The result is honest: you see
**"Invitation sent"** when it went, or the reason why it was not sent, for example that the person
has no email on file or is already in the team. [Who can be added to a
team](volunteer-serve.md#how-your-team-uses-it) explains the details. Every invite is logged, so outreach is a record, not a guess.
On a team's page, the team leader has the same button next to each suggested volunteer. The site sends the
email, so the leader does not need the address.

**Who sees what.** The privacy rules are firm and worth stating for your team:

- **Pastoral notes** are admin-only. Leaders never see them.
- **Birthday, address, and household details** are visible to the person themselves and to
  admins. A ministry leader looking at someone's profile sees only what they need for
  scheduling — teams, serving history, and blockout dates — and nothing household-related.
- **Email and phone** on that profile are shown to a leader only for active people they work with: members of a
  team they lead now, and people with a pending application or an upcoming assignment there that was not declined.
  Administrators see them for everybody, as in the member directory.
- **Children** (name-only entries) never appear on any public or leader page. They show
  only to admins and to the adults of their own household.
- The **directory** stays admin-only, as it always has.

## How it fits together

A household groups adults (who each have an account) with name-only children (who don't).
Every person moves along the visitor-to-member journey, with pastoral notes kept for admins
only. And members reach serving two ways — they find the opportunity board and apply, or a
leader reaches out first with a logged invite.

![People, households, the membership journey, and the two paths into serving](../images/diagrams/people-households.svg)

## For developers

- **Schema:** migration `migrations/0003_people.sql` adds the member fields to `people`
  (`birthday`, `address`, `membership_status` with a four-value `CHECK`, `joined_on`) and
  the new `households`, `household_members`, and `person_notes` tables. Dependents are
  **name-only rows** (`household_members.person_id IS NULL`) — `people.email` stays
  `NOT NULL` because it is the auth key; partial unique indexes enforce one household per
  real person.
- **Export audit schema:** forward migration `migrations/0011_people_exports.sql` (with
  `migrations-supabase/0011_people_exports.sql` parity) creates the PII-free
  `audit_events` table and its actor/time index.
- **Import mapping schema:** forward migration `migrations/0012_people_import_mappings.sql`
  (with `migrations-supabase/0012_people_import_mappings.sql` parity) creates the bounded,
  immutable `people_import_mappings` profile table. Uploaded rows and sample values are not
  persisted.
- **Data libraries:** `src/lib/householdDb.ts` (create/edit, add/remove dependents, link
  real people, leave — with the one-household-per-person and adults-only rules),
  `src/lib/notesDb.ts` (pastoral notes; soft-deleted, and it does **no** authorization
  itself — every function assumes the calling page has already gated to an admin), and
  `src/lib/opportunityDb.ts` (`listApplicationTeams`, `listOpportunitySlots` — the board
  aggregation). Person fields persist through `savePerson` in `src/lib/adminDb.ts`.
- **Form parsing:** `parsePersonForm` (admin-only fields gated behind its `admin` option so
  a self-service save can never set status/joined-on) and `parseHouseholdForm` in
  `src/lib/validate.ts`.
- **Privacy rules live in the pages, not the libs.** Notes render only in
  `src/pages/admin/people/[id].astro`; the leader-facing `src/pages/[locale]/profile/[id].astro`
  deliberately exposes teams, serving history, and blockout dates (reasons nulled for
  non-admins) and never notes, birthday, address, or household. `leaderMayContact` in
  `src/lib/teamDb.ts` decides for whom a leader sees email and phone. Self-service household
  mutations in `src/pages/[locale]/profile.astro` pass `isAdmin=false` so the lib re-verifies
  the actor is an adult of the target household.
- **Outreach email:** `sendServeInvite` in `src/lib/notify.ts` (best-effort, logged to
  `email_log` as kind `outreach`); templated via the `invite.email.*` dictionary keys.
- **Module gating:** the pre-existing `/profile` and `/admin/people` surfaces remain core
  routes, and the board stays under the `serve` module. The exact
  `/admin/people/import`, `/admin/people/import/map`, `/admin/people/export`,
  `/admin/people/export.csv`, `/admin/people/export.zip`, and `/admin/people/export-notes` routes
  belong to the `people` module. Canonical or mapped import and standard export require the full People admin area;
  notes export requires a super admin. Each
  other added panel checks
  `Astro.locals.modules.has('people')`. The invite button for suggested volunteers on a team's page belongs to
  the `serve` module and stays when People is off. Turning the module off hides the depth without
  404-ing the core directory or sign-in. See [Modules](modules.md).
- **Tests:** `test/schema.people.test.ts`, `test/householdDb.test.ts`,
  `test/notesDb.test.ts`, `test/opportunityDb.test.ts`, `test/adminDb.people.test.ts`, and
  the `parsePersonForm`/`parseHouseholdForm` cases in `test/validate.test.ts`; end-to-end
  coverage in `test/e2e/people-admin.e2e.test.ts` and the household/board/privacy
  assertions in `test/e2e/volunteer.e2e.test.ts`.
- **CSV import:** `src/lib/peopleImport.ts` owns the exact header and pure validation
  contract; `src/lib/peopleImportDb.ts` owns create-only preflight and atomic persistence.
  The `/admin/people/import` routes repeat People-module and full-area authorization,
  return only bounded issue metadata, and never include uploaded cell values in errors.
- **Source-column mapping:** `src/lib/peopleImportMapping.ts` owns source inspection,
  contract snapshots, header-drift checks, and canonical transformation;
  `src/lib/peopleImportMappingDb.ts` owns immutable profile persistence. The
  `/admin/people/import/map` routes treat the saved profile and current upload as authority,
  then reuse the canonical validator, preflight, and atomic commit path.
- **CSV export:** `src/lib/peopleExport.ts` validates and partitions the canonical export;
  `src/lib/peopleExportDb.ts` loads bounded D1/PostgreSQL snapshots;
  `src/lib/pastoralNotesExport.ts` owns the separate notes format; and
  `src/lib/auditDb.ts` appends the deliberately PII-free audit event. Route and built-worker
  coverage verifies module, permission, snapshot, download, privacy, and fail-closed audit
  behavior on both database backends.
