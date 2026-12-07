import { editedDuration, keepRanges, normalizeEdits, outputSize } from '/lib/export.js';
import { openExport, openShare } from './dialogs.js';
import { api, fmtTime, h, icon, seg, toast, toggle } from './lib.js';

const ASPECTS = [['free', 'Free'], ['16:9', '16:9'], ['4:3', '4:3'], ['1:1', '1:1'], ['9:16', '9:16']];
const CORNERS = [['Top left', 0.12, 0.17], ['Top right', 0.88, 0.17], ['Bottom left', 0.12, 0.83], ['Bottom right', 0.88, 0.83]];

export async function mountEditor(root, id) {
  let meta;
  try {
    meta = await api.get(`/api/recordings/${id}`);
  } catch (e) {
    toast(e.message, { error: true });
    location.hash = '/';
    return () => {};
  }
  if (meta.status !== 'ready') {
    toast(meta.error || 'This recording is still processing.', { error: true });
    location.hash = '/';
    return () => {};
  }

  const dur = meta.duration;
  const camTrack = meta.tracks.camera?.hasVideo ? meta.tracks.camera : null;
  const hasAudio = Object.values(meta.tracks).some((t) => t.hasAudio);
  let edits = normalizeEdits(meta.edits);
  edits.splits = edits.splits || [];
  const past = [];
  const future = [];
  let selection = null; // [a, b]
  let cropping = false;
  let cropAspect = 'free';
  let raf = 0;
  let saveTimer = 0;

  // ---------- elements ----------
  const video = h('video.main', { src: `/media/${id}/${meta.tracks.screen.file}`, preload: 'auto', playsInline: true });
  const camVideo = camTrack ? h('video', { src: `/media/${id}/${camTrack.file}`, preload: 'auto', muted: true, playsInline: true }) : null;
  const bubble = camVideo ? h('div.cam-bubble', camVideo) : null;
  const cropLayer = h('div.crop-layer.hidden');
  const stage = h('div.stage', video, bubble, cropLayer);
  const stageWrap = h('div.stage-wrap', stage);

  const playBtn = h('button.btn.icon', { 'aria-label': 'Play', 'data-tip': 'Play  (Space)', onclick: () => togglePlay() }, icon('play'));
  const timeB = h('b');
  const timeTotalNode = document.createTextNode('');
  const timeEl = h('span.time', timeB, timeTotalNode);
  let timeCur = '';
  let timeTotal = '';
  const undoBtn = h('button.btn.icon.ghost', { 'aria-label': 'Undo', 'data-tip': 'Undo  (Ctrl+Z)', onclick: () => undo() }, icon('undo'));
  const redoBtn = h('button.btn.icon.ghost', { 'aria-label': 'Redo', 'data-tip': 'Redo  (Ctrl+Shift+Z)', onclick: () => redo() }, icon('redo'));
  const splitBtn = h('button.btn.small', { 'data-tip': 'Split at playhead  (S)', onclick: () => split() }, icon('split'), 'Split');
  const cutBtn = h('button.btn.small', { 'data-tip': 'Remove selection  (Delete)', onclick: () => cutSelection() }, icon('scissors'), 'Cut');
  const transport = h('div.transport', playBtn, timeEl, h('div.spacer'), splitBtn, cutBtn, undoBtn, redoBtn);

  const strip = h('div.strip', { style: { backgroundImage: `url(/media/${id}/strip.jpg)` } });
  const wave = h('canvas.wave');
  const marks = h('div', { style: { position: 'absolute', inset: '0' } });
  const handleIn = h('div.handle.in', { 'data-tip': 'Drag to trim the start  (I)' });
  const handleOut = h('div.handle.out', { 'data-tip': 'Drag to trim the end  (O)' });
  const playhead = h('div.playhead');
  const timeline = h('div.timeline', { 'aria-label': 'Timeline', class: meta.waveform?.length ? '' : 'no-audio' }, strip, wave, marks, handleIn, handleOut, playhead);

  const titleInput = h('input.title-input', { value: meta.title, 'aria-label': 'Title', onchange: async () => {
    meta = await api.patch(`/api/recordings/${id}`, { title: titleInput.value.trim() });
  }, onkeydown: (e) => { if (e.key === 'Enter') titleInput.blur(); } });

  const topbar = h('header.topbar',
    h('a.btn.ghost.icon', { href: '#/', 'aria-label': 'Back to library', 'data-tip': 'Library' }, icon('back')),
    titleInput,
    h('div.spacer'),
    h('button.btn', { onclick: () => share() }, icon('share'), 'Share'),
    h('button.btn.primary', { onclick: () => exportDlg() }, icon('download'), 'Export'));

  // ---------- side panel ----------
  const cropBtn = h('button.btn.small', { onclick: () => setCropping(!cropping), 'data-tip': 'Crop  (C)' }, icon('crop'), 'Adjust');
  const aspectSeg = seg(ASPECTS, cropAspect, (v) => { cropAspect = v; applyAspect(); });
  const sizeLabel = h('span.note');
  const cropSection = h('section',
    h('h3', 'Crop', h('button.btn.small.ghost', { onclick: () => commit({ ...edits, crop: null }) }, 'Reset')),
    h('div.row', cropBtn, sizeLabel),
    aspectSeg);

  let camSection = null;
  const camCtl = {};
  if (camTrack) {
    camCtl.show = toggle(edits.camera.visible, (v) => commit({ ...edits, camera: { ...edits.camera, visible: v } }), 'Show camera');
    camCtl.shape = seg([['circle', 'Circle'], ['rounded', 'Rounded'], ['square', 'Square']], edits.camera.shape, (v) => commit({ ...edits, camera: { ...edits.camera, shape: v } }), { wide: true });
    camCtl.size = h('input.range', { type: 'range', min: 8, max: 45, step: 1, value: Math.round(edits.camera.size * 100), 'aria-label': 'Camera size',
      oninput: () => { edits.camera.size = Number(camCtl.size.value) / 100; layout(); },
      onchange: () => commit({ ...edits, camera: { ...edits.camera, size: Number(camCtl.size.value) / 100 } }, true) });
    camCtl.mirror = toggle(edits.camera.mirror, (v) => commit({ ...edits, camera: { ...edits.camera, mirror: v } }), 'Mirror camera');
    camSection = h('section',
      h('h3', 'Camera', camCtl.show),
      camCtl.shape,
      h('div.row', h('span.note', 'Size'), h('div.grow', camCtl.size)),
      h('div.row', h('span.note.grow', 'Mirror'), camCtl.mirror),
      h('div.corner-grid', CORNERS.map(([label, cx, cy]) => h('button.btn.small', { onclick: () => commit({ ...edits, camera: { ...edits.camera, cx, cy } }) }, label))));
  }

  const muteToggle = toggle(edits.mute, (v) => commit({ ...edits, mute: v }), 'Mute audio');
  const speedSeg = seg([[1, '1x'], [1.25, '1.25x'], [1.5, '1.5x'], [2, '2x']], edits.speed, (v) => commit({ ...edits, speed: v }), { wide: true });
  const side = h('aside.side',
    cropSection,
    camSection,
    hasAudio ? h('section', h('h3', 'Mute audio', muteToggle)) : null,
    h('section', h('h3', 'Speed'), speedSeg),
    h('section', h('h3', 'Shortcuts'),
      ...[['Space', 'Play or pause'], ['S', 'Split at playhead'], ['Drag timeline', 'Select a range'], ['Delete', 'Cut selection'], ['I / O', 'Trim start / end'], ['Arrows', 'Step 1s, Shift 5s'], ['C', 'Crop']]
        .map(([k, d]) => h('div.row', h('span.kbd', k), h('span.note', d)))));

  root.append(topbar, h('div.editor', h('div.workspace', stageWrap, transport, timeline), side));

  // ---------- model helpers ----------
  const ranges = () => keepRanges(dur, edits.trim, edits.cuts);
  const trimIn = () => (edits.trim ? edits.trim[0] : 0);
  const trimOut = () => (edits.trim ? edits.trim[1] : dur);

  function commit(next, skipRender = false) {
    past.push(JSON.stringify(edits));
    if (past.length > 200) past.shift();
    future.length = 0;
    edits = normalizeEdits(next);
    edits.splits = next.splits || edits.splits || [];
    persist();
    if (!skipRender) syncControls();
    renderAll();
  }

  function persist() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(async () => {
      try { meta = await api.patch(`/api/recordings/${id}`, { edits }); } catch (e) { toast(`Could not save edits: ${e.message}`, { error: true }); }
    }, 300);
  }

  function undo() {
    if (!past.length) return;
    future.push(JSON.stringify(edits));
    edits = JSON.parse(past.pop());
    persist();
    syncControls();
    renderAll();
  }

  function redo() {
    if (!future.length) return;
    past.push(JSON.stringify(edits));
    edits = JSON.parse(future.pop());
    persist();
    syncControls();
    renderAll();
  }

  function syncControls() {
    speedSeg.set(edits.speed);
    muteToggle.input.checked = edits.mute;
    if (camTrack) {
      camCtl.show.input.checked = edits.camera.visible;
      camCtl.shape.set(edits.camera.shape);
      camCtl.size.value = Math.round(edits.camera.size * 100);
      camCtl.mirror.input.checked = edits.camera.mirror;
    }
  }

  // ---------- layout ----------
  function frameAspect() {
    const c = cropping || !edits.crop ? { w: 1, h: 1 } : edits.crop;
    return (meta.width * c.w) / (meta.height * c.h);
  }

  function layout() {
    const box = stageWrap.getBoundingClientRect();
    const availW = box.width - 40;
    const availH = box.height - 40;
    if (availW <= 0 || availH <= 0) return;
    const ar = frameAspect();
    let w = availW;
    let hgt = w / ar;
    if (hgt > availH) { hgt = availH; w = hgt * ar; }
    stage.style.width = `${w}px`;
    stage.style.height = `${hgt}px`;
    // Show the cropped region by scaling the full frame inside a clipped stage.
    const c = cropping || !edits.crop ? { x: 0, y: 0, w: 1, h: 1 } : edits.crop;
    Object.assign(video.style, { position: 'absolute', width: `${w / c.w}px`, height: `${hgt / c.h}px`, left: `${(-c.x * w) / c.w}px`, top: `${(-c.y * hgt) / c.h}px`, maxWidth: 'none' });
    stage.style.overflow = 'hidden';
    if (bubble) {
      const cam = edits.camera;
      const S = cam.size * w;
      const left = Math.min(w - S, Math.max(0, cam.cx * w - S / 2));
      const top = Math.min(hgt - S, Math.max(0, cam.cy * hgt - S / 2));
      Object.assign(bubble.style, { width: `${S}px`, height: `${S}px`, left: `${left}px`, top: `${top}px` });
      bubble.className = `cam-bubble ${cam.shape}${cam.mirror ? ' mirror' : ''}`;
      bubble.classList.toggle('hidden', !cam.visible || cropping);
    }
    const out = outputSize(meta.width, meta.height, edits.crop);
    sizeLabel.textContent = `${out.width} x ${out.height}`;
    if (cropping) renderCropBox();
    drawWave();
  }

  // ---------- timeline ----------
  const pct = (t) => `${(t / dur) * 100}%`;
  function tAt(clientX) {
    const r = timeline.getBoundingClientRect();
    return Math.min(dur, Math.max(0, ((clientX - r.left) / r.width) * dur));
  }

  function renderTimeline() {
    const parts = [];
    if (trimIn() > 0) parts.push(h('div.out', { style: { left: 0, width: pct(trimIn()) } }));
    if (trimOut() < dur) parts.push(h('div.out', { style: { left: pct(trimOut()), right: 0 } }));
    edits.cuts.forEach((c, i) => {
      const [a, b] = [Math.min(...c), Math.max(...c)];
      parts.push(h('div.cut', {
        style: { left: pct(a), width: pct(b - a) }, 'data-tip': 'Click to restore', 'data-cut': i,
      }));
    });
    for (const sp of edits.splits) parts.push(h('div.split', { style: { left: pct(sp) } }));
    if (selection) parts.push(h('div.sel', { style: { left: pct(selection[0]), width: pct(selection[1] - selection[0]) } }));
    marks.replaceChildren(...parts);
    handleIn.style.left = `calc(${pct(trimIn())} - 12px)`;
    handleOut.style.left = pct(trimOut());
    if (trimIn() <= 0) handleIn.style.left = '0';
    if (trimOut() >= dur) handleOut.style.left = 'calc(100% - 12px)';
    cutBtn.disabled = !selection;
    undoBtn.disabled = !past.length;
    redoBtn.disabled = !future.length;
  }

  function drawWave() {
    const data = meta.waveform || [];
    const r = wave.getBoundingClientRect();
    const dpr = devicePixelRatio || 1;
    wave.width = Math.max(1, Math.round(r.width * dpr));
    wave.height = Math.max(1, Math.round(r.height * dpr));
    const g = wave.getContext('2d');
    g.clearRect(0, 0, wave.width, wave.height);
    if (!data.length) return;
    g.fillStyle = edits.mute ? 'rgba(163,158,150,.25)' : 'rgba(240,180,76,.75)';
    const bw = wave.width / data.length;
    for (let i = 0; i < data.length; i++) {
      const v = Math.max(0.04, data[i]) * wave.height * 0.9;
      g.fillRect(i * bw, (wave.height - v) / 2, Math.max(1, bw - dpr * 0.5), v);
    }
  }

  function renderTime() {
    const t = video.currentTime;
    const rs = ranges();
    let pos = 0;
    for (const [a, b] of rs) pos += Math.max(0, Math.min(b, t) - a);
    // The text only changes every tenth of a second; skip the DOM otherwise.
    const cur = fmtTime(pos / edits.speed, true);
    const total = ` / ${fmtTime(editedDuration(dur, edits), true)}`;
    if (cur !== timeCur || total !== timeTotal) {
      if (total !== timeTotal) timeTotalNode.data = total;
      timeB.textContent = cur;
      timeCur = cur;
      timeTotal = total;
    }
    playhead.style.left = pct(t);
  }

  function renderAll() {
    layout();
    renderTimeline();
    renderTime();
  }

  // Pointer handling on the timeline: handles trim, cut regions restore,
  // drag selects a range, click seeks (and selects a split segment).
  timeline.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const cutEl = e.target.closest('[data-cut]');
    if (cutEl) {
      const next = { ...edits, cuts: edits.cuts.filter((_, i) => i !== Number(cutEl.dataset.cut)) };
      commit(next);
      toast('Restored');
      return;
    }
    timeline.setPointerCapture(e.pointerId);
    const handle = e.target === handleIn ? 'in' : e.target === handleOut ? 'out' : null;
    const t0 = tAt(e.clientX);
    const x0 = e.clientX;
    let dragging = false;
    const before = JSON.stringify(edits);
    const move = (ev) => {
      const t = tAt(ev.clientX);
      if (handle) {
        const tr = [trimIn(), trimOut()];
        if (handle === 'in') tr[0] = Math.min(t, tr[1] - 0.2);
        else tr[1] = Math.max(t, tr[0] + 0.2);
        edits.trim = tr[0] <= 0.001 && tr[1] >= dur - 0.001 ? null : tr;
        seek(handle === 'in' ? tr[0] : tr[1], true);
        renderTimeline();
        renderTime();
        return;
      }
      if (!dragging && Math.abs(ev.clientX - x0) > 4) dragging = true;
      if (dragging) {
        selection = [Math.min(t0, t), Math.max(t0, t)];
        seek(t, true);
        renderTimeline();
      }
    };
    const up = (ev) => {
      timeline.removeEventListener('pointermove', move);
      timeline.removeEventListener('pointerup', up);
      timeline.removeEventListener('pointercancel', up);
      if (handle) {
        if (JSON.stringify(edits) !== before) {
          past.push(before);
          future.length = 0;
          persist();
          renderAll();
        }
        return;
      }
      if (!dragging) {
        const t = tAt(ev.clientX);
        seek(t);
        selection = segmentAt(t);
        renderTimeline();
      } else if (selection && selection[1] - selection[0] < 0.05) {
        selection = null;
        renderTimeline();
      }
    };
    timeline.addEventListener('pointermove', move);
    timeline.addEventListener('pointerup', up);
    timeline.addEventListener('pointercancel', up);
    if (!handle) seek(t0, true);
  });

  // The segment between split points around t, or null when there are no splits.
  function segmentAt(t) {
    if (!edits.splits.length) return null;
    const bounds = [0, dur, trimIn(), trimOut(), ...edits.splits, ...edits.cuts.flat()].sort((a, b) => a - b);
    let a = 0;
    let b = dur;
    for (const x of bounds) {
      if (x <= t) a = x;
      else { b = x; break; }
    }
    if (b - a < 0.05) return null;
    if (edits.cuts.some(([p, q]) => t >= Math.min(p, q) && t <= Math.max(p, q))) return null;
    return [a, b];
  }

  function split() {
    const t = video.currentTime;
    if (edits.splits.some((s) => Math.abs(s - t) < 0.1)) return;
    commit({ ...edits, splits: [...edits.splits, t].sort((a, b) => a - b) });
    toast('Split added. Click a segment, then Delete to cut it.');
  }

  function cutSelection() {
    if (!selection) {
      toast('Drag across the timeline or split and click a segment first.');
      return;
    }
    let [a, b] = selection;
    a = Math.max(a, trimIn());
    b = Math.min(b, trimOut());
    selection = null;
    if (b - a < 0.05) { renderTimeline(); return; }
    // Cutting from an edge is really a trim.
    if (a <= trimIn() + 0.01 && b >= trimOut() - 0.01) {
      toast('That would remove everything.', { error: true });
      renderTimeline();
      return;
    }
    const merged = mergeCuts([...edits.cuts, [a, b]]);
    commit({ ...edits, cuts: merged, splits: edits.splits.filter((s) => s < a - 0.01 || s > b + 0.01) });
    seek(a);
  }

  function mergeCuts(cuts) {
    const s = cuts.map(([p, q]) => [Math.min(p, q), Math.max(p, q)]).sort((x, y) => x[0] - y[0]);
    const out = [];
    for (const c of s) {
      const last = out[out.length - 1];
      if (last && c[0] <= last[1] + 0.01) last[1] = Math.max(last[1], c[1]);
      else out.push([...c]);
    }
    return out;
  }

  // ---------- playback ----------
  function seek(t, scrub = false) {
    video.currentTime = Math.min(dur, Math.max(0, t));
    if (camVideo) syncCam(true);
    if (!scrub) renderTime();
    else playhead.style.left = pct(video.currentTime);
  }

  function syncCam(force) {
    if (!camVideo) return;
    const target = video.currentTime - (camTrack.offset || 0);
    const inRange = target >= 0 && target <= (camTrack.duration || dur);
    camVideo.style.opacity = inRange ? '1' : '0';
    if (!inRange) return;
    if (force || Math.abs(camVideo.currentTime - target) > 0.2) camVideo.currentTime = target;
    if (!video.paused && camVideo.paused) camVideo.play().catch(() => {});
    if (video.paused && !camVideo.paused) camVideo.pause();
  }

  async function togglePlay() {
    if (video.paused) {
      const rs = ranges();
      const t = video.currentTime;
      if (!rs.some(([a, b]) => t >= a && t < b - 0.05)) {
        const next = rs.find(([a]) => a > t);
        video.currentTime = next ? next[0] : rs[0][0];
      }
      video.playbackRate = edits.speed;
      if (camVideo) camVideo.playbackRate = edits.speed;
      await video.play().catch(() => {});
    } else video.pause();
  }

  // Runs only while playing: skips cut ranges and moves the playhead.
  function frame() {
    raf = 0;
    if (video.paused) return;
    raf = requestAnimationFrame(frame);
    const t = video.currentTime;
    const rs = ranges();
    if (!rs.some(([a, b]) => t >= a - 0.02 && t < b)) {
      const next = rs.find(([a]) => a > t);
      if (next) video.currentTime = next[0];
      else { video.pause(); video.currentTime = rs[0][0]; }
    }
    video.playbackRate = edits.speed;
    renderTime();
    syncCam(false);
  }

  video.addEventListener('play', () => { playBtn.replaceChildren(icon('pause')); syncCam(true); if (!raf) raf = requestAnimationFrame(frame); });
  video.addEventListener('pause', () => { playBtn.replaceChildren(icon('play')); syncCam(true); renderTime(); });
  video.addEventListener('loadedmetadata', () => renderAll());
  video.addEventListener('seeked', () => renderTime());
  video.addEventListener('click', () => { if (!cropping) togglePlay(); });

  // ---------- camera drag ----------
  if (bubble) {
    bubble.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      bubble.setPointerCapture(e.pointerId);
      const sr = stage.getBoundingClientRect();
      const br = bubble.getBoundingClientRect();
      const offX = e.clientX - (br.left + br.width / 2);
      const offY = e.clientY - (br.top + br.height / 2);
      const before = JSON.stringify(edits);
      const move = (ev) => {
        const half = br.width / 2;
        const cx = Math.min(sr.width - half, Math.max(half, ev.clientX - offX - sr.left)) / sr.width;
        const cy = Math.min(sr.height - half, Math.max(half, ev.clientY - offY - sr.top)) / sr.height;
        edits.camera = { ...edits.camera, cx, cy };
        layout();
      };
      const up = () => {
        bubble.removeEventListener('pointermove', move);
        bubble.removeEventListener('pointerup', up);
        if (JSON.stringify(edits) !== before) { past.push(before); future.length = 0; persist(); renderTimeline(); }
      };
      bubble.addEventListener('pointermove', move);
      bubble.addEventListener('pointerup', up);
    });
  }

  // ---------- crop ----------
  let draft = null; // crop being edited, fractions of the full frame
  function setCropping(on) {
    cropping = on;
    if (on) {
      draft = { ...(edits.crop || { x: 0, y: 0, w: 1, h: 1 }) };
      video.pause();
    } else if (draft) {
      const changed = JSON.stringify(normalizeEdits({ ...edits, crop: draft }).crop) !== JSON.stringify(edits.crop);
      if (changed) commit({ ...edits, crop: draft });
      draft = null;
    }
    cropLayer.classList.toggle('hidden', !on);
    cropBtn.replaceChildren(icon(on ? 'check' : 'crop'), on ? 'Done' : 'Adjust');
    cropBtn.classList.toggle('primary', on);
    renderAll();
  }

  function applyAspect() {
    if (cropAspect === 'free') return;
    const [aw, ah] = cropAspect.split(':').map(Number);
    const target = aw / ah;
    const W = meta.width;
    const H = meta.height;
    let w = W;
    let hh = W / target;
    if (hh > H) { hh = H; w = H * target; }
    const c = { w: w / W, h: hh / H };
    c.x = (1 - c.w) / 2;
    c.y = (1 - c.h) / 2;
    if (cropping) { draft = c; renderCropBox(); } else commit({ ...edits, crop: c });
  }

  function renderCropBox() {
    const c = draft || { x: 0, y: 0, w: 1, h: 1 };
    const out = outputSize(meta.width, meta.height, c);
    const box = h('div.crop-box', { style: { left: `${c.x * 100}%`, top: `${c.y * 100}%`, width: `${c.w * 100}%`, height: `${c.h * 100}%` } },
      h('span.crop-size', `${out.width} x ${out.height}`),
      ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'].map((k) => h('div.h', { 'data-h': k })));
    cropLayer.replaceChildren(box);
  }

  cropLayer.addEventListener('pointerdown', (e) => {
    const box = e.target.closest('.crop-box');
    if (!box) return;
    e.preventDefault();
    cropLayer.setPointerCapture(e.pointerId);
    const which = e.target.dataset.h || 'move';
    const sr = stage.getBoundingClientRect();
    const start = { ...draft };
    const x0 = e.clientX;
    const y0 = e.clientY;
    const ratio = cropAspect === 'free' ? null : (() => { const [a, b] = cropAspect.split(':').map(Number); return (a / b) * (meta.height / meta.width); })();
    const move = (ev) => {
      const dx = (ev.clientX - x0) / sr.width;
      const dy = (ev.clientY - y0) / sr.height;
      let { x, y, w, h: hh } = start;
      const min = 0.05;
      if (which === 'move') {
        x = Math.min(1 - w, Math.max(0, x + dx));
        y = Math.min(1 - hh, Math.max(0, y + dy));
      } else {
        if (which.includes('w')) { const nx = Math.min(x + w - min, Math.max(0, x + dx)); w += x - nx; x = nx; }
        if (which.includes('e')) w = Math.min(1 - x, Math.max(min, w + dx));
        if (which.includes('n')) { const ny = Math.min(y + hh - min, Math.max(0, y + dy)); hh += y - ny; y = ny; }
        if (which.includes('s')) hh = Math.min(1 - y, Math.max(min, hh + dy));
        if (ratio) {
          // Keep the chosen aspect: width drives height unless only n/s moved.
          if (which === 'n' || which === 's') w = Math.min(1 - x, hh * ratio);
          else hh = Math.min(1 - y, w / ratio);
          if (hh * ratio < w) w = hh * ratio;
        }
      }
      draft = { x, y, w, h: hh };
      renderCropBox();
    };
    const up = () => {
      cropLayer.removeEventListener('pointermove', move);
      cropLayer.removeEventListener('pointerup', up);
    };
    cropLayer.addEventListener('pointermove', move);
    cropLayer.addEventListener('pointerup', up);
  });

  // ---------- dialogs ----------
  async function flush() {
    clearTimeout(saveTimer);
    meta = await api.patch(`/api/recordings/${id}`, { edits, title: titleInput.value.trim() });
    return meta;
  }
  async function exportDlg() {
    if (cropping) setCropping(false);
    video.pause();
    await flush();
    openExport(meta, (m) => { meta = m; });
  }
  async function share() {
    if (cropping) setCropping(false);
    video.pause();
    await flush();
    openShare(meta, (m) => { meta = m; });
  }

  // ---------- keyboard ----------
  const onKey = (e) => {
    if (document.querySelector('.modal-bg')) return;
    if (['INPUT', 'SELECT', 'TEXTAREA'].includes(e.target.tagName) && e.target.type !== 'range' && e.target.type !== 'checkbox') return;
    const k = e.key;
    const mod = e.ctrlKey || e.metaKey;
    if (k === ' ') { e.preventDefault(); togglePlay(); }
    else if (mod && k.toLowerCase() === 'z') { e.preventDefault(); e.shiftKey ? redo() : undo(); }
    else if (mod && k.toLowerCase() === 'y') { e.preventDefault(); redo(); }
    else if (mod) return;
    else if (k === 'ArrowLeft' || k === 'ArrowRight') { e.preventDefault(); seek(video.currentTime + (k === 'ArrowLeft' ? -1 : 1) * (e.shiftKey ? 5 : 1)); }
    else if (k === ',' || k === '.') seek(video.currentTime + (k === ',' ? -1 : 1) / 30);
    else if (k === 's' || k === 'S') split();
    else if (k === 'Delete' || k === 'Backspace') { e.preventDefault(); cutSelection(); }
    else if (k === 'i' || k === 'I') commit({ ...edits, trim: [Math.min(video.currentTime, trimOut() - 0.2), trimOut()] });
    else if (k === 'o' || k === 'O') commit({ ...edits, trim: [trimIn(), Math.max(video.currentTime, trimIn() + 0.2)] });
    else if (k === 'c' || k === 'C') setCropping(!cropping);
    else if (k === 'e' || k === 'E') exportDlg();
    else if (k === 'Escape') {
      if (cropping) { draft = null; setCropping(false); } else { selection = null; renderTimeline(); }
    }
  };
  document.addEventListener('keydown', onKey);
  const ro = new ResizeObserver(() => layout());
  ro.observe(stageWrap);
  ro.observe(timeline);

  renderAll();
  frame();

  return () => {
    cancelAnimationFrame(raf);
    ro.disconnect();
    document.removeEventListener('keydown', onKey);
    if (saveTimer) { clearTimeout(saveTimer); api.patch(`/api/recordings/${id}`, { edits }).catch(() => {}); }
    video.pause();
    video.removeAttribute('src');
    video.load();
  };
}
