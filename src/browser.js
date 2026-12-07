import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isMac, isWin, sleep } from './util.js';

export function findBrowser() {
  if (process.env.WEFT_BROWSER) return process.env.WEFT_BROWSER;
  const candidates = [];
  if (isWin) {
    const roots = [process.env['PROGRAMFILES'], process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA].filter(Boolean);
    for (const r of roots) {
      candidates.push(path.join(r, 'Google/Chrome/Application/chrome.exe'));
      candidates.push(path.join(r, 'Microsoft/Edge/Application/msedge.exe'));
      candidates.push(path.join(r, 'Chromium/Application/chrome.exe'));
      candidates.push(path.join(r, 'BraveSoftware/Brave-Browser/Application/brave.exe'));
    }
  } else if (isMac) {
    candidates.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser');
  } else {
    for (const name of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge', 'brave-browser']) {
      const r = spawnSync('which', [name], { windowsHide: true, encoding: 'utf8' });
      if (r.status === 0) candidates.push(r.stdout.trim());
    }
  }
  return candidates.find((c) => c && existsSync(c)) || null;
}

// Minimal Chrome DevTools Protocol client over Node's built-in WebSocket, using
// flattened sessions so one socket drives the browser and its pages.
export class CDP extends EventEmitter {
  constructor(url) {
    super();
    this.url = url;
    this.nextId = 1;
    this.calls = new Map();
    this.closed = false;
  }

  connect() {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.url);
      this.ws = ws;
      ws.addEventListener('open', () => resolve(this), { once: true });
      ws.addEventListener('error', (e) => { if (!this.closed) reject(new Error(`CDP connection failed: ${e.message || 'error'}`)); }, { once: true });
      ws.addEventListener('close', () => {
        this.closed = true;
        for (const { reject: rj } of this.calls.values()) rj(new Error('browser closed'));
        this.calls.clear();
        this.emit('close');
      });
      ws.addEventListener('message', (ev) => {
        const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString());
        if (msg.id) {
          const c = this.calls.get(msg.id);
          if (!c) return;
          this.calls.delete(msg.id);
          if (msg.error) c.reject(new Error(`${c.method}: ${msg.error.message}`));
          else c.resolve(msg.result);
        } else {
          this.emit(msg.method, msg.params, msg.sessionId);
          if (msg.sessionId) this.emit(`${msg.sessionId}:${msg.method}`, msg.params);
        }
      });
    });
  }

  send(method, params = {}, sessionId) {
    if (this.closed) return Promise.reject(new Error('browser closed'));
    const id = this.nextId++;
    const msg = { id, method, params };
    if (sessionId) msg.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this.calls.set(id, { resolve, reject, method });
      this.ws.send(JSON.stringify(msg));
    });
  }

  close() {
    this.closed = true;
    try { this.ws.close(); } catch { /* already closed */ }
  }
}

export class Page {
  constructor(cdp, sessionId, targetId) {
    this.cdp = cdp;
    this.sessionId = sessionId;
    this.targetId = targetId;
  }

  send(method, params) {
    return this.cdp.send(method, params, this.sessionId);
  }

  on(event, fn) {
    this.cdp.on(`${this.sessionId}:${event}`, fn);
    return () => this.cdp.off(`${this.sessionId}:${event}`, fn);
  }

  once(event, timeoutMs = 30000) {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { off(); reject(new Error(`timed out waiting for ${event}`)); }, timeoutMs);
      const off = this.on(event, (p) => { clearTimeout(t); off(); resolve(p); });
    });
  }

  async evaluate(expression, { awaitPromise = true } = {}) {
    const r = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise, userGesture: true });
    if (r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new Error(d.exception?.description || d.text || 'page script failed');
    }
    return r.result?.value;
  }

  async navigate(url, timeoutMs = 45000) {
    const loaded = this.once('Page.loadEventFired', timeoutMs).catch(() => null);
    const r = await this.send('Page.navigate', { url });
    if (r.errorText) throw new Error(`Could not open ${url} (${r.errorText}). Is it running?`);
    await loaded;
  }
}

export async function launchBrowser({ headless = true, width = 1280, height = 720, appUrl = null, extraArgs = [] } = {}) {
  const exe = findBrowser();
  if (!exe) throw new Error('No Chrome, Edge, Chromium or Brave install found. Set WEFT_BROWSER to the browser binary.');
  const profile = mkdtempSync(path.join(os.tmpdir(), 'weft-browser-'));
  const args = [
    '--remote-debugging-port=0',
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--hide-crash-restore-bubble',
    '--disable-features=Translate,MediaRouter,OptimizationHints',
    '--autoplay-policy=no-user-gesture-required',
    // Without these, a covered or minimized window stops painting and the
    // recording freezes.
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    `--window-size=${width},${height}`,
    ...extraArgs,
  ];
  if (headless) args.push('--headless=new', '--hide-scrollbars', '--mute-audio', '--enable-gpu', '--use-angle=default');
  if (appUrl) args.push(`--app=${appUrl}`);
  else args.push('about:blank');
  const proc = spawn(exe, args, { windowsHide: true, stdio: 'ignore' });
  const portFile = path.join(profile, 'DevToolsActivePort');
  let wsUrl = null;
  for (let i = 0; i < 200 && !wsUrl; i++) {
    if (proc.exitCode !== null) break;
    if (existsSync(portFile)) {
      const [port, p] = readFileSync(portFile, 'utf8').split('\n');
      if (port && p) wsUrl = `ws://127.0.0.1:${port.trim()}${p.trim()}`;
    }
    if (!wsUrl) await sleep(100);
  }
  if (!wsUrl) {
    proc.kill();
    throw new Error('The browser did not start. Close other instances using the same profile or set WEFT_BROWSER.');
  }
  const cdp = await new CDP(wsUrl).connect();
  let page = null;
  for (let i = 0; i < 50 && !page; i++) {
    const { targetInfos } = await cdp.send('Target.getTargets');
    const t = targetInfos.find((x) => x.type === 'page');
    if (t) {
      const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: t.targetId, flatten: true });
      page = new Page(cdp, sessionId, t.targetId);
    } else await sleep(100);
  }
  if (!page) throw new Error('No browser page to record.');
  await page.send('Page.enable');
  await page.send('Runtime.enable');
  const close = async () => {
    try { await cdp.send('Browser.close'); } catch { /* already gone */ }
    cdp.close();
    await new Promise((r) => { if (proc.exitCode !== null) r(); else { proc.once('exit', r); setTimeout(r, 3000); } });
    try { proc.kill(); } catch { /* gone */ }
    try { rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* locked files on Windows */ }
  };
  return { proc, cdp, page, close, exe };
}
