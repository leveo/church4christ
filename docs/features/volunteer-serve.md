# The serve module (volunteer scheduling)

## What it does

The serve module (volunteer scheduling) is how your church organizes people to serve:
worship, children, hospitality, tech, and every other team. It answers the weekly
questions — who is on next Sunday, what roles are still open, who has not confirmed yet —
and it lets volunteers see and respond to their own schedule.

Everything is built from four simple pieces. A **ministry** (like Worship) contains one or
more **teams**; a team defines its **positions** (like Vocalist or Sound); and a **plan** is
one dated service that needs some of those positions filled. When a leader puts a person in a
position on a plan, that is an **assignment**. Assignments start as Unconfirmed, and the
volunteer either Confirms or Declines.

Around that core are the everyday tools: a spreadsheet-style matrix for scheduling a whole
month at once, open slots volunteers can claim themselves, blockout dates so no one is booked
while they are away, an availability view, a spiritual-gifts quiz that suggests where someone
might serve, an apply-to-serve flow, automatic reminder and digest emails, and a personal
calendar each volunteer can subscribe to.

## How your team uses it

**The serve landing page.** Volunteers start here: their upcoming assignments, open slots they
could pick up, and links to the gifts quiz and to apply.

![The serve landing page](../images/serve/serve-landing.png)

**Setting up teams.** An admin creates a ministry and its teams. A new-ministry wizard walks
you through naming the ministry, adding teams, and listing each team's positions in one guided
flow, so a new area of serving is ready in a few minutes.

**Scheduling with the matrix.** This is the leader's main tool. The matrix lays out plans down
one axis and positions across the other, so a leader can fill an entire month at a glance.
Click a cell to assign someone; the site warns if that person is already booked elsewhere that
day or has a blockout, and the leader can still go ahead if they mean to.

**Who can be assigned.** On the matrix and on the page of a plan, everybody who schedules assigns active members of the team
who belong to its campus, young helpers in the team included. Somebody who helps once, such as a guest musician, needs
a profile in the campus and is added to the team first (see **Who can be added** below). Volunteers claim open slots by the same
rule. When nobody was assigned, the page gives the reason and no email is sent. Schedules are changed by staff with the Serve grant and by
the leaders of the team. Dates that a person already has stay when they leave the team: they can still be seen, confirmed, declined and removed.

**When somebody leaves the campus.** People who are in a team or on a date, and whose membership in the campus has ended, stay in the
list of those who manage the team, with the note *not in this campus now* and without contact details or blockout dates. They keep their place until
somebody removes them on the page of the plan or of the team.

