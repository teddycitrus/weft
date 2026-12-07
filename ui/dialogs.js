import { editedDuration, outputSize } from '/lib/export.js';
import { api, copyText, field, fmtBytes, fmtTime, h, icon, modal, seg, store, toast, toggle } from './lib.js';

const strip = (e) => { if (!e) return ''; const { splits, ...rest } = e; return JSON.stringify(rest); };
const sameEdits = (a, b) => strip(a) === strip(b);

// Runs an export job and reports progress until it finishes.
function runJob(meta, format, options, onProgress) {
  return new Promise((resolve, reject) => {
    api.post(`/api/recordings/${meta.id}/export`, { format, options }).then((job) => {
      const es = new EventSource(`/api/jobs/${job.id}/events`);
      const cancel = () => api.post(`/api/jobs/${job.id}/cancel`).catch(() => {});
      onProgress(0, cancel);
      es.onmessage = (ev) => {
        const j = JSON.parse(ev.data);
        onProgress(j.progress, cancel);
        if (j.state === 'done') { es.close(); resolve(j.result); }
        if (j.state === 'error' || j.state === 'cancelled') { es.close(); reject(new Error(j.error || j.state)); }
      };
      es.onerror = () => {
        // Connection dropped; fall back to polling the job.
        es.close();
        const poll = setInterval(async () => {
          const j = await api.get(`/api/jobs/${job.id}`).catch(() => null);
          if (!j) return;
          onProgress(j.progress, cancel);
          if (j.state === 'done') { clearInterval(poll); resolve(j.result); }
          if (j.state === 'error' || j.state === 'cancelled') { clearInterval(poll); reject(new Error(j.error || j.state)); }
        }, 700);
      };
    }, reject);
  });
}

function exportRow(meta, ex, onChange) {
  const url = `/media/${meta.id}/exports/${encodeURIComponent(ex.file)}`;
  const stale = !sameEdits(ex.edits, meta.edits);
  return h('div.export-row',
    h('span.fmt', ex.format),
    h('span.nm', { title: ex.file }, ex.file),
    h('span.sz', `${ex.width}x${ex.height}  ${fmtBytes(ex.size)}${stale ? '  older edit' : ''}`),
    h('div.acts',
      h('a.btn.icon.small.ghost', { href: `${url}?download`, 'aria-label': 'Download', 'data-tip': 'Download' }, icon('download')),
      h('button.btn.icon.small.ghost', { 'aria-label': 'Copy file', 'data-tip': 'Copy file to paste in a chat app', onclick: async () => {
        try { await api.post(`/api/recordings/${meta.id}/copy`, { file: ex.file }); toast('File copied. Paste it into a chat or email.'); } catch (e) { toast(e.message, { error: true }); }
      } }, icon('copy')),
      ex.format === 'gif' ? h('button.btn.small.ghost', { 'data-tip': 'Copy Markdown image tag', onclick: () => copyText(`![${meta.title}](${ex.file})`) }, 'MD') : null,
      h('button.btn.icon.small.ghost', { 'aria-label': 'Show in folder', 'data-tip': 'Show in folder', onclick: () => api.post(`/api/recordings/${meta.id}/reveal`, { file: ex.file }) }, icon('folder')),
      h('button.btn.icon.small.ghost.danger', { 'aria-label': 'Delete export', 'data-tip': 'Delete', onclick: async () => {
        onChange(await api.del(`/api/recordings/${meta.id}/exports/${encodeURIComponent(ex.file)}`));
      } }, icon('trash'))));
}

export function openExport(meta, onMeta) {
  const o = { format: 'mp4', mp4Width: 0, quality: 'balanced', gifWidth: 800, gifFps: 15, dither: 'sharp', ...store.get('export', {}) };
  const save = () => store.set('export', o);
  const opts = h('div');
  const summary = h('p.note');
  const bar = h('div.progress.hidden', h('i'));
  const go = h('button.btn.primary', { onclick: () => run() }, icon('download'), 'Export');
  const cancelBtn = h('button.btn.hidden', 'Cancel');
  const list = h('div.exports');

  const options = () => (o.format === 'gif'
    ? { width: o.gifWidth, fps: o.gifFps, dither: o.dither }
    : { width: o.mp4Width, quality: o.quality, fps: 30 });

  const renderOpts = () => {
    if (o.format === 'gif') {
      opts.replaceChildren(
        field('Width', seg([[480, '480'], [640, '640'], [800, '800'], [1024, '1024'], [0, 'Source']], o.gifWidth, (v) => { o.gifWidth = v; save(); renderSummary(); })),
        field('Frame rate', seg([[10, '10'], [15, '15'], [20, '20'], [24, '24']], o.gifFps, (v) => { o.gifFps = v; save(); })),
        field('Colors', seg([['sharp', 'Sharp'], ['smooth', 'Smooth'], ['small', 'Small file']], o.dither, (v) => { o.dither = v; save(); })));
    } else {
      opts.replaceChildren(
        field('Resolution', seg([[0, 'Source'], [1920, '1080p'], [1280, '720p']], o.mp4Width, (v) => { o.mp4Width = v; save(); renderSummary(); })),
        field('Quality', seg([['high', 'High'], ['balanced', 'Balanced'], ['small', 'Small file']], o.quality, (v) => { o.quality = v; save(); })));
    }
    renderSummary();
  };
  const renderSummary = () => {
    const w = o.format === 'gif' ? (o.gifWidth || 0) : o.mp4Width;
    const s = outputSize(meta.width, meta.height, meta.edits.crop, w);
    summary.textContent = `${s.width} x ${s.height}, ${fmtTime(editedDuration(meta.duration, meta.edits), true)}`;
  };
  const renderList = () => {
    list.replaceChildren(...(meta.exports || []).map((ex) => exportRow(meta, ex, (m) => { meta = m; onMeta(m); renderList(); })));
  };

  async function run() {
    go.disabled = true;
    bar.classList.remove('hidden');
    try {
      const r = await runJob(meta, o.format, options(), (p, cancel) => {
        bar.firstChild.style.width = `${Math.round(p * 100)}%`;
        go.lastChild.textContent = `Exporting ${Math.round(p * 100)}%`;
        cancelBtn.classList.remove('hidden');
        cancelBtn.onclick = cancel;
      });
      meta = await api.get(`/api/recordings/${meta.id}`);
      onMeta(meta);
      renderList();
      toast(`Exported ${r.format.toUpperCase()}, ${fmtBytes(r.size)}`);
    } catch (e) {
      if (e.message !== 'cancelled') toast(`Export failed: ${e.message}`, { error: true, ms: 8000 });
    } finally {
      go.disabled = false;
      go.lastChild.textContent = 'Export';
      bar.classList.add('hidden');
      cancelBtn.classList.add('hidden');
    }
  }

  modal('Export',
    seg([['mp4', 'MP4'], ['gif', 'GIF'], ['webm', 'WebM']], o.format, (v) => { o.format = v; save(); renderOpts(); }, { wide: true }),
    opts, summary, bar, h('div.row', go, cancelBtn), list);
  renderOpts();
  renderList();
}

