import { grantableAreasForRole, type GrantableArea } from './adminAreas';
import type { SessionUser } from './types';

/** Dictionary key of each grantable area's label, reusing its nav or section title where it
 *  has one. Typed by area, so adding an area without a label fails the type check. */
export const ADMIN_AREA_LABEL_KEYS: Record<GrantableArea, string> = {
  bulletins: 'admin.nav.bulletins',
  sermons: 'admin.nav.sermons',
  'prayer-sheets': 'admin.nav.prayerSheets',
  testimonies: 'admin.nav.testimonies',
  pages: 'admin.nav.pages',
  events: 'admin.nav.news',
  people: 'admin.areas.people',
  groups: 'admin.nav.groups',
  children: 'admin.nav.children',
  attendance: 'admin.nav.attendance',
  'activity-score': 'admin.nav.activityScore',
  learning: 'admin.nav.learning',
  planning: 'admin.nav.planning',
  pledges: 'admin.nav.pledges',
  missions: 'admin.nav.missions',
  announcements: 'admin.nav.messages',
  giving: 'admin.giving.title',
  registration: 'admin.reg.title',
  'payment-operations': 'admin.areas.paymentOperations',
  serve: 'admin.areas.serve',
  newcomers: 'admin.areas.newcomers',
};

export interface GrantCheckboxState {
  checked: boolean;
  hidden: boolean;
  roleDisabled: boolean;
}

export function grantCheckboxStateForRole(
  role: SessionUser['role'],
  area: GrantableArea,
  checked: boolean,
): GrantCheckboxState {
  const allowed = grantableAreasForRole(role).some((candidate) => candidate === area);

  return {
    checked: allowed && checked,
    hidden: !allowed,
    roleDisabled: !allowed,
  };
}