**With several campuses.** A schedule, its positions and the people on it belong to one campus. This also holds while **All campuses**
is selected. A new team belongs to the campus of its ministry. While **All campuses** is selected, the pages ask for a campus before you
create a team without a ministry, a new ministry or a new service type. Nothing is saved without one, and the page keeps what you typed.
The [upgrade notes](../upgrade.md#serving-teams) explain how to check entries that were made earlier.

![The scheduling matrix](../images/serve/matrix.png)

**One plan at a time.** Each plan also has its own page showing every position, who is on it,
and their status (Unconfirmed, Confirmed, Declined). Leaders generate future plans in one step —
the site copies a service's needs forward week by week, up to about a year ahead.
English pages keep every plan available under its date and localized service name, while
omitting optional Chinese editorial titles or series. Chinese pages show the original
subtitles. This display rule never changes stored titles, assignments, people's names,
or response messages.

To take a position off a date, set its needed number to 0 and save.

![A single plan's detail page](../images/serve/plan-detail.png)

**Volunteers respond.** When a leader assigns someone, that volunteer gets an email with a
single-use link to accept or decline — no sign-in required. The link works in every browser: whichever
campus is selected there, and also when somebody else is signed in. It shows and answers only this
one date, and the selected campus stays as it is. Opening the link answers nothing; the volunteer
presses **Accept** or **Decline** on the page. A decline immediately emails the
team's leaders so they can find a replacement instead of discovering the gap on Sunday.
Volunteers can also **claim** an open slot themselves from the serve page.

**Blockouts.** A volunteer marks the dates they are unavailable — a weekend away, a season of
travel — as single days, ranges, or repeating dates. Leaders see those blockouts while
scheduling, so people are not booked when they cannot be there.

![Setting blockout dates](../images/serve/blockouts.png)

**Availability, at a glance.** Leaders can open an availability view that shows, for a team,
who is free and who is blocked across upcoming plans — useful when you need to fill a hole fast.

![The availability matrix](../images/admin/console-availability.png)

**The gifts quiz.** People who are not sure where to serve can take a short spiritual-gifts
assessment: 40 statements answered on a simple "never to always" scale.

![The spiritual-gifts quiz](../images/serve/gifts-quiz.png)

The results highlight a person's top gifts and, from those, recommend ministries that fit —
which they can add to their interests so leaders know they are open to serving there.

![The gifts quiz results with recommendations](../images/serve/gifts-results.png)

**Applying to serve.** When someone wants to join a team, they apply from the site. The team's
leaders get an email, review the application, and approve or decline it; the applicant is
emailed the result either way. Every open team and serving date is also gathered onto one
**opportunity board** at `/serve/opportunities` that anyone can browse and apply from — see
[People & households](people-households.md).

**Suggested volunteers.** On their team's page, team leaders see people who showed interest in the ministry, or whose
gifts quiz recommended it, and who are not in the team yet. The leader clicks **Invite to serve**, and the site emails
that person an invitation with a link to apply. This list shows names, not addresses. When no invitation was sent, the
page gives the reason, for example that the person is already in the team.

**Who can be added.** Team leaders add, invite and approve active adults of the team's campus. Young helpers under 18 are
added, invited and approved by staff with full serving rights (the Serve grant, or a super administrator); the page says so and asks
them to confirm first. Your church follows its own child protection rules for young helpers. "Under 18" means a birthday less than 18
years ago or the child role in a household; somebody with neither counts as an adult. People who are already in a team stay in it.
The same holds for the person who becomes the leader of a new ministry, because they join its first team.
Cancelling the question there brings the form back with what was typed.

**Applications for the serving staff.** Some applications are decided by staff with full serving rights. The leader sees a note
about it. Staff find these applications first on the **Applications** tab of the volunteer console, with their number.

**How many invitations.** A team leader can send 30 invitations in an hour, and staff with the Serve or People grant 300, which is more than a whole service needs. One
person receives up to three invitations a day (UTC), from everybody together. When a number is reached, the page says how long to wait and keeps
the chosen team.

**Audit history.** Each person who is added to a team or removed from it gets an entry in the audit history, with who did it.
Merging two profiles has a record of its own. The [upgrade notes](../upgrade.md#serving-teams) have a query that lists the entries.

**My schedule and calendar.** Every volunteer has a personal schedule and a month calendar,
plus a private subscribe link that adds their serving dates to Apple Calendar, Google Calendar,
or Outlook — so their commitments show up next to the rest of their life.

![A volunteer's personal calendar](../images/serve/calendar.png)

**Reminders and the weekly digest.** The site nudges people automatically: a reminder to anyone
still unconfirmed as their service approaches, and a weekly digest listing each person's serving
for the coming week. These run on their own; a leader never has to send them by hand. (Which
reminders run is controlled on the Email tab — see [Email and automation](email-automation.md).)

**On a phone.** The scheduling matrix turns into one card per service date: the date with its
weekday, then each position, who is serving with their status, and a full-size assign control
for leaders. Accept, decline and claim buttons, the blockout form, and the personal calendar are
all sized for thumbs. The calendar shows your agenda first with the month as compact day dots,
and offers a Subscribe link, an **Add to Google Calendar** link, and a copy button. Declining
asks for confirmation, and the Accept or Decline link in the request email shows the weekday,
date and service time.

![The scheduling matrix on a phone](../images/mobile/serve-matrix.png)

## How it fits together

The diagram shows the four building blocks across the top, how a plan turns into assignments,
and two swimlanes for what leaders do and what volunteers do.

![The serve module structure and swimlanes](../images/diagrams/volunteer-serve.svg)

## For developers

- **Structure & scheduling:** `src/lib/ministryDb.ts` (ministries/teams, the new-ministry
  wizard), `src/lib/teamDb.ts`, `src/lib/teamInvite.ts` (invitations), and `src/lib/planDb.ts` (`ensureWeeklyPlans`, `assignPerson`, `canBeAssigned`,
  `getConflicts`, `claimOpenSlot`, `respondToAssignment`, `getTeamAvailability`). Pages live
  under `src/pages/[locale]/serve/` (`plans`, `matrix`, `teams`, `apply`, `gifts`) and the
  admin console tabs in `src/components/admin/`.
- **Volunteer self-service:** `src/lib/myDb.ts` (schedule + blockouts), `src/lib/calendar.ts`
  and `src/lib/ical.ts` (the `webcal` feed at `src/pages/cal/[token].ics.ts`).
- **Gifts & applications:** `src/lib/giftQuiz.ts` (scoring, normalized per gift) with the
  question bank in `src/data/gift-questions.json`, and `src/lib/giftDb.ts`
  (`addRecommendedToInterests`). Applications route through `src/lib/notify.ts`.
- **Reminders/digest:** `src/lib/digest.ts` (`sendReminders`, `sendWeeklyDigest`), fired by the
  scheduled jobs in `src/lib/scheduledJobs.ts`.
- **Tests:** `test/planDb.test.ts`, `test/ministryDb.test.ts`, `test/teamDb.test.ts`,
  `test/ministryWizard.test.ts`, `test/giftQuiz.test.ts`, `test/giftDb.test.ts`,
  `test/teamInvite.test.ts`, `test/myDb.test.ts`, `test/ical.test.ts`, `test/digest.test.ts`, `test/notify.test.ts`.