export async function openShare(meta, onMeta) {
  const info = await api.get('/api/info').catch(() => ({}));
  const body = h('div', { style: { display: 'grid', gap: '12px' } });
  const dlg = modal('Share', body);
  const port = location.port ? `:${location.port}` : '';
  const latestMp4 = () => (meta.exports || []).find((x) => x.format === 'mp4' && sameEdits(x.edits, meta.edits));

  const linkRow = (url) => h('div.link-row',
    h('input.input', { value: url, readOnly: true, onfocus: (e) => e.target.select() }),
    h('button.btn.icon', { 'aria-label': 'Copy link', 'data-tip': 'Copy link', onclick: () => copyText(url) }, icon('copy')),
    h('a.btn.icon', { href: url, target: '_blank', rel: 'noopener', 'aria-label': 'Open', 'data-tip': 'Open' }, icon('globe')));

  const setShared = async (v) => {
    meta = await api.patch(`/api/recordings/${meta.id}`, { shared: v });
    onMeta(meta);
  };

  async function render() {
    const mp4 = latestMp4();
    if (!mp4) {
      const bar = h('div.progress', h('i'));
      body.replaceChildren(h('p.note', 'Preparing an MP4 of the current edit...'), bar);
      try {
        await runJob(meta, 'mp4', { width: 1920, quality: 'balanced', fps: 30 }, (p) => { bar.firstChild.style.width = `${Math.round(p * 100)}%`; });
        meta = await api.get(`/api/recordings/${meta.id}`);
        onMeta(meta);
      } catch (e) {
        body.replaceChildren(h('p.note.warn', `Export failed: ${e.message}`));
        return;
      }
      return render();
    }
    const items = [];
    items.push(h('div.row',
      h('button.btn.primary', { onclick: async () => {
        try { await api.post(`/api/recordings/${meta.id}/copy`, { file: mp4.file }); toast('Video copied. Paste it into Discord, Slack, iMessage or an email.'); } catch (e) { toast(e.message, { error: true }); }
      } }, icon('copy'), 'Copy video file'),
      h('a.btn', { href: `/media/${meta.id}/exports/${encodeURIComponent(mp4.file)}?download` }, icon('download'), 'Download'),
      h('span.note', fmtBytes(mp4.size))));

    items.push(h('div.row', h('strong.grow', 'Share link'), toggle(!!meta.shared, async (v) => { await setShared(v); render(); }, 'Share link')));
    if (meta.shared) {
      items.push(field('This computer', linkRow(`http://localhost${port}/s/${meta.id}`)));
      for (const lan of info.lan || []) items.push(field('Local network', linkRow(`${lan}/s/${meta.id}`)));
      if (info.tunnel) {
        items.push(field('Public', linkRow(`${info.tunnel}/s/${meta.id}`)));
        items.push(h('div.row', h('span.note.grow', 'The public link works while weft is running.'),
          h('button.btn.small', { onclick: async () => { await api.del('/api/tunnel'); info.tunnel = null; render(); } }, 'Turn off')));
      } else if (info.cloudflared) {
        const b = h('button.btn', { onclick: async () => {
          b.disabled = true;
          b.lastChild.textContent = 'Starting tunnel...';
          try { info.tunnel = (await api.post('/api/tunnel')).url; } catch (e) { toast(e.message, { error: true }); }
          render();
        } }, icon('globe'), 'Create public link');
        items.push(b);
      } else {
        items.push(h('p.note', 'Install cloudflared for a public link anyone can open, or start weft with --lan for your local network.'));
      }
    }
    body.replaceChildren(...items);
  }
  dlg.bg.addEventListener('close', () => {});
  render();
}
