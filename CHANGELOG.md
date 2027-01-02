# Changelog

This file records changes that affect churches, nonprofit operators, implementers, and
maintainers. Version 1.0.0 is the initial open-source release; upgrade notes are part of the
change contract, so read the relevant entries before moving an installation forward.

Earlier development history is intentionally not reconstructed as releases. The source
package remains private because Church4Christ is distributed from this repository rather
than published to npm.

## [Unreleased]

Upgrading from 1.9.5: see [Unreleased changes after 1.9.5](docs/upgrade.md#unreleased-changes-after-195).

### Fixed

- **A dispute of an event payment is recorded also when Stripe reports it first.** The message now waits until the payment is recorded on
  the registration, as for gifts. If that does not happen within about a day and a half, it is listed as failed and can be replayed. Operator impact: no database
  migration. Messages that 1.9.5 or an earlier version ignored still need a replay; see the [upgrade notes](docs/upgrade.md#disputes-of-event-payments).
- **The giving ledger names the donor of every gift.** It showed a dash, or only the name typed for an online gift, when the profile was removed or is not in the selected campus. The
  export, the failed statements and the gifts of a household had no name when the profile is not in the selected campus, and the history of a registration
  did not name such staff. Only the name is shown. Operator impact: none.
- **Gifts count for a pledge also when the donor is not in the selected campus.** They are matched by the email address of the donor's profile, or else by
  the address on the gift. Operator impact: a pledge can show more received than before, and in rare cases an online gift moves from one pledge to another.
- **Refunds and disputes of another site on the same Stripe account are ignored.** Before, a refund for a registration of the other site
  ended as failed. Operator impact: none.

### Documentation

- The READMEs of the focused editions say who can invite staff, how to reach **People** when its menu entry is missing, what an administrator can open, and how to avoid a second
  profile for a group member. The setup guide and the guide to the public website name all 13 languages, and the latter says which text a page of the page builder shows.
  Operator impact: none.
- The [giving guide](docs/features/giving.md) says which donors get no annual statement by email. Operator impact: compare the ledger with the members of the campus before you queue
  statements.

## [1.9.5] - 2027-01-02

Operator impact: one migration, D1 `0062_signin_invitations.sql` or Supabase `0056_signin_invitations.sql`. Apply it before you deploy. Churches that have or had
several campuses correct earlier event forms before anybody edits them, and churches that take payments for events look once through registrations that were cancelled
while somebody paid. Every step is in [Upgrading 1.9.4 to 1.9.5](docs/upgrade.md#upgrading-194-to-195). In plain English:
[release notes](docs/releases/v1.9.5.md).

### Added

- **Invite somebody to sign in from their profile.** A super administrator adds a person under **People** and sends an invitation. The
  person opens the link, presses the button, and can sign in as an ordinary member; roles and rights come after that. It works
  with every set of features, also without Groups. The link works once, for seven days, and can be sent again or withdrawn. A profile that
  already has rights or leads something is refused, with the reason and what to do. So is the default assignee of a workflow template;
  **Workflows** now shows who that is. An address that nobody has confirmed, or that cannot get any email, can be corrected on the same page. The texts were translated with AI help in the languages other than English and Chinese. Operator impact: one migration,
  D1 `0062_signin_invitations.sql` or Supabase `0056_signin_invitations.sql`; apply it before you deploy. See the
  [upgrade notes](docs/upgrade.md#invitations-to-sign-in) and the
  [guide](docs/features/people-households.md#invite-somebody-to-sign-in).

### Changed

- **Campus roles ask for a recent confirmation.** Saving a membership under **Campuses** now needs a confirmation of the super
  administrator's own email address in the last ten minutes, as changing a role in a profile already does. Operator impact: no setting.
- **Setup gives rights only to somebody who can sign in.** `--promote-existing-admin` checks this first and gives no rights if the
  person cannot sign in; the message names the next step. Operator impact: no migration. Rights from earlier runs stay, see the
  [deployment guide](docs/deploy.md) and the [upgrade notes](docs/upgrade.md#invitations-to-sign-in).

### Fixed

- **The email after "Close and ask to sign up again" leads to a page that exists.** Without Groups, a campus has no sign-up page. The
  email then links to the application to serve, or asks the person to contact the church office if Serving is off as well or the campus is closed.
- **The deployment guide describes a second setup run correctly.** Running setup again with another administrator address creates a further
  super administrator if nobody has that address yet; it never confirms the address of an existing profile.
- **Guests can also finish paid events and one-time gifts with an address that the church already has.** Before, the page said that the code was right
  and asked the guest to contact the church office. For a paid event the guest now pays at Stripe as usual, and the registration is stored without an
  account or a link to the known person. Operator impact: no database migration. The
  [upgrade notes](docs/upgrade.md#payments-for-events-and-gifts) have a query that counts earlier tries.
- **One-time gifts from guests whose address the church already has go through.** The gift is stored without a person, so no
  account shows it, and it is on no annual statement. The donor reads this on the payment page and after the payment. Finance staff can
  filter the ledger for gifts **Without a person** before they send the statements; see the [giving guide](docs/features/giving.md).
- **Registrations that are stored under another campus than their event count for it.** Up to 1.9.3, registrations of guests who confirmed their
  address with a code were stored under the main campus, and up to 1.9.4 also those added with **All campuses** selected. They now count for the limits of their event for everybody who registers, move up
  from the waitlist in their order, and their private links open. Operator impact: no database migration. Churches that have or had several campuses can correct
  them; see the [upgrade notes](docs/upgrade.md#registrations-stored-under-another-campus).
- **Cancelling a registration while somebody pays.** The site now closes the payment page at Stripe first. If the payment was already
  made, or Stripe does not answer, the registration is not cancelled and the page says so. A payment that still arrives afterwards is always recorded: the
  registration gets its place back with its people if the place is free. Otherwise it is listed as **Paid, but no place** for registration
  staff and for finance staff, who decide; nothing is refunded automatically. Earlier cancellations should be looked through once; see the
  [upgrade notes](docs/upgrade.md#payments-for-events-and-gifts) and the [registration guide](docs/features/registration.md#cancelling-while-somebody-pays). The new texts were translated with AI help in the
  languages other than English and Chinese. Operator impact: no database migration.
- **People hear when a payment and a place do not come together.** After paying, the page says that the confirmation comes by email as soon
  as the payment is confirmed. When a bank payment fails, or a payment arrives and there is no place any more, the person gets one email.
  A confirmation of a paid registration that could not be sent is sent later. Two days after a sign-up, staff can
  cancel a pending registration also when Stripe does not answer, but not when Stripe has said that a bank payment was sent. The new texts were translated with AI help in the languages other than English and Chinese.
  Operator impact: no database migration; earlier registrations get no email.
- **Free places go to the waitlist at once.** The place is given in the same step in which it becomes free, also when a payment page
  expires or is refused, but not when the event is over. When the email about the new place could not be sent, the site sends it later. Operator impact: none.
- **The price is checked again when the place is stored.** If it changed while a guest entered the code, the page asks the guest to fill in the
  form again. When the database does not answer, the page says to try the same code again. Operator impact: none.
- **Payments, refunds and disputes of gifts are recorded in any order.** They are recorded also while the module is switched off, and a
  refund or dispute that Stripe reports before its gift is kept until the gift is there. If the name of a fund changes after an answer from Stripe was lost,
  the page asks the donor to contact the church office before trying again. A dispute that is closed stays closed when the message that
  opened it comes later. A lost dispute of a registration payment counts as returned money. It is missing if Stripe reports it before
  the payment is recorded; then finance staff replay its message, see the [known limits](docs/features/registration.md#cancelling-while-somebody-pays). Operator impact: none.
- **The event overview counts only money that came in.** Cancelled registrations that were never paid no longer count as collected.
  Operator impact: none.
- **Registrations and event forms stay in the campus of their event under All campuses.** What staff add or change there is stored in the
  campus of the event, also texts, questions, ticket types and copies of an event. Operator impact: no database migration. Churches with several
  campuses check earlier event forms once, before they edit them; see the [upgrade notes](docs/upgrade.md#event-forms-stored-under-another-campus).

## [1.9.4] - 2027-01-01

Upgrading from 1.9.3: see [Upgrading 1.9.3 to 1.9.4](docs/upgrade.md#upgrading-193-to-194).
**Every church should update soon:** sign-in, sign-up and registration for free events work for people whom the church already knows, and
this version has stronger safeguards for emailed codes, sign-in, account recovery and permissions. There is one new database migration, D1
`0061_pt_br_locale.sql` or Supabase `0055_pt_br_locale.sql`. Apply it, **deploy right after it**, let nobody edit content in between, and reload
open admin pages afterwards. Super administrators then look at **People → Sign-ups to check**. Churches with several campuses run the queries
in the upgrade notes. Read [the upgrade notes](docs/upgrade.md#upgrading-193-to-194) before going back to an earlier version.

### Added

- **Sign-ups to check.** When a person confirms an email address that a profile, a household or a Planning Center record already
  has, a super administrator now decides under **People → Sign-ups to check**: the same person, a different person with a new
  account, or decline. An account of another campus can be added to the campus where the person signed up. The page shows
  what each profile holds, says why a decision is not possible and what to do then, and the person gets an email. An address
  given to a different person can be put back while the new account is empty. Decisions need
  a recent confirmation of the administrator's own email address. Operator impact: no database migration; sign-ups that were already
  waiting appear in the list, but not event registrations or gifts. See the [upgrade notes](docs/upgrade.md#sign-ups-to-check).
- **Choose what links in emails do when somebody of another campus is signed in.** In a church with several campuses, links for
  sign-in, sign-up, account recovery, calendars, managing a registration, invitations to serve and pledge campaigns open as for somebody
  who is signed out when the person who is signed in does not belong to their campus. Under **Campuses → Links in emails**, a super
  administrator can choose instead to refuse them; the page then says why and offers to sign out or to go on in another campus.
  Links that answer a serving date, take attendance or stop an account recovery always open. The new texts were translated with
  AI help in the languages other than English and Chinese. Operator impact: no database migration, and nothing to do to keep the default.

### Changed

- **Brazilian and European Portuguese are now two languages.** `pt` meant Brazilian Portuguese until now. It is now `pt-BR`, and `pt` is
  European Portuguese, the 13th interface language. Churches that offer Portuguese keep their Brazilian texts and settings: a migration moves
  everything that was saved, and old `/pt/` addresses, private links, sign-in links and open forms still arrive. European
  Portuguese is off until an administrator turns it on. It is an AI-assisted first version and needs a native speaker's review.
  In Brazilian Portuguese a church location is now an "unidade", Learning is "Cursos", a prayer sheet is a "lista de pedidos de
  oração", a donor is a "doador", and the pickup code is the "código para buscar a criança". Lists of languages, such as the one in the
  profile, now show each language's own name. A native speaker reviewed the Brazilian glossary and parts of the interface (#146). Operator impact: apply D1 migration `0061_pt_br_locale.sql` or Supabase migration
  `0055_pt_br_locale.sql`, **deploy right after it**, and do not edit content in between. In import files `pt` now means European
  Portuguese. See the [upgrade notes](docs/upgrade.md#portuguese-becomes-two-languages).
- **Limits for sign-in emails and codes.** An address gets up to three of these emails within 15 minutes, and up to two
  of them can be codes for a sign-up, a recovery or a guest. After too many wrong codes, codes
  stop working until the next day (UTC); the page says so, and sign-in links keep working. Only the newest sign-in link works. The new text was translated with AI help in the languages other than English and Chinese. Operator impact: no database migration and no setting.
  Campuses that share one internet connection share its 20 requests within 15 minutes. See
  [fraud safeguards](docs/features/member-identity.md#fraud-safeguards).
- **A registration that is linked to a person belongs to that person only.** **My events**, the page of one registration,
  the personal calendar and its feed, and the event prayers go by the linked person. A registration
  without a linked person, such as one that staff entered or one of a guest whose address the church already had, is shown to
  the account that had its address when it was made. Such a guest who gets an account later does not see it there and uses the private link. A
  note under **My events** says how to reach any other one. A declined registration no longer counts for the event prayers.
  Whoever signed up several people keeps access to all of them, and the
  private links in emails work as before. Operator impact: no database migration and no setting; see the
  [upgrade notes](docs/upgrade.md#registrations-under-my-events).

### Fixed

- **The sign-in email arrives whichever campus is selected.** In a church with several campuses, the page said that an email was on its
  way, but none was sent when the browser had no campus of the person selected. This happened on a first visit to members of
  another campus than the default one, and to super administrators who had selected a campus without being a member there. The email is now sent, and its link opens the selected
  campus if the person has access, and otherwise one of their own. The next pages stay in the campus of the link when the browser remembers
  none. Sign-up and account recovery work in every campus, also while All campuses is selected, and super administrators can confirm or
  change their own address there or in a campus without a membership. Signing out ends the sessions on every device.
  Operator impact: no database migration and no setting. See the [guide](docs/features/multi-campus.md#signing-in).
- **Guests can register for a free event with an address that the church already has.** When staff had added or imported the
  person, or the address came from a visitor card, a group, a household or a deactivated profile, the page refused the
  right code as invalid and stored nothing. The registration is now stored with the name that was typed, without an account,
  a sign-in or a link to the known person, and the guest gets the usual confirmation. Staff who may open People see
  **May be somebody you know** on it. If the event filled up in the meantime, the page says so. Paid events and gifts cannot be finished
  online with such an address yet; the page says that the code was right and asks the guest to contact the church office.
  Registrations of guests who confirm their address with a code now also belong to the campus of the event. Before, they were stored under the main
  campus, so staff of another campus did not see them and the private link did not open.
  Operator impact: no database migration. Earlier tries were not stored; the
  [upgrade notes](docs/upgrade.md#guest-registrations-with-a-known-address) have a query that counts them for each event.
- **Links in emails open in the right campus.** In a church with several campuses, the link to accept or decline a serving date did
  not work when its campus was not selected in the browser, which is usual for a first visit: the page
  called the link invalid. The link now works in every browser, whichever campus is selected and also when somebody else is
  signed in. It answers only its own date and leaves the selected campus as it is; links that were already sent work too. The notice
  about a declined date is recorded in the campus of the team. New invitations to serve, results of applications, notices to team leaders, notices
  of Service Planning and the campaign link of pledge confirmations name their campus. After sign-up, the next page opens in the campus
  of the sign-up, and the links between the sign-in, sign-up and account recovery pages keep it, also when a link to another page leads to
  the sign-in page first. Sign-in, sign-up and account recovery links, private registration links and calendar
  addresses are no longer refused when the person who is signed in does not belong to their campus, unless the church chooses so.
  When the browser remembers a campus that the person who is signed in may not open, the page that refuses now offers to sign out or to go on
  in one of the person's own campuses, and both work. Operator impact: no database migration.
  Volunteers whose link did not work may not have answered: look for unconfirmed dates of the other campuses, and assign
  the person again or ask them to sign in and answer under **My Schedule**.
- **Adding and inviting people to a serving team.** Team leaders add, invite and approve active adults of the team's campus. Staff with
  full serving rights can also choose young helpers under 18; the page says so and asks them to confirm. They find the applications that
  only they decide first in the volunteer console. On a person's profile, a leader can invite the people whom the page of their team
  suggests. When no invitation was sent, the page gives the reason. A leader can send 30 invitations in an hour and staff 300, and
  one person receives up to three a day; the page keeps the chosen team. Each person who joins or leaves a team gets an entry in the
  audit history, in the campus of the team. People are assigned to a date from the active members of the team in its campus, on the
  matrix and on the page of a plan; the page gives the reason when nobody was assigned, and dates that people already have stay.
  Schedules are changed by staff with the Serve grant and by the leaders of the team. With several campuses, service dates, needed
  positions, assignments and team members belong to the campus of their schedule or team, also while All campuses is selected.
  A new team belongs to the campus of its ministry; the pages ask for a campus before a team without a ministry, a new ministry or a new
  service type is created, and keep what was typed. People whose campus membership has ended stay listed for those who manage the team,
  with a note and without contact details or blockout dates, and can be removed. The number of pending applications agrees with the list, and the serving report lists people with equal numbers by name.
  Cancelling the question about a young leader of a new ministry keeps what was typed. The new texts were translated with AI help.
  Operator impact: no database migration and no new setting. Churches with several campuses should check older teams and dates with the queries
  in the upgrade notes. See the [guide](docs/features/volunteer-serve.md#how-your-team-uses-it) and the [upgrade notes](docs/upgrade.md#serving-teams).
- **A new group is created in the campus you choose.** While **All campuses** was selected, a new group was stored in the main campus.
  **Admin → Groups** now asks for one campus first, and nothing is saved without one. If a second campus was opened while the form
  was open, the page shows what was typed, to copy it. With one active campus nothing changes. The campus buttons on staff pages leave
  out campuses where the feature is switched off. Operator impact: no database migration. Churches with several campuses should
  check older groups; see the [upgrade notes](docs/upgrade.md#new-groups-and-prayers). The new texts of this and the next entry were
  translated with AI help in the eleven languages other than English and Chinese.
- **Prayers in the member portal appear in the right campus.** A prayer for a group or a registration event that is posted under
  **All campuses** is stored in the campus of that group or event. For a prayer for the whole church the form asks for the campus, unless only one is
  active. People who may see a prayer now see it, with the name of its author, also when the author is not an active member of that campus, as is
  usual for super administrators; older prayers that were missing for this reason appear too. Authors see their private prayers whichever campus
  is selected. An event admin added under **All campuses** is stored in the campus of the event. Operator impact: no database
  migration. Look through the waiting prayers after the upgrade. Churches with several campuses should also check older prayers and event admins; the
  [upgrade notes](docs/upgrade.md#new-groups-and-prayers) have a query and a correction for both.
- **Newcomer cards are stored every time.** A card whose contact details need a check was not stored, for example on a second visit
  or with a phone number without a country code. It is now stored without a link to a person, marked **Not linked** in the
  queue, and the card explains what staff can do. The visitor gets a message next to a field that is missing or wrong, and no
  longer reads that a card was received when it was not. A double click stores one card. The form, the queue
  and the follow-up also work in every campus, with statuses and fields that all campuses share. With a campus selected,
  changing the status of a card and creating a visitor from it work again, and cards can be assigned to people who have the
  Newcomers grant in that campus. On Cloudflare D1, a card that is assigned to somebody can be given to another person;
  before, this failed. The form names the country code that it adds to a phone number. A contact with many cards shows its
  first 25 matches, and a required question that was added while the form was open is asked before the card is stored.
  Operator impact: no database migration.
  Churches outside the US and Canada should set the default country calling code; see the
  [upgrade notes](docs/upgrade.md#newcomer-cards).
- **Saving on two serving pages.** The page of a plan says so when the needed number of people was not saved; an empty field no longer
  removes the position, 0 does, and a negative number is refused. While only one campus is active and **All campuses** is selected, changes to a service type of a closed campus are saved.
  The new texts were translated with AI help in the languages other than English and Chinese. Operator impact: none.
- **Adding a person whose address an account recovery has reserved** now shows the same message as for another address that is
  in use, instead of an error page. The people import names the row. A recovery that has ended no longer holds the address.
- **The notice on the import pages names the right limit of Cloudflare D1.** The Free plan allows 1,000 database queries per Worker
  invocation, not 50, as the [deployment guide](docs/deploy.md) already says. The advice stays the same: plan for Workers Paid for large imports. In
  all 13 languages. Operator impact: none.

## [1.9.3] - 2027-01-01

Upgrading from 1.9.2: see [Upgrading 1.9.2 to 1.9.3](docs/upgrade.md#upgrading-192-to-193).
**Every church should update soon:** signing up and group records work better, and some pages show fewer contact
details. There is one new database migration, D1 `0060_signup_email_guard.sql` or Supabase `0054_signup_email_guard.sql`; apply
it before you deploy. Churches with several campuses should then check their records for groups, giving, pledges and mission trips.
People who were told that the church needs to review their request can sign up again, unless the church has already entered
their address. Churches that use the Planning Center
synchronization look at its connection some hours after the update, and read
[the upgrade notes](docs/upgrade.md#planning-center-synchronization) before going back to an earlier version. Super
administrators look at open [account recoveries](docs/upgrade.md#account-recoveries-and-serving-slots) after the update.

### Changed

- **Account emails and their log entries follow one path on D1 and Supabase.** Sign-in, verification and recovery
  emails appear in the email log. Recovery notices go out the same way on D1 and Supabase.
  They go out while they are current: request and waiting-period notices while the request is open, the completion notice for seven days after
  the approval. A recovery notice or background delivery that fails has its own line in the Worker log, without an
  address. Operator impact: no database migration and no new setting. See
  [the feature page](docs/features/member-identity.md#recovery-notices).
- **The waiting period of an account recovery counts from the sending of the notice.** The second approval is possible once
  the waiting period is over for every earlier verified email address, counted from the moment its notice with the block
  link was sent. An address stops counting only when the mail service says for more than a day that it refuses this address,
  while other email of the site goes out, and not before 48 hours after the first approval. The case page shows the time, or
  says that a notice is still waiting, what to do about a refused address, that no attempt is left, or that the request has ended.
  Operator impact: recoveries need a working mail service; keep Cloudflare's setting **Drop suppressed recipients** off for the sending
  domain; open requests follow the same rule. The new text on the case page was translated with AI help in the ten languages other
  than English and Chinese. See [the rule](docs/features/member-identity.md#waiting-period-between-the-two-approvals)
  and the [upgrade notes](docs/upgrade.md#account-recoveries-and-serving-slots).
- **A recovery request that has ended releases its new address** for a sign-up, a change of email or a new request. It is
  marked as expired, leaves the recovery queue and gets an entry in the audit history. Operator impact: none.
- **A serving slot takes as many people as it needs,** also when several take it at the same moment, a leader assigns
  somebody, or a volunteer accepts again after declining; that volunteer is told when the place is taken. To schedule more people, a leader
  raises the number of people needed. On D1 and Supabase. Operator impact: none.
- **Email problems in the Worker log name the kind or the reason, not the address.** The email log records
  the recipient and, for a failed email, the code of the mail service. Operator impact: none.

### Fixed

- **A group's page now says when a new person was not added.** If a group leader or staff member entered an email or
  phone number that needs a check first, nobody was added, but the page answered **Saved**. It now says that the person
  was not added, keeps what was typed, and lists what to do.
  The hint in the form no longer says that a person added by email can sign in: nobody can sign in with such a profile.
  A phone number without a country code, and adding by email or phone under **All campuses**, no longer end in an error page.
  If the profile was deleted in the meantime, adding or approving somebody says that nobody was added, and
  a join request that somebody else already decided says so.
  Staff are not notified of such an entry, before or after this change. If leaders added people by email or phone,
  ask them to check their member lists. Operator impact: no database migration; see
  [what the leader and the office can do](docs/features/groups.md#how-your-team-uses-it).
- **Members and events of a group are kept in the campus of that group.** On a site with several campuses, a person added by
  email or phone to a group of another campus was stored under the main campus, so the page answered **Saved** but the
  member list did not show them. The same happened to the dates that the hourly job adds to an event, and to
  events, files and attendance entered under **All campuses**; the attendance links in emails did not open for such a
  group. Records now take the campus of their group, and the links open. A file also stays in the list when the person who
  uploaded it is not a member of that campus, and **Link an existing event** offers only events of the group's campus. Adding or
  approving somebody whose entry is still stored under the main campus shows that entry. Operator impact: no database migration. Churches with
  several campuses should find and correct the records from before with the
  [upgrade notes](docs/upgrade.md#members-and-events-of-groups-in-another-campus). Churches with one campus have nothing to do.
- **Activating a profile activates it in its own campus.** For a profile that a group or the newcomer form of another
  campus created, **Update flags** made the person active in the main campus instead, so the staff and group leaders of their
  campus did not find them. The person is now active in the campus where the profile was created, and joins the main
  campus only with a role or grant there. A membership that another campus ended stays ended, also in the main campus for
  somebody without a role there. As before, this form sets the role in the main campus. Operator impact: no database migration.
  If somebody was activated before and is missing in their campus, open the profile under **All campuses** and choose **Update flags** again.
- **Backup and restore advice now fits the database of the site.** The launch checklist and `npm run doctor` told
  churches on Supabase to practice with `npm run restore`, which refuses Supabase's own exports and managed backups. They now
  point to Supabase's restore procedure in a separate project; the checklist does so in all twelve languages. Operator impact: no
  database migration. A church on Supabase that already acknowledged the backup or restore check should read the corrected
  advice once and check that its backup can be restored; see the
  [upgrade notes](docs/upgrade.md#backup-and-restore-advice-on-supabase).
- **Edition READMEs describe the real behavior.** Every statement was compared with the code. Among the corrections: a local
  site signs the first administrator in automatically; with several open campuses only a super administrator can choose
  **Check-in only**; group sign-up events are free on D1; and the website edition has no sermon search, event calendar,
  email about new prayer requests, or admin editor for articles. The README, the feature guides and the module descriptions
  no longer promise a sermon search, an event calendar or a live check-in roster. The Chinese part of every edition README now
  has the same limits as the English, such as when paid events need Supabase and Stripe. The small groups texts now say
  how to add a member who has no active profile.
- **Team leaders see the contact details of the people they work with.** On a person's profile, a team leader sees email
  and phone for active members of a team they lead, and for people with a pending application or an upcoming assignment
  there. Teams, serving history and dates away are shown as before, and administrators keep what they see. On a team's page the
  site sends the invitation to a suggested volunteer, also when the People module is off, and that list shows names only.
  Operator impact: no database migration. Tell team leaders to use **Invite to serve**; see the
  [people guide](docs/features/people-households.md#how-your-team-uses-it).
- **Mission trips stay with their campus when All campuses is selected.** A new trip was stored under the main campus,
  and texts or photos added to another campus's trip were missing on that campus's site. The form also offered
  the giving funds of every campus. A new trip now asks for one campus first, and an existing trip is edited in its
  own campus, with only that campus's funds. Check **Mission trips** in your main campus if a super administrator
  created trips while All campuses was selected. Operator impact: no database migration; see the
  [upgrade notes](docs/upgrade.md#giving-pledges-and-mission-trips-under-all-campuses).
- **The Stripe comparison in Reconciliation now follows the selected campus.** Select **All campuses** to compare every payment,
  also one that names no known fund. Operator impact: no database migration.
- **Giving records stay with their campus when All campuses is selected.** A check or cash gift for a fund of
  another campus was stored under the main campus and was then missing from the totals by fund, the export and the
  annual statements of both campuses. Statements queued under All campuses went out for the main campus only, so
  a donor of another campus could get none, or one with a wrong amount. Making a fund the default removed the
  default of every other campus. Recording a gift, changing funds, and statements now ask for one campus first, and
  the server refuses the change without one. A gift always takes the campus of its fund. A fund is now changed only in its own campus. Two related faults are fixed: an online gift made under All
  campuses to a fund of another campus was paid but not recorded, and pledges entered or edited there were stored
  under the main campus. A payment from Stripe now always takes the campus of its fund, also when Stripe names another
  one. With several campuses, the link in a statement email now names the campus the statement is for. The give page
  preselects one fund and no longer offers funds of a closed campus. Under All campuses, a pledge that was stored under
  the wrong campus is found again when the online form is sent twice, for an additional pledge, and for its confirmation email.
  **Check your records if your church has, or had, several campuses** and a super administrator worked under All
  campuses, which is their normal view after signing in. **Giving → Reconciliation** lists the affected gifts,
  recurring gifts and pledges; nothing is corrected automatically, and statements already sent may be wrong. Churches with one campus have nothing to do.
  An online gift that was paid but not recorded in the last 90 days can be replayed after the upgrade; the upgrade notes
  explain how, and what to do about older ones. Each Church4Christ installation needs its own Stripe account.
  Operator impact: no database migration; see
  [how to check and correct](docs/upgrade.md#giving-pledges-and-mission-trips-under-all-campuses).
- **Sign-up no longer waits for a check that nobody can finish.** A new account is now compared by its confirmed email address
  only. People who were told that the church needs to review their request can sign up again: they are let in, without
  help from staff, unless a profile, a household or a Planning Center record has the address. As before, the code signs in a person who already has an
  active account in the same campus. Earlier gifts and
  registrations are not attached to the new account; **My events** lists registrations with its confirmed address, as before. An import now finishes its part of the name and email index, and sign-up asks for the same
  code again if the index is not ready. The release also improves index maintenance, and when a sign-up, a visitor
  card or a person added by staff use one address at the same moment, only one person gets it. Staff can add or import a person who started a sign-up and did not finish it.
  Operator impact: apply D1 `0060_signup_email_guard.sql` or Supabase `0054_signup_email_guard.sql` before deploying; see the
  [upgrade notes](docs/upgrade.md#sign-up-and-people-the-church-already-knows).
- **The import guide says what is true about sign-in.** An imported person cannot sign in, also when `active` is `true`. The guide now
  explains [what the church can do](docs/features/people-households.md#imported-people-and-sign-in).
- **The people search in groups shows a shortened email address.** On a group's manage page and on its admin page,
  search by name, with at least two letters (one character for Chinese, Japanese and Korean), or by a complete email
  address, up to 60 times in ten minutes. Only people the search can list (active adults of the group's campus) can be
  added as an existing person. Add a child, known by household role or birthday, by name only.
  A group leader can enter up to 30 new people with an email or phone number in an hour, staff who manage groups up to
  300; adding by name only has no limit. Operator impact: no database migration. Tell
  group leaders about the new search; see the [groups guide](docs/features/groups.md#how-your-team-uses-it).
- **An attendance link stops working when the person no longer leads the group**, when the group is deleted, or when the
  person's account is switched off. Otherwise it works for 72 hours as before.
  The signed-in attendance sheet of a deleted group is closed too. Operator impact: no database migration.
- **The Planning Center synchronization keeps going.** It stopped for good as soon as a person's details changed in
  Planning Center or a person was deleted there, and other connections could be left out. Now a change is taken
  over. A deletion removes only the link; the person's account, membership and records in the church stay. One
  connection that fails no longer holds up the others. **What to do:** churches that use this synchronization
  look at **People → Planning Center** some hours after the update, as a super administrator. The connection should no longer show
  `sync_failed`, and **Last success** should be recent, which does not mean that everybody has been processed. A stopped
  connection continues by itself. Somebody who was deleted and comes back is linked again only if the details still fit the same church person.
  Each run asks for fewer people one by one, but Workers Paid is the safer choice; see the
  [deployment guide](docs/deploy.md#9-optional-configure-planning-center-synchronization). This change needs no database migration and no new setting. Read [the upgrade notes](docs/upgrade.md#planning-center-synchronization) before going back to an earlier version.
- **No Planning Center event is lost.** Of several changes within an hour only the last one was read. Now they wait
  in line. People whose webhook never arrived, or who no longer fit in the line, are found when the whole list has been
  read. Nobody counts as deleted only because a list left them out.
- **Profiles merged in Planning Center open a review case.** The ids of the two profiles were not recognized, so no
  case ever opened. When changed details in Planning Center belong to somebody else in the church, the link waits
  in review instead of moving, also after a deletion or with a new connection. No page shows or decides such cases yet, see the
  [deployment guide](docs/deploy.md#9-optional-configure-planning-center-synchronization). Tested with made-up data on D1 and PostgreSQL, not with a live Planning Center account.

## [1.9.2] - 2026-12-31

Upgrading from 1.9.1: see [Upgrading 1.9.1 to 1.9.2](docs/upgrade.md#upgrading-191-to-192).
**Every church should update:** the **Sign in** button behind an emailed link was refused in Chrome, Firefox
and WebKit, the engine of Safari. There are two new database migrations, D1 `0058_learning_unlink.sql` and `0059_learning_sync_continue.sql`, or Supabase
`0052_learning_unlink.sql` and `0053_learning_sync_continue.sql`; apply them before you deploy. If you use Learning, read
[what going back to 1.9.1 means](docs/upgrade.md#learning-programs-participant-links-and-larger-classes-new-in-192) first.
Save open work on staff pages before the update, and reload staff pages and kiosk pages afterwards. If your church never checks children out, choose **Check-in only** right after the update.

### Added

- **Children's check-in works for churches that never check children out.** Under **Children → Kiosk →
  Pickup** an administrator can choose **Check-in only**: no pickup code, no checkout, and a child can
  check in to every event. The website then does not check who collects a child. With several campuses only a super
  administrator can change it. Before, an open visit kept a child from a second event on the same day, so that
  event and its service attendance were counted too low. **Record pickup** stays the default. Operator
  impact: no database migration; choose once for the whole church. See
  [the feature page](docs/features/children-checkin.md).
- **Learning can be set up from its own screens.** Staff with the Learning permission create, rename
  and archive programs, see who in a class is not linked yet, and link or unlink each account to a
  church person. A seven-step checklist on the Learning page shows what is left. A person confirms
  every link; a verified email may be suggested, a name never is. Unlinking asks for confirmation first.
  Works for Google Classroom and Canvas, on D1 and Supabase.
  See [docs/features/learning.md](docs/features/learning.md#set-it-up-step-by-step).
  Operator impact: apply D1 `migrations/0058_learning_unlink.sql` and `migrations/0059_learning_sync_continue.sql`,
  or Supabase `migrations-supabase/0052_learning_unlink.sql` and `migrations-supabase/0053_learning_sync_continue.sql`,
  before deploying (one trigger and five columns, no stored record changes). Read
  [the upgrade notes](docs/upgrade.md#learning-programs-participant-links-and-larger-classes-new-in-192) before going back to 1.9.1 afterwards. One new Google permission, `classroom.profile.emails`, is optional and off by default. Not yet exercised
  against a real Google Classroom or Canvas account.
- **Backup and restore commands.** `npm run backup` saves a D1 or PostgreSQL database with a manifest of its row
  counts. `npm run restore` loads a D1 SQL export or a PostgreSQL custom dump into a new, empty database and checks
  the file, the migration history, every table's row count and the main links. On PostgreSQL it also checks the number of
  constraints, triggers, access policies and tables with row security. It stops instead of reporting success when
  something is missing. Long pages, layouts and page history are restored on D1 too, although Cloudflare limits the
  length of a statement. It also brings back `service_attendance`, `service_type_checkin_events` and `newcomer_activity`,
  which a plain `pg_restore` leaves empty. PostgreSQL client tools may be newer than the server. Tested with
  made-up data on local databases only, not on a live Cloudflare or Supabase account. A new Supabase project is
  refused as a target, and a backup from a live Supabase database will probably not restore yet: on Supabase, keep
  making [Supabase's own exports](docs/supabase-setup.md#10-what-stays-on-cloudflare). Operator impact: no migration
  and no new setting; keep the backups you have and read
  [Backup and restore commands](docs/upgrade.md#backup-and-restore-commands). Uploaded media and Worker secrets need
  their own copies. Steps: [Practice restoring a church database](docs/restore.md).
- **Warnings about incomplete backups.** Without a manifest, the restore says that completeness cannot be confirmed
  and names those three PostgreSQL tables if they are empty. For D1, a manifest names up to ten rows
  whose line breaks, NUL characters or very large numbers an export can change, or gives the total if there are more.
  The backup command also names rows that are too large for Cloudflare.
- **Nightly D1 backups record their row counts** in a `.manifest.json` file beside the SQL file. If that fails, the SQL
  file is still kept.

### Changed

- **Children who are still present after midnight.** With pickup recorded, the kiosk also accepts the pickup
  code of a visit from the previous day, until twelve hours after its check-in, even when no event is open, and
  does not check the child in twice. A code from the same day normally keeps working all day, as before.
  **Today** lists open visits of the previous day that have a code under **Checked in yesterday, not checked
  out**, all day and whichever way the pickup choice was changed.
- **Learning shows only work that is for the whole class.** Work that a teacher gives to some students, or
  whose audience the provider does not state, is not stored, and earlier copies are removed at the next
  synchronization. Canvas modules are no longer read because their list does not say who can open them, so
  Canvas pages, files, links and tools are not shown; assignments and graded quizzes are. See
  [what is left out](docs/features/learning.md#what-members-see-and-what-is-left-out).
- **An item that cannot be read no longer stops a class.** It is skipped, and what was stored for it stays while
  the answer still shows that the item is for the whole class; otherwise it is hidden until it can be read.
  The Learning page shows how many items were skipped or left out in each class, and counts apart those whose
  audience the provider did not state, which concerns Canvas servers older than release branch `stable/2024-03-27`.
  The list of participants works the same way: an entry that cannot be read is left out, and the page says how
  many are missing and that a student who left may keep access until then.
- **Large classes continue in the next synchronization.** When the assignment status of everyone does not fit in
  one run, for example because a provider sends 50 records per page, the others keep their last status and
  the next run starts with them. Their course pages say that some statuses are older. Before, such a class failed the same way every time.
- **Every class can be synchronized by hand.** The Learning page lists 50 classes at a time with links to the others; it
  used to stop after the first 50. The last synchronization is shown in Chicago time, as on the
  other pages. A Google Classroom course can be unmapped without an active program, and **My follow-up tasks**
  is translated.
- **With several campuses, Learning asks for a campus first** while All campuses is selected. Course pages
  offer only programs of the connection's campus.
- **The Learning setup pages are available in all twelve languages.**
- **The dashboard, the setup checklist and the setup doctor point to the restore guide.** The dashboard also shows when the
  row counts of the last nightly backup were not confirmed and which rows to check. In all 12 languages; the ten
  other than English and Chinese were translated with AI help.
- **Children's check-in follow-up.** After several wrong pickup codes, the kiosk asks the family to
  see a staff member for a few minutes, with a second, higher limit for one family over all connections;
  other families and staff checkout are unaffected. **Today** checks out only the visit it shows, and a
  second click is no longer reported as a change. Under **All campuses**, **Today** and the **Dashboard**
  also include a campus that was switched off, and **Today** names the campus of each check-in. The
  dashboard says that it counts check-ins this week, not children. The kiosk's error page links back to
  the start. Operator impact: no database migration; reload open kiosk, **Today** and household pages
  after the update. See the [upgrade notes](docs/upgrade.md#childrens-check-in-follow-up).
- **A campus that was switched off no longer blocks its last visitors.** When the campus a browser
  remembered is switched off, the next page opens as if no campus had been chosen.
- **Staff pages save only under the campus they were opened for.** When another campus was chosen in
  another tab, or the page's campus was switched off, nothing is saved. The person is asked to open
  the page again and check the campus, and sees what they had typed. Pressing Back afterwards does not carry
  the old input into the other campus (needs JavaScript; tested in Chrome). This covers every form, upload,
  import, bulk action and drag and drop in the staff area. Permissions are unchanged. Operator impact:
  no database migration and no new setting; reload open staff pages after the update. See the
  [upgrade notes](docs/upgrade.md#staff-pages-keep-to-their-campus).
- **Signing out while All campuses is chosen no longer hides the site.** Every page, also the sign-in
  page, answered "not found" in that browser. Operator impact: none.
- **Household changes follow the person shown.** A page opened before the family list changed asks
  for another look instead of saving, and "Saved" appears only when something was saved. When the last
  adult leaves, the household closes in one step, also while a child is being checked in; earlier
  check-ins stay in the history. The page now says what is deleted and what is kept. On
  Supabase, changing the primary contact and checking the same family in at the same time no longer get in each other's way.
- **Staff cannot leave children in a household without an adult by accident.** Under **People**, the last
  adult cannot be removed or made a child while the household has other members. The page says what to do:
  add or link another adult first, or remove the children one by one, which staff can now do on the same
  page. A person's profile can still be deleted. If only children are left, the household and its children
  stay, and **People** lists it under **Households without an adult**. Operator impact: look at that list
  once after the update. See the [upgrade notes](docs/upgrade.md#childrens-check-in-follow-up).

### Fixed

- **Signing in with the emailed link works again.** After opening the link, the **Sign in** button answered
  "Forbidden", even for a new and valid link. The button that stops an account recovery and the volunteer
  application form failed in the same way. **Affected: every church on v1.2.0 to v1.9.1**, seen in Chrome, Firefox and
  WebKit, the engine of Safari, on a computer, where the fix was tried too. Safari itself, phones and the browsers inside
  mail apps were not tried. These pages told the browser to hide where a form
  came from, and the site's protection against forged forms then refused it. That protection is unchanged, and no
  other site is ever told the link. **What to do:** update as soon as you can. There is no migration and no setting
  to change. After the update, use the link in the most recent email, or ask for a new one: a link works once and for
  ten minutes, and a newer request replaces the earlier link.
- **A refused form explains itself.** When the site refuses a form because the browser did not confirm that it came
  from this site, a page now says that nothing was changed and what to do, in all 12 languages, instead of one bare
  line in English. The ten languages other than English and Chinese were translated with AI help.
- **The sign-in pages state the right time.** They said that a link is valid for 15 minutes; since v1.2.0 it has been
  10. The time itself is unchanged, and the pages now take the number from the code.
- **Authorizing accepts the full answer of Google and Canvas.** The return address may contain documented
  extra values such as the granted scopes; it used to be refused.
- **New extra fields from Google and Canvas are ignored.** An additional field in a sign-in answer or a
  Google notification used to stop it. Such fields are neither used nor stored; required fields, the
  signature, and the issuer and audience are checked as before.
- **An unexpected Google Classroom answer no longer empties a class.** A page without its list but with other
  fields, or a submission of a student who was not asked for, stops the class, and the last result stays.
- **An old unlink page can no longer remove a newer link** when the same person and account were linked again.
- **No address suggestion when it is shared with another campus.** Neither the campus nor the name is shown.
- **Ordinary classes synchronize.** Work returned without an online hand-in, the Canvas Test Student,
  practice quizzes, surveys and long titles no longer stop a class.
- **An archived program stays as it is.** A provider notification no longer changes its courses, and Google
  notification registrations are not renewed while it is archived.
- **A class that the provider refuses no longer stops the other classes of its connection.** The Learning
  page names it.
- **A Canvas course can be unmapped after it was synchronized.** Unmapping ends access at once on both
  providers, and a course that is mapped again appears after the next synchronization.
- **Authorizing Google Classroom or Canvas no longer fails about one time in ten.** The answer was refused
  whenever the sign-in began at a millisecond ending in zero. No configuration or data migration is required.
- **A Learning connection authorized from All campuses works for the campus that owns it.** The stored
  authorization was filed under the main campus, so staff of the owning campus could not open its class
  lists. If that happened, authorize the connection once more. No configuration or data migration is required.
- **Learning synchronizes a class that runs for a whole school year.** A class with two linked members and
  a few assignments used to stop at a limit. Course work is now read as lists and only for linked
  participants where the provider allows it, so 60 assignments fit for 10 linked participants in a class of
  230 or for a class of 40 that is linked completely. See
  [the measured limits](docs/features/learning.md#limits-of-one-synchronization). Operator impact for
  Canvas: add the scope `url:GET|/api/v1/courses/:course_id/students/submissions` to the developer key
  before deploying, and authorize each Canvas connection again afterwards; until then its synchronization
  may stop with a message for staff, and members keep the last result. See
  [docs/deploy.md](docs/deploy.md#canvas-oauth-and-signed-live-events).
- **More kinds of Google Classroom attachments synchronize.** An ordinary website link opens its Classroom
  item, an attachment without a title takes the title of its item, and kinds that Church4Christ does not
  know are left out.
- **Google Classroom and Canvas requests are sent the way the Workers runtime requires.** Course lists and
  synchronization reported the provider as unavailable because of how the request function was called. This
  was checked in the local Workers runtime, not on a deployed Worker.
- **The Canvas course page reads the Worker's secrets.** It looked for them at build time and always
  answered with an error.
- **Every email now carries a Message-ID and a date.** Emails were built without a Message-ID. Cloudflare
  documents that its email service refuses such a message, and the local simulator refused every one, so
  sign-in links, sign-up codes, reminders and all other emails could fail to go out. The simulator now accepts them,
  and one real sign-in email was accepted and arrived on a test site. After updating, send yourself a test from
  **Admin → Volunteer Console → Email**. No migration and no new setting.
- **The Email tab no longer says "Test sent" when the test email was refused.** It shows that the test failed,
  and saving a template says "Saved". The overview's number of emails sent in the last 7 days leaves out
  refused ones.
- **Small corrections on the kiosk.** The Chinese pages use one word for the pickup code, and a red message no longer
  touches the family name below it.

## [1.9.1] - 2026-12-30

Upgrading from 1.9.0: see [Upgrading 1.9.0 to 1.9.1](docs/upgrade.md#upgrading-190-to-191).
If you use the children's check-in kiosk, upgrade before your next children's program, on a day
without one. Reopen the kiosk page on every tablet afterwards. If you go back to 1.9.0, leave the
kiosk closed for the rest of that day. The release also fixes two staff pages on Supabase and limits
the Planning Center plugin to the two tools it needs. There is no database migration on either
backend and no new setting. More parts of the site are now tested on both databases, among them
sign-ups, waitlists, permissions, community pages and publishing.

### Added

- **The Planning Center import keeps campuses apart.** An import puts everyone into one campus, and
  the converter did not say so when the Planning Center directory had several. The report now lists
  them, and `npm run planning-center:convert -- --campus <id>` writes the files of one campus, so each
  can be uploaded with its own campus selected. Households stay together. See
  [More than one campus](docs/planning-center-mcp.md#more-than-one-campus).

### Security

- **The Planning Center plugin can only search people and households.** The sign-in page lets an
  operator allow more than the plugin asks for, such as Services or changing data. The plugin now
  blocks every other tool of its server in Claude Code and Codex, whatever was allowed. Before it
  reads anything, the skill shows what is used and blocked, and how to change the sign-in. Plugin
  version 0.1.4; update an installed copy to get it.

### Changed

- **Children's check-in.** Each check-in at the kiosk gives one new pickup code for the children it
  checks in; children who are already checked in stay as they are. Keep each confirmation for the
  children listed on it. A child who returns the same day gets a new code. Only a return to the same
  event replaces the earlier pickup time on the daily roster. If a pickup is already recorded, the
  kiosk says so and changes nothing. If a request fails, it asks the family to speak to a staff
  member, and the button works again after a short wait. Staff can look up codes on **Today**. The
  kiosk and the children's admin pages use the only active campus automatically. With several, a super
  administrator chooses a campus before opening a kiosk or adding an event, and each kiosk link names
  its campus. Operator impact: no database migration; read the
  [upgrade notes](docs/upgrade.md#childrens-check-in) before switching versions.
- **The `import-people` skill counts before it downloads.** It first tells the operator how many
  adults have no email address and so cannot be imported. It also says how to save small and large
  responses, after a test with a real Planning Center account. Plugin version 0.1.4; update an installed copy to
  get it.
- The Planning Center converter maps the membership value `Attender` to `regular` by default.
- **The repository moved to the EquipWorks organization on GitHub.** The new address is
  <https://github.com/EquipWorks/church4christ>; the single-feature editions and the Canvas source
  repository moved with it. Old links, clones, and plugin marketplaces keep working because GitHub
  redirects them. To use the new address in an existing clone, run
  `git remote set-url origin https://github.com/EquipWorks/church4christ.git`. Plugin version
  0.1.4 (`planning-center-import`) carries the new links.

### Fixed

- **Two staff pages work again on Supabase.** A person's page in the admin area and the serving
  report, with its CSV export, failed whenever one campus was selected. That is always so for staff
  who are not super administrators, also when the church has only one campus. Sites on Cloudflare D1
  were not affected. Operator impact: none.

### Removed

- **Expenses and the QuickBooks connection are held back for a later finance update.** They were on `main`
  from 27 to 30 December 2026 and never in a release, so nothing changes for sites on a release or on Cloudflare
  D1. Operator impact: a Supabase site installed or updated from `main` in those days keeps its expense tables and data,
  but the pages are gone until the finance update; read
  [Expenses are held back](docs/upgrade.md#expenses-are-held-back-main-from-27-to-30-december-2026) before
  updating. Doctor and setup accept such a database, and merging two people records is refused while the record to be
  merged away has expenses. There is no new migration; Supabase number `0051` stays
  reserved for `0051_giving_expenses.sql`.

## [1.9.0] - 2026-12-14

Upgrading from 1.8.0: see [Upgrading 1.8.0 to 1.9.0](docs/upgrade.md#upgrading-180-to-190).
**Every Supabase (PostgreSQL) installation should upgrade soon**: this release closes the site's
tables to Supabase's browser API. Sites on Cloudflare D1 have no new migration. The release also
adds larger people imports and exports, a backup status on the dashboard, a Planning Center people
import, and many reliability fixes. Installing and building now need Node.js 26.14.0.

### Security

- **Supabase's browser API can no longer reach the site's data (Supabase sites only).** Every
  Supabase project comes with a Data API that can serve the database's `public` schema straight to
  browsers. Church4Christ never uses it: the site talks to the database over its own server
  connection. Until now only some modules closed their tables to that API. On a project whose
  defaults give new tables to the API's `anon` and `authenticated` roles, someone holding the
  project's address and its publishable (`anon`) key could read or change the other tables
  through it, including people, households, giving, registration, and the Pledges and Missions
  records added in 1.8.0. Church4Christ does not publish that key anywhere, so the exposure
  depends on the key having been shared or used somewhere else. The new migration
  `migrations-supabase/0050_rls_all_tables.sql` turns row-level security on for every table the
  app creates and removes those two roles' access to the tables, the two views and the id
  sequences. The site itself keeps working as before. Operator impact: run
  `npm run db:migrate:supabase`; no data, setting, secret or binding changes. Anything you built
  yourself that reads these tables through Supabase's API with the publishable key stops
  working; see [Upgrading 1.8.0 to 1.9.0](docs/upgrade.md#upgrading-180-to-190). Until you upgrade, you
  can turn **Enable Data API** off in the Supabase dashboard. Sites on the default Cloudflare D1
  database are not affected and need nothing.

### Added

- **People export and import for larger churches.** The export now covers 30,000 rows (was
  5,000) and offers every part in one ZIP, all taken at the same moment. The import page takes
  several files at once and previews them in turn, in name order; each file is still reviewed
  and committed on its own, and a blocked file can be skipped. Checking a file against a large
  directory uses far fewer queries (12 for a preview and 25 for a commit at 20,000 people,
  measured on a local D1; they were 99 and 199), and an export from a new or restored PostgreSQL
  database no longer takes tens of seconds. The Planning Center converter's `--existing` option
  reads an unzipped export folder, so it can cover a whole large directory; update the plugin to
  0.1.2. Operator impact: no migration or setting. Plan for Workers Paid when importing or
  exporting thousands of people: CPU time and memory on a deployed Worker were not measured.
  The pastoral notes export is unchanged and still stops at 5,000 people.
- **The admin dashboard shows whether nightly D1 backups work.** Super administrators see when the last backup succeeded, and a warning with the reason when the latest run failed or when nothing has succeeded for more than two days. `npm run doctor` reports the same from a deploy-mode checkout; a failed or old backup is a warning, so `--strict` exits 1. Operator impact: no migration and no new configuration. Two rows (`backup.last_success`, `backup.last_failure`) are added to `settings`. After upgrading, the dashboard says no backup has run until the next nightly run. Supabase installations and sites without backup credentials see no change.
- **Planning Center people import, packaged as a plugin for Claude Code and OpenAI Codex.** Install
  `planning-center-import` from this repository's marketplace. It connects Planning Center's official
  MCP server with each operator's own sign-in and adds the `import-people` skill: the agent saves
  the server's responses locally, and `npm run planning-center:convert` turns them into validated
  files for **Admin → People → Import**, a list of skipped records with reasons, and a report that
  holds counts only. Nothing is installed or changed on a deployed site: no migration, binding or
  secret. See [docs/planning-center-mcp.md](docs/planning-center-mcp.md). Not yet exercised against
  the live Planning Center server.

### Fixed

- **Calendar subscriptions work for members of a campus other than the default one.** The
  link on **My calendar** did not name the campus, and a calendar app sends no cookie, so the
  feed answered "Not found". The link now carries the campus; in the default campus it is
  unchanged. Operator impact: members of other campuses who tried to subscribe before should
  copy the link again from **My calendar**.
- **A failed hourly job no longer lets the next ones start too early.** The attendance emails
  and the community workflows start together; when one of them failed, the following jobs began
  while the other was still running, and on Supabase the shared database connection could be
  closed under it. Every job of a step now finishes before the next step starts. Operator
  impact: none.
- **The children's check-in kiosk no longer shows an error page for a request that names more
  than 99 children.** Only a forged request can do that; it is now answered like any other,
  checking in the household's own children and ignoring the rest. Operator impact: none.
- **The Planning Center converter keeps sign-in emails that start with `+`, `=` or `-`.** It
  skipped those people as `email_invalid` although the import accepts them, and wrote an
  address that already began with an apostrophe in a way the import would have changed. An
  address that starts with `@` is still refused, as the import refuses it. Operator impact:
  rerun the converter if people were skipped for this reason.
- **The import pages no longer give a wrong reason for needing a paid plan.** The notice said a
  full import needs about 500 statements against D1 Free's 50 queries. A full file is one batch
  of 900 statements, and Cloudflare counts a batch as a single query; what a large import can
  exceed on the Free plan is CPU time. The notice now says so in all twelve languages.
- **Four small faults on pages people reach by a link or a stray request.** The admin dashboard
  no longer lists recent revisions of a module that is switched off, so its links stop leading
  to a 404. The email-change, attendance and serving-reply pages and sign-out now follow the
  site's default language for a person with no saved language, where they showed English. A
  post whose body is not a form now gets a 400 on Activity Score, the identity merge pages, My
  follow-up tasks, My events and event registration, where it got a 200; Community and
  Workflows no longer write it to the error log. A continuation cookie that cannot be decoded
  is treated as missing and no longer fails the request. Operator impact: none. No migration,
  setting or manual step.
- **A valid email code could be refused when another person was being added at the same moment.**
  The guest saw "invalid code" although nothing was wrong, and entering the same code again
  worked. This affected event registration, giving, team applications, sign-up and email
  changes, mostly on PostgreSQL. The request now completes; a wrong or expired code is still
  refused, and the database guard still runs on every attempt. Operator impact: none. No
  migration, setting or manual step.
- **Local setup, the doctor and `npm run db:seed-media:local` work in native Windows
  PowerShell.** Four things stopped them. The installer flushed the directory after every
  write, which Windows cannot do (`EPERM`); that step is skipped on Windows only. It could not
  start `node_modules/.bin/wrangler`, which is a shell script there; it now starts the same
  program with Node, never through a shell. Local D1 files in a long folder path failed with an
  unexplained error; setup now stops first and says so. Two scripts built file paths that do
  not exist on Windows. `.gitattributes` also pins `*.sql` to LF, so a Windows checkout no
  longer sends carriage returns to the database inside multi-line values. Operator impact:
  none on Linux, macOS or WSL2, and no migration or configuration change. On a Windows
  checkout made before this change, delete the `.sql` files and run `git checkout -- "*.sql"`
  once. Keep a Windows checkout in a short path inside your user folder: `.dev.vars` has no
  `0600` protection there and inherits the access rules of its folder. Deploy mode from
  native Windows is tested only against a stand-in for Wrangler, not a real Cloudflare
  account; see [docs/setup.md](docs/setup.md).
- **A People export can be imported back unchanged.** Phone numbers, names, addresses and sign-in emails that start with `=`, `+`, `-` or `@` no longer gain an apostrophe when the exported file is imported, and a maximum-length value of this kind no longer blocks the export. The export still protects these values against running as spreadsheet formulas; the import now removes that protection again. Operator impact: mapped imports of other files also drop one apostrophe in front of these characters. Values already stored with an extra apostrophe are not repaired; correct them by hand, sign-in emails first. No migration.
- **The emailed sign-in link follows the site's languages.** People with no saved language, or one that is switched off, land on the site default instead of English, and the confirmation page does the same. Operator impact: none.
- **The Planning Center plugin asks for read access to People only.** Version 0.1.0 named no
  permission, so signing in from Claude Code or Codex asked Planning Center for everything its
  server offers, including permission to change People and Services data. Version 0.1.1 asks for
  `mcp:people:read` alone. Operator impact: nothing changes on a deployed site. If you signed in
  with 0.1.0, sign out of the server, update the plugin, and sign in again; see
  [docs/planning-center-mcp.md](docs/planning-center-mcp.md#install-the-plugin).
- **A post that is not a readable form gets `400 Bad Request`, not a server error.** 51 pages answered `500` and logged an error when the body had a wrong or missing content type or broken multipart data, as scanners and broken clients send. Valid submissions are unchanged. Operator impact: none; no migration or configuration change. Expect fewer 500 responses and error log lines.
- **Import column mappings accept every supported language.** A saved mapping could set a person's
  language only to English or Chinese although the import itself accepts all twelve.
- **Large registration forms and long site menus no longer fail on Cloudflare D1.** Saving an event
  form that already had 100 or more questions, or moving more than 100 questions between
  registration and per-person scope, stopped with a database error. A site menu with 100 or more
  custom pages fell back to the default menu and **Admin → Navigation** could not open; a saved menu
  shows again after the upgrade.
- **Saving a recurring group event sends far fewer statements.** Its meetings are written 30 to a
  statement: 2 statements instead of 58 for a weekly event that started a year ago, and one per
  event in the hourly job. The meetings created are the same.
- **Group attendance emails are retried.** When the email provider refuses an attendance email, the
  hourly job tries again for the group admins it has not reached, until 24 hours after the meeting
  ended; nobody is mailed twice. During an outage, or with no sender configured, the email log gains
  one failed row per admin per hour for that day.
- **Revision history follows module switches.** History pages for bulletins, sermons, prayer sheets,
  events and announcements return 404 while their module is off. Custom pages now have a read-only
  history, linked from **Pages**.
- **A Giving or Registration flow can no longer be completed after its module is switched off.**
  Someone who started before the switch sees the invalid-or-expired screen at the verification step;
  the same code works again if the module is switched back on before it expires.
- **The admin area uses one language per person.** The frame and the page could disagree, and a
  language other than English or Chinese could show English text. A person with no saved language,
  or one that is switched off, now sees the site's default language: on a site whose default is not
  English, those people see the admin area change from English.
- **Canvas Live Events and Google Classroom push deliveries can be recorded.** The statement that
  claims a delivery used a form the multi-campus query rewrite rejects, and every anonymous request,
  including a signed provider delivery, runs through that rewrite. Deliveries were refused as invalid
  instead of being recorded. No operator action is needed; providers retry on their own schedule.
- **Two identical submissions arriving together no longer send one of them to review.** When the
  same newcomer, group or import record was processed twice at once, the slower request could find
  the notification contact the faster one had just saved and stop with a contact-review error. It
  now returns the profile that was created, as a later retry always did. No operator action is
  needed.
- **Guided setup creates D1 and R2 in the right Cloudflare account.** With a Wrangler login bound
  to the project folder (`wrangler auth activate`), setup created the database and bucket in the
  computer's default account while the Worker went to the bound one. Every setup command now uses
  the project folder's login.
- **A first `--mode deploy` setup no longer stops at the secrets step.** Setup did not recognize
  how current Wrangler versions report a Worker that does not exist yet.
- **Switching Volunteer Scheduling off now also switches off the serving report's CSV export.**
  `/admin/reports.csv` stayed available to administrators who could already open the report; it now
  returns 404 with the rest of the module. No operator action is needed.
- **The Campuses page shows names for the Pledges, Missions and Announcements grants** instead of
  their internal keys. It now shares one label list with the People page. No operator impact.
- **Large teams and events no longer fail on Cloudflare D1.** D1 refuses a query with more than 100
  values, so calling, checking or listing more than about 100 people in Service Planning, opening
  the availability grid of a team that size, or opening the ministries console or plans list with
  more than 100 teams or plans returned an error. These reads now run in smaller pieces on both
  backends. No operator action is needed. On Supabase/Postgres, people lists of more than 90 names
  are now sorted by plain character order (capitals before lower case), as on D1.
- **The hourly attendance job no longer gets slower as group events age.** It rewrote every past
  meeting of every active event each hour; it now only tops up meetings from yesterday through the
  next 35 days, in batches. Saving an event still fills in its whole history. Past meetings and
  recorded attendance are unchanged, and no operator action is needed.
- **The nightly D1 backup keeps working as the database grows.** The dump is streamed to R2 instead
  of being held in the Worker's memory, the Worker waits between export checks for up to about 4.5
  minutes, and a truncated or empty download fails instead of being stored. A failure is still only
  written to the Worker log as `backup failed: …`, so keep watching for it.
- **A hung Planning Center connection no longer blocks the hourly jobs after it.** Requests time out
  after 10 seconds, the job is retried on a later pass with the code `timeout`, and a pass stops
  early after repeated timeouts.
- **Community and Workflows admin pages no longer show internal error text.** Unexpected failures
  are logged and the page shows a translated message; form guidance is unchanged.

### Changed

- Local D1 setup groups reads and handles demo media in one process per operation.
  Remote provisioning is unchanged. PostgreSQL tests now migrate a template once and
  copy it per file. Use a disposable test container with room for those copies.

- **Foreign-key errors from PostgreSQL 18 are recognised.** PostgreSQL 18 reports a delete or
  update refused by a `RESTRICT` rule with code 23001 where earlier versions used 23503; the
  shared classifier in `src/lib/dbErrors.ts` now accepts both, so newcomer and
  service-attendance conflicts keep their messages after a database upgrade. Taken from the
  PostgreSQL 18 release notes; the test suite still runs on PostgreSQL 16. Operator impact:
  none.
- **Confirmation prompts use one shared handler.** The last 30 forms that asked "are you sure"
  through their own inline script (deleting an announcement, a bulletin, a person, a group
  file and so on) now carry `data-confirm` like the other 16, and a test keeps inline handlers
  from coming back. Contact-ownership changes classify a refused claim with the shared helpers
  in `src/lib/dbErrors.ts`. Operator impact: none; the prompts read the same.
- **Unit tests no longer time out on a busy machine.** Three upgrade-history tests reopened a
  database file for every script and the installer's content tests replayed the whole migration
  history for every case; both now do that work once. The `node` and `workers` test projects
  allow 30 and 15 seconds per test instead of 5, so a loaded machine or CI runner does not fail
  a test that is merely slow. Contributors: nothing to do.
- **Scheduled jobs are registered in one place.** Cron expressions live in
  `config/schedules.json` and the jobs in `src/lib/scheduledJobs.ts`; setup and the doctor read
  the same schedule file, and the doctor no longer inspects `src/worker.ts`. Operator impact:
  none for standard installations. The same jobs run at the same times in the same order, and
  the generated `wrangler.jsonc` is unchanged. A fork that changed the cron constants in
  `src/worker.ts` must move that change to `config/schedules.json`.
- **Database constraint errors are classified in one place.** Newcomer, service-attendance and
  Stripe checkout code share the helpers in `src/lib/dbErrors.ts`. Operator impact: none.
- **The two database schemas are compared more strictly, and the unit tests run on Windows.**
  Tests now compare every `CHECK` on tables shared by D1 and PostgreSQL, require a new
  migration to name its twin, and fail on outdated exceptions; the known differences are
  listed in `test/pg/checkDifferences.ts`. The `node` and `installer` test projects pass on
  Windows and no longer need the `sqlite3` command; three tests that need a symbolic link to
  a file are skipped for Windows accounts that may not create one. Operator impact: none.
- **More values have one definition each**: the default currency (`CHURCH_CURRENCY` in `src/lib/money.ts`), the database backend type and the checks that decide what a backend offers (`src/lib/backendCapabilities.ts`), the learning provider URLs, and the product-name default. No behaviour change. Operator impact: none.
- **Business intents, their receipts and failed-code records are covered by campus scoping** like the other identity tables. The functions that use them already filtered by campus; tests now show that one campus cannot read, consume or expire another's. Operator impact: none.
- **Unit tests set up their database faster.** Each Workers test file now creates the finished D1
  schema directly instead of replaying every migration; a guard test replays the real migrations
  and fails if the two databases differ. The unit test run is about 45% shorter on four CPUs
  (measured locally). No operator impact.
- **Pages make fewer database queries.** A public page reads its name, contact details, logo and menu once instead of several times, and a signed-in request resolves its campus, membership and module switches in one query. Measured on D1: the home page goes from 13 queries to 6 and most content pages from 8 or 9 to 3. Saved settings, module switches and campus access still apply on the next request; nothing is cached between requests.
- **Uploaded files no longer use the database** and answer `304 Not Modified` when the browser's copy is current. Uploads now load even when the visitor's campus cookie names a closed campus or one they cannot use; uploaded files were already public to anyone with the link. Operator impact: none; no migration or configuration change.
- **The repository guards against committed secrets and local data.** Git now ignores `.env` and `.env.*` files as it already ignored `.dev.vars` and `.church/`, and a test fails when a tracked file holds something that looks like a live credential or when one of those local paths could be committed. Operator impact: none. If you keep an `.env` file in your checkout it simply stops showing as untracked.
- **The production build checks how much code the Worker loads at startup.** `npm run build` now fails when the entry module and everything it imports statically exceed 4.2 MB (3.75 MB today), or when a language other than English and Chinese is bundled into the startup code instead of loading on demand. Operator impact: none for a stock installation. A fork that adds a statically imported dictionary or a large dependency gets a build error that says which limit to raise.
- **Duplicated constants and helpers now have one definition each** (church time zone, role list,
  unique-constraint detection, no-cache response headers, English/Chinese pair check), with no
  operator impact. The one widening: callers of the shared `isUniqueViolation` helper now all accept
  D1's `UNIQUE constraint failed` text and Postgres code 23505 or its message, on the error itself
  or anywhere in its `cause` chain.
- Contributor documentation now says which modules need Postgres (only Giving and paid Registration;
  the Member Portal and free Registration run on D1), and known engineering work is listed in
  `docs/engineering-roadmap.md`. No operator impact.
- **Node.js 26.14.0 is the new minimum** for installing, building and deploying.
- Refresh npm dependencies, including Astro 7.4.14, `@astrojs/react` 7.1.9, React 19.3.1,
  Tailwind CSS 4.3.5, Wrangler 4.172.1, Vitest 4.1.12 and postgres.js 4.3.0. This clears every
  advisory `npm audit` reported. TypeScript stays on 6.0.3 until the Astro checker supports 7, and
  Vitest on 4.x until the Cloudflare test plugin runs the end-to-end suite on Vitest 5; see the
  [dependency compatibility notes](docs/upgrade.md#1-identify-what-will-change).
- **Continuous integration runs as parallel jobs** and finishes in about 6 minutes instead of
  21–37. The required `build-test` check keeps its name and now gathers the other jobs.
  Maintainers get `npm run test:unit` (Node and Workers projects, the fast loop) and
  `npm run test:installer` (the clean-room setup proofs); `npm test` still runs everything.
- The Postgres test project (`test/pg`) runs its files in parallel. Each Vitest worker creates
  and reuses a scratch database named `<database>_vitest_<n>` beside the one in `DATABASE_URL`,
  and the `anon` and `authenticated` roles are created once and kept, so the test login needs
  `CREATEDB` (and `CREATEROLE` for the suites that check Supabase client roles). No operator
  impact: installations, migrations, bindings and deployment are unchanged.
- The module, grant and access maps for admin pages are checked against the real page files, and
  every D1 table with a `campus_id` column must be classified as campus-scoped or global. Two admin
  paths that never had a page were removed from the maps. No operator impact.
- **Less CPU time per database query.** The multi-campus rewrite applied to each statement now skips
  tables the statement does not name and reuses its compiled patterns. The resulting SQL is
  byte-identical, so campus isolation is unchanged. No operator impact.

### Upgrade notes

- The backup, Planning Center and admin page fixes need no configuration, migration, binding or
  secret change; deploying the new version is enough.
- Supabase (PostgreSQL) installations: back up, then run `npm run db:migrate:supabase` to apply
  `migrations-supabase/0050_rls_all_tables.sql`. Cloudflare D1 has no new migration.
- Install Node.js 26.14.0 or newer, then run `npm ci` and rebuild. The dependency refresh itself
  needs no database migration, reseeding, binding, secret or deployment procedure change.
- If an earlier guided deploy stopped partway on a computer with more than one Cloudflare login,
  look in the default account for an unused `<site-slug>-db` database and `<site-slug>-media`
  bucket.

## [1.8.0] - 2026-12-08

Upgrading from 1.7.0: see [Upgrading 1.7.0 to 1.8.0](docs/upgrade.md#upgrading-170-to-180).
This release is about reaching people: email and text announcements with a cost estimate, text
messages through Twilio, Brevo or WhatsApp, branded email, a phone-first member app, and the
optional Pledges and Missions modules.

### Added

- **Text messages (SMS or WhatsApp).** A super admin picks one provider under **Settings → Text
  messages**: Twilio, Brevo or Meta's WhatsApp Business Cloud API (with an approved message
  template). They also choose which notices may go by text: announcements by email and text,
  and the frequent Service Planning notices and reminders by email only unless switched on.
  Members choose on their profile which allowed kinds reach their phone; nobody is opted in by the
  upgrade. A price per message gives a cost estimate before sending. API keys are Worker secrets,
  every attempt is logged in `sms_log`, the admin page can send a test, and a Twilio STOP reply
  turns the person's texts off. See [docs/sms.md](docs/sms.md).
- **Announcements**, an optional module (**Email & text announcements**, `/admin/messages`) for
  sending one announcement to members, regular attenders or everyone active, by email, text or
  both. Before sending it shows how many people each channel reaches, the SMS segments and the
  estimated cost. Messages go through an outbox (first batch at once, the rest hourly or with
  **Continue sending**) and every send is logged. See
  [docs/features/announcements.md](docs/features/announcements.md).
- **Message branding.** Every email now uses one branded HTML layout (accent color, site logo,
  footer) that staff can change, or replace with their own HTML template, under
  **Notices and branding**. Texts get a label and an optional signature.
- **Pledges**, an optional module for faith pledge campaigns. Staff create campaigns with
  localized text, a giving period, an optional pledge period, a longest plan, an amount goal, a
  household goal and a gift guide. People pledge online: a total or each gift, one time, monthly,
  quarterly, yearly or every few months, with a live plan preview, a typed signature and consent.
  The server recalculates every plan in whole cents and stores the pledge, one row per planned gift
  and its first history entry together; a reload shows the same pledge instead of a second one.
  Each pledge has an eight-letter code for adding to it later and a confirmation email in the
  person's language. Staff enter paper cards, edit (the plan is recalculated), archive, restore,
  resend the confirmation, follow progress against the goals and per gift-guide level, and export
  CSV. History names the administrator and lists changed field names only. Planned gifts are
  intentions; nothing is charged. See [docs/features/pledges.md](docs/features/pledges.md).
- **Missions**, an optional module that shows mission trips on a world map with headline numbers,
  a year filter, a timeline and a story page per trip (cover, gallery, team, optional YouTube
  film), in every site language. A trip without coordinates is listed without a map pin, for
  sensitive places. Only published trips are public. See
  [docs/features/missions.md](docs/features/missions.md).
- **Pledges and Missions with Giving.** When Giving is on, a pledge campaign or a mission trip can
  be linked to a giving fund. Their public pages (and the pledge confirmation email) offer a give
  link that opens `/give` with that fund chosen; the fund is kept through sign-in. Pledge dashboards
  then show real giving matched per household by email (given, due by today, pledged; fulfilled, on
  track, behind, or no email to match), with the same columns in the CSV. Gift amounts are shown only
  to people who can open Giving. Without Giving, both modules work on their own.
- **Member app (PWA).** A phone-first app for members at `/app` (and `/<locale>/app`), opened
  from a phone browser and installable on the home screen, served by the same Worker, database,
  sign-in and languages as the website. Bottom tabs **Main** (church info, service times,
  contact, news, latest sermon), **Events**, **Groups** (my groups, directory, join requests) and
  **Giving** (funds; the gift itself uses the website's `/give` checkout). A hamburger menu holds
  the account, the enabled languages and a link to the full website. Super admins choose the tabs
  under **Settings → Member app**; all four are on by default and a tab hides while its module is
  off (so Giving never shows on D1). Offline, recently opened public app pages still load;
  personal pages are never cached on the device. See
  [docs/features/member-app.md](docs/features/member-app.md).
- **Public dates for modules.** Pledges and Missions have optional **Public from** and **Public
  until** dates in **Settings → Modules**. Outside them the public pages and menu link are hidden
  while the admin pages stay available. Any capability can opt in with `"schedulable": true` in
  `config/capabilities.json`.

### Operator impact

- Six new forward migrations: D1 `0055_pledges.sql`, `0056_missions.sql` and `0057_sms.sql`,
  Postgres `0047_pledges.sql`, `0048_missions.sql` and `0049_sms.sql`. Back up first and apply
  them in order before deploying. `0057`/`0049` add `sms_settings`, `sms_log`, `member_messages`
  and `member_message_outbox`, and three `people` columns (`sms_opt_in`, default off,
  `sms_opt_in_at`, `sms_topics`). Pledges, Missions and Announcements stay off on an existing
  installation until a super admin turns them on, and no preset includes them. Setup doctor
  expects the new tables. Three new admin areas (`pledges`, `missions`, `announcements`) can be
  granted per person. See [Upgrading 1.7.0 to 1.8.0](docs/upgrade.md#upgrading-170-to-180).
- Text messages stay off after the upgrade: no provider is chosen and nobody is opted in. The
  only new secrets are the optional provider keys (`TWILIO_ACCOUNT_SID` and
  `TWILIO_AUTH_TOKEN`, `BREVO_API_KEY`, or `WHATSAPP_ACCESS_TOKEN`), set as Worker secrets for
  the provider you pick. Queued
  announcements drain on the existing hourly cron. No new binding, cron trigger or dependency.
  Every email now uses the default branded layout; pledge confirmations and announcements use
  the existing email binding.
- Member app: no migration, secret, binding or dependency. It is on by default after the
  upgrade at `/app`; turn it or single tabs off in **Settings → Member app** (stored as
  `app.enabled` and `app.tab.<tab>` settings). New public files `public/app-icons/*.png`.

## [1.7.0] - 2026-11-20

Upgrading from 1.6.0: see [Upgrading 1.6.0 to 1.7.0](docs/upgrade.md#upgrading-160-to-170).
This release is about event registration: free events on D1, household and group sign-up,
an event builder, a back office with a phone check-in desk, and an optional event logistics module.
Registration can also be installed on its own with the new `event-registration` preset.

### Added

- Registration now runs on Cloudflare D1 for free events. Paid events still need
  Supabase (PostgreSQL) and Stripe; on D1 the admin price field is disabled and a priced event
  is refused. Events have four stages (Hidden, Preview, Open, Closed) with **Open now**,
  **Close now**, **Hide**, and **Show** buttons and a **Visible from** time. Admins can duplicate
  an event (details and questions, not registrations; the copy starts hidden), write titles,
  descriptions, and question labels in every enabled site language, and add an optional poster
  image and an optional confirmation-number prefix. Seat limits no longer allow overselling.
  Free events can use a waitlist (on by default per event, can be turned off; paid events never
  waitlist). Every registration gets a confirmation number such as `R26-0001` and a party size. Guests still
  verify their email before registering. See [docs/features/registration.md](docs/features/registration.md).
- Registration for households and groups. An event has a **Max people per registration**
  setting (1 to 20, default 1). Signed-in members add household members with one tap. The whole
  party takes seats together; if it does not fit a free event with a waitlist, the whole party
  joins the waitlist. A paid sign-up costs the price times the number of people. Phone is
  optional, and a review step ("Review and confirm") shows everything before saving.
- Registration emails and a private page. Each registration gets a confirmation number and a QR
  code. Confirmed, waitlist, paid-confirmed (after Stripe), promotion and cancellation emails go
  out in the registrant's language, with a calendar (.ics) file and a private **Manage my
  registration** link. A newer email replaces the link from an older one, so only the latest
  link works. On that page (and from **My events** for signed-in members) people can edit
  names, phone and answers, press **Can't come** for one person, or cancel all, while the event
  is in Preview or Open and the new **Allow self-service changes** setting (on by default) is on.
  Paid cancellations are not refunded automatically; people are told to contact the office.
- Automatic waitlist promotion on free events when seats free up, oldest first. A party that does
  not fit is skipped for a smaller one behind it. Promoted people get an email.
- Event notes in every language, shown on the event page, the manage page and in emails.
- The roster shows people and phone, and the CSV adds **People** and **Phone** as the last columns.
  See [docs/features/registration.md](docs/features/registration.md).
- Registration form builder, ticket types and templates. On an event's admin page, build the
  form with question cards you drag into order. Types: short and long text, dropdown,
  checkboxes, yes/no, number, date, email, phone, section heading, and terms agreement.
  Ask once per registration or for each person, mark questions required, add help text,
  placeholders and a maximum length, translate labels and options into every site language,
  and use "Show only if…" to show a question when an earlier answer matches. A question that
  another depends on cannot be deleted, and a question with answers cannot switch between
  per-registration and per-person. Ticket types (such as Adult and Child) have their own price,
  optional limit and description; each person picks one, the event price is ignored when types
  exist, and limits hold without overselling (the whole group joins the waitlist on a free
  event). On D1 ticket prices must be free. The server records when a person agreed to the
  terms. Save an event as a template, start a new event from a template, or delete templates;
  templates never appear publicly. Public form, review, manage page, My events, emails and
  roster show ticket types and per-person answers, and list pages show **Full** when every
  ticket type is sold out. See [docs/features/registration.md](docs/features/registration.md).
- Page builder **Registration** block: pick an event and show its title, date, place, optional
  seats left, and the right state (opens on a date, full or waitlist, closed) with a button
  (custom label; **View details** before sign-up opens). Hidden and template events render
  nothing. Events cards in **Admin → Events** have an optional **Link to a registration event**
  picker. See [docs/features/page-builder.md](docs/features/page-builder.md).
- Registration back office. Each event has a page for staff with an overview (seats taken and
  left, waitlist, sign-ups awaiting a decision, check-ins, people per ticket type, a tally for
  every dropdown, checkbox and yes/no question, and money collected and refunded on events that
  took payment) and a roster with search, status, ticket type, check-in and answer filters,
  sorting, paging, and a per-registration or per-person view. A detail panel shows the history
  of every change and lets staff edit the contact, people and answers, change a person's ticket
  type, add or remove a person, move between the waitlist and confirmed, cancel, resend the
  confirmation, and keep a staff note. If someone else changed the registration first, the save
  is refused with "reload and try again"; going over a seat or ticket limit asks for a confirm.
  **Requires approval** (free events only): new sign-ups wait **In review** and hold their seats
  until staff press Accept, Waitlist or Decline, and each decision emails the registrant; on these
  events the waitlist moves people up into review, not straight to confirmed. Staff can add
  walk-in and phone registrations by hand (paid events record cash or check, or complimentary;
  never a card charge), see possible duplicates, set a reminder email N days before the event,
  and email everyone in a filtered group (plain text with `{name}`, `{event}` and
  `{confirmation}`; the first 20 go at once, the rest hourly). A phone-first **check-in desk** at
  `/admin/registration/<id>/checkin` finds people by search or by scanning the QR code in their
  email, checks people in, undoes, checks out or checks in a whole group, asks for a ticked
  confirm before checking in anyone not confirmed, keeps several desks in step every 10 seconds,
  and shows only names, ticket types, the confirmation number and the status. Printable badges
  and a sign-in sheet, and a new one-row-per-person CSV. On Postgres with Stripe, staff with
  payment operations can refund all or part of a card payment (optionally cancelling), Stripe's
  refund notices update the same running total without double counting, and offline refunds can
  be recorded. Registration admins can give any member a **Viewer**, **Check-in desk** or
  **Registrar** role on one event; the role is checked before the page runs and again for every
  action. See [docs/features/registration.md](docs/features/registration.md).
- Registration event logistics, an optional module (`event-logistics`, off by default, needs
  Registration, works on D1 and Postgres). Each event turns on any of **Housing (rooms)**,
  **Tables (seating)** and **Small groups**, which add tabs to the event page. Housing has places
  to stay (hotel, dorm or cabin, campsite, other), room types and rooms added by range
  (`101-120, A1-A6`); rooms start not ready and must be marked ready before anyone is placed.
  Dorms and campsites default to fixed beds (a full room refuses), hotels and other places to
  flexible beds (going over asks first); each place can change it. Rooms can be for anyone, a
  single gender (by a per-person question chosen in the event settings) or one party only;
  breaking the rule asks first. People are put in rooms with the rest of their party by default,
  moved, swapped, or taken out, and moving or removing someone already checked in asks for a
  reason kept in the history. Tables are added in bulk and seated by hand or by **Auto-seat**:
  a preview that keeps parties together and fills tables evenly, keeps existing seats or starts
  over, and can spread out people with one tag and give tables with one tag a host with another;
  applying refuses if anything changed since the preview. Small groups have an optional size
  limit and a leader, and can be filled from the answer to a per-person choice question (one
  group per answer, reusing a group already named after it). Staff tags label people by hand or
  by answer. Prints: room list, door signs, table list, table cards and group list, with names
  only. Only confirmed and in-review people can be placed (waitlisted people once checked in;
  never people awaiting payment). Cancelling a person or registration, or declining a sign-up,
  frees their room, seat and group; moving to the waitlist keeps them. The check-in desk shows
  each person's room and table, and registrants see their room, table and group on the manage
  page, My events and the reminder email when the event's **Show registrants** switch is on.
  New copy in German, Spanish, French, Portuguese, Japanese, Korean, Vietnamese, Indonesian,
  Malay and Hindi is AI-assisted; community review welcome. See
  [docs/features/event-logistics.md](docs/features/event-logistics.md).
- An `event-registration` setup preset for churches that only want event sign-up. It turns on
  Registration alone and runs on the default Cloudflare D1 database, where every event is free:
  `npm run onboard -- --preset event-registration`. Paid events need Supabase (PostgreSQL) and
  Stripe from the start (`--backend supabase`); Event Logistics stays a later opt-in in
  **Settings → Modules**. A new `church-event-registration` entry in `config/editions.json`
  describes the matching single-feature edition. See [docs/editions.md](docs/editions.md).
- With the Events module off and Registration on, the home page lists the events people can sign
  up for in the upcoming-events spot. The admin dashboard has a **Registration** shortcut.

### Changed

- Operator impact for the `event-registration` preset: none for existing installations. No
  migrations, bindings, secrets, or module defaults change. The preset only affects new
  installations, and its module list (Registration) is fixed from this release on.
- Operator impact for Registration event logistics (see [Upgrading](docs/upgrade.md#registration-event-logistics)):
  - D1: apply `migrations/0054_registration_logistics.sql`. Postgres: apply
    `migrations-supabase/0046_registration_logistics.sql`. Both add defaulted columns to
    `reg_events` and ten new tables, with no backfill. The setup doctor now expects the new
    tables.
  - The module stays off after upgrading (the migration writes `module.event-logistics = 0` on a
    database with data) until an administrator enables it in **Settings → Modules**; then each
    event turns on its own parts. No preset includes it.
  - No new secrets, bindings, cron triggers, or dependencies.
  - People with a role on one event also reach that event's five logistics prints
    (`room-list`, `door-signs`, `table-list`, `table-cards`, `group-list`) with the view role.
  - Identity merge: who placed a person is kept as history; no new merge conflict.

- Operator impact for Registration back office (see [Upgrading](docs/upgrade.md#registration-back-office)):
  - D1: apply `migrations/0053_registration_back_office.sql`. Postgres: apply
    `migrations-supabase/0045_registration_back_office.sql`. Both add defaulted columns and the
    tables `reg_checkins`, `reg_activity`, `reg_event_access` and `reg_outbox`, and backfill
    `payment_method = 'stripe'` where a Stripe Checkout session exists. The setup doctor now
    expects the four new tables.
  - New npm dependency `jsqr`, loaded only on the check-in desk page.
  - No new secrets, bindings, or cron triggers. The daily `0 13 * * *` job also sends event
    reminders (up to 40 per run) and the hourly `0 * * * *` job also sends queued bulk email (up
    to 60 per run).
  - People with a role on one event reach only `/admin/registration/<id>` (with its exports,
    badges and sign-in sheet) and `/admin/registration/<id>/checkin`. Per-event viewers and
    registrars can now download that event's CSV.
  - Identity merge: a person with a role on one event is a hard conflict, like an event admin.
  - Both roster CSVs now start with a UTF-8 byte-order mark. Columns are unchanged, but a script
    that reads the first column header may need to strip the mark.
- Operator impact for Registration form builder (see [Upgrading](docs/upgrade.md#registration-form-builder-ticket-types-and-templates)):
  - D1: apply `migrations/0052_registration_builder.sql`. Postgres: apply
    `migrations-supabase/0044_registration_builder.sql`. Existing option text becomes option keys
    with the labels copied; stored answers are not rewritten.
  - No new secrets, bindings, or cron triggers.
  - The roster CSV appends **Ticket types** (only for events with types) and per-person question
    columns at the end. Earlier columns are unchanged.
  - The admin question editor is now a React island (admin pages only). Public pages are unchanged.
- Operator impact for Registration (see [Upgrading](docs/upgrade.md#upgrading-160-to-170)):
  - D1: apply `migrations/0050_registration_d1.sql`. It creates the registration tables plus
    `group_reg_events` and `event_admins` (used by the Member Portal's event prayers and the
    event-admins panel). Existing D1 installations keep Registration **off** after upgrading
    (the migration writes `module.registration = 0`) until an administrator enables it in
    **Settings → Modules**. Fresh installs follow setup's module choice. The setup doctor now
    expects these tables on D1.
  - Postgres: apply `migrations-supabase/0042_registration_v2.sql`. It adds columns and
    backfills existing registrations with a legacy idempotency key, one attendee row each, and
    a per-event confirmation number in id order.
  - The roster CSV column order changed to Confirmation, Name, Email, Status, Party size,
    Amount, Registered, then the questions. Update any script that reads exports by position.
  - Identity merge: on D1, a person who is an event admin is now a hard merge conflict, the
    same as on Postgres.
  - Setup treats only Giving (not Registration) as requiring Postgres.
- Operator impact for Registration party flow (see [Upgrading](docs/upgrade.md#registration-party-flow-and-emails)):
  - D1: apply `migrations/0051_registration_party.sql`. Postgres: apply
    `migrations-supabase/0043_registration_party.sql`. Both only add columns, with no backfill.
    Existing events stay at 1 person per registration with self-service on.
  - Registration pages and the admin events list now show dates and times in the church's time
    zone. They showed UTC before.
  - The private page's API needs `NEWCOMER_RATE_LIMIT_SECRET`. Setup generates it; an install
    without it shows "can't load right now". Signed-in member sign-ups need the
    `IDENTITY_SOURCE_KEY_*` secrets, which setup manages.
  - The existing daily cron (`0 13 * * *`) now also retries unsent confirmation emails. There is
    no new cron. The first run after the upgrade does not email older registrations.
  - `/register/qr/...` is a public, cacheable image route that holds only the confirmation
    number. Email links end in `?campus=<slug>`. Email delivery needs the Cloudflare email
    binding, as for other emails.
  - The roster CSV gains **People** and **Phone** as the last columns; earlier columns keep
    their order.

### Fixed

- Registration on D1: the admin menu no longer links to **Stripe operations**, which failed there
  because its tables exist only on Postgres, and the payment operations permission is no longer
  offered. Super admins can give a staff member the **Registration** area again; the checkbox was
  disabled on D1. The setup doctor no longer asks a D1 site to configure Stripe, which it cannot
  use. Without the Member Portal, pressing **Register** twice lands on the confirmation page
  instead of a missing **My events** page.
- Maintainers: CI now prints the Vitest results for the Postgres steps as well as writing the
  JSON report, so a failing test is named in the log. Postgres tests pin their session to UTC, so
  identity-merge step-up checks no longer fail on a local server whose time zone is not UTC.

## [1.6.0] - 2026-11-14

Upgrading from 1.5.0: see [Upgrading 1.5.0 to 1.6.0](docs/upgrade.md#upgrading-150-to-160).

### Added

- Language infrastructure (no operator action required for the language settings themselves). A registry of
  supported languages, installation-wide `locale.enabled` / `locale.default` settings editable
  under **Settings → Languages**, a requested → default → English fallback chain, language
  negotiation at `/` (cookie from the switcher, `Accept-Language`, default), a switcher that
  becomes a dropdown above three languages, a reusable per-language tabbed editor in admin
  forms, and `--locales` / `--default-locale` setup flags with a multi-select in onboarding.
  Upgraded installations keep exactly English and Chinese with English as the default; nothing
  changes until an administrator saves new language settings. Disabling a language hides it and
  never deletes content. Setup manifests are `schemaVersion: 2` (version 1 still reads) and
  onboarding preferences are `schemaVersion: 2` (version 1 still reads). `--locale x` alone keeps its
  earlier meaning (English and Chinese enabled, x the default); `--locales` narrows or widens the set. See [docs/i18n.md](docs/i18n.md).

- Language support for ten more languages: Spanish (`es`), Brazilian Portuguese (`pt`, BCP-47
  `pt-BR`), French, German, Japanese, Korean, Malay (`ms`), Indonesian (`id`), Vietnamese, and
  Hindi are registered and selectable in Settings and onboarding, each with its own lazily loaded
  dictionary file. All ten are fully translated (AI-assisted, glossary-guided, and checked by
  `scripts/i18n/check.mjs` for keys, placeholders, HTML tags, script, and untranslated copy;
  community review welcome). Upgraded installations still enable only English and Chinese. Japanese, Korean,
  and Devanagari get system font stacks and Japanese and Korean the CJK line height. A
  translation toolkit ships with it: `scripts/i18n/export-keys.mjs`, `scripts/i18n/check.mjs`, a
  church glossary in `docs/i18n/glossary.md`, and per-language capability and readiness copy in
  `src/i18n/catalog/<code>.json`. See [docs/i18n.md](docs/i18n.md).
- The README is available in all twelve languages (`README.<code>.md`, AI-assisted) with a
  language bar at the top; `README.md` stays English and authoritative. The short Chinese summary
  section in the English README is replaced by the full Chinese README. See
  [README translations](docs/i18n.md#readme-translations).
- Admin editors for ministries, teams, service types, custom pages, events, announcements,
  navigation links, and the site identity settings (name, tagline, service times) now read and
  write every enabled language, not only English and Chinese.

### Changed

- The "Han text means Chinese" display heuristic for legacy sermons, bulletins, and plan
  subtitles now applies only to Latin-script languages. Japanese, Korean, and Hindi pages no
  longer hide rows because they contain Han characters. Prayer sheets and testimonies are matched
  by their explicit language along the fallback chain.
- Locale columns now reference a `supported_locales` lookup table instead of a hard-coded
  `CHECK (locale IN ('en','zh'))`, so adding a language later is an `INSERT`, not a schema
  change. Operator impact: apply the new forward migrations before deploying. D1 gets
  `0041`-`0049` (the lookup table, then rebuilds of the translation and related tables; back up
  first, rebuild time grows with table size), and Supabase/PostgreSQL gets `0041`. No data
  changes and no behavior changes; an upgraded installation still offers English and Chinese until an
  administrator enables more languages. See [Language lookup migrations](docs/upgrade.md#language-lookup-migrations).

- New Church4Christ logo: a teal church and cross sheltering an orange figure that forms a
  "4". The browser favicon, the onboarding page, the README header, and the 1280×640
  social preview use it, and the demo seed sets it as the demo church's logo
  (`site.logo_image_key`). Source files and colors are in `docs/images/brand/`. Existing
  installations keep their own uploaded logo; only the favicon changes for them.

### Fixed

- In the ten newer languages the public header put every link under **More**; built-in links
  now sort into Welcome, Explore, Connect, and Get Involved in every supported language.
- A paid Registration checkout started from a page in one of the ten newer languages failed its
  stored-request check during Stripe recovery; any supported language now passes.
- The serving menu's "Serve" link highlights correctly in every supported language.

## [1.5.0] - 2026-11-14

Upgrade notes: [Upgrading 1.4.0 to 1.5.0](docs/upgrade.md#upgrading-140-to-150):
[Member Portal on D1](docs/upgrade.md#member-portal-on-d1),
[Production Giving](docs/upgrade.md#production-giving),
[Service Planning](docs/upgrade.md#service-planning).

### Added

- Member Portal now runs on the default Cloudflare D1 database: households, groups and
  protected group files, calendar, opportunity discovery, and church, group, and private
  prayers. New D1 migration `0039_member_portal_d1.sql` adds the `group_files` and
  `prayer_items` tables. Demo prayer items are part of the D1 demo seed.
- Production Giving on Supabase and Stripe. Stripe now has an explicit live mode
  (`STRIPE_MODE=live` plus `STRIPE_LIVE_CONFIRMED=1`) alongside the default test mode.
  Checkout offers cards, wallets, and ACH bank debits (`us_bank_account`); Stripe emails
  per-payment receipts; donors change or cancel recurring gifts in Stripe's Billing Portal;
  yearly recurring gifts are supported. ACH gifts are recorded as pending and settle or fail
  from Stripe events.
- Giving ledger accuracy: each gift records live or test mode, the Stripe payment time
  (`paid_at`), refunded amounts (partial refunds are netted out), the charge id, and
  `disputed` status. Refunds and disputes are matched to gifts by the database, including
  refunds of recurring payments. `invoice.payment_failed` marks a recurring gift past due
  without any app email, and `customer.subscription.updated` syncs amount, interval, and fund.
- Annual giving statements: a printable page at `/my/giving/statement/<year>` and an admin
  page at `/admin/giving/statements` that queues a statement email for every donor, drained
  in small batches by the existing five-minute job (no new schedule).
- Giving admin: funds gain a description, a default flag, and a tax-deductible flag; manual
  gifts use the `giving.currency` setting; totals are per currency and net of refunds; CSV
  export of gifts; audit rows for manual gifts, fund edits, statement batches, and exports.
- PostgreSQL migration `0039_giving_production.sql` (details under Operator impact).
- **Service Planning** (`planning`, 服事流程): a timed run sheet for each service or event
  (live start times, fixed starts, overrun and overlap warnings, leader-only cue notes, print
  view, copy from a previous event), rehearsal sessions with called people and call times,
  member availability windows, a "find a time" search that ranks slots by conflicts, a team
  availability calendar, rehearsals and run-sheet duties in the member calendar and calendar
  feed, and automatic email on schedule, change, cancel, and a reminder. It is a new module in
  Volunteering that works on D1 and Supabase. See
  [`docs/features/service-planning.md`](docs/features/service-planning.md).

- The Supabase setup guide opens its Stripe section with a short, no-code overview for churches
  and nonprofits, linking Stripe's official pages for account activation, the nonprofit fee
  discount, receipts, the customer portal, ACH, keys, webhooks, and test cards.

### Changed

- Children's check-in and volunteer scheduling now work at phone width (375px): Today
  check-ins are cards with a full-width Check out button, the scheduling matrix and the
  availability grid become per-date and per-member cards, kiosk inputs open the right phone
  keyboard, and buttons, inputs and the admin top bar meet touch-size targets with 16px
  inputs. The Kiosk tab shows a QR code of the kiosk link, drawn on the server with the new
  `qrcode-generator` dependency (MIT, no dependencies). Forms that carried a `data-confirm`
  message (deleting a team or service type) now actually ask before submitting. The Accept or
  Decline email shows a short button instead of the raw link. Installing the update needs
  `npm ci` only; there are no migrations or settings to change.
- `portal` no longer requires the Supabase backend; only Giving and Registration do. A
  portal-only selection now resolves to D1, and a selection that also includes Giving or
  Registration still resolves to Supabase.
- Registration-dependent portal parts (event-scope prayers, event administrators, My
  registrations) are hidden, and no Registration table is read, when the `registration`
  module is off. `/my/serving` returns 404 when Volunteer Scheduling is off.
- Stripe objects and events must now carry a `livemode` equal to the configured mode;
  the previous hard `cs_test_` / `livemode: false` checks are gone. A mismatched event gets
  `400 livemode_mismatch` and is not stored (it was `400 live_mode_disabled`). Every Stripe
  request pins `Stripe-Version: 2025-03-31.basil`. Registration shares this client, so its
  paid checkout also follows the configured mode.
- The online give form is hidden, with a clear message, when Stripe is not configured for
  the current mode. The Billing Portal return URL now comes from `APP_ORIGIN`.
- Year totals on **My giving** bucket by the Stripe payment date in the church time zone and
  are net of refunds; test-mode rows count only on test-mode installations.
- The thank-you page says Stripe emails the receipt (the app never sent one).
- `people.stripe_customer_id` is now a legacy test-mode read fallback; customers live in
  `stripe_customers`, one per person per mode.

### Fixed

- The children's Kiosk tab QR label and hint, and the "My giving" link on the giving thank-you
  page, showed raw dictionary keys. A new test fails when any literal translation key used in
  source is missing from either dictionary.

### Operator impact

- D1 installations: apply the new migration `0039_member_portal_d1.sql` with the normal D1
  migration step before deploying. The migration keeps Member Portal off on an existing
  installation by recording `module.portal = 0` unless a choice is already saved; an
  administrator turns it on in **Settings → Modules**.
- Supabase installations are unaffected by the portal change: it has no PostgreSQL migration.
- **Supabase installations with Giving:** apply PostgreSQL migration
  `0039_giving_production.sql` with the normal Supabase migration step before deploying. It
  adds gift columns (`livemode`, `paid_at`, `refunded_cents`, `stripe_charge_id`), widens the
  gift method and status and recurring interval checks, and adds `stripe_customers`,
  `giving_statement_outbox`, `giving_audit_events`, and fund description / default /
  tax-deductible columns. Existing manual gifts become live; existing Stripe gifts stay test
  (they were test-only) and their `paid_at` is backfilled from `created_at`. Existing
  installations remain in test mode: no behavior changes until you opt into live.
- New variable `STRIPE_LIVE_CONFIRMED` (set to `1` together with `STRIPE_MODE=live`) is the
  explicit live opt-in; `STRIPE_MODE` now accepts `test` or `live`. Setup still provisions test
  mode and preserves a live opt-in when rerun. The webhook endpoint must be created at Stripe
  API version `2025-03-31.basil`; the doctor warns on stored events from another version.
- Update the Stripe webhook endpoint to the twelve events in the go-live checklist
  (`invoice.payment_failed`, `charge.failed`, `charge.dispute.created`, and
  `charge.dispute.closed` are new).
- No new bindings, secrets, or cron triggers. Statement emails ride the existing
  `*/5 * * * *` Supabase schedule.
- Service Planning: apply the new migration `0040_service_planning.sql` with your normal
  migration step before deploying: `npm run db:migrate:remote` on D1 and
  `npm run db:migrate:supabase` on Supabase (numbered `0040` there as well, after Production Giving's
  `0039`). It adds seven
  `planning_*` / `availability_windows` tables with `campus_id`, four default notification
  rules, and registers the new person references with the identity merge inventory. On an
  existing installation it also records `module.planning = 0`, so the module stays off until
  an administrator turns it on in **Settings → Modules**; a fresh installation follows the
  setup choices, and no preset includes Service Planning.
- Service Planning adds the `planning` administrator area, grantable on a person's page.
  Reminder emails use the existing daily reminder cron (`0 13 * * *`).

## [1.4.0] - 2026-11-14

Upgrade notes: [Upgrading 1.3.0 to 1.4.0](docs/upgrade.md#upgrading-130-to-140).

### Added

- Three focused setup presets: `checkin` (People & Households, Children Check-in),
  `volunteer-scheduling` (Volunteer Scheduling, Spiritual Gifts, People & Households), and
  `small-groups` (Groups, Fellowships, People & Households). They run on the default D1
  database and work with the installer's `--preset` flag.
- `npm run onboard -- --preset <key>` opens the browser form with that preset's features
  pre-checked; the form's reset button returns to the same preset.
- `config/editions.json` and `node scripts/editions/render.mjs` describe and render the
  single-feature edition repositories. Each edition is a README and agent guide that installs a
  pinned release of this repository with one preset; editions contain no application code.
  See [`docs/editions.md`](docs/editions.md).

### Operator impact

None for existing installations: no migrations, bindings, secrets, module defaults, or access
rules change. Existing presets keep their module lists. A preset's module list is recorded in
each installation's setup manifest, so the new presets' lists are fixed from this release on.

## [1.3.0] - 2026-11-13

### Added

- `npm run onboard` opens a local browser form for church, nonprofit, or campus identity,
  primary and secondary colors, a PNG/JPEG/WebP logo, language, first administrator,
  initial content, and feature checkboxes. It recommends the D1-backed Website + Community
  selection; Supabase-only modules require an explicit advanced choice. Preferences and
  uploaded logos stay in Git-ignored `.church/` files and can be reopened in later sessions.
- The existing installer accepts `--preferences .church/preferences.json` for both dry-run
  plans and setup. Initial setup applies identity and logo settings and stores brand colors
  locally for design-token generation. README, AGENTS.md, CLAUDE.md, and the setup guide
  describe the browser-first workflow and preference reuse by coding agents.
- Every deployment now serves a generated `/robots.txt` and `/sitemap.xml`. The sitemap
  lists public landing pages for enabled modules and published custom pages in English and
  Chinese with hreflang alternates; robots.txt names the sitemap and disallows admin,
  signed-in, token, kiosk, and API paths. Indexable public pages add Open Graph and Twitter
  card tags, and the home page adds a schema.org `WebSite` description.
- Optional `GOOGLE_SITE_VERIFICATION` and `BING_SITE_VERIFICATION` Worker variables render
  search-console ownership meta tags; malformed values are ignored.

### Changed

- Canonical, hreflang, and Open Graph URLs now use the deployment's `APP_ORIGIN` (falling
  back to the request origin) instead of the build-time `site` in `astro.config.mjs`, so
  each church's pages point at its own domain.
- Refresh npm dependencies, including Astro 7.3.3, React 19.3.0, Tailwind CSS 4.3.3,
  Wrangler 4.135.0, and current compatible adapters, fonts, types, and utilities.
  Replace `@cloudflare/vitest-pool-workers` with its official successor,
  `@cloudflare/vitest-plugin` 1.1.13. Keep TypeScript 6.0.3 and Vitest 4.1.11 because
  the Astro checker and Cloudflare test plugin do not yet support their newer major
  versions. Pin the checker's language server to 2.16.16 to avoid false frontmatter
  parsing errors in 2.17.0; see the
  [dependency compatibility notes](docs/upgrade.md#1-identify-what-will-change).
- Recognize the updated workerd socket-close message in the existing narrowly scoped
  PostgreSQL end-to-end test cleanup filter. Other unhandled errors still fail the suite.

### Upgrade notes

- From 1.2.0, no database migration is added: the latest forward migration remains
  `0038_community_workflows.sql` on both backends. Run `npm ci` and rebuild after pulling
  the dependency refresh. Node.js 22.22.1 remains the minimum runtime. No reseeding,
  bindings, secrets, or deployment procedure changes are needed; follow
  [the upgrade runbook](docs/upgrade.md#upgrading-120-to-130).
- Confirm `vars.APP_ORIGIN` is the domain visitors use: canonical links, `/robots.txt`, and
  `/sitemap.xml` now come from it. Then submit `/sitemap.xml` to search consoles if wanted.
- Onboarding only saves local preferences; it does not create resources or deploy a site.
  Existing installations need no migration, reseeding, new binding, or secret for this
  workflow. Use the existing upgrade/configuration process for subsequent site changes;
  saving new preferences does not overwrite the installed brand.
- Preserve `.church/preferences.json`, its uploaded logo, and `.church/branding.json`
  when moving an organization's build to another machine. Initial setup generates brand
  tokens; `npm run tokens` and production builds regenerate them from the local brand file.
  Organization type and time zone remain preference context for further customization;
  this form does not change the application's scheduling time zone.

### Documentation

- README now leads with what the project is (open-source church management software,
  church CMS, and a self-hosted Planning Center alternative), adds project badges, a
  feature comparison with its current gaps, an FAQ, and a Chinese summary. `package.json`
  gains description, keywords, homepage, repository, and issue links; it stays private.
- Add `llms.txt` and `CITATION.cff` at the repository root, a 1280×640 social preview image
  at `docs/images/social/social-preview.png`, and a "Search engines" section in the
  deployment guide.

### Fixed

- Community workspace entry buttons now persist the selected campus through the existing
  campus switch endpoint, so navigation to fellowships, groups, and workflows keeps its
  context. Workflow save redirects also retain the selected campus, including email links.

## [1.2.0] - 2026-09-15

### Added

- Campus community workspaces can directly manage Groups and member follow-up. Optional
  Fellowships add independent membership, meeting details, a default coordinator, and child
  groups. Existing groups remain directly managed by their campus until explicitly assigned.
- Reusable campus and fellowship workflows provide manual and new-member enrollment,
  assigned steps, due dates, progress notes, completion, cancellation, and reminder controls.
  Members receive a private task workspace. All new interface and email copy is English.
- Cloudflare email reminders use the existing hourly cron and EMAIL binding, with atomic
  delivery claims, failed-send backoff, pause controls, and explicit recovery for uncertain
  delivery. Reminders are disabled unless WORKFLOW_EMAIL_ENABLED=1.

### Upgrade notes

- From 1.1.0, apply all outstanding forward migrations 0027 through 0038 for the selected
  backend before deploying 1.2.0. These include the existing campus, identity, and Planning
  Center updates as well as 0038_community_workflows.sql on D1 and Supabase/PostgreSQL.
- Preserve existing database, R2, authentication secrets, and provider configuration; use
  [the upgrade runbook](docs/upgrade.md). This release does not reseed church data.
- Review [community workflows](docs/features/community-workflows.md) before enabling email.
  Confirm the sending domain, EMAIL_FROM, and APP_ORIGIN. No new cron trigger is required.
- Community administrators need the existing Groups grant. A fellowship coordinator label
  does not grant admin privileges. Identity merges with community references require review.


### Security

- Upgrade Astro, its Cloudflare/React adapters, Wrangler, the Workers test pool,
  and affected transitive dependencies to clear the 13 npm audit findings.
  Keep Vitest on its compatible 4.x release line. Pin native install-script
  approvals for npm 12. Operator impact: run `npm ci`, rebuild, and follow the
  normal deployment process to use the patched packages. No database migration,
  reseeding, secret, or application configuration change is required.

### Changed

- Renewed all 21 core modules with Sanctuary typography, forest-green navigation,
  purpose-specific public/member/admin workspaces, responsive layouts, keyboard
  editor controls, and nine bundled decorative images. English interface and demo
  presentation stay English; Chinese pages retain bilingual support. Existing
  personal names, messages, editor inputs, and authorization boundaries remain.
  README now includes 29 refreshed application screenshots and a repeatable capture
  inventory. No image service or API key is required for the packaged design.
- First setup now describes both starting-content choices explicitly and accepts
  `--no-demo-data` alongside `--demo-data`. Both keep the bundled design; no-demo setup
  retains schema, operational defaults, modules, church settings, and the first admin
  without sample business records. Noninteractive setup still defaults to no demo data.
  New managed initialization records `site.demo_content` without overwriting an existing
  choice. Operator impact: no migration or reseeding is required; neither flag clears an
  existing installation, and existing content remains protected during reruns and feature
  selection changes. Legacy initialized databases retain their absent content marker.
- Setup preserves Wrangler's structured stdout error messages when stderr is empty,
  extracting only the bounded, redacted diagnostic field. This keeps fresh-database
  detection working with JSON command errors without dumping query results or secret
  fields. No dependency change or operator action is required.
- Fresh administrator setup now creates its trusted verified contact and audit
  records atomically, so both demo choices can sign in after member-identity
  migrations. Reruns do not reverify existing or revoked ownership. PostgreSQL
  query compatibility fixes cover child attendance, scoped team scheduling, and
  security contact labels; PostgreSQL identity sessions require UTC as documented.

## [1.1.0] - 2026-08-18

### Added

- Added the optional Learning module on D1 and PostgreSQL for Sunday school, discipleship,
  and similar ministries. Its bilingual authenticated learner pages show provider-authoritative
  course/activity metadata, click-to-load privacy-enhanced YouTube, safe provider files and
  links, due dates, and submitted/returned state; assignments and quizzes remain in the provider.
- Added official Google Classroom OAuth/API support with minimal read-only and notification
  scopes, course mapping, renewable Pub/Sub registrations, authenticated notification receipts,
  bounded scheduled/manual/notification sync, and durable disconnect cleanup.
- Added Church4Christ Learning — Canvas Edition integration through scoped Canvas OAuth/REST and
  signed Live Events. The separately operated derivative is based on Canvas LMS by
  **Instructure, Inc.**, pinned to upstream commit
  `1c9f0bb8013ed69c4f2efe11fd483025469b7e6c`, licensed under GNU AGPL v3, and is not endorsed by
  Instructure, Inc.
- Added bounded provider retry/backoff, fair scheduled scans, fail-closed reconnect state, and
  PII-free structural synchronization logs while preserving the last complete learner snapshot.
- Added an optional Activity Score module on D1 and PostgreSQL with configurable group
  attendance, confirmed serving, registration engagement, and default-disabled Learning
  engagement dimensions; explainable member calculations, coverage, trends, and summary.
- Added the fictional local Genesis 1 Sunday-school demo, bilingual learner/admin screenshots,
  and the gpt-image-2-generated Learning workflow diagram and provenance.

### Security

- Provider credentials use a versioned AES-256-GCM server-side envelope; OAuth state, callbacks,
  notification identity, allowed provider origins, URLs, response sizes, pages, items, elapsed
  time, D1 queries, and provider subrequests fail closed at bounded limits.
- Learning stores only the normalized metadata needed for the hub. Grades and answers are not
  stored; comments, assignment bodies, uploaded files, file bytes, raw provider bodies,
  continuation tokens, and provider credentials never enter learner HTML or Activity Score.
- Google Classroom and Canvas remain provider authoritative. Church4Christ launches provider
  submission UI and never acts as a second gradebook, quiz engine, or file proxy.

### Upgrade notes

- Upgrade 1.0.0 installations by backing up and rehearsing the matched Worker/database/R2 and
  provider configuration in staging, then apply forward migrations `0017_learning.sql` through
  `0026_activity_score_learning.sql` in numeric order on D1 or Supabase/PostgreSQL before
  deploying 1.1.0. Do not rewrite frozen migration history or roll code back alone after `0026`.
- Existing installations must already have `0016_activity_score.sql`; 1.1.0 preserves that
  configuration and extends it only through forward migration `0026_activity_score_learning.sql`.
- Migrations `0017`–`0019` add the provider-neutral Learning graph, bounded sync leases, and URL
  policy fingerprint; `0020`–`0022` add Google OAuth/Pub/Sub receipt lifecycle and cleanup saga;
  `0023`–`0024` add Canvas OAuth/Live Events and cleanup saga; `0025` adds fair scheduling; and
  `0026` adds default-disabled Learning engagement to Activity Score without rewriting `0016`.
- Configure `LEARNING_CREDENTIAL_KEYS` before authorizing either provider. Google and Canvas
  credentials, Pub/Sub resources, Canvas allowed origins, cron verification, retention policy,
  provider disconnect, and the separate Canvas service/source obligations require operator work;
  `npm run doctor -- --strict` does not prove a successful provider round trip.

## [1.0.0] - 2026-08-12

### Added

- Added a canonical People/Household export for admins with full People access. Downloads
  use the exact 18-column create-only importer contract, partition households atomically
  across bounded CSV parts, and fail closed when records require repair.
- Added a separate super-admin-only pastoral-notes export with explicit acknowledgement,
  bounded CSV output, and PII-free `audit_events` records containing only actor, time,
  action kind, and numeric structural counts.
- Added immutable create-only source-column mapping profiles for People CSV imports. The
  workflow detects exact header-order drift, supports explicit constants and enum
  translations, and retains configuration without source rows or samples.
- Added aggregate Service Attendance on D1 and PostgreSQL: authorized staff can record and
  correct adult service totals, derive optional distinct child totals from historical
  check-ins, and download bounded identity-free CSV reports. Groups per-person attendance
  remains separately authorized.
- Added bilingual Newcomer follow-up on D1 and PostgreSQL: a consented public intake form,
  scoped staff queue and actions, exact-match People handoff, and super-admin configuration.
- Added a shared bilingual launch-readiness catalog used by setup, doctor schema v2, and an
  always-on admin checklist. Super-admin manual acknowledgements are versioned, and restore
  drills expire after 90 days.
- Added a fail-closed `v1.0.0` upgrade rehearsal from the immutable historical baseline for
  forward D1 and isolated-schema PostgreSQL migrations.
- Added operator runbooks for reviewing, staging, backing up, applying, verifying, and
  recovering from future upgrades.
- Documented the maintainer-only process for creating v1.0.0 and future releases.

### Changed

- Staging upgrade instructions now require an explicit staging Wrangler environment or
  configuration for both D1 migrations and deployment.

### Fixed

- Corrected contributor guidance to use the project's five current rules consistently.

### Security

- Database export examples keep backups and PostgreSQL credential files outside the
  repository and keep connection URLs and passwords out of `pg_dump` arguments.
- Staging and production upgrade steps require operators to verify the exact non-secret D1 or
  Supabase/Postgres target identifiers before migration.
- Newcomer public rate limits store only keyed hashes and counters, ignore forwarded client
  headers, and fail without writing when the managed rate-limit secret is unavailable.

### Upgrade notes

- Apply forward migration `0011_people_exports.sql` before deploying the pastoral-notes
  export. It creates the `audit_events` table and actor/time index on D1 and
  Supabase/PostgreSQL; audit failures suppress the sensitive CSV.
- Apply forward migration `0012_people_import_mappings.sql` before deploying saved People
  mappings. It creates the bounded `people_import_mappings` profile table on D1 and
  Supabase/PostgreSQL; profiles store headers and mapping configuration, not uploaded rows.
- Apply forward migration `0013_service_attendance.sql` before deploying the Attendance
  admin console. It creates `service_attendance`, `service_type_checkin_events`, and
  `service_checkin_link_state` on both D1 and Supabase/PostgreSQL; no adult roster is stored.
- Apply forward migration `0014_newcomers.sql` before enabling Newcomers. It creates the
  bilingual form configuration, queue, activity, operation receipt, and hashed rate-limit
  tables on both D1 and Supabase/PostgreSQL.
- Apply forward migration `0015_onboarding.sql` before opening the launch checklist. It
  creates versioned manual acknowledgement storage on D1 and Supabase/PostgreSQL.
- Migration files `0001` through `0015` in both `migrations/` and `migrations-supabase/` are
  the frozen `main` baseline. Disposable local/CI databases do not freeze a proposed migration
  before merge, but merge to `main` or use by a persistent/shared/deployed installation does.
  Corrections after that boundary must use a new numbered forward migration.
