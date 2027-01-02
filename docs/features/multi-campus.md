# Multiple campuses on one backend

Church4Christ can run several campuses on one shared D1 or Supabase/Postgres backend. Each
request resolves one campus before authorization and data access. Feature rows, settings,
enabled modules, and administrative grants are then limited to that campus.

This is a core tenancy capability rather than another optional feature toggle: each campus
can choose from the installation's available modules while keeping its operational records
and campus-specific admin roles separate.

The existing `super_admin` account flag is the **master-admin** boundary. Only a master admin can select **All campuses**,
create campuses, assign campus memberships, and inspect the
combined backend. No other role can enter all-campus mode. An ordinary user, editor, finance
helper, or campus admin can select only a campus where they have an active membership.

![Campus management showing campus creation, switching, and the start of campus-local role controls](../images/admin/campuses-overview.png)

## At a glance

| Person | What they can see and manage |
|---|---|
| Master admin | Every campus, the **All campuses** combined view, campus creation, memberships, and campus feature controls. |
| Campus admin | Only active campuses where they have a membership, with the role and admin-area grants assigned there. |
| Editor, finance helper, or member | Only their active campus memberships and the features allowed by their campus-local permissions. |
| Public visitor | The requested active campus, or the installation's default campus when none is selected. |

## Administration

Master admins use **Admin → Campuses** to:

- create a campus with a stable URL/cookie slug;
- add or update a person's campus membership;
- assign that campus's `member`, `editor`, or `admin` role;
- grant finance and bounded admin-area access for that campus; and
- enable or disable modules for that campus.

![Assigning a person a campus-local role, finance access, and bounded admin areas](../images/admin/campus-roles.png)

A single person can therefore be an administrator at one campus, an editor at another, and
an ordinary member at a third. Master-admin status is global and deliberately cannot be
granted from this page. Saving a membership needs a confirmation of your own email address in the last ten minutes, as changing
a role in a profile does. Without it the page shows a button to confirm instead of the form.

Campus module controls can only narrow the backend-wide module set. They cannot enable a
Supabase-only module on D1 or override a module disabled globally. The selector in the admin
shell changes campus through the same-origin `POST /campus/switch` endpoint. Its cookie is
HTTP-only, SameSite=Lax, and the redirect target is restricted to the current origin.

## Data boundary

`people` remains the shared sign-in identity table so one email can belong to more than one
campus. Authority lives in `campus_memberships`: role, active status, finance access, and
admin-area grants are all campus-local. A newly created identity records its home campus and
is attached to it by a database trigger in the same transaction.

All feature-owned tables carry a non-null `campus_id`. Middleware wraps the request database
with `src/lib/campusScope.ts`, which injects the selected campus into inserts and limits
reads, updates, and deletes. People reads join through active campus membership. The flat
settings API is transparently mapped to `campus_settings`; themes, identity text, navigation,
and other settings can therefore differ by campus. The Giving, Registration,
member-portal, and private Stripe operation tables use the same boundary.

