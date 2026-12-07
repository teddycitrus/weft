import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { filmstrip, probe, remux, thumbnail, waveform } from './ffmpeg.js';
import { DEFAULT_EDITS, editedDuration, normalizeEdits } from './export.js';
import { newId } from './util.js';

// Library layout: <dataDir>/<id>/meta.json plus the media files for that
// recording. Raw chunks are appended to *.part files while recording, so a
// crash or closed tab never loses what was already captured.
export class Store {
  constructor(dir) {
    this.dir = dir;
    this.trash = path.join(dir, '.trash');
    this.writing = new Map(); // `${id}/${track}` -> { next, pending: Map<seq, Buffer>, chain }
  }

  async init() {
    await fs.mkdir(this.dir, { recursive: true });
    return this;
  }

  recDir(id) {
    if (!/^[a-z0-9]+$/i.test(id)) throw httpError(400, 'bad id');
    return path.join(this.dir, id);
  }

  async create({ title, source = 'screen', tracks = {} } = {}) {
    const id = newId();
    await fs.mkdir(path.join(this.recDir(id), 'exports'), { recursive: true });
    const meta = {
      id,
      title: title || defaultTitle(),
      createdAt: new Date().toISOString(),
      source,
      status: 'recording',
      duration: 0,
      width: 0,
      height: 0,
      tracks: Object.fromEntries(Object.entries(tracks).map(([k, v]) => [k, { mime: v?.mime || '', offset: 0 }])),
      edits: structuredClone(DEFAULT_EDITS),
      exports: [],
      shared: false,
    };
    await this.save(meta);
    return meta;
  }

  async get(id) {
    try {
      return JSON.parse(await fs.readFile(path.join(this.recDir(id), 'meta.json'), 'utf8'));
    } catch (e) {
      if (e.code === 'ENOENT') throw httpError(404, 'recording not found');
      throw e;
    }
  }

