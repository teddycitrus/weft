import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const isWin = process.platform === 'win32';
export const isMac = process.platform === 'darwin';

// Parses argv into { _: positionals, flag: value }. "--no-x" sets x=false.
export function parseArgs(argv, { boolean = [], alias = {} } = {}) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    let a = argv[i];
    if (a === '--') { out._.push(...argv.slice(i + 1)); break; }
    if (a.startsWith('-') && a.length > 1 && isNaN(Number(a))) {
      a = a.replace(/^-+/, '');
      let val;
      const eq = a.indexOf('=');
      if (eq >= 0) { val = a.slice(eq + 1); a = a.slice(0, eq); }
      a = alias[a] || a;
      if (a.startsWith('no-')) { out[camel(a.slice(3))] = false; continue; }
      if (val === undefined) {
        if (boolean.includes(a)) val = true;
        else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) val = argv[++i];
        else val = true;
      }
      out[camel(a)] = val;
    } else out._.push(a);
  }
  return out;
}

const camel = (s) => s.replace(/-([a-z])/g, (_, c) => c.toUpperCase());

export function newId() {
  const t = Date.now().toString(36);
  return t + randomBytes(3).toString('hex');
}

export function defaultDataDir() {
  if (process.env.WEFT_HOME) return path.resolve(process.env.WEFT_HOME);
  const videos = path.join(os.homedir(), isWin || isMac ? 'Videos' : 'Videos');
  if (existsSync(videos)) return path.join(videos, 'Weft');
  return path.join(os.homedir(), '.weft');
}

// Parses "1.5s", "500ms", "2" (seconds) into milliseconds.
export function parseDuration(v, fallbackMs = 0) {
  if (v === undefined || v === null || v === '') return fallbackMs;
  const m = String(v).trim().match(/^(\d+(?:\.\d+)?)\s*(ms|s|m)?$/i);
  if (!m) throw new Error(`Bad duration: ${v}`);
  const n = Number(m[1]);
  const unit = (m[2] || 's').toLowerCase();
  return unit === 'ms' ? n : unit === 'm' ? n * 60000 : n * 1000;
}

// Parses "1280x720" into { width, height }.
export function parseSize(v) {
  const m = String(v).match(/^(\d+)\s*[x*]\s*(\d+)$/i);
  if (!m) throw new Error(`Bad size: ${v} (expected WIDTHxHEIGHT)`);
  return { width: Number(m[1]), height: Number(m[2]) };
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function openExternal(target) {
  const cmd = isWin ? 'cmd' : isMac ? 'open' : 'xdg-open';
  const args = isWin ? ['/c', 'start', '""', target.replace(/&/g, '^&')] : [target];
  try {
    spawn(cmd, args, { detached: true, windowsHide: true, stdio: 'ignore', windowsVerbatimArguments: isWin }).unref();
  } catch { /* best effort */ }
}

export function revealFile(file) {
  try {
    if (isWin) spawn('explorer.exe', [`/select,${file}`], { detached: true, windowsHide: true, stdio: 'ignore' }).unref();
    else if (isMac) spawn('open', ['-R', file], { detached: true, windowsHide: true, stdio: 'ignore' }).unref();
    else spawn('xdg-open', [path.dirname(file)], { detached: true, windowsHide: true, stdio: 'ignore' }).unref();
  } catch { /* best effort */ }
}

// Puts a file (not its path) on the clipboard so it can be pasted into chat apps.
export function copyFileToClipboard(file) {
  return new Promise((resolve, reject) => {
    let p;
    if (isWin) {
      p = spawn('powershell.exe', ['-NoProfile', '-Command', 'Set-Clipboard -LiteralPath $args[0]', file], { windowsHide: true, stdio: 'ignore' });
    } else if (isMac) {
      p = spawn('osascript', ['-e', `set the clipboard to (POSIX file "${file.replace(/"/g, '\\"')}")`], { windowsHide: true, stdio: 'ignore' });
    } else {
      p = spawn('xclip', ['-selection', 'clipboard', '-t', 'text/uri-list'], { windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] });
      p.stdin.end(`file://${file}\n`);
    }
    p.on('error', reject);
    p.on('exit', (code) => (code === 0 ? resolve() : reject(new Error('clipboard command failed'))));
  });
}

export function lanAddresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal) out.push(a.address);
  }
  return out;
}

export function formatBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(0)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

export function formatTime(sec) {
  sec = Math.max(0, sec);
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

export function slugify(s) {
  return String(s || 'recording').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'recording';
}

// Adds a scheme to a typed URL: http for local and LAN hosts, https otherwise.
export function normalizeUrl(input) {
  const u = String(input || '').trim();
  if (!u) return '';
  if (/^[a-z][a-z0-9+.-]*:/i.test(u) && !/^[^/]+:\d+/.test(u)) return u;
  const host = u.split(/[/:?#]/)[0].toLowerCase();
  const local = host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.test')
    || /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || u.startsWith('[');
  return `${local ? 'http' : 'https'}://${u}`;
}
