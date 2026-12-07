#!/usr/bin/env node
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import { findBrowser } from '../src/browser.js';
import { listDevices, startCapture } from '../src/capture.js';
import { buildExportArgs } from '../src/export.js';
import { ffmpegBins, hardwareH264, probe, requireFfmpeg, runFfmpeg } from '../src/ffmpeg.js';
import { exportRecording } from '../src/jobs.js';
import { parseScript, ScriptRunner, scriptSettings } from '../src/script.js';
import { startServer } from '../src/server.js';
import { Store } from '../src/store.js';
import { defaultDataDir, formatBytes, formatTime, normalizeUrl, openExternal, parseArgs, parseSize, sleep } from '../src/util.js';
import { WebRecorder } from '../src/webrec.js';

const HELP = `weft: record, edit and share screen demos

Usage
  weft [app]                     open the recorder and editor in your browser
  weft record [options]          record the desktop, a window or a region (any app)
  weft web <url> [options]       record a website in a clean window, stop with Enter
  weft run <script.weft>         play a scripted demo and record it
  weft export <id|file> [opts]   convert or edit to mp4, gif or webm
  weft list                      list recordings in the library
  weft devices                   list displays, windows and audio inputs
  weft doctor                    check ffmpeg, browser and encoders

App options
  --port <n>          default 4777
  --lan               also serve share links on your local network
  --no-open           do not open the browser

Record options
  --display <n>       monitor index (default 0)
  --window "<title>"  capture one window by title (Windows)
  --region x,y,w,h    capture a rectangle
  --audio "<device>"  microphone from "weft devices"
  --fps <n>           default 30
  --duration <sec>    stop automatically
  --countdown <sec>   default 3

Web / run options
  --size 1280x720     viewport size
  --scale 2           device pixel ratio for sharper output
  --fps <n>           default 30
  --headed            show the browser while running a script

Export options (also accepted by record, web and run)
  --out <file>        output path; format comes from the extension
  --gif <file>        also write a GIF
  --mp4 <file>        also write an MP4
  --width <px>        max output width (GIF default 800)
  --gif-fps <n>       GIF frame rate (default 15)
  --gif-colors <m>    sharp (default), smooth or small
  --trim a-b          keep seconds a to b
  --cut a-b           remove seconds a to b (repeatable, comma separated)
  --crop x,y,w,h      crop in pixels of the source
  --speed <x>         playback speed, 0.25 to 4
  --mute              drop audio
  --quality high|balanced|small

Library: ${defaultDataDir()} (set WEFT_HOME to change)`;

async function main() {
  const argv = process.argv.slice(2);
  const args = parseArgs(argv, { boolean: ['lan', 'headed', 'mute', 'open', 'help', 'json'], alias: { h: 'help', o: 'out' } });
  const cmd = args._[0] || 'app';
  if (args.help || cmd === 'help') return console.log(HELP);
  const dir = args.dir ? path.resolve(args.dir) : defaultDataDir();

  switch (cmd) {
    case 'app':
    case 'serve': return cmdApp(args, dir);
    case 'record': return cmdRecord(args, dir);
    case 'web': return cmdWeb(args, dir);
    case 'run': return cmdRun(args, dir);
    case 'export': return cmdExport(args, dir);
    case 'list':
    case 'ls': return cmdList(args, dir);
    case 'devices': return cmdDevices();
    case 'doctor': return cmdDoctor(dir);
    default:
      console.error(`Unknown command "${cmd}". Run weft --help.`);
      process.exitCode = 2;
  }
}

