import type { GrantableArea } from './adminAreas';
import type { SupportedLocale } from './locales';

// The authenticated request context exposed as `Astro.locals.user`. The row is
// reloaded from `people` (+ team memberships) on every request by the middleware
// so revocation is immediate (active=0 / deleted_at / session_epoch bump).
// Actual loading lands in slice-3 task 2; this file only defines the shape, plus
// the role list. Keep it free of runtime imports: a browser script reads ROLES.

/** Application roles (people.role), least to most privileged. */
export const ROLES = ['member', 'editor', 'admin'] as const;
export type Role = (typeof ROLES)[number];

export type SessionUser = {
  id: number;
  email: string;
  displayName: string;
  role: Role;
  isAdmin: boolean;
  isEditor: boolean;
  // Finance-team flag (people.finance): grants the `finance` route class (the
  // giving admin under /admin/giving) without full site-admin rights. 0 | 1.
  finance: number;
  memberTeamIds: number[];
  leaderTeamIds: number[];
  // As stored (null = no choice) when loaded; on `locals.user` the middleware has already
  // resolved it to an enabled language.
  lang: SupportedLocale | null;
  // Validated grants loaded from people.admin_areas. Admins may carry any
  // GrantableArea; member/editor scoped staff may carry only `newcomers`.
  // Legacy area strings are removed from non-admin sessions and cannot confer
  // authority. Loaded fresh each request, so revocation is immediate.
  isSuperAdmin: boolean;
  adminAreas: GrantableArea[];
  // Present after middleware resolves the active campus. A master admin may use
  // `all`; every other authenticated request receives one concrete campus.
  campusMode?: 'all' | 'campus';
  campus?: { id: number; slug: string; name: string } | null;
};
