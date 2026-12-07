// Integration tests that run real ffmpeg on synthetic media.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { ffmpegBins, probe, runFfmpeg } from '../src/ffmpeg.js';
import { exportRecording } from '../src/jobs.js';
import { Store } from '../src/store.js';

const skip = !ffmpegBins().ok && 'ffmpeg not installed';
let dir;
let store;

before(async () => {
  if (skip) return;
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'weft-test-'));
  store = await new Store(dir).init();
});
after(async () => { if (dir) await fs.rm(dir, { recursive: true, force: true }); });

// A WebM like MediaRecorder makes: VP8 + Opus, odd size, split into chunks.
async function fakeRecording(file, { seconds = 4, size = '640x360', audio = true } = {}) {
  const args = ['-f', 'lavfi', '-i', `testsrc2=s=${size}:r=24:d=${seconds}`];
  if (audio) args.push('-f', 'lavfi', '-i', `sine=f=440:d=${seconds}`);
  args.push('-c:v', 'libvpx', '-b:v', '500k', '-deadline', 'realtime');
  if (audio) args.push('-c:a', 'libopus');
  args.push('-f', 'webm', file);
  await runFfmpeg(args);
}

test('chunks arriving out of order and duplicated are written once, in order', { skip }, async () => {
  const meta = await store.create({ title: 'order', tracks: { screen: {} } });
  const raw = path.join(dir, 'raw.webm');
  await fakeRecording(raw);
  const buf = await fs.readFile(raw);
  const n = 7;
  const size = Math.ceil(buf.length / n);
  const chunks = Array.from({ length: n }, (_, i) => buf.subarray(i * size, (i + 1) * size));
  const order = [1, 0, 3, 2, 2, 6, 4, 5, 0];
  await Promise.all(order.map((i) => store.appendChunk(meta.id, 'screen', i, chunks[i])));
  const part = await fs.readFile(path.join(store.recDir(meta.id), 'screen.part'));
  assert.ok(part.equals(buf));
  const done = await store.finalize(meta.id);
  assert.equal(done.status, 'ready');
  assert.ok(Math.abs(done.duration - 4) < 0.2, `duration ${done.duration}`);
  assert.ok(done.tracks.screen.hasAudio);
});

test('a recording cut off mid-write (crash) is recovered on startup', { skip }, async () => {
  const meta = await store.create({ title: 'crash', tracks: { screen: {} } });
  const raw = path.join(dir, 'raw2.webm');
  await fakeRecording(raw, { seconds: 6 });
  const buf = await fs.readFile(raw);
  // Only the first 60% made it to disk before the "crash".
  await store.appendChunk(meta.id, 'screen', 0, buf.subarray(0, Math.floor(buf.length * 0.6)));
  store.writing.clear();
  const fresh = new Store(dir);
  const recovered = await fresh.recover();
  assert.ok(recovered.includes(meta.id));
  const m = await fresh.get(meta.id);
  assert.equal(m.status, 'ready');
  assert.equal(m.recovered, true);
  assert.ok(m.duration > 2, `recovered ${m.duration}s`);
});

test('edited export to mp4 and gif matches the edit', { skip }, async () => {
  const raw = path.join(dir, 'import.webm');
  await fakeRecording(raw, { seconds: 6 });
  const meta = await store.importFile(raw, { title: 'edit me' });
  assert.equal(meta.width, 640);
  await store.update(meta.id, { edits: { trim: [0.5, 5.5], cuts: [[2, 3]], crop: { x: 0, y: 0, w: 0.5, h: 1 }, speed: 2 } });

  const mp4 = await exportRecording(store, meta.id, 'mp4', {});
  const info = await probe(mp4.path);
  assert.equal(info.videoCodec, 'h264');
  assert.equal(info.audioCodec, 'aac');
  assert.equal(info.width % 2, 0);
  assert.equal(info.height % 2, 0);
  assert.equal(info.width, 320);
  // (5 - 1) seconds kept at 2x = 2s
  assert.ok(Math.abs(info.duration - 2) < 0.15, `mp4 duration ${info.duration}`);

  const gif = await exportRecording(store, meta.id, 'gif', { width: 200, fps: 10 });
  const gi = await probe(gif.path);
  assert.equal(gi.videoCodec, 'gif');
  assert.equal(gi.width, 200);
  assert.ok(Math.abs(gi.duration - 2) < 0.25, `gif duration ${gi.duration}`);

  const saved = await store.get(meta.id);
  assert.equal(saved.exports.length, 2);
  const files = await fs.readdir(path.join(store.recDir(meta.id), 'exports'));
  assert.ok(!files.some((f) => f.includes('.tmp.')), 'no temp files left behind');
});

test('variable frame rate input exports at a constant frame rate', { skip }, async () => {
  const raw = path.join(dir, 'vfr.mkv');
  // Frames only every ~0.5s, like a static screen capture.
  await runFfmpeg(['-f', 'lavfi', '-i', 'testsrc2=s=320x240:r=2:d=4', '-vf', 'setpts=N*0.5/TB', '-fps_mode', 'vfr', '-c:v', 'libx264', raw]);
  const meta = await store.importFile(raw, { title: 'vfr' });
  const out = await exportRecording(store, meta.id, 'mp4', { fps: 30 });
  const info = await probe(out.path);
  assert.equal(Math.round(info.fps), 30);
});

test('a gif ending on a still frame keeps its full length', { skip }, async () => {
  // One second of motion, then the last frame held for 1.5 seconds.
  const src = path.join(dir, 'still-end.mp4');
  await runFfmpeg(['-f', 'lavfi', '-i', 'testsrc2=s=320x240:r=24:d=1,tpad=stop_mode=clone:stop_duration=1.5', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', src]);
  const out = path.join(dir, 'still-end.gif');
  const { runExport } = await import('../src/jobs.js');
  const { buildExportArgs } = await import('../src/export.js');
  const { gifDelayOffsets } = await import('../src/gif.js');
  const info = await probe(src);
  const built = buildExportArgs({ screen: { path: src, width: 320, height: 240, duration: info.duration, hasAudio: false }, edits: {}, format: 'gif', options: { width: 320 }, output: out });
  await runExport(built);
  const buf = await fs.readFile(out);
  const offsets = gifDelayOffsets(buf);
  const total = offsets.reduce((s, o) => s + buf.readUInt16LE(o), 0) / 100;
  assert.ok(Math.abs(total - 2.5) < 0.05, `plays for ${total}s, expected 2.5s`);
  // Without the fix the last 0.4 s of the still is dropped and this is about 2.1.
  assert.ok(buf.readUInt16LE(offsets.at(-1)) >= 30, 'the last frame carries the rest of the still');
});
