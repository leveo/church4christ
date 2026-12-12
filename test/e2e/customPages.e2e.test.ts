// Public custom-page route (/[locale]/p/[slug]) against the BUILT worker:
// a published page renders through ContentPage with its title + rendered
// markdown body; an unpublished page 404s for anon but previews (with a draft
// banner) for an editor/admin session; an unknown slug always 404s; a zh
// request against a page with an empty zh title/body falls back independently
// to the en content. Pages are seeded through saveCustomPage (the Task 2 data
// layer, src/lib/pagesDb.ts), not raw SQL — mirrors test/pagesDb.test.ts.
import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { get, post } from './helpers';
import { mintSession, SESSION_COOKIE } from '../../src/lib/session';
import { saveCustomPage } from '../../src/lib/pagesDb';
import { t } from '../../src/lib/i18n';

const SECRET = (env as unknown as { SESSION_SECRET: string }).SESSION_SECRET;

/** A `cookie:` header carrying a freshly minted session JWT for a seeded person. */
async function sessionCookie(id: number, email: string): Promise<string> {
  const jwt = await mintSession(SECRET, { id, email, sessionEpoch: 0 });
  return `${SESSION_COOKIE}=${jwt}`;
}

describe('public custom-page route (/[locale]/p/[slug])', () => {
  it('a published page renders 200 with its title and rendered markdown body', async () => {
    await saveCustomPage(env.DB, {
      id: null,
      slug: 'e2e-published',
      published: true,
      title_en: 'Published Page E2E',
      title_zh: '已发布页面 E2E',
      body_en: 'Hello **world**.',
      body_zh: '你好 **世界**。',
      updatedBy: 'pastor.david@example.com',
    });

    const res = await get('/en/p/e2e-published');
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('Published Page E2E');
    expect(html).toContain('Hello <strong>world</strong>.');
    // No draft banner on a published page.
    expect(html).not.toContain(t('en', 'pages.draftNotice'));
  });

  it('an unpublished page 404s for an anonymous visitor', async () => {
    await saveCustomPage(env.DB, {
      id: null,
      slug: 'e2e-draft',
      published: false,
      title_en: 'Draft Page E2E',
      title_zh: '草稿页面 E2E',
      body_en: 'Draft body.',
      body_zh: '草稿内容。',
      updatedBy: 'pastor.david@example.com',
    });

    const res = await get('/en/p/e2e-draft');
    expect(res.status).toBe(404);
  });

  it('an unpublished page previews (200, with a draft notice) for an editor session', async () => {
    await saveCustomPage(env.DB, {
      id: null,
      slug: 'e2e-draft-preview',
      published: false,
      title_en: 'Draft Preview Page E2E',
      title_zh: '草稿预览页面 E2E',
      body_en: 'Draft preview body.',
      body_zh: '草稿预览内容。',
      updatedBy: 'pastor.david@example.com',
    });

    const cookie = await sessionCookie(2, 'pastor.david@example.com');
    const res = await get('/en/p/e2e-draft-preview', { cookie });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('Draft Preview Page E2E');
    expect(html).toContain('Draft preview body.');
    expect(html).toContain(t('en', 'pages.draftNotice'));
  });

  it('an unknown slug 404s for both anonymous and admin sessions', async () => {
    expect((await get('/en/p/no-such-slug')).status).toBe(404);
    const cookie = await sessionCookie(1, 'admin@example.com');
    expect((await get('/en/p/no-such-slug', { cookie })).status).toBe(404);
  });

  it('zh locale with empty zh title/body falls back independently to en content', async () => {
    await saveCustomPage(env.DB, {
      id: null,
      slug: 'e2e-fallback',
      published: true,
      title_en: 'Fallback Title EN',
      title_zh: '',
      body_en: 'Fallback body EN.',
      body_zh: '',
      updatedBy: 'pastor.david@example.com',
    });

    const res = await get('/zh/p/e2e-fallback');
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('Fallback Title EN');
    expect(html).toContain('Fallback body EN.');
  });

  it('fallback is per-field: zh title set + zh body empty renders the zh title with the en body', async () => {
    // Guards the INDEPENDENT title/body fallback — a coarser whole-object
    // fallback (loc-or-fallback as one unit) would render the en title here.
    await saveCustomPage(env.DB, {
      id: null,
      slug: 'e2e-mixed-fallback',
      published: true,
      title_en: 'Mixed Title EN',
      title_zh: '中文标题 E2E',
      body_en: 'Mixed body EN.',
      body_zh: '',
      updatedBy: 'pastor.david@example.com',
    });

    const res = await get('/zh/p/e2e-mixed-fallback');
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('中文标题 E2E');
    expect(html).toContain('Mixed body EN.');
    expect(html).not.toContain('Mixed Title EN');
  });

  it('a published page empty in BOTH locales still renders 200 (no invented 404)', async () => {
    await saveCustomPage(env.DB, {
      id: null,
      slug: 'e2e-empty',
      published: true,
      title_en: '',
      title_zh: '',
      body_en: '',
      body_zh: '',
      updatedBy: 'pastor.david@example.com',
    });

    expect((await get('/en/p/e2e-empty')).status).toBe(200);
    expect((await get('/zh/p/e2e-empty')).status).toBe(200);
  });
});

describe('custom page revision history', () => {
  const input = {
    slug: 'e2e-history', published: false, title_en: 'First title', title_zh: '', body_en: 'First body', body_zh: '',
    updatedBy: 'pastor.david@example.com',
  };

  it('lists the saved versions for whoever may edit pages, linked from the Pages admin', async () => {
    const first = await saveCustomPage(env.DB, { id: null, ...input });
    if (!first.ok) throw new Error('expected a saved page');
    await saveCustomPage(env.DB, { id: first.id, ...input, title_en: 'Second title' });
    const path = `/admin/revisions/custom_page/${first.id}`;

    const editor = await sessionCookie(2, 'pastor.david@example.com');
    const res = await get(path, { cookie: editor });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('First title');
    expect(html).toContain('Second title');
    expect(html).toContain(`href="/admin/pages?edit=${first.id}"`);
    expect(await (await get('/admin/pages', { cookie: editor })).text()).toContain(`href="${path}"`);

    // A limited admin without the Pages grant, and a plain member, may not.
    expect((await get(path, { cookie: await sessionCookie(11, 'lydia.kwan@example.com') })).status).toBe(403);
    expect((await get(path, { cookie: await sessionCookie(3, 'sarah.johnson@example.com') })).status).toBe(403);
  });

  it('is read-only: no restore button, and a forged restore changes nothing', async () => {
    const saved = await saveCustomPage(env.DB, { id: null, ...input, slug: 'e2e-history-restore' });
    if (!saved.ok) throw new Error('expected a saved page');
    await saveCustomPage(env.DB, { id: saved.id, ...input, slug: 'e2e-history-restore', title_en: 'Current title' });
    const path = `/admin/revisions/custom_page/${saved.id}`;
    const cookie = await sessionCookie(1, 'admin@example.com');
    const page = await get(path, { cookie });
    expect(page.status).toBe(200);
    expect(await page.text()).not.toContain('value="restore"');

    const revision = await env.DB.prepare('SELECT MIN(id) AS id FROM revisions WHERE entity_id = ?1').bind(saved.id).first<{ id: number }>();
    expect((await post(path, `_action=restore&revision_id=${revision!.id}`, { cookie })).status).toBe(404);
    const row = await env.DB.prepare("SELECT title FROM custom_page_i18n WHERE page_id = ?1 AND locale = 'en'").bind(saved.id).first<{ title: string }>();
    expect(row!.title).toBe('Current title');
  });
});
