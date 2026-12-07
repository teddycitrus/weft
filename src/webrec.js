import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { launchBrowser } from './browser.js';
import { requireFfmpeg } from './ffmpeg.js';
import { OVERLAY_SOURCE } from './overlay.js';
import { sleep } from './util.js';

// Records a website through the DevTools screencast. Compared with screen
// capture this gives a fixed, exact viewport, no browser chrome, no
// notifications, and a drawn cursor with click effects.
export class WebRecorder extends EventEmitter {
  constructor({ url, width = 1280, height = 720, scale = 1, fps = 30, headless = false, output, overlay = {} }) {
    super();
    Object.assign(this, { url, width, height, scale, fps, headless, output, overlay });
    this.state = 'idle';
    this.written = 0;
    this.firstTs = null;
    this.prev = null;
    this.startedAt = null; // wall clock ms of the first frame
  }

  async open() {
    this.state = 'opening';
    // Headful windows include a title bar; ask for a bit more and fix the
    // viewport precisely afterwards.
    const b = await launchBrowser({
      headless: this.headless,
      width: this.width,
      height: this.height + (this.headless ? 0 : 90),
      appUrl: this.headless ? null : 'about:blank',
    });
    Object.assign(this, { browser: b, page: b.page });
    b.cdp.on('close', () => this.emit('closed'));
    b.proc.on('exit', () => this.emit('closed'));
    // Drawing state changes (hotkey, toolbar, scripts) are reported back here.
    await this.page.send('Runtime.addBinding', { name: '__weftInkNotify' });
    this.page.on('Runtime.bindingCalled', (p) => {
      if (p.name !== '__weftInkNotify') return;
      try { this.inkState = JSON.parse(p.payload); this.emit('ink', this.inkState); } catch { /* ignore */ }
    });
    await this.page.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `window.__weftOptions=${JSON.stringify({ keys: true, ...this.overlay })};${OVERLAY_SOURCE}`,
    });
    await this.fitViewport();
    return this;
  }

  async fitViewport() {
    const p = this.page;
    if (!this.headless) {
      try {
        const { windowId } = await p.send('Browser.getWindowForTarget', { targetId: p.targetId });
        for (let i = 0; i < 3; i++) {
          const [iw, ih] = await p.evaluate('[innerWidth, innerHeight]');
          if (iw === this.width && ih === this.height) break;
          const { bounds } = await p.send('Browser.getWindowBounds', { windowId });
          await p.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal', width: bounds.width + this.width - iw, height: bounds.height + this.height - ih } });
          await sleep(150);
        }
      } catch { /* fall through to emulation */ }
    }
    const [iw, ih] = await p.evaluate('[innerWidth, innerHeight]').catch(() => [0, 0]);
    if (this.headless || iw !== this.width || ih !== this.height || this.scale !== 1) {
      await p.send('Emulation.setDeviceMetricsOverride', { width: this.width, height: this.height, deviceScaleFactor: this.scale, mobile: false });
    }
  }

  async goto(url) {
    await this.page.navigate(url);
  }

  // Sends one drawing command (see overlay.js) and returns the drawing state.
  async ink(cmd) {
    const s = await this.page.evaluate(`window.__weft ? window.__weft.ink(${JSON.stringify(String(cmd))}) : null`).catch(() => null);
    if (s) this.inkState = s;
    return s;
  }

  async start() {
    if (this.state === 'recording') return;
    const { ffmpeg } = requireFfmpeg();
    const W = Math.round(this.width * this.scale / 2) * 2;
    const H = Math.round(this.height * this.scale / 2) * 2;
    // Lossless-ish H.264 in Matroska: survives a crash mid-write and is cheap to encode.
    this.encoder = spawn(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'image2pipe', '-c:v', 'mjpeg', '-framerate', String(this.fps), '-i', 'pipe:0',
      '-vf', `scale=${W}:${H}:force_original_aspect_ratio=decrease:flags=lanczos,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2,format=yuv420p`,
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '14', '-g', String(this.fps * 2), '-r', String(this.fps),
      '-f', 'matroska', this.output], { windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] });
    this.encErr = '';
    this.encoder.stderr.on('data', (d) => (this.encErr += d));
    this.encoder.stdin.on('error', () => {});
    this.encDone = new Promise((r) => this.encoder.on('exit', r));
    this.offFrame = this.page.on('Page.screencastFrame', (f) => this.onFrame(f));
    await this.page.send('Page.startScreencast', { format: 'jpeg', quality: 92, maxWidth: W, maxHeight: H, everyNthFrame: 1 });
    this.state = 'recording';
    this.startTs = Date.now() / 1000;
    // Nudge a paint so the first frame arrives even on a static page.
    await this.page.evaluate('void document.documentElement.offsetHeight; window.__weft && window.__weft.caption("")').catch(() => {});
    // Headless Chrome can still send nothing for a page that never repaints,
    // which would save an empty recording. Seed the first frame from a
    // screenshot if the screencast stays silent. Nothing repainted, so the
    // page has looked like this since the start.
    this.seedTimer = setTimeout(() => this.seedFrame(), 300);
  }

  async seedFrame() {
    if (this.firstTs !== null) return;
    const shot = await this.page.send('Page.captureScreenshot', { format: 'jpeg', quality: 92 }).catch(() => null);
    if (shot && this.firstTs === null && this.state === 'recording') this.addFrame(Buffer.from(shot.data, 'base64'), this.startTs);
  }

  onFrame({ data, metadata, sessionId }) {
    this.page.send('Page.screencastFrameAck', { sessionId }).catch(() => {});
    if (this.state !== 'recording') return;
    this.addFrame(Buffer.from(data, 'base64'), metadata?.timestamp || Date.now() / 1000);
  }

  addFrame(buf, ts) {
    if (this.firstTs === null) {
      this.firstTs = ts;
      this.startedAt = Math.round(ts * 1000);
      this.emit('started', this.startedAt);
    }
    this.fill(ts);
    this.prev = buf;
  }

  // Screencast frames only arrive when something changes. Repeat the last
  // frame to fill elapsed time so the output has a constant frame rate and
  // real-time pacing.
  fill(ts) {
    if (!this.prev) {
      if (this.written === 0) return;
    }
    const target = Math.floor((ts - this.firstTs) * this.fps);
    while (this.prev && this.written < target) {
      this.encoder.stdin.write(this.prev);
      this.written++;
    }
  }

  elapsed() {
    return this.firstTs === null ? 0 : this.written / this.fps;
  }

  async stop() {
    if (this.state !== 'recording') return;
    clearTimeout(this.seedTimer);
    await this.seedFrame();
    this.state = 'stopping';
    try { await this.page.send('Page.stopScreencast'); } catch { /* browser may be gone */ }
    this.offFrame?.();
    if (this.prev) {
      this.fill(Date.now() / 1000);
      // One extra frame so the final state is held for at least a frame.
      this.encoder.stdin.write(this.prev);
      this.written++;
    }
    this.encoder.stdin.end();
    const code = await this.encDone;
    this.state = 'stopped';
    if (code !== 0 && this.written > 0) throw new Error(`Encoder failed: ${this.encErr.trim().split('\n').pop()}`);
    return { frames: this.written, duration: this.written / this.fps, startedAt: this.startedAt };
  }

  async close() {
    if (this.state === 'recording') await this.stop().catch(() => {});
    await this.browser?.close();
  }
}
