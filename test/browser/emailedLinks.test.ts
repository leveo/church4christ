// Forms of pages whose address holds a secret. What a browser sends as Origin with a form depends
// on the page's Referrer-Policy, so a request made by hand proves nothing here: these tests open
// the pages in Chrome, and the emailed links from another site, as from web mail.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { beginRecovery, beginSignin, completeRecoveryRequest } from '../../src/lib/identityAccount';
import { identityTrustedRequestContext } from '../../src/lib/identityAuth';
import { approveIdentityRecovery } from '../../src/lib/identityRecovery';
import { startChrome, startSite } from './site';

// The mail library is loaded with the code that makes the links; nothing is sent from here.
vi.mock('cloudflare:email', () => ({ EmailMessage: class {} }));

type Browser = Awaited<ReturnType<typeof startChrome>>;
type Window = Awaited<ReturnType<Browser['window']>>;
type Tab = Awaited<ReturnType<Window['tab']>>;

let site: Awaited<ReturnType<typeof startSite>>;
let chrome: Browser;
let window: Window;
let tab: Tab;
/** The other site. It shows the page it was given and keeps every referrer it receives. */
let mail: Server;
let mailOrigin: string;
let mailPage = '';
const referrers: (string | undefined)[] = [];
let signinPath = '';
let recoveryPath = '';

const BUTTON = 'main form[method="post"] button[type="submit"]';
const at = () => tab.read<string>('location.pathname');
const context = (device: string) => identityTrustedRequestContext(new Headers(), device);
const time = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');

/** Open a page of the site by a click on the other site. */
const follow = async (path: string) => {
  mailPage = `<a href="${site.origin}${path}">Open</a>`;
  await tab.open(mailOrigin);
  await tab.click('a');
  expect(await at()).toBe(path.split('?')[0]);
};

beforeAll(async () => {
  mail = createServer((request, response) => {
    if (request.url !== '/favicon.ico') referrers.push(request.headers.referer);
    response.setHeader('content-type', 'text/html');
    response.end(mailPage);
  });
  await new Promise<void>((resolve) => { mail.listen(0, '127.0.0.1', resolve); });
  mailOrigin = `http://127.0.0.1:${(mail.address() as AddressInfo).port}`;

  site = await startSite('', async (env) => {
    const { delivery } = await beginSignin(env.DB, env, {
      campusId: 1, email: 'admin@example.com', requestContext: context('browser-signin'), source: 'web',
    });
    signinPath = `/auth/${delivery!.publicId}.${delivery!.token}?campus=main`;

    const now = Date.now();
    const begun = await beginRecovery(env.DB, env, {
      campusId: 1, accountEmail: 'admin@example.com', reachableEmail: 'reachable@example.test',
      requestContext: context('browser-recovery'), now: time(now - 2 * 60_000),
    });
    const asked = await completeRecoveryRequest(env.DB, env, {
      campusId: 1, operationId: begun.public.operationId, publicId: begun.delivery.publicId, code: begun.delivery.code, now: time(now - 60_000),
    });
    if (asked.status !== 'review') throw new Error('no recovery case');
    await env.DB.prepare("INSERT INTO people (id, display_name, email, role, super_admin, active) VALUES (98602, 'Second Admin', 'second.admin@example.test', 'admin', 1, 1)").run();
    const seconds = Math.floor(now / 1000);
    const held = await approveIdentityRecovery(env.DB, env, {
      campusId: 1, caseId: asked.recoveryCaseId, actorPersonId: 98602, now: time(now),
      assurance: { schemaVersion: 2, sessionId: crypto.randomUUID(), authMethod: 'email_otp', authTime: seconds, stepUpTime: seconds },
    });
    if (held.status !== 'holding') throw new Error('no recovery hold');
    recoveryPath = `/en/recovery-veto/${held.vetoToken}`;
  });
  chrome = await startChrome();
});
afterAll(async () => { await Promise.all([chrome?.stop(), site?.stop(), new Promise((resolve) => { mail.close(resolve); mail.closeAllConnections(); })]); });
beforeEach(async () => {
  window = await chrome.window(site.origin, []);
  tab = await window.tab();
});
afterEach(() => window.close());

it('tells another site the address of this one at most, never the link', async () => {
  await follow(signinPath);
  referrers.length = 0;
  await tab.read(`fetch('${mailOrigin}/asset', { mode: 'no-cors' }).then(() => {})`);
  await expect.poll(() => referrers).toEqual([`${site.origin}/`]);
});

it('signs in with an emailed link that another site opened, after refusing that site\'s own form', async () => {
  // A form of the other site changes nothing, and the person is told so.
  mailPage = `<form method="post" action="${site.origin}${signinPath}"><button>Go</button></form>`;
  await tab.open(mailOrigin);
  await tab.click('button');
  expect(await tab.text()).toContain('nothing was changed');

  await follow(signinPath);
  await tab.click(BUTTON);
  expect(await at()).toBe('/en/my/opportunities');

  // The link works once. The page still offers the button, and then explains itself.
  await follow(signinPath);
  await tab.click(BUTTON);
  expect(await tab.text()).toContain('This link is no longer valid');
});

it('stops an account recovery with an emailed link that another site opened', async () => {
  await follow(recoveryPath);
  await tab.click(BUTTON);
  expect(await tab.text()).toContain('The recovery request is blocked.');
});

it('sends the volunteer application form', async () => {
  await tab.open('/en/serve/apply?team=2');
  await tab.type('input[name="name"]', 'New Applicant');
  await tab.type('input[name="email"]', 'applicant.browser@example.com');
  await tab.click(BUTTON);
  expect(await tab.text()).toContain('Enter your verification code');
  expect(await tab.read(`!!document.querySelector('input[name="code"]')`)).toBe(true);
});

it('lets the registration page ask the site, though it asks without a referrer', async () => {
  await tab.open(`/en/register/manage#t=${'a'.repeat(43)}`);
  // An unknown link, as the site answers it. A refused request would say that something went wrong.
  await expect.poll(() => tab.text()).toContain('This link has been replaced or is no longer valid.');
});
