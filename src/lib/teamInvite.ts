// Invitations to serve, for the team page, the profile page and the person page of staff: who can
// be invited to a team, how many invitations go out, and what the page says when none was sent.
import type { AppDb, SnapshotBackend } from './appDb';
import { scopeDatabase } from './campusScope';
import type { EmailEnv } from './email';
import { sendServeInvite } from './notify';
import { takeTry } from './pickupLimit';
import { hasAreaAccess } from './adminAreas';
import type { SessionUser } from './types';
import { getTeamCandidate, listPotentialVolunteers } from './teamDb';

/** Invitations that one team leader can send in an hour, over all teams. */
export const LEADER_INVITES = 30;

/** The same for staff who manage serving or people: one every twelve seconds for a whole hour, more than one service needs. */
export const STAFF_INVITES = 300;

/** Whether the number for staff applies. */
export const manyInvites = (user: SessionUser): boolean => hasAreaAccess(user, 'serve') || hasAreaAccess(user, 'people');

/** Invitations that one person receives in a day, from everybody together. */
export const RECIPIENT_INVITES = 3;

/** The message for each outcome; the key is the value of `invited` in the address of the page. */
export const INVITE_MESSAGES = {
  '1': 'invite.sent',
  '0': 'invite.failed',
  member: 'invite.member',
  'not-listed': 'invite.notListed',
  'not-here': 'invite.notHere',
  staff: 'invite.staffOnly',
  wait: 'invite.wait',
  'person-wait': 'invite.personWait',
} as const;
export type InviteOutcome = keyof typeof INVITE_MESSAGES;

/** The outcome in the address of the page, or null. */
export function inviteOutcome(url: URL): InviteOutcome | null {
  const value = url.searchParams.get('invited');
  return value !== null && Object.hasOwn(INVITE_MESSAGES, value) ? (value as InviteOutcome) : null;
}

interface InviteTeam {
  campus_id: number;
  category: string | null;
  is_member: number;
}

/** The team with its campus and ministry category, and whether the person is in it. */
async function inviteTeam(rawDb: AppDb, teamId: number, personId: number): Promise<InviteTeam | null> {
  if (Math.max(teamId, personId) > 2_147_483_647) return null; // the integer range of PostgreSQL
  return rawDb
    .prepare(
      `SELECT tm.campus_id AS campus_id, min.category AS category,
              (SELECT COUNT(*) FROM team_members own WHERE own.team_id = tm.id AND own.person_id = ?2) AS is_member
       FROM teams tm LEFT JOIN ministries min ON min.id = tm.ministry_id AND min.deleted_at IS NULL
       WHERE tm.id = ?1 AND tm.deleted_at IS NULL`,
    )
    .bind(teamId, personId)
    .first<InviteTeam>();
}

async function suggests(rawDb: AppDb, team: InviteTeam, teamId: number, personId: number, backend: SnapshotBackend) {
  if (!team.category) return false;
  const db = scopeDatabase(rawDb, Number(team.campus_id));
  return (await listPotentialVolunteers(db, team.category, teamId, backend)).some((p) => Number(p.person_id) === personId);
}

/** Whether the page of this team suggests the person to its leader. Needs the unscoped database. */
export async function suggestedToLeader(
  rawDb: AppDb, teamId: number, personId: number, backend: SnapshotBackend,
): Promise<boolean> {
  const [team, person] = await Promise.all([
    inviteTeam(rawDb, teamId, personId), getTeamCandidate(rawDb, { teamId }, personId),
  ]);
  return team !== null && person?.young === 0 && suggests(rawDb, team, teamId, personId, backend);
}

/**
 * Send one invitation, or say why not. Returns the name when the person is under 18 and staff
 * have not confirmed yet. The caller checks that the sender may invite for this team; a team
 * outside `campusId`, the selected campus (null for All campuses), is treated as unknown.
 * `anyAge` is for staff with full serving rights, `suggestedOnly` for what the team page lists.
 */
export async function inviteToServe(
  env: EmailEnv,
  rawDb: AppDb,
  input: {
    campusId: number | null; teamId: number; personId: number; sender: { id: number; email: string };
    /** From `manyInvites`, so that every page counts a person in the same way. */
    staff: boolean; anyAge: boolean; suggestedOnly: boolean; confirmed: boolean;
    backend: SnapshotBackend; now?: string;
  },
): Promise<InviteOutcome | { confirm: string }> {
  const { teamId, personId, sender } = input;
  const unknown = input.suggestedOnly ? 'not-listed' : 'not-here';
  const team = await inviteTeam(rawDb, teamId, personId);
  if (!team || (input.campusId !== null && Number(team.campus_id) !== input.campusId)) return unknown;
  if (Number(team.is_member) > 0) return 'member';
  const person = await getTeamCandidate(rawDb, { teamId }, personId);
  if (!person) return unknown;
  if (person.young && !input.anyAge) return input.suggestedOnly ? 'not-listed' : 'staff';
  if (input.suggestedOnly && !await suggests(rawDb, team, teamId, personId, input.backend)) return 'not-listed';
  if (person.young && !input.confirmed) return { confirm: person.display_name };

  const senderTry = await takeTry(rawDb, {
    secret: 'serve-invite', scope: ['serve-invite', sender.id], hourly: true,
    limit: input.staff ? STAFF_INVITES : LEADER_INVITES, now: input.now,
  });
  if (!senderTry) return 'wait';
  const personTry = await takeTry(rawDb, {
    secret: 'serve-invite', scope: ['serve-invite-to', personId], daily: true, limit: RECIPIENT_INVITES, now: input.now,
  });
  if (!personTry) {
    await senderTry();
    return 'person-wait';
  }
  const db = scopeDatabase(rawDb, Number(team.campus_id));
  if (await sendServeInvite(env, db, { personId, teamId, invitedByEmail: sender.email })) return '1';
  await senderTry();
  await personTry();
  return '0';
}