async function cmdApp(args, dir) {
  requireFfmpeg();
  const port = Number(args.port) || 4777;
  const host = args.lan ? '0.0.0.0' : '127.0.0.1';
  let app;
  try {
    app = await startServer({ dir, port, host });
  } catch (e) {
    if (e.code === 'EADDRINUSE') {
      console.log(`weft is already running at http://localhost:${port}`);
      if (args.open !== false) openExternal(`http://localhost:${port}`);
      return;
    }
    throw e;
  }
  console.log(`weft is running at ${app.url}`);
  console.log(`Library: ${dir}`);
  if (args.open !== false) openExternal(app.url);
  const stop = async () => { await app.shutdown(); process.exit(0); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

function exportOptions(args) {
  const edits = {};
  const parseRange = (s) => String(s).split(/[-:]/).map(Number);
  if (args.trim) edits.trim = parseRange(args.trim);
  if (args.cut) edits.cuts = String(args.cut).split(',').map(parseRange);
  if (args.speed) edits.speed = Number(args.speed);
  if (args.mute) edits.mute = true;
  return {
    edits,
    crop: args.crop ? String(args.crop).split(',').map(Number) : null,
    width: args.width ? Number(args.width) : undefined,
    fps: args.fps ? Number(args.fps) : undefined,
    gifFps: args.gifFps ? Number(args.gifFps) : 15,
    gifColors: args.gifColors || 'sharp',
    quality: args.quality || 'balanced',
  };
}

function cropFraction(crop, w, h) {
  if (!crop) return null;
  const [x, y, cw, ch] = crop;
  const px = [x, y, cw, ch].some((v) => v > 1);
  return px ? { x: x / w, y: y / h, w: cw / w, h: ch / h } : { x, y, w: cw, h: ch };
}

// Applies CLI edit flags to a library recording, then writes each requested output.
async function exportOutputs(store, id, args) {
  const opts = exportOptions(args);
  const meta = await store.get(id);
  const edits = { ...meta.edits, ...opts.edits };
  if (opts.crop) edits.crop = cropFraction(opts.crop, meta.width, meta.height);
  await store.update(id, { edits });
  const outs = [];
  if (args.out) outs.push(args.out);
  if (args.gif) outs.push(args.gif);
  if (args.mp4) outs.push(args.mp4);
  const results = [];
  for (const out of outs) {
    const ext = path.extname(out).slice(1).toLowerCase();
    const format = ext === 'gif' ? 'gif' : ext === 'webm' ? 'webm' : 'mp4';
    const options = { quality: opts.quality, width: opts.width, fps: format === 'gif' ? opts.gifFps : opts.fps, dither: opts.gifColors };
    process.stdout.write(`Exporting ${path.basename(out)} `);
    const r = await exportRecording(store, id, format, options, { output: path.resolve(out), onProgress: progressBar() });
    process.stdout.write(`\rExported ${r.path} (${formatBytes(r.size)}, ${r.width}x${r.height}, ${formatTime(r.duration)})\n`);
    results.push(r);
  }
  return results;
}

function progressBar() {
  let last = -1;
  return (p) => {
    const pct = Math.floor(p * 100);
    if (pct === last) return;
    last = pct;
    const n = Math.round(p * 24);
    process.stdout.write(`\r[${'#'.repeat(n)}${' '.repeat(24 - n)}] ${pct}%  `);
  };
}

function waitForEnter(prompt) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(prompt, () => { rl.close(); resolve(); });
    rl.on('SIGINT', () => { rl.close(); resolve(); });
  });
}

async function countdown(sec) {
  for (let i = sec; i > 0; i--) {
    process.stdout.write(`\rRecording in ${i}...  `);
    await sleep(1000);
  }
  process.stdout.write('\r                      \r');
}

