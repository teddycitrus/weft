import { api, fmtBytes, fmtDate, fmtTime, h, icon, toast } from './lib.js';
import { mountRecorder } from './recorder.js';
import { mountEditor } from './editor.js';

const app = document.getElementById('app');
let unmount = null;
export let info = {};

async function route() {
  unmount?.();
  unmount = null;
  app.replaceChildren();
  const hash = location.hash.replace(/^#\/?/, '');
  const [view, id] = hash.split('/');
  if (view === 'record') unmount = await mountRecorder(app);
  else if (view === 'edit' && id) unmount = await mountEditor(app, id);
  else unmount = await mountLibrary(app);
}

export function go(path) {
  location.hash = path;
}

async function mountLibrary(root) {
  const fileInput = h('input', { type: 'file', accept: 'video/*,.mkv,.mov,.mp4,.webm', class: 'hidden', onchange: () => upload([...fileInput.files]) });
  const bar = h('header.topbar',
    h('a.brand', { href: '#/' }, 'weft'),
    h('div.spacer'),
    h('button.btn', { onclick: () => fileInput.click(), 'data-tip': 'Or drop a video anywhere' }, icon('import'), 'Import'),
    h('button.btn.rec', { onclick: () => go('/record') }, h('span.dot'), 'New recording'),
    fileInput);
  const body = h('main.library');
  root.append(bar, body);

  let timer;
  const load = async () => {
    const list = await api.get('/api/recordings');
    render(list);
    // Refresh while anything is still processing.
    clearTimeout(timer);
    if (list.some((r) => r.status === 'recording')) timer = setTimeout(load, 3000);
  };

  const render = (list) => {
    if (!list.length) {
      body.replaceChildren(h('div.empty', h('div',
        h('h2', 'No recordings yet'),
        h('button.btn.rec', { onclick: () => go('/record') }, h('span.dot'), 'New recording'),
        h('button.btn', { onclick: () => fileInput.click() }, icon('import'), 'Import a video'))));
      return;
    }
    body.replaceChildren(h('div.grid', list.map(card)));
  };

  const card = (r) => {
    let armed = false;
    const del = h('button.btn.icon.small.danger', {
      'aria-label': 'Delete', 'data-tip': 'Move to trash',
      onclick: async (e) => {
        e.stopPropagation();
        if (!armed) {
          armed = true;
          del.dataset.tip = 'Click again to delete';
          del.style.color = 'var(--rec)';
          setTimeout(() => { armed = false; del.dataset.tip = 'Move to trash'; del.style.color = ''; }, 2500);
          return;
        }
        await api.del(`/api/recordings/${r.id}`);
        toast(`Moved "${r.title}" to trash`);
        load();
      },
    }, icon('trash'));
    const status = r.status !== 'ready' ? r.status : r.recovered ? 'recovered' : null;
    const dur = r.editedDuration ?? r.duration;
    return h('article.card', {
      tabindex: 0,
      onclick: () => r.status === 'ready' && go(`/edit/${r.id}`),
      onkeydown: (e) => { if (e.key === 'Enter' && r.status === 'ready') go(`/edit/${r.id}`); },
      title: r.error || '',
    },
    h('div.thumb', r.status === 'ready' ? h('img', { src: `/media/${r.id}/thumb.jpg`, alt: '', loading: 'lazy' }) : null,
      dur ? h('span.chip.dur', fmtTime(dur)) : null,
      status ? h('span.chip.status', { class: status }, status) : null),
    h('div.info', h('span.name', r.title), h('span.meta', fmtDate(r.createdAt))),
    h('div.actions', del));
  };

  const upload = async (files) => {
    for (const f of files) {
      toast(`Importing ${f.name}...`);
      try {
        const r = await fetch(`/api/import?name=${encodeURIComponent(f.name)}`, { method: 'POST', body: f });
        const d = await r.json();
        if (!r.ok) throw new Error(d.error);
        toast(`Imported ${f.name} (${fmtBytes(f.size)})`);
      } catch (e) {
        toast(`Import failed: ${e.message}`, { error: true });
      }
    }
    load();
  };

  // Drag and drop import.
  let zone = null;
  let depth = 0;
  const onEnter = (e) => {
    if (![...(e.dataTransfer?.types || [])].includes('Files')) return;
    depth++;
    if (!zone) { zone = h('div.dropzone', 'Drop to import'); document.body.append(zone); }
  };
  const onLeave = () => { if (--depth <= 0) { depth = 0; zone?.remove(); zone = null; } };
  const onOver = (e) => e.preventDefault();
  const onDrop = (e) => {
    e.preventDefault();
    depth = 0;
    zone?.remove();
    zone = null;
    const files = [...e.dataTransfer.files].filter((f) => /^video\//.test(f.type) || /\.(mkv|mov|mp4|webm|avi)$/i.test(f.name));
    if (files.length) upload(files);
  };
  window.addEventListener('dragenter', onEnter);
  window.addEventListener('dragleave', onLeave);
  window.addEventListener('dragover', onOver);
  window.addEventListener('drop', onDrop);

  await load().catch((e) => toast(e.message, { error: true }));
  return () => {
    clearTimeout(timer);
    window.removeEventListener('dragenter', onEnter);
    window.removeEventListener('dragleave', onLeave);
    window.removeEventListener('dragover', onOver);
    window.removeEventListener('drop', onDrop);
    zone?.remove();
  };
}

window.addEventListener('hashchange', route);
api.get('/api/info').then((i) => {
  info = i;
  if (!i.ffmpeg) toast('ffmpeg was not found. Install it, then restart weft.', { error: true, ms: 10000 });
}).catch(() => {});
route();
