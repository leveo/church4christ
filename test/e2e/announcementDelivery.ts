import { env } from 'cloudflare:test';
import { expect, it, vi } from 'vitest';
import { openDb, type DbEnv } from '../../src/lib/dbProvider';
import { mintSession, SESSION_COOKIE } from '../../src/lib/session';
import { get, post } from './helpers';

export function announcementDelivery() {
  it('shows partial delivery, retries only pending rows and rechecks consent', async () => {
    const bindings = env as unknown as Record<string, unknown>;
    const opened = openDb(env as unknown as DbEnv);
    const db = opened.db;
    const emails: string[] = [];
    const texts: string[] = [];
    const overrides = {
      EMAIL_E2E_SINK: '0', EMAIL_DEV_LOG: '0', BREVO_API_KEY: 'fake',
      EMAIL: { async send(message: { to: string }) {
        emails.push(message.to);
        if (message.to.startsWith('second')) throw new Error('rejected');
      } },
    };
    const previous = Object.keys(overrides).map(key => [key, bindings[key]]);
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      texts.push(JSON.parse(String(init.body)).recipient);
      throw new DOMException('deadline', 'TimeoutError');
    });
    try {
      Object.assign(bindings, overrides);
      await db.prepare("UPDATE people SET membership_status='visitor' WHERE membership_status='member'").run();
      await db.prepare(`INSERT INTO people(id,first_name,last_name,display_name,email,membership_status,phone,sms_opt_in,sms_topics) VALUES
        (901,'First','Test','First Test','first@example.test','member','+12025550111',1,'announcement'),
        (902,'Second','Test','Second Test','second@example.test','member','+12025550112',0,'announcement')`).run();
      await db.prepare("INSERT INTO sms_settings(key,value) VALUES('provider','brevo'),('brevo.sender','Demo') ON CONFLICT(key) DO UPDATE SET value=excluded.value").run();
      const jwt = await mintSession(String(bindings.SESSION_SECRET), { id: 1, email: 'admin@example.com', sessionEpoch: 0 });
      const headers = { cookie: SESSION_COOKIE + '=' + jwt + '; c4c_campus=main' };
      const path = '/admin/messages';
      async function submit(form: string, progress: string) {
        const response = await post(path, form, headers);
        expect(response.status, response.headers.get('location') ?? '').toBe(303);
        const page = await get(path, headers);
        expect(page.status).toBe(200);
        expect((await page.text()).includes(progress), progress).toBe(true);
      }
      await submit('action=send&audience=members&channel.email=1&channel.text=1&subject=Meeting&body=Today&text_body=Today',
        '1 sent · 2 waiting · 0 failed · 0 skipped');
      await db.prepare('UPDATE people SET sms_opt_in=0 WHERE id=901').run();
      await submit('action=drain', '1 sent · 1 waiting · 0 failed · 1 skipped');
      await submit('action=drain', '1 sent · 0 waiting · 1 failed · 1 skipped');
      expect(emails.sort()).toEqual(['first@example.test', ...Array(3).fill('second@example.test')]);
      expect(texts).toEqual(['12025550111']);
      const rows = await db.prepare('SELECT person_id,channel,status,attempts FROM member_message_outbox ORDER BY person_id,channel').all();
      expect(rows.results).toEqual([
        { person_id: 901, channel: 'email', status: 'sent', attempts: 1 },
        { person_id: 901, channel: 'text', status: 'skipped', attempts: 2 },
        { person_id: 902, channel: 'email', status: 'failed', attempts: 3 },
      ]);
    } finally {
      vi.unstubAllGlobals();
      Object.assign(bindings, Object.fromEntries(previous));
      await opened.end();
    }
  });
}
