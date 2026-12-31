// The built e2e worker with the demo data on a local address, and one Chrome that opens it.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { getPlatformProxy, unstable_startWorker } from 'wrangler';
import { connect, launchChrome } from '../../scripts/lib/chrome.mjs';
import { mintSession, SESSION_COOKIE } from '../../src/lib/session';

const CONFIG = 'test/e2e/wrangler.e2e.jsonc';

/** `prepare` gets the bindings of the site before it starts, to make what SQL alone cannot, such as an emailed link. */
export async function startSite(sql: string, prepare?: (env: Record<string, any>) => Promise<void>) {
  const state = mkdtempSync(join(tmpdir(), 'c4c-browser-'));
  const d1 = (...args: string[]) => execFileSync(process.execPath, [
    'node_modules/wrangler/bin/wrangler.js', 'd1', ...args, '--local', '--config', CONFIG, '--persist-to', state,
  ], { stdio: 'pipe', env: { ...process.env, CI: '1', WRANGLER_SEND_METRICS: 'false' } });
  d1('migrations', 'apply', 'DB');
  const seed = join(state, 'seed.sql');
  writeFileSync(seed, `${readFileSync('seed/dev-seed.sql', 'utf8')}\n${sql}\n`);
  d1('execute', 'DB', '--yes', '--file', seed);
  if (prepare) {
    const proxy = await getPlatformProxy<Record<string, any>>({ configPath: CONFIG, persist: { path: join(state, 'v3') } });
    try { await prepare(proxy.env); } finally { await proxy.dispose(); }
  }
  const worker = await unstable_startWorker({
    config: CONFIG,
    dev: { persist: state, server: { hostname: 'localhost', port: 0 }, inspector: false, watch: false, logLevel: 'error' },
  });
  return {
    origin: (await worker.url).origin,
    async stop() {
      await worker.dispose();
      rmSync(state, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    },
  };
}

/** The signed-in super admin of the demo data. */
export const adminCookie = async () => {
  const secret = /"SESSION_SECRET":\s*"([^"]+)"/.exec(readFileSync(CONFIG, 'utf8'))![1];
  return { name: SESSION_COOKIE, value: await mintSession(secret, { id: 1, email: 'admin@example.com', sessionEpoch: 0 }) };
};

export async function startChrome() {
  const { proc, userDataDir, wsUrl } = await launchChrome();
  const cdp = await connect(wsUrl);
  return {
    /** A window of its own: its tabs share cookies with each other and with nothing else. */
    async window(origin: string, cookies: { name: string; value: string }[]) {
      const { browserContextId } = await cdp.send('Target.createBrowserContext');
      await cdp.send('Storage.setCookies', { browserContextId, cookies: cookies.map((cookie) => ({ ...cookie, url: origin, httpOnly: true })) });
      return { tab: () => openTab(cdp, origin, browserContextId), close: () => cdp.send('Target.disposeBrowserContext', { browserContextId }) };
    },
    async stop() {
      const ended = new Promise((resolve) => { proc.once('exit', resolve); });
      // Chrome may be gone before it answers, so only its end counts.
      cdp.send('Browser.close').catch(() => {});
      if (proc.exitCode === null && proc.signalCode === null) {
        await Promise.race([ended, sleep(10_000).then(() => proc.kill('SIGKILL'))]);
      }
      rmSync(userDataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    },
  };
}

async function openTab(cdp: Awaited<ReturnType<typeof connect>>, origin: string, browserContextId: string) {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank', browserContextId });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const send = (method: string, params = {}) => cdp.send(method, params, sessionId);
  await send('Page.enable');
  // English pages, whatever language the browser of this computer asks for.
  await send('Network.enable');
  await send('Network.setExtraHTTPHeaders', { headers: { 'Accept-Language': 'en' } });

  const read = async <T>(expression: string): Promise<T> => {
    const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, returnByValue: true, userGesture: true });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value as T;
  };
  /** Do something that opens a page, and wait until a new one is loaded, shown, and stays. */
  const leave = async (step: () => Promise<unknown>) => {
    const page = () => read<string>("document.readyState === 'complete' && document.documentElement.style.display !== 'none' ? String(performance.timeOrigin) : ''")
      .catch(() => ''); // between two pages there is nothing to ask
    const before = await page();
    await step();
    let last = '';
    for (const end = Date.now() + 30_000; Date.now() < end; await sleep(150)) {
      const now = await page();
      if (now && now !== before && now === last) return;
      last = now;
    }
    throw new Error(`No new page was opened; still at ${await read('location.href')}`);
  };
  return {
    read,
    /** Open a path of the site, or a full address of another one. */
    open: (path: string) => leave(() => send('Page.navigate', { url: new URL(path, origin).href })),
    back: () => leave(() => read('history.back()')),
    reload: () => leave(() => send('Page.reload')),
    /** Run a script first in every page that this tab opens from now on. */
    inEveryPage: (source: string) => send('Page.addScriptToEvaluateOnNewDocument', { source }),
    click: (selector: string) => leave(() => read(`document.querySelector(${JSON.stringify(selector)}).click()`)),
    value: (selector: string) => read<string>(`document.querySelector(${JSON.stringify(selector)}).value`),
    text: () => read<string>('document.body.innerText'),
    /** Type like a person: replaces what is there with real key input. */
    async type(selector: string, text: string) {
      const typed = await read<boolean>(`(() => { const field = document.querySelector(${JSON.stringify(selector)}); field.scrollIntoView(); field.focus(); field.select(); return document.activeElement === field; })()`);
      if (!typed) throw new Error(`Cannot type in ${selector}`);
      await send('Input.insertText', { text });
    },
  };
}
