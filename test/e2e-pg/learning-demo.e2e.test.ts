import { env } from 'cloudflare:test';
import postgres from 'postgres';
import { describe, expect, it } from 'vitest';
import { get } from '../e2e/helpers';
import { mintSession, SESSION_COOKIE } from '../../src/lib/session';

const SECRET = (env as unknown as { SESSION_SECRET: string }).SESSION_SECRET;

async function sessionCookie(id: number, email: string): Promise<string> {
  const jwt = await mintSession(SECRET, { id, email, sessionEpoch: 0 });
  return `${SESSION_COOKIE}=${jwt}`;
}

describe('canonical Genesis Learning demo on the built PostgreSQL worker', () => {
  it('loads the portable seed and preserves exact learner authorization in both locales', async () => {
    const english = await get('/en/learn/21000', {
      cookie: await sessionCookie(3, 'sarah.johnson@example.com'),
    });
    expect(english.status).toBe(200);
    const englishHtml = await english.text();
    expect(englishHtml).toContain('Genesis 1: Creation');
    expect(englishHtml).toContain('data-embed="https://www.youtube-nocookie.com/embed/DemoGen1Vid"');
    expect(englishHtml).not.toContain('<iframe');
    expect(englishHtml).toContain('Submitted');
    expect(englishHtml).toContain('Not submitted');

    const chinese = await get('/zh/learn/21000', {
      cookie: await sessionCookie(4, 'grace.lin@example.com'),
    });
    expect(chinese.status).toBe(200);
    const chineseHtml = await chinese.text();
    expect(chineseHtml).toContain('课程活动');
    expect(chineseHtml).toContain('已退回');
    expect(chineseHtml).toContain('已提交');

    const denied = await get('/en/learn/21000', {
      cookie: await sessionCookie(5, 'mark.liu@example.com'),
    });
    expect(denied.status).toBe(404);
    expect(await denied.text()).not.toContain('Genesis');
  });

  it('keeps two campuses apart for staff and asks for one in all-campuses mode', async () => {
    const { connectionString } = (env as unknown as { HYPERDRIVE: { connectionString: string } }).HYPERDRIVE;
    const sql = postgres(connectionString, { max: 1, prepare: false, fetch_types: false, onnotice: () => {} });
    const owner = await sessionCookie(1, 'admin@example.com');
    const page = async (cookie: string, path = '/admin/learning') => {
      const response = await get(path, { cookie });
      return { status: response.status, html: await response.text() };
    };
    try {
      // With one campus, all-campuses mode is that campus.
      expect((await page(`${owner}; c4c_campus=all`)).html).toContain('Genesis 1: Creation');
      await sql.unsafe(`INSERT INTO campuses (id,slug,name) VALUES (21900,'learning-north','Learning North');
        INSERT INTO campus_memberships (campus_id,person_id,role,finance,admin_areas,active)
          VALUES (21900,5,'admin',0,'learning',1);
        INSERT INTO learning_provider_connections (id,campus_id,provider,display_name,base_url,status,revision)
          VALUES (21901,21900,'canvas','North Canvas','https://north.example.test','active',1);
        INSERT INTO learning_programs (id,campus_id,slug,display_name) VALUES (21902,21900,'north','North School');
        INSERT INTO learning_courses (id,campus_id,program_id,connection_id,provider,external_course_id,display_name,launch_url)
          VALUES (21903,21900,21902,21901,'canvas','north-1','North Class','https://north.example.test/courses/1')`);
      const northStaff = `${await sessionCookie(5, 'mark.liu@example.com')}; c4c_campus=learning-north`;
      for (const [cookie, shown, hidden] of [
        [`${owner}; c4c_campus=main`, 'Genesis 1: Creation', 'North Class'],
        [northStaff, 'North Class', 'Genesis 1: Creation'],
      ]) {
        const { status, html } = await page(cookie);
        expect(status).toBe(200);
        expect(html).toContain(shown);
        expect(html).not.toContain(hidden);
      }
      const both = (await page(`${owner}; c4c_campus=all`)).html;
      expect(both).toContain('data-choose-campus');
      expect(both).toContain('value="learning-north"');
      expect(both).not.toContain('Genesis 1: Creation');
      expect(both).not.toContain('North Class');
      expect((await page(northStaff, '/admin/learning/participants?course_id=21000')).status).not.toBe(200);
      expect((await page(`${owner}; c4c_campus=all`, '/admin/learning/participants?course_id=21903')).status).toBe(303);
      expect((await page(`${owner}; c4c_campus=learning-north`, '/admin/learning/participants?course_id=21903')).status).toBe(200);
    } finally {
      // The reset between files keeps campuses, so this one is removed here.
      await sql.unsafe(`DELETE FROM learning_courses WHERE id=21903; DELETE FROM learning_programs WHERE id=21902;
        DELETE FROM learning_provider_connections WHERE id=21901;
        DELETE FROM campus_memberships WHERE campus_id=21900; DELETE FROM campuses WHERE id=21900`);
      await sql.end();
    }
  });
});