The statuses and form fields of [newcomer cards](newcomers.md#several-campuses) are one exception:
every campus uses the same ones, and only master admins change them. The cards stay in their campus.
The [prayers of the member portal](member-portal.md#share-and-moderate-prayers-by-scope) are the other: a prayer shows the name of
its author even if the author is not a member of the campus, and authors see and can delete their own private prayers whichever campus is selected.

The default `main` campus preserves an existing installation. Migration `0027_multi_campus`
backfills all existing feature rows, users, permissions, and settings to campus 1; campuses
without explicit module rows inherit the backend-wide module set. Existing APIs that edit
the legacy permission columns keep the default-campus membership synchronized.

## Request resolution

The `campus` query parameter takes precedence over the `c4c_campus` cookie. Anonymous public
requests may use any active campus and otherwise fall back to the active default campus.
Authenticated non-master users must have an active membership in the requested campus;
unauthorized selection returns 403. Only a master admin may request the reserved `all` value.

Links in emails that need no session are the exception, because they are opened in any browser.
Where the selected campus or the signed-in person would be refused, such a link opens as for
somebody who is signed out, for that one request, and the cookies stay as they are. The link to
answer a serving date, the attendance link and the link that stops an account recovery find their campus through the
code in the address. Sign-in, sign-up and account recovery links, calendar addresses, private registration links, invitations to
serve and pledge campaigns name it with `campus=`; `src/lib/linkCampus.ts` has the list. Most links to
pages behind a sign-in name their campus too; the weekly digest does not, because it can list dates of several.

Under **Campuses → Links in emails**, a super administrator of a church with several campuses chooses what
happens when the person who is signed in has no access to the campus that such a link names:

- **Open it as for somebody who is signed out.** This is the default, and applies when nothing was chosen.
- **Do not open it, and explain how to go on.** The page answers 403 and offers to sign out or to go on in one of the
  person's own campuses. It names neither the campus of the link, nor the person, nor what the link is for. Calendar
  programs and scripts get the word `Forbidden`. A form is refused in the same way, and nothing is saved.

Visitors who are signed out and super administrators have access to every open campus, so the choice never refuses them. The three
links that find their campus through a code always open. The choice applies to the whole church
(setting `campus.email_links`: `open` or `refuse`).

The same page, with its own words, answers a signed-in person whose browser remembers a campus that the person may not
open, on every address that names no campus. A form sent in this state is refused too, and nothing is saved. Signing out and
choosing another campus work in this state. Signing out keeps the selected campus; a campus that was refused is replaced by the
person's own, and All campuses is forgotten.

### Signing in

A sign-in email is sent whenever the address belongs to an active account with a membership in an open campus, whichever
campus is selected in the browser. Its link opens the selected campus if the person may open it, and otherwise one of their own, the default
campus first. Super administrators may open every open campus, but also need a membership in one to sign in. If the browser
remembers no campus, or one that the person may not open, signing in remembers the campus of the link. A super administrator without
a remembered campus continues under All campuses.

- The page gives the same answer for every address: unknown, switched off, without an open campus, or of another campus. Only the email names a
  campus, and it goes to the owner of the address. It is listed under the emails of a campus where that person is a member, which for a
  super administrator can be another one than the campus of the link.
- The limits on these emails and on emailed codes count for the whole church: within 15 minutes 3 requests for an address, of which at most
  2 for codes that need no sign-in, 20 for a network address and 12 for a browser. Campuses that share one internet connection
  share its 20 requests.
- Wrong codes have a daily limit for the whole church, see [Fraud safeguards](member-identity.md#fraud-safeguards). Sign-in links keep
  working when it is reached.
- Only the newest sign-in link works, also when an earlier one was for another campus.
- An account recovery that is asked for in another campus is linked to the account too. The request stays in the campus where it was
  made, and only super administrators see it. The notices to the owner of the account are listed under the emails of a campus of that person.
- While All campuses is selected, a sign-up or an account recovery counts as one of the default campus.
- Signing out ends the sessions on every device, also for a person without an open campus.
- A super administrator who confirms the own address, or changes it, does so through a campus of their own, also while All campuses or a
  campus without a membership is selected.
- A sign-up with the address of an account of another campus still waits under **People → Sign-ups to check**, where a super
  administrator can add the campus.

Master admins default to all-campus mode. They can deliberately switch into one campus to
preview exactly what that campus sees. This is the only unscoped application context.

For day-to-day work, the admin shell posts campus changes to `/campus/switch` and then keeps
the selected campus in an HTTP-only cookie. Switching changes the authorization context,
effective modules, settings, theme, and database scope together; it is not just a visual
filter.

The cookie is shared by every tab of the browser, so a staff page can stay open after another
campus was chosen. Such a page does not save. Middleware adds the page's campus to every POST
form and to `<meta name="page_campus">`, and refuses a change whose value is missing or is not
the campus selected now. Nothing is written, and the person sees what they had typed. Page
scripts send the value with `staffFetch()` from `src/lib/pageCampusClient.ts`. The value only
guards against mistakes; the session, membership, and route checks decide access.
`test/node/pageCampusCoverage.test.ts` fails when a new staff page or script is outside this check.

#### What depends on the browser

The check above runs on the server and needs nothing from the browser. One case cannot be seen
there. After Back, the browser loads the page again, now for the campus that is selected, but puts
back what was typed for the earlier campus. A small script in the head of every staff page handles
this: it keeps the campus of the page in the browser's history entry (`history.state`). When the
page comes back for another campus, it is opened afresh without the old input, and stays hidden
until then. While the campus is the same, Back keeps what was typed.

- **Without JavaScript this protection is missing.** After Back, check the campus and every field
  before you save, or open the page from the menu.
- **Tested in Chrome** (`npm run test:browser`, also in CI): Back after a refused save, Back after
  following a link, a jump inside the page, and fields inside and outside a form. Safari,
  Firefox and phones were not tested. The script uses only standard browser functions.
- **Reload:** Chrome itself brings back no typed text. For browsers that do, the script applies.
- **An empty page:** if loading is stopped just when the page is opened afresh, it stays empty and
  nothing can be saved. Reload it.
- **Tabs restored after closing the browser** were checked by hand in Chrome, not by the automated
  test: without the script the old input returns, with it the page is clean. Duplicated tabs carry
  the same history entry but were not tested.
- **A page that the browser kept whole in memory** (the back/forward cache) is still the old page,
  and the server refuses it like any other open page.
- `autocomplete="off"` on the forms was tried instead. In Chrome it left fields outside a form
  filled in, and it also threw away typed text while the campus had not changed.

A script that writes `history.state` on a staff page must keep what is already in it.

## Deployment and verification

Apply `migrations/0027_multi_campus.sql` on D1 or the matching
`migrations-supabase/0027_multi_campus.sql` on Supabase/Postgres before deploying this code.
Take and verify a backup first, rehearse the upgrade in staging, and follow
[`docs/upgrade.md`](../upgrade.md). The migration is forward-only.

After deployment, verify at least two campuses with different settings and feature records,
one campus admin restricted to each campus, one person belonging to both campuses with
different roles, and one master admin in all-campus mode.
