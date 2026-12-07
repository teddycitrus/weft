import { api, field, fmtTime, h, icon, seg, store, toast, toggle } from './lib.js';

const DEFAULTS = {
  mode: 'screen', camera: 'off', mic: 'default', systemAudio: true, quality: '1080', fps: 30, countdown: true,
  floating: true, url: '', size: '1280x720', scale: 1, keys: true, draw: true,
};
const PALETTE = ['#e5484d', '#ffd60a', '#3b82f6', '#22c55e', '#ffffff'];
const TOOLS = [['pen', 'Pen (P)'], ['marker', 'Highlighter (H)', 'highlighter'], ['arrow', 'Arrow (A)'], ['box', 'Box (B)']];
const QUALITY = { 720: 5e6, 1080: 8e6, 1440: 12e6, native: 16e6 };
const SIZES = [['1280x720', '1280 x 720'], ['1440x900', '1440 x 900'], ['1920x1080', '1920 x 1080'], ['390x844', 'Phone 390 x 844']];

function pickMime(kind) {
  const lists = {
    av: ['video/webm;codecs=h264,opus', 'video/mp4;codecs=avc1,opus', 'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'],
    v: ['video/webm;codecs=h264', 'video/mp4;codecs=avc1', 'video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'],
    a: ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'],
  };
  return lists[kind].find((m) => MediaRecorder.isTypeSupported(m)) || '';
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Uploads chunks in order with retries. The server dedupes by sequence
// number, so a retried request can never duplicate data.
class Uploader {
  constructor(id, track) {
    Object.assign(this, { id, track, seq: 0, queue: [], running: false, idle: Promise.resolve() });
  }

  push(blob) {
    if (!blob.size) return;
    this.queue.push({ seq: this.seq++, blob });
    if (!this.running) this.idle = this.pump();
  }

  async pump() {
    this.running = true;
    let delay = 500;
    while (this.queue.length) {
      const c = this.queue[0];
      try {
        const r = await fetch(`/api/recordings/${this.id}/chunk?track=${this.track}&seq=${c.seq}`, { method: 'POST', body: c.blob });
        if (!r.ok) throw new Error(`upload ${r.status}`);
        this.queue.shift();
        delay = 500;
      } catch {
        await sleep(delay);
        delay = Math.min(delay * 2, 5000);
      }
    }
    this.running = false;
  }

  drain() {
    return this.idle;
  }
}

export async function mountRecorder(root) {
  const s = { ...DEFAULTS, ...store.get('rec', {}) };
  const save = () => store.set('rec', s);
  let micStream = null;
  let camStream = null;
  let meterRaf = 0;
  let meterCtx = null;
  let session = null;
  const supportsPip = 'documentPictureInPicture' in window;
  const info = await api.get('/api/info').catch(() => ({}));

  const camSelect = h('select.select', { 'aria-label': 'Camera' });
  const micSelect = h('select.select', { 'aria-label': 'Microphone' });
  const meter = h('div.meter', h('i'));
  const camPreview = h('div.cam-preview.hidden', h('video', { autoplay: true, muted: true, playsInline: true }));
  const note = h('p.note.hidden');

  async function fillDevices() {
    const all = await navigator.mediaDevices.enumerateDevices().catch(() => []);
    const cams = all.filter((d) => d.kind === 'videoinput');
    const mics = all.filter((d) => d.kind === 'audioinput' && d.deviceId !== 'communications');
    camSelect.replaceChildren(h('option', { value: 'off' }, 'No camera'),
      ...cams.map((d, i) => h('option', { value: d.deviceId || `cam${i}` }, d.label || `Camera ${i + 1}`)));
    micSelect.replaceChildren(h('option', { value: 'off' }, 'No microphone'),
      ...mics.map((d, i) => h('option', { value: d.deviceId || 'default' }, d.label || (d.deviceId === 'default' ? 'Default microphone' : `Microphone ${i + 1}`))));
    if (![...camSelect.options].some((o) => o.value === s.camera)) s.camera = 'off';
    if (![...micSelect.options].some((o) => o.value === s.mic)) s.mic = mics[0]?.deviceId || 'off';
    camSelect.value = s.camera;
    micSelect.value = s.mic;
  }

  async function openMic() {
    micStream?.getTracks().forEach((t) => t.stop());
    micStream = null;
    cancelAnimationFrame(meterRaf);
    meterCtx?.close();
    meterCtx = null;
    meter.firstChild.style.width = '0';
    if (s.mic === 'off') return;
    try {
      micStream = await navigator.mediaDevices.getUserMedia({
        audio: { deviceId: s.mic === 'default' ? undefined : { exact: s.mic }, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      meterCtx = new AudioContext();
      const an = meterCtx.createAnalyser();
      an.fftSize = 512;
      meterCtx.createMediaStreamSource(micStream).connect(an);
      const data = new Uint8Array(an.fftSize);
      const loop = () => {
        an.getByteTimeDomainData(data);
        let peak = 0;
        for (const v of data) peak = Math.max(peak, Math.abs(v - 128));
        meter.firstChild.style.width = `${Math.min(100, (peak / 128) * 180)}%`;
        meterRaf = requestAnimationFrame(loop);
      };
      loop();
    } catch (e) {
      toast(`Microphone unavailable: ${e.message}`, { error: true });
      s.mic = 'off';
      micSelect.value = 'off';
    }
  }

  async function openCam() {
    camStream?.getTracks().forEach((t) => t.stop());
    camStream = null;
    camPreview.classList.add('hidden');
    if (s.camera === 'off') return;
    try {
      camStream = await navigator.mediaDevices.getUserMedia({
        video: { deviceId: { exact: s.camera }, width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } },
      });
      camPreview.firstChild.srcObject = camStream;
      camPreview.classList.remove('hidden');
    } catch (e) {
      toast(`Camera unavailable: ${e.message}`, { error: true });
      s.camera = 'off';
      camSelect.value = 'off';
    }
  }

  camSelect.onchange = async () => { s.camera = camSelect.value; save(); await openCam(); fillDevices(); };
  micSelect.onchange = async () => { s.mic = micSelect.value; save(); await openMic(); fillDevices(); };

  const screenFields = h('div',
    field('System audio', h('div.row', toggle(s.systemAudio, (v) => { s.systemAudio = v; save(); }, 'Record system or tab audio'))),
    field('Quality', h('div.row', seg([['720', '720p'], ['1080', '1080p'], ['1440', '1440p'], ['native', 'Native']], s.quality, (v) => { s.quality = v; save(); }),
      seg([[30, '30 fps'], [60, '60 fps']], s.fps, (v) => { s.fps = v; save(); }))),
    field('Countdown', toggle(s.countdown, (v) => { s.countdown = v; save(); }, 'Three second countdown')),
    supportsPip ? field('Floating controls', toggle(s.floating, (v) => { s.floating = v; save(); }, 'Always-on-top controls window')) : null);

  const urlInput = h('input.input', { type: 'url', placeholder: 'https://your-app.com or localhost:3000', value: s.url, oninput: () => { s.url = urlInput.value; save(); } });
  const siteFields = h('div',
    field('URL', urlInput),
    field('Size', h('select.select', { onchange: (e) => { s.size = e.target.value; save(); } },
      SIZES.map(([v, l]) => h('option', { value: v, selected: v === s.size }, l)))),
    field('Sharpness', seg([[1, '1x'], [2, '2x']], s.scale, (v) => { s.scale = v; save(); })),
    field('Show keystrokes', toggle(s.keys, (v) => { s.keys = v; save(); }, 'Show shortcut keys on screen')));
  // Website mode draws inside the page; screen mode needs the native overlay.
  const drawField = field('Drawing', h('div.row', toggle(s.draw, (v) => { s.draw = v; save(); }, 'Draw on screen'), h('span.muted', 'Ctrl+Shift+D while recording')));

  const modeSeg = seg([['screen', 'Screen, window or tab'], ['website', 'Website']], s.mode, (v) => { s.mode = v; save(); syncMode(); }, { wide: true });
  const startBtn = h('button.btn.rec.start', { onclick: () => start() }, h('span.dot'), 'Start recording');
  const syncMode = () => {
    screenFields.classList.toggle('hidden', s.mode !== 'screen');
    siteFields.classList.toggle('hidden', s.mode !== 'website');
    note.classList.toggle('hidden', s.mode !== 'website');
    drawField.classList.toggle('hidden', s.mode === 'screen' && !info.ink);
    note.textContent = 'Opens the site in its own window at an exact size. Close the window or press Stop to finish.';
  };

  root.append(
    h('header.topbar',
      h('a.btn.ghost.icon', { href: '#/', 'aria-label': 'Back to library', 'data-tip': 'Library' }, icon('back')),
      h('a.brand', { href: '#/' }, 'weft')),
    h('main.recorder', h('div.panel',
      h('h1', 'New recording'),
      modeSeg,
      camPreview,
      field('Camera', camSelect),
      field('Microphone', h('div', micSelect, meter)),
      screenFields,
      siteFields,
      drawField,
      note,
      startBtn)));
  syncMode();
  await fillDevices();
  await openMic();
  await openCam();
  await fillDevices();

  const onKey = (e) => {
    if (session || e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT') return;
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) start();
  };
  document.addEventListener('keydown', onKey);

  async function start() {
    if (session) return;
    // Created inside the click so it is allowed to run (autoplay policy).
    const ctx = new AudioContext();
    ctx.resume();
    try {
      session = s.mode === 'website' ? await startWebsite(ctx) : await startScreen(ctx);
    } catch (e) {
      ctx.close();
      session = null;
      if (e.name !== 'NotAllowedError' && e.name !== 'AbortError') toast(e.message, { error: true });
    }
  }

  async function startScreen(ctx) {
    let pip = null;
    if (s.floating && supportsPip) {
      pip = await window.documentPictureInPicture.requestWindow({ width: 340, height: 76 }).catch(() => null);
      if (pip) pip.document.body.append(h('div', { style: { padding: '24px', color: '#a39e96', font: '14px system-ui' } }, 'Choose what to share'));
    }
    const H = s.quality === 'native' ? null : Number(s.quality);
    let display;
    try {
      display = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: { ideal: s.fps, max: s.fps }, ...(H ? { height: { max: H }, width: { max: Math.round(H * 2.4) } } : {}) },
        audio: s.systemAudio ? { echoCancellation: false, noiseSuppression: false, autoGainControl: false } : false,
        selfBrowserSurface: 'exclude', surfaceSwitching: 'include', systemAudio: s.systemAudio ? 'include' : 'exclude',
        monitorTypeSurfaces: 'include',
      });
    } catch (e) {
      pip?.close();
      throw e;
    }
    const vt = display.getVideoTracks()[0];
    vt.contentHint = s.fps >= 60 ? 'motion' : 'detail';
    // A floating window would appear inside a full-screen capture, so skip it there.
    if (vt.getSettings().displaySurface === 'monitor' && pip) { pip.close(); pip = null; }

    const audioParts = [...display.getAudioTracks(), ...(micStream ? micStream.getAudioTracks() : [])];
    let audio = null;
    if (audioParts.length > 1) {
      const dest = ctx.createMediaStreamDestination();
      for (const t of audioParts) ctx.createMediaStreamSource(new MediaStream([t])).connect(dest);
      audio = dest.stream.getAudioTracks()[0];
    } else {
      audio = audioParts[0] || null;
      ctx.close();
    }
    const screenStream = new MediaStream([vt, ...(audio ? [audio] : [])]);
    const tracks = [{ name: 'screen', stream: screenStream, mime: pickMime(audio ? 'av' : 'v'), bps: QUALITY[s.quality] || 8e6 }];
    if (camStream) tracks.push({ name: 'camera', stream: new MediaStream(camStream.getVideoTracks()), mime: pickMime('v'), bps: 2.5e6 });
    // The native overlay sits on the desktop, so it only shows up in
    // full-screen captures, not in a single window or tab.
    const ink = s.draw && info.ink && vt.getSettings().displaySurface === 'monitor' ? 'screen' : null;
    const sess = new Session({ mode: 'screen', tracks, pip, countdown: s.countdown, ctx, ink, stopOnEnded: vt, cleanup: () => display.getTracks().forEach((t) => t.stop()) });
    await sess.begin();
    return sess;
  }

  async function startWebsite(ctx) {
    ctx.close();
    if (!s.url.trim()) {
      urlInput.focus();
      throw new Error('Enter the URL of the site to record.');
    }
    const [width, height] = s.size.split('x').map(Number);
    startBtn.disabled = true;
    startBtn.lastChild.textContent = 'Opening browser...';
    let r;
    try {
      r = await api.post('/api/web/start', { url: s.url, width, height, scale: s.scale, keys: s.keys, draw: s.draw });
    } finally {
      startBtn.disabled = false;
      startBtn.lastChild.textContent = 'Start recording';
    }
    const tracks = [];
    const camTracks = [...(camStream ? camStream.getVideoTracks() : []), ...(micStream ? micStream.getAudioTracks() : [])];
    if (camTracks.length) {
      const hasVideo = !!camStream;
      tracks.push({ name: hasVideo ? 'camera' : 'voice', stream: new MediaStream(camTracks), mime: pickMime(hasVideo ? (micStream ? 'av' : 'v') : 'a'), bps: 2.5e6 });
    }
    const sess = new Session({ mode: 'website', id: r.id, tracks, countdown: false, ink: s.draw ? 'website' : null });
    await sess.begin();
    return sess;
  }

  // One recording attempt: recorders, uploads, timer and the live controls.
  class Session {
    constructor(opts) {
      Object.assign(this, opts);
      this.recorders = [];
      this.starts = {};
      this.active = 0;
      this.since = 0;
      this.paused = false;
      this.done = false;
    }

    async begin() {
      if (this.mode === 'screen') {
        const meta = await api.post('/api/recordings', { source: 'screen', tracks: Object.fromEntries(this.tracks.map((t) => [t.name, { mime: t.mime }])) });
        this.id = meta.id;
      }
      this.buildUi();
      await this.startInk();
      window.addEventListener('beforeunload', this.guard);
      if (this.stopOnEnded) this.stopOnEnded.addEventListener('ended', () => this.stop(), { once: true });
      if (this.countdown) {
        for (let i = 3; i > 0; i--) {
          this.showCount(i);
          await sleep(1000);
          if (this.done) return;
        }
      }
      this.startRecorders();
      if (this.mode === 'website') {
        this.poll = setInterval(async () => {
          const st = await api.get(`/api/web/${this.id}`).catch(() => ({ state: 'gone' }));
          if (st.state === 'closed' || st.state === 'gone') this.stop();
        }, 1000);
      }
    }

    guard = (e) => { e.preventDefault(); e.returnValue = ''; };

    async startInk() {
      if (!this.ink) return;
      if (!this.events) {
        this.events = new EventSource('/api/ink/events');
        this.events.onmessage = (e) => {
          const m = JSON.parse(e.data);
          if (m.id === this.id || (m.source === 'screen' && this.ink === 'screen')) this.renderInk(m.state);
        };
      }
      if (this.ink === 'screen') {
        const r = await api.post('/api/ink', { id: this.id, cmd: 'start' }).catch((e) => { toast(e.message, { error: true }); return null; });
        if (r?.state && !r.state.hotkey) toast('Ctrl+Shift+D is taken by another app. Use the pen button to draw.', { ms: 6000 });
        this.renderInk(r?.state || null);
      } else this.renderInk((await api.post('/api/ink', { id: this.id, cmd: 'state' }).catch(() => ({}))).state);
    }

    inkCmd(cmd) {
      return api.post('/api/ink', { id: this.id, cmd }).then((r) => this.renderInk(r.state)).catch((e) => toast(e.message, { error: true }));
    }

    renderInk(st) {
      this.inkState = st;
      for (const u of [this.main, this.mini]) {
        if (!u?.pen) continue;
        u.pen.classList.toggle('on', !!st?.drawing);
        u.pen.disabled = !st;
      }
      if (!this.inkBar) return;
      this.inkBar.classList.toggle('hidden', !st);
      for (const b of this.inkBar.querySelectorAll('[data-tool]')) b.classList.toggle('on', st?.tool === b.dataset.tool);
      for (const b of this.inkBar.querySelectorAll('[data-color]')) b.classList.toggle('on', st?.color === b.dataset.color);
    }

    startRecorders() {
      this.uploaders = this.tracks.map((t) => new Uploader(this.id, t.name));
      this.recorders = this.tracks.map((t, i) => {
        const opts = { mimeType: t.mime || undefined, audioBitsPerSecond: 128000 };
        if (t.stream.getVideoTracks().length) opts.videoBitsPerSecond = t.bps;
        const r = new MediaRecorder(t.stream, opts);
        r.ondataavailable = (e) => this.uploaders[i].push(e.data);
        r.onstart = () => { this.starts[t.name] = { perf: performance.now(), wall: Date.now() }; };
        r.onerror = (e) => toast(`Recorder error: ${e.error?.message || 'unknown'}`, { error: true });
        return r;
      });
      // Start together so camera and screen share one time base.
      for (const r of this.recorders) r.start(1000);
      this.since = performance.now();
      this.showLive();
      this.tick = setInterval(() => this.renderClock(), 250);
    }

    elapsed() {
      return (this.active + (this.paused || !this.since ? 0 : performance.now() - this.since)) / 1000;
    }

    togglePause() {
      if (this.done || !this.recorders.length) return;
      if (this.mode === 'website') return;
      if (this.paused) {
        for (const r of this.recorders) if (r.state === 'paused') r.resume();
        this.since = performance.now();
        this.paused = false;
      } else {
        for (const r of this.recorders) if (r.state === 'recording') r.pause();
        this.active += performance.now() - this.since;
        this.paused = true;
      }
      this.renderClock();
    }

    async stopRecorders() {
      clearInterval(this.tick);
      clearInterval(this.poll);
      await Promise.all(this.recorders.map((r) => new Promise((res) => {
        if (r.state === 'inactive') return res();
        r.addEventListener('stop', res, { once: true });
        r.stop();
      })));
      await Promise.all((this.uploaders || []).map((u) => u.drain()));
    }

    async stop() {
      if (this.done) return;
      this.done = true;
      this.setStatus('Saving...');
      try {
        await this.stopRecorders();
        const body = {};
        const cam = this.tracks.find((t) => t.name !== 'screen');
        if (this.mode === 'website') {
          if (cam && this.starts[cam.name]) body.wall = { [cam.name]: this.starts[cam.name].wall };
        } else if (cam && this.starts[cam.name] && this.starts.screen) {
          body.offsets = { [cam.name]: (this.starts[cam.name].perf - this.starts.screen.perf) / 1000 };
        }
        await api.post(`/api/recordings/${this.id}/finish`, body);
        this.teardown();
        location.hash = `/edit/${this.id}`;
      } catch (e) {
        this.teardown();
        toast(`Saving failed: ${e.message}. The raw recording is kept in the library.`, { error: true, ms: 8000 });
        location.hash = '/';
      }
    }

    async discard() {
      if (this.done) return;
      this.done = true;
      await this.stopRecorders().catch(() => {});
      if (this.id) await api.post(`/api/recordings/${this.id}/finish`, { discard: true }).catch(() => {});
      this.teardown();
      toast('Recording discarded');
    }

    async restart() {
      if (this.mode !== 'screen' || this.done) return;
      this.done = true;
      await this.stopRecorders().catch(() => {});
      await api.post(`/api/recordings/${this.id}/finish`, { discard: true }).catch(() => {});
      Object.assign(this, { recorders: [], starts: {}, active: 0, since: 0, paused: false, done: false });
      const meta = await api.post('/api/recordings', { source: 'screen', tracks: Object.fromEntries(this.tracks.map((t) => [t.name, { mime: t.mime }])) });
      this.id = meta.id;
      await this.startInk();
      for (let i = 3; i > 0; i--) { this.showCount(i); await sleep(1000); if (this.done) return; }
      this.startRecorders();
    }

    teardown() {
      clearInterval(this.tick);
      clearInterval(this.poll);
      this.events?.close();
      if (this.ink === 'screen') api.post('/api/ink', { cmd: 'stop' }).catch(() => {});
      window.removeEventListener('beforeunload', this.guard);
      this.cleanup?.();
      this.ctx?.close?.().catch(() => {});
      this.overlay?.remove();
      try { this.pip?.close(); } catch { /* closed */ }
      session = null;
    }

    buildUi() {
      const mk = () => {
        const clock = h('div.clock', '0:00');
        const status = h('div.status', h('span.dot'), h('span', 'Recording'));
        const pause = this.mode === 'screen' ? h('button.btn', { onclick: () => this.togglePause() }, icon('pause'), h('span', 'Pause')) : null;
        const stop = h('button.btn.rec', { onclick: () => this.stop() }, icon('stop'), 'Stop');
        const restart = this.mode === 'screen' ? h('button.btn.icon', { onclick: () => this.restart(), 'aria-label': 'Restart', 'data-tip': 'Restart' }, icon('restart')) : null;
        const trash = h('button.btn.icon', { onclick: () => this.discard(), 'aria-label': 'Discard', 'data-tip': 'Discard' }, icon('trash'));
        const pen = this.ink ? h('button.btn.icon', { onclick: () => this.inkCmd('mode toggle'), disabled: true, 'aria-label': 'Draw', 'data-tip': 'Draw (Ctrl+Shift+D)' }, icon('pen')) : null;
        return { clock, status, pause, stop, restart, trash, pen };
      };
      this.main = mk();
      const m = this.main;
      this.inkBar = this.ink ? h('div.ink-bar.hidden',
        TOOLS.map(([ic, tip, tool = ic]) => h('button.btn.icon.ghost', { 'data-tool': tool, 'aria-label': tip, 'data-tip': tip, onclick: () => this.inkCmd(`tool ${tool}`) }, icon(ic))),
        h('span.sep'),
        PALETTE.map((c, i) => h('button.swatch', { 'data-color': c, style: { background: c }, 'aria-label': `Color ${i + 1}`, 'data-tip': `Color (${i + 1})`, onclick: () => this.inkCmd(`color ${c}`) })),
        h('span.sep'),
        h('button.btn.icon.ghost', { 'aria-label': 'Undo', 'data-tip': 'Undo (Ctrl+Z)', onclick: () => this.inkCmd('undo') }, icon('undo')),
        h('button.btn.icon.ghost', { 'aria-label': 'Clear', 'data-tip': 'Clear (C)', onclick: () => this.inkCmd('clear') }, icon('eraser'))) : null;
      this.overlay = h('div.live', h('div.box', m.status, m.clock, h('div.controls', m.pause, m.pen, m.stop, m.restart, m.trash), this.inkBar));
      root.append(this.overlay);
      if (this.pip) {
        const d = this.pip.document;
        d.head.append(Object.assign(d.createElement('link'), { rel: 'stylesheet', href: '/ui/app.css' }));
        d.body.style.cssText = 'margin:0;overflow:hidden;background:#1c1b19';
        this.mini = mk();
        const n = this.mini;
        n.clock.style.cssText = 'font-size:22px;min-width:64px';
        d.body.replaceChildren(h('div.row', { style: { padding: '0 14px', height: '76px', gap: '10px' } }, n.status.firstChild, n.clock, h('div.spacer'), n.pause, n.pen, n.stop, n.trash));
        if (n.pause) n.pause.lastChild.remove();
        this.pip.addEventListener('pagehide', () => { this.pip = null; });
      }
    }

    showCount(n) {
      for (const u of [this.main, this.mini]) if (u) { u.clock.textContent = String(n); u.status.lastChild.textContent = 'Starting'; }
    }

    showLive() {
      this.renderClock();
    }

    setStatus(text) {
      for (const u of [this.main, this.mini]) if (u) { u.status.lastChild.textContent = text; }
    }

    renderClock() {
      const t = fmtTime(this.elapsed());
      for (const u of [this.main, this.mini]) {
        if (!u) continue;
        u.clock.textContent = t;
        u.clock.classList.toggle('paused', this.paused);
        u.status.classList.toggle('paused', this.paused);
        if (u.status.lastChild) u.status.lastChild.textContent = this.paused ? 'Paused' : 'Recording';
        if (u.pause) {
          u.pause.firstChild.replaceWith(icon(this.paused ? 'play' : 'pause'));
          if (u.pause.lastChild?.tagName === 'SPAN') u.pause.lastChild.textContent = this.paused ? 'Resume' : 'Pause';
        }
      }
    }
  }

  return () => {
    document.removeEventListener('keydown', onKey);
    if (session && !session.done) session.discard();
    cancelAnimationFrame(meterRaf);
    meterCtx?.close();
    micStream?.getTracks().forEach((t) => t.stop());
    camStream?.getTracks().forEach((t) => t.stop());
  };
}
