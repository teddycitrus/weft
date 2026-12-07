// End-to-end check of the browser recorder: starts weft on a temp library,
// drives Chrome with fake camera/mic and auto-accepted screen capture,
// records a few seconds, stops, then verifies the saved tracks and an export.
// Usage: node scripts/e2e.js [--headed]
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { launchBrowser } from '../src/browser.js';
import { startServer } from '../src/server.js';
import { sleep } from '../src/util.js';

const headed = process.argv.includes('--headed');
const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'weft-e2e-'));
const app = await startServer({ dir, port: 0, log: process.env.WEFT_DEBUG ? (m) => console.log(`[server] ${m}`) : () => {} });
const base = `http://localhost:${app.server.address().port}`;
const b = await launchBrowser({
  headless: !headed,
  width: 1280,
  height: 800,
  extraArgs: [
    '--use-fake-ui-for-media-stream',
    '--use-fake-device-for-media-stream',
    '--auto-select-desktop-capture-source=Entire screen',
    '--auto-accept-this-tab-capture',
    '--enable-features=GetDisplayMediaSet',
  ],
});
const page = b.page;
const fail = async (msg) => {
  console.error(`FAIL: ${msg}`);
  await b.close();
  await app.shutdown();
  process.exit(1);
};

try {
  const logs = [];
  page.on('Runtime.consoleAPICalled', (e) => logs.push(e.args.map((a) => a.value).join(' ')));
  page.on('Runtime.exceptionThrown', (e) => logs.push(`EXCEPTION ${e.exceptionDetails.exception?.description}`));
  await page.navigate(`${base}/#/record`);
  // Fake devices: pick the first camera and mic, no countdown, no floating window.
  await page.evaluate(`(async () => {
    const d = await navigator.mediaDevices.enumerateDevices();
    const cam = d.find((x) => x.kind === 'videoinput');
    const mic = d.find((x) => x.kind === 'audioinput');
    localStorage.setItem('weft:rec', JSON.stringify({ mode: 'screen', camera: cam ? cam.deviceId : 'off', mic: mic ? mic.deviceId : 'off', countdown: false, floating: false, systemAudio: false }));
  })()`);
  await page.send('Page.reload', { ignoreCache: true });
  await sleep(2500);
  await page.evaluate(`document.querySelector('.btn.start').click()`);
  for (let i = 0; i < 50; i++) {
    if (await page.evaluate(`!!document.querySelector('.live .clock')`)) break;
    await sleep(100);
  }
  if (!(await page.evaluate(`!!document.querySelector('.live')`))) await fail(`recording did not start. Console: ${logs.join(' | ')}`);
  for (let i = 0; i < 4; i++) {
    await sleep(1000);
    if (process.env.WEFT_DEBUG) console.log('page:', await page.evaluate(`JSON.stringify({ clock: document.querySelector('.live .clock')?.textContent, toasts: [...document.querySelectorAll('.toast')].map((t) => t.textContent), hash: location.hash })`));
  }
  await page.evaluate(`[...document.querySelectorAll('.live .btn')].find((b) => b.textContent.includes('Stop')).click()`);
  let hash = '';
  for (let i = 0; i < 100 && !hash.startsWith('#/edit/'); i++) {
    await sleep(200);
    hash = await page.evaluate('location.hash');
  }
  if (!hash.startsWith('#/edit/')) await fail(`did not reach the editor. Console: ${logs.join(' | ')}`);
  const id = hash.split('/')[2];
  const meta = await (await fetch(`${base}/api/recordings/${id}`)).json();
  const t = meta.tracks;
  console.log(`screen: ${t.screen.width}x${t.screen.height} ${t.screen.duration.toFixed(2)}s audio=${t.screen.hasAudio}`);
  if (t.camera) console.log(`camera: ${t.camera.width}x${t.camera.height} ${t.camera.duration.toFixed(2)}s offset=${t.camera.offset.toFixed(3)}s`);
  if (meta.status !== 'ready') await fail(`status ${meta.status}`);
  if (t.screen.duration < 3) await fail(`screen track too short. Console: ${logs.join(' | ')}`);
  if (!t.screen.hasAudio) await fail('mic audio missing from screen track');
  if (!t.camera?.hasVideo) await fail('camera track missing');

  // Export through the job API and wait for it.
  const job = await (await fetch(`${base}/api/recordings/${id}/export`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ format: 'mp4', options: { width: 1280 } }) })).json();
  let j = job;
  for (let i = 0; i < 300 && !['done', 'error'].includes(j.state); i++) {
    await sleep(200);
    j = await (await fetch(`${base}/api/jobs/${job.id}`)).json();
  }
  if (j.state !== 'done') await fail(`export ${j.state}: ${j.error}`);
  console.log(`export: ${j.result.width}x${j.result.height} ${(j.result.size / 1024).toFixed(0)} KB`);
  console.log('PASS');
} catch (e) {
  await fail(e.stack || e.message);
}
await b.close();
await app.shutdown();
if (process.argv.includes('--keep')) console.log(`kept ${dir}`);
else await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
process.exit(0);
