import { describe, expect, it } from 'vitest';
import campusPage from '../src/pages/admin/campuses/index.astro?raw';
import adminLayout from '../src/layouts/Admin.astro?raw';
import personPage from '../src/pages/admin/people/[id].astro?raw';
import { GRANTABLE_AREAS } from '../src/lib/adminAreas';
import { ADMIN_AREA_LABEL_KEYS } from '../src/lib/adminAreaUi';
import en from '../src/i18n/en';
import zh from '../src/i18n/zh';

describe('master campus administration UI', () => {
  it('fails closed to master admins and uses the raw shared backend only on the management page', () => {
    expect(campusPage).toContain('user.isSuperAdmin');
    expect(campusPage).toContain('Astro.locals.rawDb');
    expect(campusPage).not.toMatch(/const db\s*=\s*Astro\.locals\.db/);
  });

  it('supports campus creation, campus admin grants, and campus module separation', () => {
    for (const symbol of [
      'createCampus',
      'upsertCampusMembership',
      'setCampusModules',
      'listCampusMemberships',
    ]) expect(campusPage).toContain(symbol);
    for (const action of ['create', 'membership', 'modules']) {
      expect(campusPage).toContain(`value="${action}"`);
    }
    expect(campusPage).toContain('GRANTABLE_AREAS');
    expect(campusPage).toContain('MODULE_GROUPS');
  });

  it('shows a persistent campus switcher and master-only management link in the admin shell', () => {
    expect(adminLayout).toContain('listCampusesForUser');
    expect(adminLayout).toContain('action="/campus/switch"');
    expect(adminLayout).toContain('name="campus"');
    expect(adminLayout).toContain("href: '/admin/campuses'");
    expect(adminLayout).toContain('show: isSuper');
  });

  it('labels every grantable area through the one shared map on both grant pages', () => {
    for (const area of GRANTABLE_AREAS) {
      expect(en[ADMIN_AREA_LABEL_KEYS[area] as keyof typeof en], area).toBeTruthy();
    }
    for (const page of [campusPage, personPage]) {
      expect(page).toContain('ADMIN_AREA_LABEL_KEYS[');
      expect(page).not.toMatch(/const AREA_LABEL_KEYS/);
    }
  });

  it('ships complete English and Chinese labels for the campus surface', () => {
    const keys = [
      'admin.nav.campuses',
      'admin.campuses.title',
      'admin.campuses.create',
      'admin.campuses.memberships',
      'admin.campuses.modules',
      'admin.campuses.all',
      'admin.campuses.switch',
    ] as const;
    for (const key of keys) {
      expect(en[key], `en:${key}`).toBeTruthy();
      expect(zh[key], `zh:${key}`).toBeTruthy();
    }
  });
});