async function cmdRecord(args, dir) {
  requireFfmpeg();
  const store = await new Store(dir).init();
  const region = args.region ? (([x, y, w, h]) => ({ x, y, w, h }))(String(args.region).split(',').map(Number)) : null;
  const fps = Number(args.fps) || 30;
  const tmp = path.join(dir, '.incoming');
  await fs.mkdir(tmp, { recursive: true });
  const file = path.join(tmp, `capture-${Date.now()}.mkv`);
  await countdown(args.countdown !== undefined ? Number(args.countdown) : 3);
  const cap = startCapture({ display: Number(args.display) || 0, window: args.window, region, fps, audio: args.audio || null, duration: args.duration ? Number(args.duration) : null }, file);
  const t0 = Date.now();
  const tick = setInterval(() => process.stdout.write(`\rRecording ${formatTime((Date.now() - t0) / 1000)}  (Enter to stop)  `), 500);
  if (args.duration) {
    await Promise.race([cap.done, waitForEnter('').then(() => cap.stop())]).catch((e) => { throw e; });
  } else {
    await waitForEnter('');
    await cap.stop();
  }
  await cap.done;
  clearInterval(tick);
  process.stdout.write('\rSaving...                                   \n');
  const meta = await store.importFile(file, { title: args.title || `Desktop ${new Date().toLocaleString()}`, source: 'desktop', move: true });
  console.log(`Saved ${meta.title} (${formatTime(meta.duration)}) as ${meta.id}`);
  await exportOutputs(store, meta.id, args);
  console.log(`Edit it in the app: weft, then open ${meta.id}`);
  process.exit(0);
}

async function cmdWeb(args, dir) {
  requireFfmpeg();
  const url = normalizeUrl(args._[1]);
  if (!url) throw new Error('Usage: weft web <url>');
  const store = await new Store(dir).init();
  const { width, height } = args.size ? parseSize(args.size) : { width: 1280, height: 720 };
  const meta = await store.create({ title: args.title || new URL(url).host, source: 'website', tracks: { screen: {} } });
  const rec = new WebRecorder({ url, width, height, scale: Number(args.scale) || 1, fps: Number(args.fps) || 30, headless: false, output: path.join(store.recDir(meta.id), 'screen.part') });
  await rec.open();
  try {
    await rec.goto(url);
  } catch (e) {
    await rec.close();
    await store.remove(meta.id);
    throw e;
  }
  await rec.start();
  const tick = setInterval(() => process.stdout.write(`\rRecording ${formatTime(rec.elapsed())}  (Enter or close the window to stop)  `), 500);
  await Promise.race([waitForEnter(''), new Promise((r) => rec.once('closed', r))]);
  clearInterval(tick);
  await rec.stop().catch(() => {});
  await rec.close();
  process.stdout.write('\rSaving...                                            \n');
  const done = await store.finalize(meta.id);
  console.log(`Saved ${done.title} (${formatTime(done.duration)}) as ${done.id}`);
  await exportOutputs(store, done.id, args);
  process.exit(0);
}

async function cmdRun(args, dir) {
  requireFfmpeg();
  const file = args._[1];
  if (!file || !existsSync(file)) throw new Error('Usage: weft run <script.weft>');
  const cmds = parseScript(await fs.readFile(file, 'utf8'));
  const s = scriptSettings(cmds);
  const store = await new Store(dir).init();
  const meta = await store.create({ title: args.title || path.parse(file).name, source: 'script', tracks: { screen: {} } });
  const rec = new WebRecorder({ ...s, scale: Number(args.scale) || s.scale, fps: Number(args.fps) || 30, headless: !args.headed, output: path.join(store.recDir(meta.id), 'screen.part') });
  console.log(`Running ${cmds.length} steps at ${s.width}x${s.height}${rec.headless ? ' (headless)' : ''}`);
  await rec.open();
  const runner = new ScriptRunner(rec.page);
  runner.x = s.width * 0.5;
  runner.y = s.height * 0.62;
  let ok = false;
  try {
    for (const c of cmds) {
      process.stdout.write(`  ${String(c.line).padStart(3)}  ${c.cmd} ${c.args.join(' ')}\n`);
      if (c.cmd === 'goto' && rec.state !== 'recording') {
        // Load before recording so the video never opens on a blank page.
        await runner.run(c);
        await sleep(500);
        await rec.start();
        await runner.mouse('mouseMoved', runner.x, runner.y);
        continue;
      }
      if (rec.state !== 'recording' && c.cmd !== 'viewport') await rec.start();
      await runner.run(c);
    }
    await sleep(600);
    ok = true;
  } catch (e) {
    console.error(`Script failed: ${e.message}`);
    process.exitCode = 1;
  } finally {
    await rec.stop().catch(() => {});
    await rec.close();
  }
  if (!ok && !args.keep) {
    await store.remove(meta.id);
    return;
  }
  const done = await store.finalize(meta.id);
  console.log(`Saved ${done.title} (${formatTime(done.duration)}) as ${done.id}`);
  await exportOutputs(store, done.id, args);
}

