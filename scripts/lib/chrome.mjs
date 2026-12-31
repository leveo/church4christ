// Starts the Chrome that is installed on this computer, headless, and talks to it over the
// DevTools protocol with Node's own WebSocket and fetch: no browser package is needed.
// Used by scripts/screenshots.mjs and test/browser.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

// --- Chrome discovery + launch ----------------------------------------------
export function resolveChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  ].filter(Boolean);
  for (const c of candidates) if (existsSync(c)) return c;
  throw new Error('Chrome not found. Set CHROME_PATH to a Chrome/Chromium binary.');
}

export async function launchChrome() {
  const bin = resolveChrome();
  const userDataDir = await mkdtemp(join(tmpdir(), 'c4c-shots-'));
  const proc = spawn(
    bin,
    [
      '--headless=new',
      '--hide-scrollbars',
      '--force-device-scale-factor=1',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      '--disable-extensions',
      `--user-data-dir=${userDataDir}`,
      '--remote-debugging-port=0', // 0 → Chrome picks a free port, written to DevToolsActivePort
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'ignore'] },
  );
  // Read the chosen port from DevToolsActivePort (line 1 = port, line 2 = ws path). A first
  // start on a busy computer can take long: wait up to 30 s.
  const portFile = join(userDataDir, 'DevToolsActivePort');
  let port = null;
  for (let i = 0; i < 300; i++) {
    if (existsSync(portFile)) {
      const [line] = (await readFile(portFile, 'utf8')).split('\n');
      if (line && line.trim()) { port = line.trim(); break; }
    }
    await sleep(100);
  }
  if (!port) { proc.kill('SIGKILL'); throw new Error('Chrome did not report a debugging port'); }
  const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
  return { proc, userDataDir, wsUrl: version.webSocketDebuggerUrl };
}

// --- minimal CDP client (flat protocol over one browser WebSocket) -----------
export async function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => {
    ws.addEventListener('open', res, { once: true });
    ws.addEventListener('error', () => rej(new Error('CDP WebSocket error')), { once: true });
  });
  let nextId = 0;
  const pending = new Map();
  const eventHandlers = new Set();
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id != null && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(`${msg.error.message} (${JSON.stringify(msg.error.data ?? '')})`));
      else resolve(msg.result);
    } else if (msg.method) {
      for (const h of eventHandlers) h(msg);
    }
  });
  const send = (method, params = {}, sessionId) =>
    new Promise((resolve, reject) => {
      const id = ++nextId;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  const onceEvent = (method, sessionId, timeoutMs, predicate = () => true) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => { eventHandlers.delete(h); reject(new Error(`timeout waiting for ${method}`)); }, timeoutMs);
      const h = (msg) => {
        if (msg.method === method && (!sessionId || msg.sessionId === sessionId) && predicate(msg.params)) {
          clearTimeout(timer); eventHandlers.delete(h); resolve(msg.params);
        }
      };
      eventHandlers.add(h);
    });
  return { ws, send, onceEvent };
}
