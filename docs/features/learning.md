# Learning (continue beyond the classroom)

## What it does

Learning gives Sunday school, discipleship, membership classes, and similar ministries an
authenticated place to continue between in-person meetings. Learners can find prepared
privacy-enhanced YouTube videos, provider-hosted files, ordinary links, assignments, quizzes,
due dates, and their current submission state in any of the site's interface languages. Files, videos,
and links come from Google Classroom; from Canvas, only assignments and graded quizzes are shown. Course and
activity titles appear as they are written in the provider.

Church4Christ is the provider-neutral learner hub and synchronization control plane; Google
Classroom or Canvas remains provider authoritative. Learners submit assignments and quizzes in
that provider's supported interface. Church4Christ then reconciles a bounded status snapshot—it
does not become a second gradebook or quiz engine.

![Bilingual workflow diagram showing Google Classroom and Church4Christ Canvas feeding Church4Christ secure synchronization, followed by connection and mapping, verification and synchronization, privacy-bounded metadata, learner videos/files/assignments/quizzes, submission in the provider, reconciled status, and optional Activity Score](../images/learning/learning-flow.png)

## Learner experience

A linked, enrolled learner opens `/en/learn` (or the same page in another site language), chooses a course, and sees only the
normalized metadata authorized for that live Person, provider identity, and enrollment. The
course page uses a click-to-load `youtube-nocookie.com` facade with no autoplay. An unlisted
YouTube URL is convenient but is not private or access control. Provider files and ordinary
links open the exact validated HTTPS destination in a new tab; Church4Christ neither iframes
the provider nor proxies file bytes.

The following real 1280×800 local-D1 captures use the canonical fictional Genesis 1 demo.
Seeded learner **Sarah Johnson** supplies the English view, including her submitted assignment
and not-submitted quiz state. Seeded learner **Grace Lin** supplies the Chinese view, including
her returned assignment and submitted quiz state.

![English Genesis 1 learner view showing Canvas status, course activities, due dates, submission state, and provider launch actions](../images/learning/genesis-1-en.png)

![Chinese Genesis 1 learner view showing localized course activities, due dates, returned/submitted states, and provider launch actions](../images/learning/genesis-1-zh.png)

Assignments and quizzes are always completed in Google Classroom or Canvas. Church4Christ shows
due, submitted, and returned metadata only. Grades are not stored; answers are not stored;
comments, assignment bodies, uploaded files, and file bytes are not stored or rendered either.

## Set it up, step by step

