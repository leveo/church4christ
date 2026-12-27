// Pure route-policy tests (node project): the classification table for every
// access class plus the tricky boundaries (`/serve` public vs `/serve/plans`
// team; `/profile` authed vs `/profile/7` team; `/admin` console vs
// `/admin/people` admin-only), the namespace-scoped unknown-path fallbacks
// (protected namespaces fail closed, everything else falls open to the 404),
// and canAccess for each class against anon / member / leader / editor / admin.
import { describe, expect, it } from 'vitest';
import { canAccess, classifyRoute, type RouteClass } from '../src/lib/routePolicy';
import type { SessionUser } from '../src/lib/types';

describe('classifyRoute', () => {
  const cases: [string, RouteClass][] = [
    // ── public ──
    ['/', 'public'],
    ['/visit', 'public'],
    ['/about', 'public'],
    ['/about/staff', 'public'],
    ['/articles', 'public'],
    ['/articles/2026/grace', 'public'],
    ['/fellowships', 'public'],
    ['/ministries', 'public'],
    ['/ministries/5', 'public'],
    ['/events', 'public'],
    ['/sermons', 'public'],
    ['/sermons/2026-06-28', 'public'],
    ['/bulletin', 'public'],
    ['/bulletins', 'public'],
    ['/bulletins/2026-06-28', 'public'],
    ['/prayer', 'public'],
    ['/give', 'public'],
    ['/privacy', 'public'],
    ['/serve', 'public'],
    ['/serve/gifts', 'public'],
    ['/serve/apply', 'public'],
    ['/serve/opportunities', 'public'],
    ['/serve/testimonies', 'public'],
    ['/signin', 'public'],
    ['/recover', 'public'],
    ['/auth/abc123', 'public'],
    ['/respond/tok', 'public'],
    ['/recovery-veto/tok', 'public'],
    ['/cal/feed.ics', 'public'],
    ['/media/covers/x.jpg', 'public'],
    ['/api/prayer-request', 'public'],
    ['/api/health/identity-verification', 'public'],
    ['/healthz', 'public'],
    ['/404', 'public'],
    // ── giving/registration public surfaces (T4) ──
    ['/give/thanks', 'public'],
    ['/give/checkout', 'public'],
    ['/api/giving/checkout', 'public'],
    ['/api/giving/portal', 'public'],
    ['/api/stripe/webhook', 'public'],
    ['/register', 'public'],
    ['/register/thanks', 'public'],
    ['/api/register/submit', 'public'],
    // ── groups public surfaces ──
    ['/groups', 'public'],
    ['/groups/7', 'public'],
    ['/signup', 'public'],
    ['/attendance/abc123', 'public'],
    // ── children's check-in kiosk (T4): token-gated, not session-gated ──
    ['/kiosk', 'public'],
    ['/kiosk/abc123def456', 'public'],
    // ── admin-authored custom pages (T4): no explicit rule, falls through the
    // "everything else is public" default so the route itself enforces
    // published/preview visibility and 404s.
    ['/p/anything', 'public'],
    ['/p/about', 'public'],
    // ── finance (giving admin) ──
    ['/admin/giving', 'finance'],
    ['/admin/giving/funds', 'finance'],
    ['/admin/giving/expenses', 'finance'],
    ['/admin/giving/expenses/quickbooks/callback', 'finance'],
    ['/admin/stripe-events', 'finance'],
    // ── scoped Newcomers staff (classified before broad /admin) ──
    ['/admin/newcomers', 'newcomerStaff'],
    ['/admin/newcomers/42', 'newcomerStaff'],
    ['/admin/newcomers/settings', 'newcomerStaff'],
    // ── authed ──
    ['/my', 'authed'],
    ['/my/blockouts', 'authed'],
    ['/my/expenses', 'authed'],
    ['/my/expenses/7/files/3', 'authed'],
    ['/my/approvals/7', 'authed'],
    ['/manage', 'authed'],
    ['/manage/ministries/12', 'authed'],
    ['/profile', 'authed'],
    ['/settings/language', 'authed'],
    ['/settings/notifications', 'authed'],
    ['/settings/security', 'authed'],
    ['/reauth', 'authed'],
    // ── team ──
    ['/serve/plans', 'team'],
    ['/serve/plans/7', 'team'],
    ['/serve/matrix', 'team'],
    ['/serve/matrix/3', 'team'],
    ['/serve/teams', 'team'],
    ['/profile/7', 'team'],
    // ── console ──
    ['/admin', 'console'],
    ['/admin/bulletins', 'console'],
    ['/admin/sermons/5', 'console'],
    ['/admin/prayer-sheets', 'console'],
    ['/admin/announcements', 'console'],
    ['/admin/events', 'console'],
    ['/admin/pages', 'console'],
    ['/admin/prayer-wall', 'console'],
    ['/admin/revisions', 'console'],
    ['/admin/ministries', 'console'],
    ['/admin/testimonies', 'console'],
    ['/admin/registration', 'console'],
    ['/admin/registration/5/export.csv', 'regEventStaff'],
    ['/admin/registration/5/export-people.csv', 'regEventStaff'],
    ['/admin/registration/5/badges', 'regEventStaff'],
    ['/admin/registration/5/sign-in-sheet', 'regEventStaff'],
    ['/admin/registration/5/room-list', 'regEventStaff'],
    ['/admin/registration/5/door-signs', 'regEventStaff'],
    ['/admin/registration/5/table-list', 'regEventStaff'],
    ['/admin/registration/5/table-cards', 'regEventStaff'],
    ['/admin/registration/5/group-list', 'regEventStaff'],
    ['/admin/registration/5/labels', 'console'],
    ['/admin/registration/new', 'console'],
    ['/admin/registration/5/checkin/extra', 'console'],
    // ── regEventStaff: the per-event page and its check-in desk only ──
    ['/admin/registration/5', 'regEventStaff'],
    ['/admin/registration/5/', 'regEventStaff'],
    ['/admin/registration/5/checkin', 'regEventStaff'],
    // ── adminOnly ──
    ['/admin/people', 'adminOnly'],
    ['/admin/people/4', 'adminOnly'],
    ['/admin/people/import', 'adminOnly'],
    ['/admin/people/import/template.csv', 'adminOnly'],
    ['/admin/people/import/preview', 'adminOnly'],
    ['/admin/people/import/commit', 'adminOnly'],
    ['/admin/people/import/map/inspect', 'adminOnly'],
    ['/admin/people/import/map/profiles', 'adminOnly'],
    ['/admin/people/import/map/preview', 'adminOnly'],
    ['/admin/people/import/map/commit', 'adminOnly'],
    ['/admin/people/export', 'adminOnly'],
    ['/admin/people/export.csv', 'adminOnly'],
    ['/admin/people/export.zip', 'adminOnly'],
    ['/admin/people/export-notes', 'adminOnly'],
    ['/admin/service-types', 'adminOnly'],
    ['/admin/settings', 'adminOnly'],
    ['/admin/reports', 'adminOnly'],
    ['/admin/reports.csv', 'adminOnly'],
    ['/admin/campuses', 'adminOnly'],
    ['/admin/community', 'adminOnly'],
    ['/admin/workflows', 'adminOnly'],
    ['/admin/teams', 'adminOnly'],
    ['/admin/groups', 'adminOnly'],
    ['/admin/groups/7', 'adminOnly'],
    ['/admin/navigation', 'adminOnly'],
    ['/admin/children', 'adminOnly'],
    ['/admin/children/kiosk', 'adminOnly'],
    ['/admin/attendance', 'adminOnly'],
    ['/admin/attendance/count', 'adminOnly'],
    ['/admin/attendance/checkin-links', 'adminOnly'],
    ['/admin/attendance/report.csv', 'adminOnly'],
    ['/admin/activity-score', 'adminOnly'],
    ['/admin/activity-score/member/7', 'adminOnly'],
    ['/admin/onboarding', 'adminOnly'],
    // ── unknown paths: namespace-scoped fail-closed hybrid ──
    // Protected namespaces fail closed at their tier…
    ['/admin/xyz', 'adminOnly'],
    ['/admin/newcomersish', 'adminOnly'],
    ['/my/xyz', 'authed'],
    ['/manage/xyz', 'authed'],
    ['/settings/xyz', 'authed'],
    ['/serve/xyz', 'team'],
    ['/profile/xyz', 'team'], // explicit /profile/<id> rule, not the fallback
    // …everything else fails open so anon typo URLs reach the natural 404.
    ['/xyz', 'public'],
    ['/totally-unknown', 'public'],
  ];

  for (const [path, expected] of cases) {
    it(`${path} → ${expected}`, () => {
      expect(classifyRoute(path)).toBe(expected);
    });
  }

  it('normalizes a trailing slash', () => {
    expect(classifyRoute('/serve/')).toBe('public');
    expect(classifyRoute('/serve/plans/')).toBe('team');
    expect(classifyRoute('/admin/')).toBe('console');
    expect(classifyRoute('/admin/newcomers/')).toBe('newcomerStaff');
    expect(classifyRoute('/profile/')).toBe('authed');
  });

  it('the /serve boundary: exact + gifts/apply/testimonies public, plans/matrix/teams team', () => {
    expect(classifyRoute('/serve')).toBe('public');
    expect(classifyRoute('/serve/gifts')).toBe('public');
    expect(classifyRoute('/serve/plans')).toBe('team');
  });

  it('the /profile boundary: own profile authed, someone else team', () => {
    expect(classifyRoute('/profile')).toBe('authed');
    expect(classifyRoute('/profile/7')).toBe('team');
  });

  it('the /admin boundary: console root vs admin-only people', () => {
    expect(classifyRoute('/admin')).toBe('console');
    expect(classifyRoute('/admin/people')).toBe('adminOnly');
    // an unlisted /admin sub-path fails closed to the strictest tier
    expect(classifyRoute('/admin/whatever')).toBe('adminOnly');
  });

  it('the /admin/newcomers subtree keeps its scoped class without prefix lookalikes', () => {
    expect(classifyRoute('/admin/newcomers')).toBe('newcomerStaff');
    expect(classifyRoute('/admin/newcomers/unknown/deep')).toBe('newcomerStaff');
    expect(classifyRoute('/admin/newcomersish')).toBe('adminOnly');
  });

  it('namespace fallbacks are segment-aware: lookalike prefixes stay public', () => {
    expect(classifyRoute('/mystery')).toBe('public'); // not /my
    expect(classifyRoute('/serveware')).toBe('public'); // not /serve
    expect(classifyRoute('/administrator')).toBe('public'); // not /admin
    expect(classifyRoute('/settingsx')).toBe('public'); // not /settings
    expect(classifyRoute('/management')).toBe('public'); // not /manage
  });
});

