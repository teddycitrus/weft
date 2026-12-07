// Benchmarks the media pipeline: edited exports and the previews built after
// each recording. Prints wall time, CPU time and peak memory per step, as
// reported by ffmpeg -benchmark, plus output sizes.
//
// Usage: node scripts/bench.js [--screen file] [--camera file] [--runs 3] [--only mp4-cam,gif]
// Without --screen/--camera it generates 60 s synthetic fixtures (1080p
// screen with audio, VGA camera with audio) in the system temp folder.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildExportArgs } from '../src/export.js';
import { contactSheet, ffmpegBins, filmstrip, probe, thumbnail, waveform } from '../src/ffmpeg.js';
import { parseArgs } from '../src/util.js';

const args = parseArgs(process.argv.slice(2));
const runs = Number(args.runs) || 3;
const work = path.join(os.tmpdir(), 'weft-bench');
await fs.mkdir(work, { recursive: true });
const { ffmpeg } = ffmpegBins();

function fixture(name, gen) {
  const f = path.join(work, name);
  if (!existsSync(f)) {
    console.log(`generating ${name}`);
    const r = spawnSync(ffmpeg, ['-v', 'error', '-y', ...gen, f], { windowsHide: true });
    if (r.status !== 0) throw new Error(String(r.stderr));
  }
  return f;
}

const screenPath = args.screen ? path.resolve(args.screen) : fixture('screen.mp4', ['-f', 'lavfi', '-i', 'testsrc2=s=1920x1080:r=30', '-f', 'lavfi', '-i', 'sine=f=330:sample_rate=48000',
  '-t', '60', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-c:a', 'aac']);
const cameraPath = args.camera ? path.resolve(args.camera) : fixture('camera.webm', ['-f', 'lavfi', '-i', 'testsrc2=s=640x480:r=30', '-f', 'lavfi', '-i', 'sine=f=220:sample_rate=48000',
  '-t', '60', '-c:v', 'libvpx', '-deadline', 'realtime', '-cpu-used', '8', '-b:v', '1M', '-c:a', 'libopus']);
const si = await probe(screenPath);
const ci = await probe(cameraPath);
const D = si.duration;
const screen = { path: screenPath, width: si.width, height: si.height, duration: D, hasAudio: si.hasAudio };
const camera = { path: cameraPath, offset: 0.25, hasVideo: ci.hasVideo, hasAudio: ci.hasAudio };
const cam = { visible: true, cx: 0.88, cy: 0.82, size: 0.18, shape: 'circle', mirror: false };
const typical = { trim: [2, D - 4], cuts: [[D * 0.2, D * 0.2 + 4], [D * 0.5, D * 0.5 + 3]], camera: cam };

const SCENARIOS = {
  'mp4-cam': { format: 'mp4', camera, edits: typical, options: { quality: 'balanced' } },
  'mp4-full': { format: 'mp4', camera, edits: { camera: cam }, options: { quality: 'balanced' } },
  'mp4-trim': { format: 'mp4', camera: null, edits: { trim: [D * 0.25, D * 0.75] }, options: { quality: 'balanced' } },
  'mp4-high': { format: 'mp4', camera, edits: typical, options: { quality: 'high' } },
  'gif': { format: 'gif', camera: null, edits: { trim: [2, Math.min(D, 32)] }, options: { width: 800, fps: 15 } },
  'gif-cam': { format: 'gif', camera, edits: { trim: [2, Math.min(D, 32)], camera: cam }, options: { width: 800, fps: 15 } },
  'webm': { format: 'webm', camera: null, edits: { trim: [2, Math.min(D, 32)] }, options: { quality: 'balanced' } },
};

function bench(ffArgs) {
  return new Promise((resolve, reject) => {
    const t0 = performance.now();
    const p = spawn(ffmpeg, ['-hide_banner', '-nostdin', '-y', '-benchmark', '-v', 'info', ...ffArgs], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', (d) => { err += d; if (err.length > 200000) err = err.slice(-100000); });
    p.on('exit', (code) => {
      if (code !== 0) return reject(new Error(err.split('\n').slice(-5).join('\n')));
      const m = err.match(/utime=([\d.]+)s stime=([\d.]+)s rtime=([\d.]+)s/);
      const rss = err.match(/maxrss=(\d+)KiB/);
      resolve({ wall: (performance.now() - t0) / 1000, cpu: m ? Number(m[1]) + Number(m[2]) : NaN, rss: rss ? Number(rss[1]) / 1024 : NaN });
    });
  });
}

const median = (xs) => xs.slice().sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const only = args.only ? String(args.only).split(',') : null;
console.log(`screen ${si.width}x${si.height} ${D.toFixed(1)}s ${si.videoCodec}, camera ${ci.width}x${ci.height} ${ci.videoCodec}, ${runs} runs, median shown`);
console.log('step'.padEnd(12), 'wall s'.padStart(8), 'cpu s'.padStart(8), 'rss MB'.padStart(8), 'size'.padStart(10), 'out s'.padStart(7));
for (const [name, sc] of Object.entries(SCENARIOS)) {
  if (only && !only.includes(name)) continue;
  const out = path.join(work, `out-${name}.${sc.format}`);
  const built = buildExportArgs({ screen, camera: sc.camera, edits: sc.edits, format: sc.format, options: sc.options, output: out });
  const res = [];
  for (let i = 0; i < runs; i++) {
    // Two-pass GIFs: time both passes, memory is the larger of the two.
    const pre = built.prepass ? await bench(built.prepass) : { wall: 0, cpu: 0, rss: 0 };
    const main = await bench(built.args);
    res.push({ wall: pre.wall + main.wall, cpu: pre.cpu + main.cpu, rss: Math.max(pre.rss, main.rss) });
  }
  for (const f of built.temp || []) await fs.rm(f, { force: true });
  const size = statSync(out).size;
  console.log(name.padEnd(12), median(res.map((r) => r.wall)).toFixed(2).padStart(8), median(res.map((r) => r.cpu)).toFixed(2).padStart(8),
    median(res.map((r) => r.rss)).toFixed(0).padStart(8), `${(size / 1048576).toFixed(2)} MB`.padStart(10), built.duration.toFixed(1).padStart(7));
}

// Previews are built with the app's own functions, timed from Node.
const previews = {
  thumbnail: () => thumbnail(screenPath, path.join(work, 'thumb.jpg'), Math.min(1, D / 2)),
  filmstrip: () => filmstrip(screenPath, path.join(work, 'strip.jpg'), D),
  waveform: () => waveform(screenPath),
  sheet: () => contactSheet(screenPath, path.join(work, 'sheet.jpg'), D),
};
for (const [name, fn] of Object.entries(previews)) {
  if (only && !only.includes(name)) continue;
  const ts = [];
  for (let i = 0; i < runs; i++) { const t = performance.now(); await fn(); ts.push((performance.now() - t) / 1000); }
  console.log(name.padEnd(12), median(ts).toFixed(2).padStart(8));
}
