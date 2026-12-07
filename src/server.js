import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { ffmpegBins, hardwareH264 } from './ffmpeg.js';
import { findBrowser } from './browser.js';
import { NativeInk, nativeInkSupported } from './ink.js';
import { Jobs, publicJob } from './jobs.js';
import { httpError, Store } from './store.js';
import { WebRecorder } from './webrec.js';
import { copyFileToClipboard, lanAddresses, newId, normalizeUrl, revealFile } from './util.js';

const SRC_DIR = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.join(SRC_DIR, '..', 'ui');
const VERSION = '0.1.0';
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.json': 'application/json',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mkv': 'video/x-matroska', '.gif': 'image/gif', '.m4a': 'audio/mp4',
  '.ico': 'image/x-icon',
};

export async function startServer({ dir, port = 4777, host = '127.0.0.1', log = console.log } = {}) {
  const store = await new Store(dir).init();
  const recovered = await store.recover();
  if (recovered.length) log(`Recovered ${recovered.length} interrupted recording(s).`);
  const jobs = new Jobs(store);
  const web = new Map(); // recording id -> WebRecorder
  const tunnel = { proc: null, url: null };
  // Drawing: one native overlay for screen recordings (Windows), plus the
  // in-page layer of each website recording. Both report state here.
  const ink = new NativeInk();
  const inkEvents = new EventEmitter();
  let inkOwner = null;
  ink.on('state', (state) => inkEvents.emit('state', { source: 'screen', id: inkOwner, state }));
  ink.on('exit', () => inkEvents.emit('state', { source: 'screen', id: inkOwner, state: null }));

  const server = http.createServer(async (req, res) => {
    try {
      await route(req, res);
    } catch (e) {
      const status = e.status || 500;
      if (status >= 500) log(`error ${req.method} ${req.url}: ${e.stack || e.message}`);
      if (!res.headersSent) sendJson(res, status, { error: e.message });
      else res.end();
    }
  });

  async function route(req, res) {
    const url = new URL(req.url, 'http://x');
    const p = decodeURIComponent(url.pathname);
    const owner = isOwner(req);
    if (process.env.WEFT_DEBUG) log(`${req.method} ${req.url}`);

    // Public share routes: the only thing visitors over LAN or a tunnel can reach.
    let m = p.match(/^\/s\/([a-z0-9]+)(?:\/(video|gif|poster))?\/?$/i);
    if (m && req.method === 'GET') {
      const meta = await store.get(m[1]).catch(() => null);
      if (!meta || (!owner && !meta.shared)) throw httpError(404, 'not found');
      const dirOf = store.recDir(meta.id);
      if (m[2] === 'poster') return serveFile(req, res, path.join(dirOf, 'thumb.jpg'));
      if (m[2]) {
        const fmt = m[2] === 'gif' ? 'gif' : 'mp4';
        const ex = (meta.exports || []).find((x) => x.format === fmt);
        if (!ex) throw httpError(404, `no ${fmt} export yet`);
        return serveFile(req, res, path.join(dirOf, 'exports', ex.file), url.searchParams.has('download') ? ex.file : null);
      }
      return sendHtml(res, sharePage(meta));
    }
    if (!owner) throw httpError(404, 'not found');

    // Cross-site requests from other pages in the owner's browser are refused.
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const origin = req.headers.origin;
      if (origin && new URL(origin).host !== req.headers.host) throw httpError(403, 'cross-origin request refused');
    }

    if (p === '/' || p === '/index.html') return serveFile(req, res, path.join(UI_DIR, 'index.html'));
    // The edit model (keepRanges etc.) is shared with the browser so preview and export agree.
    if (p === '/lib/export.js') return serveFile(req, res, path.join(SRC_DIR, 'export.js'));
    if (p.startsWith('/ui/')) {
      const f = path.join(UI_DIR, path.normalize(p.slice(4)));
      if (!f.startsWith(UI_DIR)) throw httpError(403, 'forbidden');
      return serveFile(req, res, f);
    }
    m = p.match(/^\/media\/([a-z0-9]+)\/((?:exports\/)?[\w.\-]+)$/i);
    if (m && req.method === 'GET') {
      return serveFile(req, res, path.join(store.recDir(m[1]), m[2]), url.searchParams.has('download') ? path.basename(m[2]) : null);
    }

    if (p === '/api/info') {
      const b = ffmpegBins();
      return sendJson(res, 200, {
        version: VERSION, dataDir: dir, ffmpeg: b.ok ? b.version : null, browser: !!findBrowser(),
        hwEncoder: b.ok ? hardwareH264() : null, lan: host === '0.0.0.0' ? lanAddresses().map((a) => `http://${a}:${port}`) : [],
        tunnel: tunnel.url, cloudflared: !!(await findCloudflared()), platform: process.platform, ink: nativeInkSupported(),
      });
    }
    if (p === '/api/recordings' && req.method === 'GET') return sendJson(res, 200, await store.list());
    if (p === '/api/recordings' && req.method === 'POST') {
      const body = await readJson(req);
      return sendJson(res, 201, await store.create(body));
    }
    if (p === '/api/import' && req.method === 'POST') {
      const name = path.basename(url.searchParams.get('name') || 'import.mp4').replace(/[^\w.\- ]/g, '_');
      const inc = path.join(dir, '.incoming');
      await fs.mkdir(inc, { recursive: true });
      const tmp = path.join(inc, `${newId()}-${name}`);
      await pipeline(req, createWriteStream(tmp));
      try {
        return sendJson(res, 201, await store.importFile(tmp, { title: path.parse(name).name, move: true }));
      } finally {
        await fs.rm(tmp, { force: true });
      }
    }

    m = p.match(/^\/api\/recordings\/([a-z0-9]+)(?:\/([a-z-]+))?(?:\/(.+))?$/i);
    if (m) {
      const [, id, action, rest] = m;
      if (!action) {
        if (req.method === 'GET') return sendJson(res, 200, await store.get(id));
        if (req.method === 'PATCH') return sendJson(res, 200, await store.update(id, await readJson(req)));
        if (req.method === 'DELETE') {
          await web.get(id)?.close();
          web.delete(id);
          await store.remove(id);
          return sendJson(res, 200, { ok: true });
        }
      }
      if (action === 'chunk' && req.method === 'POST') {
        const track = url.searchParams.get('track') || 'screen';
        const seq = Number(url.searchParams.get('seq'));
        if (!Number.isInteger(seq) || seq < 0) throw httpError(400, 'bad seq');
        const buf = await readBody(req, 256 * 1024 * 1024);
        return sendJson(res, 200, await store.appendChunk(id, track, seq, buf));
      }
      if (action === 'finish' && req.method === 'POST') {
        const body = await readJson(req);
        const offsets = { ...(body.offsets || {}) };
        if (inkOwner === id) { await ink.stop(); inkOwner = null; }
        const wr = web.get(id);
        if (wr) {
          await wr.stop().catch(() => {});
          await wr.close();
          web.delete(id);
          // Website mode: camera/mic were recorded in the Weft tab; align by wall clock.
          for (const [k, wall] of Object.entries(body.wall || {})) {
            if (wr.startedAt) offsets[k] = (Number(wall) - wr.startedAt) / 1000;
          }
        }
        if (body.discard) {
          await store.remove(id);
          return sendJson(res, 200, { discarded: true });
        }
        return sendJson(res, 200, await store.finalize(id, { offsets }));
      }
      if (action === 'export' && req.method === 'POST') {
        const body = await readJson(req);
        const fmt = ['mp4', 'gif', 'webm'].includes(body.format) ? body.format : 'mp4';
        return sendJson(res, 202, publicJob(jobs.start(id, fmt, body.options || {})));
      }
      if (action === 'exports' && req.method === 'DELETE' && rest) {
        const meta = await store.get(id);
        meta.exports = (meta.exports || []).filter((x) => x.file !== rest);
        await fs.rm(path.join(store.recDir(id), 'exports', path.basename(rest)), { force: true });
        return sendJson(res, 200, await store.save(meta));
      }
      if (action === 'reveal' && req.method === 'POST') {
        const body = await readJson(req);
        const f = body.file ? path.join(store.recDir(id), 'exports', path.basename(body.file)) : store.recDir(id);
        revealFile(f);
        return sendJson(res, 200, { ok: true });
      }
      if (action === 'copy' && req.method === 'POST') {
        const body = await readJson(req);
        const f = path.join(store.recDir(id), 'exports', path.basename(body.file || ''));
        if (!existsSync(f)) throw httpError(404, 'export not found');
        await copyFileToClipboard(f);
        return sendJson(res, 200, { ok: true, path: f });
      }
      if (action === 'rebuild' && req.method === 'POST') {
        const meta = await store.get(id);
        await store.buildPreviews(meta);
        return sendJson(res, 200, await store.save(meta));
      }
    }

    m = p.match(/^\/api\/jobs\/([a-z0-9]+)(\/events|\/cancel)?$/i);
    if (m) {
      const job = jobs.get(m[1]);
      if (!job) throw httpError(404, 'job not found');
      if (m[2] === '/cancel') { jobs.cancel(job.id); return sendJson(res, 200, { ok: true }); }
      if (m[2] === '/events') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
        const send = (j) => {
          res.write(`data: ${JSON.stringify(j)}\n\n`);
          if (['done', 'error', 'cancelled'].includes(j.state)) { off(); res.end(); }
        };
        const off = () => jobs.off(`job:${job.id}`, send);
        jobs.on(`job:${job.id}`, send);
        req.on('close', off);
        return send(publicJob(job));
      }
      return sendJson(res, 200, publicJob(job));
    }

    if (p === '/api/web/start' && req.method === 'POST') {
      const body = await readJson(req);
      const target = normalizeUrl(body.url);
      if (!target) throw httpError(400, 'Enter a URL to record.');
      const meta = await store.create({ title: body.title || new URL(target).host, source: 'website', tracks: { screen: {} } });
      const rec = new WebRecorder({
        url: target,
        width: clampInt(body.width, 320, 3840, 1280),
        height: clampInt(body.height, 240, 2160, 720),
        scale: [1, 2].includes(Number(body.scale)) ? Number(body.scale) : 1,
        fps: clampInt(body.fps, 10, 60, 30),
        headless: process.env.WEFT_WEB_HEADLESS === '1', // tests only
        output: path.join(store.recDir(meta.id), 'screen.part'),
        overlay: { keys: body.keys !== false, clicks: body.clicks !== false, ink: body.draw !== false },
      });
      web.set(meta.id, rec);
      rec.on('ink', (state) => inkEvents.emit('state', { source: 'website', id: meta.id, state }));
      try {
        await rec.open();
        await rec.goto(target);
        await rec.start();
      } catch (e) {
        web.delete(meta.id);
        await rec.close();
        await store.remove(meta.id);
        throw httpError(400, e.message);
      }
      rec.once('closed', () => { rec.ended = true; rec.stop().catch(() => {}); });
      return sendJson(res, 201, { id: meta.id, startedAt: rec.startedAt || Date.now() });
    }
    m = p.match(/^\/api\/web\/([a-z0-9]+)$/i);
    if (m && req.method === 'GET') {
      const rec = web.get(m[1]);
      if (!rec) return sendJson(res, 200, { state: 'gone' });
      return sendJson(res, 200, { state: rec.ended ? 'closed' : rec.state, elapsed: rec.elapsed(), startedAt: rec.startedAt });
    }

    if (p === '/api/ink' && req.method === 'POST') {
      // { id, cmd }: id of a website recording targets its page, anything else
      // the native overlay. cmd "start" / "stop" manage the native overlay.
      const body = await readJson(req);
      const cmd = String(body.cmd || 'state');
      const wr = body.id ? web.get(body.id) : null;
      if (wr) return sendJson(res, 200, { source: 'website', state: await wr.ink(cmd) });
      if (cmd === 'stop') { await ink.stop(); inkOwner = null; return sendJson(res, 200, { source: 'screen', state: null }); }
      if (cmd === 'start') {
        if (!nativeInkSupported()) throw httpError(400, 'Drawing on the screen is available on Windows only.');
        inkOwner = body.id || null;
        return sendJson(res, 200, { source: 'screen', state: await ink.start() });
      }
      return sendJson(res, 200, { source: 'screen', state: ink.proc ? await ink.command(cmd) : null });
    }
    if (p === '/api/ink/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      const send = (e) => res.write(`data: ${JSON.stringify(e)}\n\n`);
      inkEvents.on('state', send);
      req.on('close', () => inkEvents.off('state', send));
      if (ink.state) send({ source: 'screen', id: inkOwner, state: ink.state });
      return res.write(': ok\n\n');
    }
    if (p === '/api/tunnel' && req.method === 'POST') return sendJson(res, 200, { url: await startTunnel() });
    if (p === '/api/tunnel' && req.method === 'DELETE') {
      tunnel.proc?.kill();
      Object.assign(tunnel, { proc: null, url: null });
      return sendJson(res, 200, { ok: true });
    }
    throw httpError(404, 'not found');
  }

  // Quick tunnel via cloudflared: a public https URL with no account. Only
  // shared recordings are reachable through it (see isOwner).
  async function startTunnel() {
    if (tunnel.url) return tunnel.url;
    const bin = await findCloudflared();
    if (!bin) throw httpError(400, 'Public links need cloudflared installed (winget install Cloudflare.cloudflared or brew install cloudflared).');
    const proc = spawn(bin, ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${server.address().port}`], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    tunnel.proc = proc;
    const url = await new Promise((resolve, reject) => {
      let buf = '';
      const t = setTimeout(() => reject(httpError(504, 'cloudflared did not return a URL in time.')), 30000);
      const onData = (d) => {
        buf += d;
        if (buf.length > 20000) buf = buf.slice(-10000);
        const mm = buf.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
        if (mm) { clearTimeout(t); resolve(mm[0]); }
      };
      proc.stdout.on('data', onData);
      proc.stderr.on('data', onData);
      proc.on('exit', () => {
        clearTimeout(t);
        if (tunnel.proc === proc) Object.assign(tunnel, { proc: null, url: null });
        const last = buf.trim().split('\n').filter((l) => /ERR|error|failed/i.test(l)).pop() || '';
        reject(httpError(502, `cloudflared exited. ${last.replace(/^\S+\s+\w+\s+/, '')}`.trim()));
      });
    });
    tunnel.url = url;
    return url;
  }

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  const shutdown = async () => {
    for (const r of web.values()) await r.close().catch(() => {});
    await ink.stop();
    tunnel.proc?.kill();
    server.close();
  };
  return { server, store, jobs, url: `http://localhost:${server.address().port}`, shutdown };
}

function isOwner(req) {
  const ra = req.socket.remoteAddress || '';
  const loop = ra === '127.0.0.1' || ra === '::1' || ra === '::ffff:127.0.0.1';
  if (!loop) return false;
  if (req.headers['x-forwarded-for'] || req.headers['cf-connecting-ip'] || req.headers['cf-ray']) return false;
  const h = (req.headers.host || '').replace(/:\d+$/, '');
  return h === 'localhost' || h === '127.0.0.1' || h === '[::1]';
}

let cloudflaredPath;

// cloudflared is often installed outside PATH (winget links, ~/bin), so check
// the usual places too. WEFT_CLOUDFLARED overrides.
async function findCloudflared() {
  if (cloudflaredPath !== undefined) return cloudflaredPath;
  const home = os.homedir();
  const exe = process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';
  const candidates = [process.env.WEFT_CLOUDFLARED, 'cloudflared',
    path.join(home, 'bin', exe), path.join(home, '.local', 'bin', exe),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links', exe),
    process.env['PROGRAMFILES(X86)'] && path.join(process.env['PROGRAMFILES(X86)'], 'cloudflared', exe),
    process.env.PROGRAMFILES && path.join(process.env.PROGRAMFILES, 'cloudflared', exe),
    '/opt/homebrew/bin/cloudflared', '/usr/local/bin/cloudflared'].filter(Boolean);
  for (const c of candidates) {
    const ok = await new Promise((resolve) => {
      const p = spawn(c, ['--version'], { windowsHide: true, stdio: 'ignore' });
      p.on('error', () => resolve(false));
      p.on('exit', (code) => resolve(code === 0));
    });
    if (ok) return (cloudflaredPath = c);
  }
  return (cloudflaredPath = null);
}

function clampInt(v, lo, hi, d) {
  const n = Math.round(Number(v));
  return Number.isFinite(n) && n > 0 ? Math.min(hi, Math.max(lo, n)) : d;
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store' });
  res.end(body);
}

function sendHtml(res, html) {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(html);
}

async function readBody(req, limit = 1024 * 1024) {
  const chunks = [];
  let n = 0;
  for await (const c of req) {
    n += c.length;
    if (n > limit) throw httpError(413, 'body too large');
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

async function readJson(req) {
  const b = await readBody(req);
  if (!b.length) return {};
  try { return JSON.parse(b.toString()); } catch { throw httpError(400, 'invalid JSON'); }
}

// Serves a file with HTTP Range support so the editor can seek instantly.
async function serveFile(req, res, file, downloadName = null) {
  let st;
  try { st = await fs.stat(file); } catch { throw httpError(404, 'not found'); }
  if (!st.isFile()) throw httpError(404, 'not found');
  const type = TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream';
  // Size plus mtime changes whenever a file is rewritten, so revalidation can
  // answer 304 instead of sending the file again.
  const etag = `W/"${st.size.toString(36)}-${Math.floor(st.mtimeMs).toString(36)}"`;
  const headers = { 'Content-Type': type, 'Accept-Ranges': 'bytes', ETag: etag, 'Cache-Control': file.startsWith(UI_DIR) || file.startsWith(SRC_DIR) ? 'no-cache' : 'private, max-age=0' };
  if (downloadName) headers['Content-Disposition'] = `attachment; filename="${downloadName.replace(/"/g, '')}"`;
  if (!downloadName && !req.headers.range && req.headers['if-none-match'] === etag) {
    res.writeHead(304, { ETag: etag, 'Cache-Control': headers['Cache-Control'] });
    return res.end();
  }
  const range = req.headers.range && req.headers.range.match(/bytes=(\d*)-(\d*)/);
  if (range && (range[1] || range[2])) {
    let start = range[1] ? Number(range[1]) : st.size - Number(range[2]);
    let end = range[1] && range[2] ? Number(range[2]) : st.size - 1;
    start = Math.max(0, start);
    end = Math.min(st.size - 1, end);
    if (start > end) {
      res.writeHead(416, { 'Content-Range': `bytes */${st.size}` });
      return res.end();
    }
    res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Content-Length': end - start + 1 });
    if (req.method === 'HEAD') return res.end();
    return pipeline(createReadStream(file, { start, end }), res).catch(() => {});
  }
  res.writeHead(200, { ...headers, 'Content-Length': st.size });
  if (req.method === 'HEAD') return res.end();
  return pipeline(createReadStream(file), res).catch(() => {});
}

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function sharePage(meta) {
  const mp4 = (meta.exports || []).find((x) => x.format === 'mp4');
  const gif = (meta.exports || []).find((x) => x.format === 'gif');
  const t = esc(meta.title);
  const body = mp4
    ? `<video src="/s/${meta.id}/video" poster="/s/${meta.id}/poster" controls playsinline preload="metadata"></video>`
    : '<p class="empty">This video has not been exported yet.</p>';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${t}</title><meta property="og:title" content="${t}"><meta property="og:type" content="video.other">
<meta property="og:image" content="/s/${meta.id}/poster">${mp4 ? `<meta property="og:video" content="/s/${meta.id}/video">` : ''}
<style>
:root{color-scheme:dark}*{box-sizing:border-box}body{margin:0;min-height:100vh;background:#141312;color:#ece8e1;font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;display:flex;flex-direction:column;align-items:center;padding:32px 16px}
main{width:min(1100px,100%)}h1{font-size:20px;font-weight:600;margin:0 0 14px}
video{width:100%;border-radius:10px;background:#000;display:block;box-shadow:0 10px 40px rgba(0,0,0,.4)}
.row{display:flex;gap:10px;margin-top:14px;flex-wrap:wrap}a.btn{color:#141312;background:#f0b44c;text-decoration:none;padding:8px 14px;border-radius:8px;font-weight:600}
a.ghost{background:#2a2826;color:#ece8e1}.empty{color:#a39e96}footer{margin-top:28px;color:#6f6a63;font-size:12px}footer a{color:inherit}
</style></head><body><main><h1>${t}</h1>${body}
<div class="row">${mp4 ? `<a class="btn" href="/s/${meta.id}/video?download">Download MP4</a>` : ''}${gif ? `<a class="btn ghost" href="/s/${meta.id}/gif?download">Download GIF</a>` : ''}</div>
</main><footer>Shared with weft</footer></body></html>`;
}