async function cmdExport(args, dir) {
  requireFfmpeg();
  const target = args._[1];
  if (!target) throw new Error('Usage: weft export <id|file> --out demo.gif');
  const store = await new Store(dir).init();
  if (!existsSync(target) && /^[a-z0-9]+$/i.test(target)) {
    if (!args.out && !args.gif && !args.mp4) args.out = `${target}.mp4`;
    await exportOutputs(store, target, args);
    return;
  }
  // Plain file conversion, no library involved.
  const info = await probe(target);
  if (!info.hasVideo) throw new Error('That file has no video.');
  const opts = exportOptions(args);
  const out = path.resolve(args.out || args.gif || args.mp4 || target.replace(/\.[^.]+$/, '') + '.converted.mp4');
  const ext = path.extname(out).slice(1).toLowerCase();
  const format = ext === 'gif' ? 'gif' : ext === 'webm' ? 'webm' : 'mp4';
  const edits = { ...opts.edits, crop: cropFraction(opts.crop, info.width, info.height) };
  const tmp = `${out}.tmp.${ext}`;
  const built = buildExportArgs({
    screen: { path: path.resolve(target), width: info.width, height: info.height, duration: info.duration, hasAudio: info.hasAudio },
    edits, format, options: { quality: opts.quality, width: opts.width, dither: opts.gifColors, fps: format === 'gif' ? opts.gifFps : (opts.fps || Math.min(60, Math.round(info.fps) || 30)) }, output: tmp,
  });
  await runFfmpeg(built.args, { totalSec: built.duration, onProgress: progressBar() });
  await fs.rename(tmp, out);
  const st = await fs.stat(out);
  process.stdout.write(`\rExported ${out} (${formatBytes(st.size)}, ${built.width}x${built.height}, ${formatTime(built.duration)})\n`);
}

async function cmdList(args, dir) {
  const store = await new Store(dir).init();
  const list = await store.list();
  if (args.json) return console.log(JSON.stringify(list, null, 2));
  if (!list.length) return console.log('No recordings yet.');
  for (const m of list) {
    console.log(`${m.id}  ${formatTime(m.editedDuration ?? m.duration).padStart(6)}  ${String(m.width + 'x' + m.height).padEnd(10)} ${m.status.padEnd(9)} ${m.title}`);
  }
}

function cmdDevices() {
  const d = listDevices();
  console.log('Displays');
  for (const x of d.displays) console.log(`  ${x.index}  ${x.size}${x.primary ? '  (primary)' : ''}`);
  console.log('Audio inputs');
  for (const a of d.audio) console.log(`  ${a}`);
  if (!d.audio.length) console.log('  none found');
  if (d.windows.length) {
    console.log('Windows');
    for (const w of d.windows) console.log(`  ${w}`);
  }
}

async function cmdDoctor(dir) {
  const b = ffmpegBins();
  const row = (k, v, ok = true) => console.log(`${ok ? 'ok  ' : 'MISS'}  ${k.padEnd(14)} ${v}`);
  row('node', process.version, Number(process.versions.node.split('.')[0]) >= 22);
  row('ffmpeg', b.ok ? `${b.version} (${b.ffmpeg})` : 'not found: install ffmpeg or set WEFT_FFMPEG', b.ok);
  if (b.ok) row('hw encoder', hardwareH264() || 'none, using libx264 ultrafast');
  const br = findBrowser();
  row('browser', br || 'not found: needed for website recording and scripts', !!br);
  row('library', dir);
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
