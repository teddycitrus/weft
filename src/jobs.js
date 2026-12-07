import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import { buildExportArgs } from './export.js';
import { runFfmpeg } from './ffmpeg.js';
import { padGifEnd } from './gif.js';
import { newId, slugify } from './util.js';

// Runs the ffmpeg passes from buildExportArgs. A palette pre-pass, when there
// is one, reports the first half of the progress.
export async function runExport(built, { onProgress, signal } = {}) {
  const totalSec = built.duration;
  try {
    if (built.prepass) {
      await runFfmpeg(built.prepass, { totalSec, signal, onProgress: onProgress && ((f) => onProgress(f / 2)) });
      await runFfmpeg(built.args, { totalSec, signal, onProgress: onProgress && ((f) => onProgress(0.5 + f / 2)) });
    } else await runFfmpeg(built.args, { totalSec, signal, onProgress });
    if (built.format === 'gif') await padGifEnd(built.args[built.args.length - 1], built.duration);
  } finally {
    for (const f of built.temp || []) await fs.rm(f, { force: true });
  }
}

// Export jobs run one at a time so a GIF render never starves a live recording.
export class Jobs extends EventEmitter {
  constructor(store) {
    super();
    this.store = store;
    this.jobs = new Map();
    this.queue = Promise.resolve();
  }

  get(id) {
    return this.jobs.get(id);
  }

  start(recId, format, options = {}) {
    const job = { id: newId(), recId, format, options, state: 'queued', progress: 0, error: null, result: null, ctrl: new AbortController() };
    this.jobs.set(job.id, job);
    this.queue = this.queue.then(() => this.run(job)).catch(() => {});
    return job;
  }

  cancel(id) {
    const job = this.jobs.get(id);
    if (job) job.ctrl.abort();
  }

  emitJob(job) {
    this.emit(`job:${job.id}`, publicJob(job));
  }

  async run(job) {
    if (job.ctrl.signal.aborted) {
      job.state = 'cancelled';
      return this.emitJob(job);
    }
    job.state = 'running';
    this.emitJob(job);
    const tmp = { file: null };
    try {
      const result = await exportRecording(this.store, job.recId, job.format, job.options, {
        signal: job.ctrl.signal,
        onTmp: (f) => (tmp.file = f),
        onProgress: (p) => {
          job.progress = p;
          this.emitJob(job);
        },
      });
      job.state = 'done';
      job.progress = 1;
      job.result = result;
    } catch (e) {
      if (tmp.file) await fs.rm(tmp.file, { force: true });
      job.state = job.ctrl.signal.aborted ? 'cancelled' : 'error';
      job.error = e.message;
    }
    this.emitJob(job);
    setTimeout(() => this.jobs.delete(job.id), 10 * 60 * 1000).unref();
  }
}

export function publicJob(j) {
  return { id: j.id, recId: j.recId, format: j.format, state: j.state, progress: j.progress, error: j.error, result: j.result };
}

export async function exportRecording(store, recId, format, options = {}, { signal, onProgress, onTmp, output } = {}) {
  const meta = await store.get(recId);
  if (meta.status !== 'ready') throw new Error('Recording is not ready yet.');
  const dir = store.recDir(recId);
  const s = meta.tracks.screen;
  const cam = meta.tracks.camera || meta.tracks.voice || null;
  const ext = format === 'gif' ? 'gif' : format === 'webm' ? 'webm' : 'mp4';
  const name = `${slugify(meta.title)}-${Date.now().toString(36)}.${ext}`;
  const final = output || path.join(dir, 'exports', name);
  const tmpFile = `${final}.tmp.${ext}`;
  onTmp?.(tmpFile);
  const built = buildExportArgs({
    screen: { path: path.join(dir, s.file), width: s.width, height: s.height, duration: s.duration, hasAudio: s.hasAudio },
    camera: cam ? { path: path.join(dir, cam.file), offset: cam.offset || 0, hasVideo: cam.hasVideo, hasAudio: cam.hasAudio } : null,
    edits: meta.edits,
    format: ext,
    options,
    output: tmpFile,
  });
  await fs.mkdir(path.dirname(final), { recursive: true });
  await runExport(built, { onProgress, signal });
  const { duration, width, height } = built;
  // Write to a temp name and rename on success, so a failed or cancelled
  // export never leaves a half-written file that looks valid.
  await fs.rename(tmpFile, final);
  const st = await fs.stat(final);
  const entry = { file: output ? final : path.basename(final), format: ext, edits: meta.edits, size: st.size, width, height, duration, options, createdAt: new Date().toISOString() };
  if (!output) {
    const fresh = await store.get(recId);
    fresh.exports = [entry, ...(fresh.exports || [])].slice(0, 30);
    await store.save(fresh);
  }
  return { ...entry, path: final };
}