function makeUser(over: Partial<SessionUser> = {}): SessionUser {
  return {
    id: 1,
    email: 'x@example.com',
    displayName: 'X',
    role: 'member',
    isAdmin: false,
    isEditor: false,
    isSuperAdmin: false,
    adminAreas: [],
    memberTeamIds: [],
    leaderTeamIds: [],
    lang: null,
    finance: 0,
    ...over,
  };
}

describe('canAccess', () => {
  const anon = null;
  const member = makeUser();
  const teamMember = makeUser({ memberTeamIds: [3] });
  const leader = makeUser({ memberTeamIds: [3], leaderTeamIds: [3] });
  const editor = makeUser({ role: 'editor', isEditor: true });
  const admin = makeUser({ role: 'admin', isAdmin: true });
  const scopedMember = makeUser({ adminAreas: ['newcomers'] });
  const scopedEditor = makeUser({ role: 'editor', isEditor: true, adminAreas: ['newcomers'] });
  const scopedAdmin = makeUser({ role: 'admin', isAdmin: true, adminAreas: ['newcomers'] });
  const superAdmin = makeUser({ role: 'admin', isAdmin: true, isSuperAdmin: true });
  const financeUser = makeUser({ finance: 1 });

  it('public: everyone, including anonymous', () => {
    for (const u of [anon, member, editor, admin]) expect(canAccess('public', u)).toBe(true);
  });

  it('authed: any signed-in user, never anonymous', () => {
    expect(canAccess('authed', anon)).toBe(false);
    expect(canAccess('authed', member)).toBe(true);
  });

  it('team: admin or any team membership/leadership; not a teamless member/editor', () => {
    expect(canAccess('team', anon)).toBe(false);
    expect(canAccess('team', member)).toBe(false);
    expect(canAccess('team', editor)).toBe(false);
    expect(canAccess('team', teamMember)).toBe(true);
    expect(canAccess('team', leader)).toBe(true);
    expect(canAccess('team', admin)).toBe(true);
  });

  it('console: editor, admin, or leader; not a plain member (even on a team)', () => {
    expect(canAccess('console', anon)).toBe(false);
    expect(canAccess('console', member)).toBe(false);
    expect(canAccess('console', teamMember)).toBe(false);
    expect(canAccess('console', leader)).toBe(true);
    expect(canAccess('console', editor)).toBe(true);
    expect(canAccess('console', admin)).toBe(true);
  });

  it('adminOnly: admin only', () => {
    expect(canAccess('adminOnly', anon)).toBe(false);
    expect(canAccess('adminOnly', member)).toBe(false);
    expect(canAccess('adminOnly', leader)).toBe(false);
    expect(canAccess('adminOnly', editor)).toBe(false);
    expect(canAccess('adminOnly', admin)).toBe(true);
  });

  it('finance: admin or a finance-flagged user; never a plain editor/member/anon', () => {
    expect(canAccess('finance', anon)).toBe(false);
    expect(canAccess('finance', member)).toBe(false);
    expect(canAccess('finance', editor)).toBe(false); // an editor is NOT finance
    expect(canAccess('finance', financeUser)).toBe(true); // finance flag, non-admin
    expect(canAccess('finance', admin)).toBe(true);
  });

  it('newcomerStaff: requires super-admin or an explicit scoped grant across roles', () => {
    for (const denied of [anon, member, editor, leader, financeUser, admin]) {
      expect(canAccess('newcomerStaff', denied)).toBe(false);
    }
    for (const allowed of [scopedMember, scopedEditor, scopedAdmin, superAdmin]) {
      expect(canAccess('newcomerStaff', allowed)).toBe(true);
    }
  });

  it('regEventStaff: any signed-in person reaches the per-event pages (the page derives the role); anonymous never', () => {
    expect(canAccess('regEventStaff', anon)).toBe(false);
    for (const u of [member, teamMember, editor, admin, financeUser]) expect(canAccess('regEventStaff', u)).toBe(true);
  });

  it('a person with only a per-event role gets no other registration or admin surface', () => {
    for (const path of [
      '/admin/registration',
      '/admin/registration/5/labels',
      '/admin/registration/5/anything-else',
      '/admin/registration/5/checkin/extra',
      '/admin/registration/abc',
      '/admin/registration/5x',
      '/admin',
      '/admin/people',
      '/admin/giving',
    ]) {
      expect(canAccess(classifyRoute(path), member), path).toBe(false);
    }
  });

  it('a scoped member is not upgraded into any unrelated admin surface', () => {
    for (const path of [
      '/admin/people',
      '/admin/people/7',
      '/admin/people/7/household',
      '/admin/people/7/pastoral-notes',
      '/admin/groups',
      '/admin/settings',
      '/admin/settings/security',
      '/admin/security',
      '/admin/navigation',
      '/admin/teams',
      '/admin/reports',
      '/admin/children',
    ]) {
      expect(canAccess(classifyRoute(path), scopedMember), path).toBe(false);
    }
    expect(scopedMember.isAdmin).toBe(false);
  });
});