> **New in 1.9.2.** Older versions do not have these screens. Read
> [the upgrade notes](../upgrade.md#learning-programs-participant-links-and-larger-classes-new-in-192) before you update.

A staff member with the **Learning** permission does everything below at **Admin → Learning**
(`/admin/learning`). The page shows the same seven steps, marks what is finished, and names the
one to do next. No demo data or database work is needed.

1. **Server settings.** Whoever runs the website adds the provider keys once. See the
   [deployment runbook](../deploy.md#learning-module-and-shared-credential-key-ring).
2. **Add a connection.** Give the Google Classroom or Canvas connection a name.
3. **Authorize the account.** Sign in with a teacher account that belongs to the classes. For
   Google Classroom there is one optional box: *Also allow reading participants' email addresses*.
   It is used only for the suggestion in step 6.
4. **Create a program.** A program groups courses the way your church speaks about them, such as
   Sunday School. You can rename it later. **Archive** hides its courses from members and pauses
   their synchronization, including the one a provider notification would start; nothing is deleted,
   and **Restore** brings them back.
5. **Choose courses.** Put each class into a program. **Unmap** takes a class out again: members stop
   seeing it at once. If you map it again, it appears after the next synchronization, for the people
   who are still in the class.
6. **Link participants.** Open **Participants** beside a course, choose an account, find the church
   person, and press **Confirm and link**. Nobody sees a course before this step.
7. **Sync now.** Linked members then see their own courses at `/en/learn`. Later synchronizations
   also run by themselves, one course at a time.

### What members see, and what is left out

Members see work that the provider confirms is for **the whole class**. The rest is left out, because a
title, date, or attachment can already say something about one student:

- **Work for some students only is not shown to anyone here**, not even to those students. An item that is
  changed from the whole class to some students disappears at the next synchronization.
- **If the provider does not say who may see an item, it is left out too.** The Learning page counts these
  items separately and names the provider. If it concerns every assignment in Canvas, the server is probably
  too old: Church4Christ needs the field `visible_to_everyone` for assignments and quizzes. The
  [public Canvas source](https://github.com/instructure/canvas-lms) has it in the release branch
  `stable/2024-03-27` and in the later ones up to `stable/2024-05-22` that were checked, and does not have it in
  `stable/2024-03-13` or the checked branches before that. This was read in the source, not tried on a server.
- **Canvas pages, files, links, and tools are not shown.** Canvas lists them in modules, and that list does
  not say whether a module is open to some students only, so modules are not read. Assignments and graded
  quizzes are shown. Members open everything else in Canvas.
- **Canvas practice quizzes and ungraded surveys** have no status to show and are left out.

An item that cannot be read does not stop the class. It is skipped, and what was stored for it earlier stays
as long as the answer still shows that the item is for the whole class. If an entry does not even show which item
it is and whom it is for, it could be any stored one, perhaps one that was just limited to some students.
Then the unreadable items of that list are hidden until a synchronization can read them again. For each
class, the Learning page shows how many items the last synchronization could not read, and how many it left out
on purpose. It does not show which ones. If the first number stays above zero, look for unusual items in the
provider or report it to the project.

An entry of the class list that does not say who it is could be anyone. As long as there is one, nobody is taken
out of the class, so **a student who left may keep access until that entry can be read**. To end access at once,
unlink the student.

An answer that is not understood as a whole changes nothing. A Google Classroom page without its list but with
other fields is one, and so is a submission of a student who was not asked for. The class stops, the
Learning page says so, and members keep the last result.

**Participants** is read live and works the same way: an entry that cannot be read is left out, everyone else
is listed, and the page says how many entries are missing. An account can be linked only when its own entry
can be read.

If the provider refuses one class, for example because the connected teacher was removed from it, the page
names that class and the other classes of the connection continue.

### Linking people safely

A link decides who can read a person's course work, so the rules are strict:

- **A person confirms every link.** With the optional email permission the page may point out a
  church person who has verified the same address. It never selects them for you, and it never
  suggests anyone because of a name. An address that was only copied from an old record does not
  count as verified, and an address that several people or a household share suggests nobody. That also holds
  for a visit card that is not linked to the same person, and if the other person, household, or card is in another campus; the page then looks as if no address had matched.
- **One account, one person.** Within a connection an account belongs to one person at most, and a
  person has one account at most. Remove the old link before making a different one.
- **The provider is asked again** when you confirm, so an account that is not in that class cannot
  be linked.
- **Unlink** asks for one confirmation that names the person and says what is removed. It then stops
  access at once in every class of the connection and deletes the progress stored for that account. If the
  list changed after the page was opened, nothing is unlinked and the page asks staff to look again. This cannot
  be relied on across a restore: close all open admin pages before you restore an older backup. Nothing
  changes in the classroom, and the account and the person can be linked again. After a mistake, link the
  account again and sync: everything the provider still has comes back. Records of assignments that
  were deleted at the provider in the meantime do not. The audit log keeps an entry for
  each link and unlink.
- **People who are deleted, merged, deactivated, or no longer in the campus** lose access without
  any action. The page marks their link so that staff can unlink it and choose the right person.
  Records never move to another person. Two profiles of one
  person [cannot be merged yet](member-identity.md#merging-two-profiles-does-not-work-yet): link the account to the profile that the person uses.
- **Another campus** cannot see these courses, participants, or links.

### With several campuses

Each connection, with its courses, participants, and links, belongs to one campus, and a course can
only go into a program of the same campus. Only people who belong to that campus can be linked.
While **All campuses** is selected, the Learning page asks for a campus first, and nothing can be opened or
changed there before one is chosen. A connection cannot be moved to another campus later. With one active
campus there is nothing to choose.

The participant list is read from the provider each time the page opens and is not stored. It
contains the account ID, the name if the provider shares one, the role, and, only while one account
is being linked with the optional permission, its email address. Synchronization stores nothing
about participants who are not linked.

### Limits of one synchronization

One synchronization reads all participants, assignments, and materials of a course or changes nothing, so
members never see half a course. Only the status of the assignments may take several synchronizations: when a
class needs too many requests, the people who did not fit keep the status they had, and the next
synchronization starts with them. The Learning page says how many people are waiting. Press **Sync now** to
continue at once. Each run starts where the last one stopped and goes around the class, so in a class that never
fits in one run the page always shows some people waiting, but not always the same ones. This also
happens when a provider sends fewer records per page than were asked for: a class of 40 linked people with 60 assignments takes two synchronizations on Canvas with 50 records per page.
Waiting members who already have a status read on their course pages that some statuses are older than the last
synchronization. The schedule synchronizes one class per hour, in turn, and a large class does not come sooner:
with 10 classes, one that needs 3 runs takes about 30 hours unless staff press **Sync now**.
A weekly class that runs for a school year fits: assignments, materials, and attachments are read as
lists, and course work is asked for linked participants only, where the provider allows it.

One run may read 42 pages of up to 100 records, must finish within 25 seconds, and may hold up to 4,000
participants, activities, resources, and submissions together, counting the classmates who are not
linked. These classes were measured against made-up providers that answer in 0.3 seconds, on both
databases, with 40 materials each on Google Classroom:

| Class | Assignments | Google Classroom | Canvas |
|---|---|---|---|
| 230 participants, 10 linked | 60 | 17 requests, about 4 seconds | 14 requests, about 3 seconds |
| 40 participants, all linked | 60 | 29 requests, about 10 seconds | 28 requests, about 5 seconds |
| Largest class of 230 that fits | 100 | 35 linked, 42 requests | 35 linked, 41 requests |

The time depends on how fast the provider answers, because Google Classroom gives a whole class page by
page: a class of 40 that is linked completely fits while each answer takes less than about 0.8 seconds. A run
that takes longer stops, changes nothing, and is tried again at the next synchronization. Processing time on
the Workers Free plan was not measured.

- **Google Classroom** can be asked for one participant at a time or for the whole class. About 35
  linked participants fit in one run with up to 100 assignments. With more than that, the class is read as a whole,
  which fits while participants times assignments stay below about 3,600. Records of classmates who are
  not linked are then dropped as they arrive and never stored.
- **Canvas** is asked for groups of linked participants. Linked participants times assignments may be up
  to about 3,500 in one run. Long typed answers count too, because Canvas always sends them: one page may be 1 MB
  and one run 10 MB. The answers are not stored.

The rest follows in the next runs. A course stops completely when its participants, assignments, and materials do
not fit in one run, or when the assignments of the person who comes next do not, even if others would fit. The Learning page then names it and says that
the last sync stopped, and members keep the previous result. **While a class is stopped, a student who left it keeps access**; unlink the
student to end it at once. If one person does not fit, unlinking that person lets the class continue for the others. Otherwise start a
new class for the next term, or link fewer people. A member's own pages show
up to 4,000 activities and 4,000 attachments across all of their courses.

A link attached in Google Classroom opens directly when it leads to Google Forms, and otherwise opens its
Classroom item, where the original link is. Attachments of kinds that Church4Christ does not know, such as
NotebookLM notebooks, are left out. They are counted with the items that could not be read. Very long titles
are shortened.

## Administrator experience

An administrator with the dedicated Learning area grant opens `/admin/learning` to create and
authorize provider connections, manage programs, map courses, link participants, inspect connection
health and last-sync state, and start a manual sync. Scheduled reconciliation scans only enabled Learning installations with
active mapped courses. Authenticated provider notifications can accelerate reconciliation, but
the official provider API remains authoritative and every pass stays bounded.

![Learning administrator overview showing the fictional Canvas connection, active status, provider controls, and the Genesis 1 manual synchronization action](../images/learning/admin-overview.png)

The screenshot intentionally uses a fictional local Canvas snapshot: **Local fictional Canvas
snapshot** from demo data. Every provider launch shown by that snapshot
uses the reserved non-production host `https://canvas-learning.example.test`; the demo has no
provider credentials and assumes no provider network. Do not treat its health, OAuth, or
manual-sync buttons as a connected service. Replace it with an authorized real provider
connection before operational testing.

Transient rate limits and provider failures preserve the last complete snapshot and surface
staleness instead of partially deleting a course. Permanent authentication failures ask an
administrator to reconnect. Disconnecting a provider stops synchronization and removes the
credential envelope according to the documented cleanup path.

## Provider choices

- **Google Classroom:** Church4Christ uses the official Classroom API with administrator/teacher
  OAuth. Pub/Sub notifications, when configured, schedule authoritative reconciliation.
- **Church4Christ Learning — Canvas Edition:** an independently deployed Canvas LMS derivative
  communicates with Church4Christ through the Canvas REST API and, optionally, Live Events. It
  has its own PostgreSQL database, Redis, background-job workers, web/application services,
  object/file storage, deployment, backups, and source-publication obligations; it is not
  vendored into this Astro/Workers repository.

Provider choice is per program or course, so a church may operate Google Classroom for one
ministry and Canvas for another.

## Privacy and Activity Score

Personalized learner and administrator responses are `Cache-Control: no-store`. Provider
credentials remain encrypted server-side and never enter page HTML or browser JavaScript.
Provider URLs are normalized and allowlisted; unsafe destinations fail closed. Synchronization
logs contain bounded structural counts and error codes rather than People data, names, URLs,
tokens, raw bodies, or continuation tokens.

Learning engagement is an optional Activity Score source and is disabled with weight zero by
default. When explicitly configured, it counts only deduplicated assignment and quiz submission
events inside the selected window. Grades, lateness, course/activity titles, answers, files, and
comments never contribute. If Learning is disabled or disconnected, Activity Score renormalizes
the remaining available dimensions without deleting Learning events or changing the saved model.

## Retention, deletion, and operator verification

Version 1.1.0 intentionally has **no automatic time-based Learning retention/TTL job**. A provider
disconnect disables the connection and synchronization, but the two provider cleanup sagas retain
different minimum state. Canvas moves its encrypted credential into a cleanup task and deletes the
active credential row, Canvas OAuth state, event receipts, and webhook configuration. Google
disables its credential from active use and retains the encrypted provider credential until cleanup
finalization; it removes live registration rows locally, but Google OAuth state and notification
receipts are not removed by disconnect and remain subject to the retention policy.

Normalized courses, activities, identity links, enrollments, submission status snapshots, bounded
sync facts, and append-only activity events may remain as explicitly retained history.
Activity events retain stable source/event identifiers, provider and event type, Person, identity,
enrollment, course, and activity references, activity kind, and occurrence and ingestion timestamps.
Those references and timestamps are sensitive congregation engagement facts even though the rows
contain no grades, answers, comments, assignment bodies, uploaded file bytes, or raw provider
payloads. All retained Learning rows therefore need an operator-approved retention period.

Document the church's purpose, retention duration, deletion approver, backup impact, and legal or
pastoral hold process before production. Person deletion cascades the Person-scoped Learning graph;
provider/course history can be purged only through a reviewed lifecycle after its connection is
disabled/deleted or course is soft-deleted. Do not bypass the active-parent and append-only database
guards with ad-hoc migration-history edits. Unlinking a participant on the Learning page is the
supported way to delete one person's stored course work before that. A restore can reintroduce deleted rows, so include
Learning in backup-retention and restore-erasure procedures. Disabling the module alone is not a
deletion request and does not alter saved provider or Activity Score configuration.

`npm run doctor -- --strict` verifies the selected module catalog and required tables/schedules it
can inspect. It cannot prove OAuth consent, provider scopes, Pub/Sub/Live Events delivery, manual or
scheduled sync, credential revocation, retention execution, or a restore. Before go-live, capture
separate evidence for a real authorized connection, mapping, manual sync, `:15` maintenance, `:45`
reconciliation, authenticated notification (if configured), disconnect cleanup, and matched restore.

## Canvas provenance and credit

Church4Christ Learning — Canvas Edition is based on the official
[Canvas LMS repository](https://github.com/instructure/canvas-lms), developed and maintained by
**Instructure, Inc.** The derivative baseline is upstream commit
`1c9f0bb8013ed69c4f2efe11fd483025469b7e6c` and remains licensed under **GNU AGPL v3** with the
upstream `LICENSE` and `COPYRIGHT` notices preserved. Church4Christ Learning — Canvas Edition is
not affiliated with, sponsored by, or endorsed by Instructure, Inc.

The derivative lives in a separate repository/checkout and deployment. Its
[`CHURCH4CHRIST_NOTICE.md`](https://github.com/EquipWorks/canvas-lms/blob/57c5ad2505cf69c95faead538995fc59c6c38fe8/CHURCH4CHRIST_NOTICE.md)
records the pinned upstream, modification history, no-endorsement notice, and the obligation for
deployed modified versions to prominently offer corresponding source to remote users. This 1.1.0
documentation was audited against published derivative revision
[`57c5ad2505cf69c95faead538995fc59c6c38fe8`](https://github.com/EquipWorks/canvas-lms/tree/57c5ad2505cf69c95faead538995fc59c6c38fe8)
in the [Church4Christ Canvas derivative source repository](https://github.com/EquipWorks/canvas-lms).
A deployment must link to the exact corresponding source for its own build, not merely to an
unrelated or moving branch. That legal/source boundary is separate from Church4Christ's GPLv3
application license.

Operate Canvas as a separate service boundary. Back up and restore-test its PostgreSQL database,
Redis/job state as appropriate, uploaded/object files, configuration/secrets, and deployed source
together; the Church4Christ D1/Postgres and R2 backup does not cover Canvas. For an upstream update,
fetch the official `instructure/canvas-lms` remote, review release/security notes and the full
pinned-commit diff, merge or rebase in an isolated branch, preserve `LICENSE`/`COPYRIGHT` and
`CHURCH4CHRIST_NOTICE.md`, rerun Canvas's own tests and restore rehearsal, update the pinned commit
and modification log, publish exact corresponding source, then update the deployment. Never treat
this Astro/Worker release as an automatic Canvas upgrade.

## Demo capture and implementation notes

The fictional demo uses English defaults for shared program, course, activity, and resource
titles, including **Genesis 1: Creation**. These fields have no separate locale storage;
the same titles appear in both views while navigation, dates, and submission states use the
selected UI language. Independently authored Chinese content elsewhere keeps its own locale.

Setup applies the Genesis fixture only when explicitly passed `--demo-data`.
The screenshot runbook deliberately applies `seed/dev-seed.sql` directly through
`npm run db:seed:local`. Choose one strong, ephemeral `SCREENSHOT_SESSION_SECRET` of at least 32
non-whitespace characters and put the same value in the environment of both local processes. It
is distinct from `SESSION_SECRET` and does not need to match it. Do not add it to `.dev.vars`, a
shell command, or any file; enter or paste it without echo through your shell or password
manager, and unset it after capture.

```bash
npm run db:migrate:local
npm run db:seed:local

# Dev-server shell: set SCREENSHOT_SESSION_SECRET in this process, then start Astro.
npm run dev

# Capture shell: set the same SCREENSHOT_SESSION_SECRET in this process, then capture.
npm run screenshots -- --only learning/genesis-1-en.png,learning/genesis-1-zh.png,learning/admin-overview.png
```

The harness refuses an unfiltered capture, mints a five-minute session for each exact seeded
identity, accepts only an exact `localhost`, `127.0.0.1`, or `[::1]` HTTP(S) origin, validates
positive and rejection markers before writing, and requires every PNG to be
exactly 1280×800 and larger than 20 KB. The secret and session token are never printed or written
by the harness.

Core implementation lives in `src/lib/learningModel.ts`, the Google and Canvas adapters,
`src/lib/learningDb.ts`, `src/lib/learningSync.ts`, `src/lib/learningLearnerDb.ts`, the learner
pages under `src/pages/[locale]/learn/`, and the admin pages under
`src/pages/admin/learning/`. Staff programs, links, and the live
participant list are in `src/lib/learningStaffDb.ts` and `src/lib/learningRoster.ts`. Portable
migrations are `0017` through `0025`; the optional Activity Score bridge is forward migration
`0026_activity_score_learning.sql`; unlinking adds `0058_learning_unlink.sql` on D1 and
`0052_learning_unlink.sql` on Supabase, and continuing a large class adds `0059_learning_sync_continue.sql` on D1
and `0053_learning_sync_continue.sql` on Supabase.
