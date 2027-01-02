# Member identity and duplicate protection

Giving, Registration, Groups, Teams, Newcomer, and imports may encounter the same person
at different times. Member identity gives these entry points a shared, auditable path:
record the source facts, verify ownership of a contact method, and then attach the business
record to an existing member or a new account.

**Prefer manual review over incorrectly merging two people.** Matching names, similar
spellings, or a submitted email address never trigger an automatic merge. An email
one-time password (OTP) proves control of that mailbox, not that two people with the same
name are the same person.

## Workflow

![Member identity: observe and normalize source records, verify a unique owner or resolve a review case, revalidate the source version, and continue the business action before any duplicate merge review](../images/diagrams/member-identity-source-flow.png)

1. **Observe.** Each source record has a stable, namespaced opaque key. Updates become new
   observations; rotating OTP or magic-link secrets does not lose the record's history or
   create a second identity.
2. **Normalize.** Email addresses and phone numbers are candidate signals. Identity audits
   retain source versions, digests, and evidence without personally identifiable information
   (PII). Business tables retain transaction fields under their own retention policies.
3. **Verify the owner.** Only a unique, current verified contact owner can be a safe candidate
   for automatic attachment. Shared, unverified, conflicting, or name-only evidence goes to
   review instead of automatically selecting a Person.