  async save(meta) {
    const file = path.join(this.recDir(meta.id), 'meta.json');
    const tmp = `${file}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(meta, null, 2));
    await fs.rename(tmp, file);
    return meta;
  }

  async update(id, patch) {
    const meta = await this.get(id);
    if (typeof patch.title === 'string') meta.title = patch.title.slice(0, 200) || meta.title;
    if (patch.edits) meta.edits = normalizeEdits(patch.edits);
    if (typeof patch.shared === 'boolean') meta.shared = patch.shared;
    if (meta.duration) meta.editedDuration = editedDuration(meta.duration, meta.edits);
    return this.save(meta);
  }

  async list() {
    const out = [];
    let names = [];
    try { names = await fs.readdir(this.dir); } catch { return out; }
    // Read every meta.json at once; entries that are not recordings drop out.
    const metas = await Promise.all(names.filter((n) => !n.startsWith('.')).map((n) => this.get(n).catch(() => null)));
    for (const m of metas) if (m) out.push(m);
    return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  // Appends chunk `seq` of a track. Chunks may arrive out of order or twice
  // (client retries); they are written strictly in sequence exactly once.
  async appendChunk(id, track, seq, buf) {
    if (!/^[a-z]+$/.test(track)) throw httpError(400, 'bad track');
    const key = `${id}/${track}`;
    let w = this.writing.get(key);
    if (!w) {
      w = { next: 0, pending: new Map(), chain: Promise.resolve(), file: path.join(this.recDir(id), `${track}.part`) };
      this.writing.set(key, w);
      if (existsSync(w.file)) {
        // Server restarted mid-recording; continue after what is on disk.
        const st = await fs.stat(path.join(this.recDir(id), `${track}.seq`)).catch(() => null);
        if (st) w.next = Number(await fs.readFile(path.join(this.recDir(id), `${track}.seq`), 'utf8')) || 0;
      }
    }
    if (seq < w.next || w.pending.has(seq)) return { ok: true, duplicate: true };
    w.pending.set(seq, buf);
    w.chain = w.chain.catch(() => {}).then(async () => {
      while (w.pending.has(w.next)) {
        const b = w.pending.get(w.next);
        w.pending.delete(w.next);
        await fs.appendFile(w.file, b);
        w.next++;
        await fs.writeFile(path.join(this.recDir(id), `${track}.seq`), String(w.next));
      }
    });
    await w.chain;
    return { ok: true };
  }

  async flushWrites(id) {
    for (const [key, w] of this.writing) {
      if (key.startsWith(`${id}/`)) {
        await w.chain;
        this.writing.delete(key);
      }
    }
  }

  // Turns raw parts into seekable media, probes them and builds previews.
  async finalize(id, { offsets = {}, recovered = false } = {}) {
    await this.flushWrites(id);
    const meta = await this.get(id);
    const dir = this.recDir(id);
    const files = await fs.readdir(dir);
    for (const f of files) {
      if (!f.endsWith('.part')) continue;
      const track = f.slice(0, -5);
      const part = path.join(dir, f);
      const st = await fs.stat(part);
      if (st.size === 0) { await fs.rm(part); continue; }
      const { file, info } = await remux(part, path.join(dir, track));
      meta.tracks[track] = {
        ...(meta.tracks[track] || {}),
        file: path.basename(file),
        offset: Number(offsets[track]) || meta.tracks[track]?.offset || 0,
        hasVideo: info.hasVideo,
        hasAudio: info.hasAudio,
        width: info.width,
        height: info.height,
        duration: info.duration,
      };
      await fs.rm(part);
      await fs.rm(path.join(dir, `${track}.seq`), { force: true });
    }
    for (const [k, t] of Object.entries(meta.tracks)) if (!t.file) delete meta.tracks[k];
    if (!meta.tracks.screen) {
      meta.status = 'failed';
      meta.error = 'No screen video was captured.';
      return this.save(meta);
    }
    await this.buildPreviews(meta);
    meta.status = 'ready';
    if (recovered) meta.recovered = true;
    return this.save(meta);
  }

  async buildPreviews(meta) {
    const dir = this.recDir(meta.id);
    const s = meta.tracks.screen;
    meta.duration = s.duration;
    meta.width = s.width;
    meta.height = s.height;
    meta.editedDuration = editedDuration(meta.duration, meta.edits);
    const src = path.join(dir, s.file);
    const audioTrack = s.hasAudio ? s.file : Object.values(meta.tracks).find((t) => t.hasAudio)?.file;
    // Independent ffmpeg runs; together they finish in about the time of the filmstrip.
    const [, , wave] = await Promise.all([
      thumbnail(src, path.join(dir, 'thumb.jpg'), Math.min(1, s.duration / 2)).catch(() => {}),
      filmstrip(src, path.join(dir, 'strip.jpg'), s.duration).catch(() => {}),
      audioTrack ? waveform(path.join(dir, audioTrack)).catch(() => []) : [],
    ]);
    meta.waveform = wave;
  }

  // Adds an existing video file (drag and drop, or CLI capture output).
  async importFile(src, { title, source = 'import', move = false } = {}) {
    const info = await probe(src);
    if (!info.hasVideo) throw httpError(400, 'That file has no video stream.');
    const meta = await this.create({ title: title || path.parse(src).name, source });
    const dir = this.recDir(meta.id);
    const ext = path.extname(src) || '.mp4';
    const raw = path.join(dir, `screen.import${ext}`);
    if (move) await fs.rename(src, raw).catch(async () => { await fs.copyFile(src, raw); await fs.rm(src); });
    else await fs.copyFile(src, raw);
    const { file, info: ri } = await remux(raw, path.join(dir, 'screen'));
    if (path.resolve(file) !== path.resolve(raw)) await fs.rm(raw, { force: true });
    meta.tracks = { screen: { file: path.basename(file), offset: 0, hasVideo: true, hasAudio: ri.hasAudio, width: ri.width, height: ri.height, duration: ri.duration } };
    await this.buildPreviews(meta);
    meta.status = 'ready';
    return this.save(meta);
  }

  async remove(id) {
    await fs.mkdir(this.trash, { recursive: true });
    await fs.rename(this.recDir(id), path.join(this.trash, `${id}-${Date.now()}`));
  }

  // Recordings left in "recording" state by a crash get finalized from their parts.
  async recover() {
    const recovered = [];
    for (const m of await this.list()) {
      if (m.status !== 'recording') continue;
      if (this.writing.size && [...this.writing.keys()].some((k) => k.startsWith(`${m.id}/`))) continue;
      try {
        await this.finalize(m.id, { recovered: true });
        recovered.push(m.id);
      } catch (e) {
        const meta = await this.get(m.id);
        meta.status = 'failed';
        meta.error = e.message;
        await this.save(meta);
      }
    }
    return recovered;
  }
}

export function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

function defaultTitle() {
  const d = new Date();
  return `Recording ${d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}, ${d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}`;
}
