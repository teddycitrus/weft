import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildExportArgs, editedDuration, keepRanges, normalizeEdits, outputSize } from '../src/export.js';

const screen = { path: 'in.webm', width: 1920, height: 1080, duration: 20, hasAudio: true };
const graph = (r) => r.args[r.args.indexOf('-filter_complex') + 1];

test('keepRanges with no edits keeps everything', () => {
  assert.deepEqual(keepRanges(10, null, []), [[0, 10]]);
});

test('keepRanges applies trim then cuts, merges overlaps and drops slivers', () => {
  assert.deepEqual(keepRanges(20, [2, 18], [[5, 7], [6, 9], [17.98, 19]]), [[2, 5], [9, 17.98]]);
  assert.deepEqual(keepRanges(10, null, [[0, 10]]), []);
  assert.deepEqual(keepRanges(10, null, [[4, 3]]), [[0, 3], [4, 10]]);
});

test('editedDuration accounts for speed', () => {
  assert.equal(editedDuration(20, { trim: [0, 10], speed: 2 }), 5);
});

test('normalizeEdits clamps crop and drops full-frame crop', () => {
  assert.equal(normalizeEdits({ crop: { x: 0, y: 0, w: 1, h: 1 } }).crop, null);
  const c = normalizeEdits({ crop: { x: 0.5, y: 0.5, w: 0.9, h: 0.1 } }).crop;
  assert.equal(c.w, 0.5);
  assert.equal(c.h, 0.1);
  assert.equal(normalizeEdits({ speed: 99 }).speed, 4);
});

test('outputSize is always even and respects max width', () => {
  assert.deepEqual(outputSize(1921, 1081, null), { width: 1922, height: 1082 });
  assert.deepEqual(outputSize(1920, 1080, null, 800), { width: 800, height: 450 });
  assert.deepEqual(outputSize(1920, 1080, { x: 0, y: 0, w: 0.5, h: 1 }), { width: 960, height: 1080 });
});

test('plain mp4 export: constant fps, fit and pad, faststart, aac', () => {
  const r = buildExportArgs({ screen, edits: {}, format: 'mp4', output: 'o.mp4' });
  const g = graph(r);
  assert.match(g, /^\[0:v\]fps=30,scale=1920:1080:force_original_aspect_ratio=decrease/);
  assert.match(g, /format=yuv420p\[vout\]/);
  assert.ok(!g.includes('trim'), 'no trim when nothing is cut');
  assert.ok(r.args.includes('+faststart'));
  assert.ok(r.args.includes('aac'));
  assert.equal(r.duration, 20);
});

test('cuts produce split, trim and concat with audio', () => {
  const r = buildExportArgs({ screen, edits: { cuts: [[5, 10]] }, format: 'mp4', output: 'o.mp4' });
  const g = graph(r);
  assert.match(g, /split=2\[vs0\]\[vs1\]/);
  assert.match(g, /asplit=2/);
  assert.match(g, /concat=n=2:v=1:a=1\[vc\]\[ac\]/);
  assert.equal(r.duration, 15);
});

test('gif export: palette pipeline, no audio, default 800px wide at 15 fps', () => {
  const r = buildExportArgs({ screen, edits: {}, format: 'gif', output: 'o.gif' });
  const g = graph(r);
  assert.match(g, /palettegen/);
  assert.match(g, /paletteuse=dither=bayer:bayer_scale=4/);
  assert.match(g, /mpdecimate=max=15/);
  assert.ok(r.args.includes('vfr'));
  assert.ok(!g.includes('[0:a]'));
  assert.equal(r.width, 800);
  assert.equal(r.fps, 15);
  assert.deepEqual(r.args.slice(-3), ['-f', 'gif', 'o.gif']);
});

test('long gif writes the palette in a first pass instead of buffering frames', () => {
  const short = buildExportArgs({ screen, edits: {}, format: 'gif', output: 'o.gif' });
  assert.equal(short.prepass, undefined);
  const long = buildExportArgs({ screen: { ...screen, duration: 600 }, edits: {}, format: 'gif', output: 'o.gif' });
  const pre = graph({ args: long.prepass });
  assert.match(pre, /mpdecimate=max=15,palettegen=max_colors=256:stats_mode=full\[pal\]$/);
  assert.deepEqual(long.prepass.slice(-1), ['o.gif.palette.png']);
  assert.deepEqual(long.temp, ['o.gif.palette.png']);
  const g = graph(long);
  assert.ok(!g.includes('split') && !g.includes('palettegen'));
  assert.match(g, /mpdecimate=max=15\[g2\];\[g2\]\[1:v\]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle\[vout\]$/);
  assert.equal(long.args[long.args.indexOf('o.gif.palette.png') - 1], '-i');
  assert.deepEqual(long.args.slice(-3), ['-f', 'gif', 'o.gif']);
});

test('small gif mode uses fewer colors', () => {
  const g = graph(buildExportArgs({ screen, edits: {}, format: 'gif', options: { dither: 'small' }, output: 'o.gif' }));
  assert.match(g, /palettegen=max_colors=128:stats_mode=diff/);
  assert.match(g, /bayer_scale=5/);
});

test('camera overlay uses offset, mask and stays inside the frame', () => {
  const camera = { path: 'cam.webm', offset: 0.25, hasVideo: true, hasAudio: false };
  const r = buildExportArgs({ screen, camera, edits: { camera: { cx: 1, cy: 1, size: 0.2 } }, format: 'mp4', output: 'o.mp4' });
  const g = graph(r);
  assert.match(g, /\[1:v\]setpts=PTS-STARTPTS\+0\.250\/TB/);
  // The circle mask is rendered once as a one-frame source, not per frame.
  assert.match(g, /color=c=black:s=384x384:r=30:d=0\.0333,format=gray,geq=lum='clip\(/);
  assert.match(g, /\[camv\]\[cmask\]alphamerge\[cam\]/);
  assert.ok(!g.includes(":a='"), 'no per-frame alpha expression');
  // 20% of 1920 = 384px; bottom-right corner clamps to 1536,696.
  assert.match(g, /overlay=1536:696:eof_action=pass/);
});

test('camera with a negative offset is trimmed, not delayed', () => {
  const camera = { path: 'cam.webm', offset: -0.5, hasVideo: true, hasAudio: true };
  const g = graph(buildExportArgs({ screen, camera, edits: {}, format: 'mp4', output: 'o.mp4' }));
  assert.match(g, /\[1:v\]trim=start=0\.500/);
  assert.match(g, /\[1:a\]aresample=async=1:first_pts=0,atrim=start=0\.500/);
  assert.match(g, /amix=inputs=2:duration=first:normalize=0/);
});

test('hidden camera and mute remove those streams', () => {
  const camera = { path: 'cam.webm', offset: 0, hasVideo: true, hasAudio: false };
  const r = buildExportArgs({ screen, camera, edits: { mute: true, camera: { visible: false } }, format: 'mp4', output: 'o.mp4' });
  assert.ok(!r.args.includes('cam.webm'));
  assert.ok(!graph(r).includes('[0:a]'));
  assert.ok(!r.args.includes('aac'));
});

test('speed chains atempo within its range', () => {
  const g = graph(buildExportArgs({ screen, edits: { speed: 4 }, format: 'mp4', output: 'o.mp4' }));
  assert.match(g, /atempo=2,atempo=2\.0000/);
  assert.match(g, /setpts=PTS\/4/);
});

test('cutting everything is an error', () => {
  assert.throws(() => buildExportArgs({ screen, edits: { cuts: [[0, 20]] }, output: 'o.mp4' }), /Nothing left/);
});