4. **Claim or sign in.** Anonymous claims and new accounts use a short-lived email OTP.
   Successful verification still rechecks the owner, Person status, version, and session epoch
   so an old code cannot survive a privilege reduction, logout, or concurrent change.
   A new account is compared by its confirmed email address only. If the address belongs to a
   profile or a household, also to a deleted one or in the past, or to a Planning Center
   record, the request goes to review, and a super administrator decides under
   [Sign-ups to check](people-households.md#sign-ups-to-check). Earlier gifts and registrations stay unattached: each
   needs its own proof, and an account that is newer than the record is not one. **My events**
   lists such a registration only if the account had its address when it was made; see
   [changes by the registrant](registration.md#changes-by-the-registrant). If the name and
   email index is not up to date, the page asks for the same code again.
   A guest who registers for an event with such an address still gets the place: the registration is stored without a person,
   and the review case is closed as `guest_registration`, because nobody asked for an account. See
   [Signing up](registration.md#signing-up). A one-time gift works the same way, with `guest_gift`; see
   [Giving](giving.md#how-your-team-uses-it). These
   cases are not in the list of sign-ups to check.
5. **Continue the business action.** Migration 0034 adds durable intents for Team applications,
   Newcomer, Giving, and Registration; 0035 connects anonymous Giving and Registration to OTP
   continuation. A signed HttpOnly cookie carries continuation state. Codes never appear in
   URLs or HTML. Before the final write, the system revalidates the source version, business
   parameters, and current owner. Retries reuse the same intent; successful attachments,
   receipts, and business state converge within an atomic boundary or a recoverable saga.
6. **Review and recover.** Conflicting evidence enters a version-bound resolution case.
   High-risk account recovery treats mailbox access only as request evidence. It also requires
   a cooling period, approval by two distinct administrators, recent email step-up verification,
   and notifications that allow a veto. Any change to the Person, contact, version, or approval
   state fails closed.
7. **Preview and approve a merge.** Migration 0033 supplies the exact risk set, preview hash,
   decisions, step-up, approvals, and append-only evidence. The preview binds contact ownership,
   campus membership, external accounts, recurring payments, calendar, and learning state.
   Changes to content or generation invalidate the preview. This migration supplies the
   preview and approval foundation; execution is added by 0036.
8. **Execute with a recovery boundary.** Merging [cannot be used yet](#merging-two-profiles-does-not-work-yet). Super administrators use
   `/admin/people/identity/merge`. High-risk actions require two distinct, currently authorized
   super administrators with recent email step-up. Only the canonical Person's existing
   privileges survive. Each allowed local reference is recorded in a sealed journal, and its
   exact post-state is verified before the transaction completes. Reversible references can
   be rolled back within 24 hours through a separate request and fresh OTP-bound approval.
   Credentials, session revocations, security downgrades, conflict deletions, and privileges
   are never restored by rollback.

## Recovery notices

The outbox `identity_recovery_notification_outbox` holds the emails to the earlier verified addresses. The page
that causes a notice sends it in the background; an hourly job sends what is still waiting. D1 and Supabase behave alike.

| Notice | Sent while |
| --- | --- |
| Recovery requested; first approval with the block link | The case is open and has not expired |
| Recovery completed | The approval is at most seven days old |

Other rows stay in the table unsent, as a record. The hourly job sends
up to 25 notices, those with the fewest attempts first. A failed notice is tried again, up to 100 times in all.

The page makes one attempt for a new notice. All further attempts belong to the hourly job.

### Waiting period between the two approvals

The waiting period (`IDENTITY_RECOVERY_COOLING_HOURS`, 24 hours by default) lets the account owner stop a recovery.
It counts from the moment the notice with the block link was sent. With several earlier verified email
addresses, it must be over for each of them. The case page shows the time, or says that a notice is still waiting.
An approval that comes too early changes nothing, and the page shows the same text.

- An address stops counting only when the mail service says that it refuses this address itself. Its waiting period then
  counts from 48 hours after the first approval. See [an address that the mail service refuses](#an-address-that-the-mail-service-refuses).
- Without an earlier verified email address, the waiting period counts from the first approval.
- A recovery request ends after seven days. If the waiting period does not fit into the time that is left, the case page
  says so and the person needs a new request. After a first approval, the page also shows when the request ended.
- After 100 attempts, or if an address has no notice, the case page says that a new request is needed. Two requests can name
  the same new address; the later one can be completed after the earlier one has ended or was blocked.
- A request that has ended no longer reserves its new address: a sign-up, a change of email or a new request can use it.
  The site marks the request as expired at that moment, or in the next hourly job, and adds
  `identity_recovery_expired` to the audit history. It then leaves the recovery queue.
- "Sent" means that the mail service accepted the message. Without a working mail service, a recovery for a person with an
  earlier verified email address cannot be completed.

The rule is checked again in the write that completes the recovery.

#### An address that the mail service refuses

Only the answer `E_RECIPIENT_SUPPRESSED` of [Cloudflare Email Service](https://developers.cloudflare.com/email-service/api/send-emails/workers-api/)
counts. Cloudflare gives it for an address on its [suppression list](https://developers.cloudflare.com/email-service/concepts/suppressions/),
for example because the mailbox does not exist. Answers about quota, plan, sender or allowed recipients, and attempts without an answer,
never count. All of this must be true at the second approval:

- The notice got this answer in at least 26 different hours. That is longer than the 24 hours for which Cloudflare by default avoids an
  address after a temporary problem such as a full mailbox. Some hard bounces are listed for seven days; the answer does not show for how long.
- The last attempt got this answer, and the mail service has accepted no other email to the address since the first approval.
- One of these answers from the last 24 hours lies between two emails to other addresses that the mail service accepted
  from the same sender address, at most an hour before and an hour after it. Cloudflare gives the same answer when the sender address
  is suppressed; the two emails show that this is not the reason.

If any of it is missing in the email log, the address keeps counting. The case page says what to do. In a church that sends little
email, the second administrator sends a verification code to their own address about ten minutes before a full hour and another one about ten
minutes after it, and then approves; the hourly attempt lies in between.

The attempts end about four days after the first approval. With the default waiting period of 24 hours, that leaves about one day for
these steps; after it, a new request is needed. This way is meant for a waiting period of up to two days. With a longer one, the attempts end
before the second approval is possible, and the case page says in advance that the request ends too early.

Keep **Drop suppressed recipients** off for the sending domain, as it is by default. With it, Cloudflare drops the email without this
answer, so the email log shows the notice as sent and the waiting period counts from then.

### Where problems appear

An attempt appears in the email log as sent or failed; a failed one shows the code of the mail service. If notices
stay unsent, look at the email log first, then at the mail service and its quota. The Worker log also has one line for each problem; none of
these lines contains an address: `identity_recovery_notice_failed` (with the outbox id and category), `identity_recovery_notices_failed`
(the hourly job could not run) and `identity_delivery_failed` (a background delivery could not run). The person who asks
for a recovery sees the same page in every case.

## Administrator experience

| Confirmed duplicate queue | Sealed risk and approval detail |
| --- | --- |
| ![Local admin queue for a confirmed same-person case, with an explicit choice of canonical record](../images/identity/merge-review-queue.jpg) | ![Local admin operation showing merge direction, sealed risk facts, conflict decisions, two-person approval, and the 24-hour rollback boundary](../images/identity/merge-operation-detail.jpg) |

## Fraud safeguards

- Emailed codes (OTPs) and sign-in links expire after 10 minutes; a code allows at most five attempts. Issuance is limited
  over a 15-minute window by contact, trusted IP, and opaque device bucket, counted over all campuses. Unknown IPs share
  a stricter budget. Rate-limit buckets and codes are stored only as HMAC results.
- An address gets at most three of these emails in a window, and at most two of them can be codes that need no sign-in (sign-up,
  recovery, guest confirmation). Codes that a signed-in person asks for, to confirm or change the own address, count only
  in the three.
- Wrong codes also have a daily limit for the whole church: 20 for an address and 100 for the network address that asked for the codes. When one
  is reached, codes work again the next day (UTC). Until then the page says to sign in with a link from the sign-in page or to
  try again in 24 hours, the same for every address and every code. Sign-in links keep working.
- An [invitation to sign in](people-households.md#invite-somebody-to-sign-in) is the one email with a longer validity: seven days,
  because nobody waits for it. It counts as one of the three emails of an address. Only a hash of
  the link is stored. The link works for a profile without any rights, and every rule is checked in the transaction that confirms it.
- The steps of a recovery request and their answers are the same for every address.
- A new code supersedes unconsumed challenges for the same purpose. Consumption checks purpose,
  source, Person, contact, session epoch, expiry, and HMAC binding to prevent cross-flow or
  stale-session replay.
- Matching names, unverified or shared mailboxes, and conflicting verified owners never cause
  automatic merges. The system creates a provisional identity or review case when needed.
- Contact changes, recovery, step-up, source attachment, and merge approval use expected
  versions and compare-and-swap (CAS). Concurrent changes require a restart or fresh preview.
- Security logs, identity and webhook receipts, and merge snapshots contain only bounded
  opaque IDs, counts, statuses, or digests. They exclude codes, provider secrets, webhook bodies,
  and raw contact details.

Rate limiting is an abuse-control layer. Operators must also protect email delivery settings,
administrator accounts, and Worker secrets, and respond to unusual claims, recovery vetoes,
and the review backlog.

## When somebody is deleted in Planning Center

With the optional [Planning Center synchronization](../deploy.md#9-optional-configure-planning-center-synchronization),
a person deleted there keeps everything here: the account and sign-in, campus membership, contacts and all records.
Only the link between the two records is marked as deleted, with a receipt. Nothing is hidden. If the person is
restored in Planning Center, the link comes back only if the details still fit the same church person; otherwise it waits
in review, and somebody has to decide. No page shows the open cases yet. A person merged into another profile
there loses the link in the same way; if both profiles belonged to different church people, a review case opens, and
nothing is merged automatically.

## Migration boundaries

| Migration | Provided boundary |
| --- | --- |
| 0028 | Person identity state/version, verified contacts, merge redirects, and authentication disabling |
| 0029 | OTP-bound account operations and canonical identity keys |
| 0030 | Legacy email-change cutover, session epoch, and global logout constraints |
| 0031 | Stable source keys, observations, claim/attachment receipts, and provisional operations |
| 0032 | Two-person recovery approval, cooling periods, veto notifications, and append-only evidence |
| 0033 | C1 risk snapshots and preview/decision/approval seals; excludes execution and UI |
| 0034 | Durable business intents for Teams, Newcomer, Giving, and Registration |
| 0035 | Anonymous Giving/Registration OTP continuation and minimal business payloads |
| 0036 | Restricted merge handlers, per-row sealed journals, bound approvals, atomic execution, and drift-protected 24-hour rollback |
| 0037 | Optional read-only Planning Center connections, sync jobs, webhook receipts, mappings, and merger evidence |
| 0060 (D1), 0054 (Supabase) | New accounts compared by the confirmed email address |
| 0062 (D1), 0056 (Supabase) | Invitations to sign in, and the rules that end an open one |

### Merging two profiles does not work yet

**Two profiles cannot be merged yet.** A super administrator finds the page under **People → Merge review queue**, but it stays empty: no page can confirm
yet that two profiles belong to the same person. Even for a confirmed pair, the merge would be refused, or its last step would stop when the profile that is merged
away has an email address or another contact. Nothing would change then: both profiles stay as they are. This concerns D1 and Supabase.

**First make sure that both profiles belong to the same person.** Ask them, for example by phone. The same name or address proves nothing: families share addresses,
and two people can have the same name.

What to do when somebody has two profiles:

- **Only one of them can sign in:** use that one from now on. Add there what is missing, such as the household, groups and teams. Gifts, registrations and
  history stay with the other profile, and staff can still see them there as long as it is not switched off.
- **Nobody can sign in with either:** choose the profile with the email address that the person reads today, and
  [send an invitation](people-households.md#invite-somebody-to-sign-in) from it. If the page says that several profiles use this
  address, correct it on the other profile first: enter another address of this person that no profile uses. If it still says so, ask the person for another address
  to sign in with. Then add what is missing.
- **Both can sign in:** ask the person to use only one address from now on.
- **If the other profile has gifts:** they are not on the person's own annual statement. Only the statement of somebody who manages a household also covers the
  gifts of everybody in it. When the other profile is switched off, it gets no email about a statement either. Before that, ask your finance staff to look which
  statement these gifts are on, and to confirm them separately in writing if they are on none. Do not enter the gifts again.
- **Do not delete the other profile.** Its address would stay taken, and its history belongs to it. When nothing is open for it any more, for example a
  task, a serving date or a recurring gift, a super administrator can switch it off. After that, other staff may no longer see it. A
  super administrator still does, with **All campuses** selected if you have several campuses.

The sections below describe how the merge is built. They hold once this is repaired.

### Merge execution and 24-hour rollback

Both database backends provide execution seals, per-row journal evidence, separately approved
rollback operations, and expiry within 24 hours through `0036_identity_merge_execution.sql`.
The runtime uses a closed registry of explicitly supported handlers. Unsupported references
and hard conflicts block execution. PostgreSQL locks every sealed target row. Both D1 and
PostgreSQL verify the canonical/revoked post-state of every `reference_key + local_row_id` at
completion; deletion, reassignment to a third person, or a zero-row mutation rolls back the
whole transaction. The administrator UI, bilingual copy, OTP-bound approvals, and rollback
path are connected.

Rollback restores only local references marked reversible in the journal that still match
the sealed post-state. The merged-away Person's credentials remain revoked, and both
identities' identity/session versions keep increasing. Row drift, changed approvals, or
expiry fail closed and require review rather than overwriting current data.

## Operations

- `IDENTITY_VERIFICATION_SECRET` can rotate under the OTP policy. The source pair
  `IDENTITY_SOURCE_KEY_SECRET` / `IDENTITY_SOURCE_KEY_ID` and recovery pair
  `IDENTITY_RECOVERY_KEY_SECRET` / `IDENTITY_RECOVERY_KEY_ID` are pinned in the database and
  cannot simply be replaced in place.
- Keep integration credentials in Worker bindings, outside the repository, database, logs,
  screenshots, and support tickets. External evidence does not authorize a local merge.
- Repository tests use fixtures and do not prove real email delivery or provider behavior.
  Verify delivery, permissions, pagination, rate limits, webhook verification, and retries
  in an authorized staging environment before launch.
- See the [deployment runbook](../deploy.md#stable-identity-source-key) for migrations, key
  pinning, recovery notifications, optional integration setup, and launch checks.
