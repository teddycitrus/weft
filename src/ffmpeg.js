import { spawn, spawnSync } from 'node:child_process';

let bins = null;

// Locates ffmpeg and ffprobe once. WEFT_FFMPEG / WEFT_FFPROBE override PATH lookup.
export function ffmpegBins() {
  if (bins) return bins;
  const ffmpeg = process.env.WEFT_FFMPEG || 'ffmpeg';
  const ffprobe = process.env.WEFT_FFPROBE || ffmpeg.replace(/ffmpeg(\.exe)?$/i, (m, ext) => `ffprobe${ext || ''}`);
  const ok = spawnSync(ffmpeg, ['-hide_banner', '-version'], { windowsHide: true, encoding: 'utf8' });
  if (ok.error || ok.status !== 0) {
    bins = { ffmpeg, ffprobe, ok: false, version: null };
  } else {
    const version = (ok.stdout.match(/ffmpeg version (\S+)/) || [])[1] || 'unknown';
    bins = { ffmpeg, ffprobe, ok: true, version };
  }
  return bins;
}

export function requireFfmpeg() {
  const b = ffmpegBins();
  if (!b.ok) {
    throw new Error(
      'ffmpeg was not found. Install it (winget install Gyan.FFmpeg, brew install ffmpeg, or apt install ffmpeg) ' +
      'or point WEFT_FFMPEG at the binary.'
    );
  }
  return b;
}

let encoderCache = null;

// Returns the list of encoders this ffmpeg build has, e.g. libx264, h264_nvenc.
export function availableEncoders() {
  if (encoderCache) return encoderCache;
  const { ffmpeg } = requireFfmpeg();
  const r = spawnSync(ffmpeg, ['-hide_banner', '-encoders'], { windowsHide: true, encoding: 'utf8' });
  encoderCache = new Set([...r.stdout.matchAll(/^\s*[VAS][\w.]{5}\s+(\S+)/gm)].map((m) => m[1]));
  return encoderCache;
}

let hwCache;

// Picks a working hardware H.264 encoder for live capture, or null. The probe
// encodes one tiny frame because a listed encoder may lack a driver/GPU.
export function hardwareH264() {
  if (hwCache !== undefined) return hwCache;
  hwCache = null;
  const { ffmpeg } = requireFfmpeg();
  const enc = availableEncoders();
  for (const name of ['h264_nvenc', 'h264_qsv', 'h264_amf', 'h264_videotoolbox']) {
    if (!enc.has(name)) continue;
    const r = spawnSync(ffmpeg, ['-hide_banner', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=320x240:d=0.1',
      '-frames:v', '2', '-c:v', name, '-f', 'null', '-'], { windowsHide: true, encoding: 'utf8', timeout: 15000 });
    if (r.status === 0) { hwCache = name; break; }
  }
  return hwCache;
}

export async function probe(file) {
  const { ffprobe } = requireFfmpeg();
  const out = await new Promise((resolve, reject) => {
    const p = spawn(ffprobe, ['-v', 'error', '-show_entries',
      'format=duration,size:stream=index,codec_type,codec_name,width,height,avg_frame_rate,r_frame_rate,duration',
      '-of', 'json', file], { windowsHide: true });
    let s = '';
    let e = '';
    p.stdout.on('data', (d) => (s += d));
    p.stderr.on('data', (d) => (e += d));
    p.on('error', reject);
    p.on('exit', (code) => (code === 0 ? resolve(s) : reject(new Error(`ffprobe failed: ${e.trim()}`))));
  });
  const j = JSON.parse(out);
  const v = j.streams.find((s) => s.codec_type === 'video');
  const a = j.streams.find((s) => s.codec_type === 'audio');
  let duration = Number(j.format?.duration);
  if (!Number.isFinite(duration)) duration = Number(v?.duration || a?.duration || 0);
  const rate = (r) => {
    if (!r) return 0;
    const [n, d] = r.split('/').map(Number);
    return d ? n / d : n;
  };
  return {
    duration: Number.isFinite(duration) ? duration : 0,
    size: Number(j.format?.size || 0),
    hasVideo: !!v,
    hasAudio: !!a,
    width: v?.width || 0,
    height: v?.height || 0,
    fps: rate(v?.avg_frame_rate) || rate(v?.r_frame_rate) || 0,
    videoCodec: v?.codec_name || null,
    audioCodec: a?.codec_name || null,
  };
}

// Runs ffmpeg with machine-readable progress. onProgress gets 0..1 when
// totalSec is known. Rejects with the tail of stderr on failure.
export function runFfmpeg(args, { totalSec = 0, onProgress, signal, stdin } = {}) {
  const { ffmpeg } = requireFfmpeg();
  const full = ['-hide_banner', '-nostdin', '-y', '-progress', 'pipe:1', '-nostats', '-loglevel', 'error', ...args];
  if (stdin) full.splice(full.indexOf('-nostdin'), 1);
  return new Promise((resolve, reject) => {
    const p = spawn(ffmpeg, full, { windowsHide: true, stdio: [stdin ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
    let err = '';
    let buf = '';
    p.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        const m = line.match(/^out_time_(?:us|ms)=(\d+)/);
        if (m && totalSec > 0 && onProgress) onProgress(Math.min(1, Number(m[1]) / 1e6 / totalSec));
      }
    });
    p.stderr.on('data', (d) => {
      err += d;
      if (err.length > 20000) err = err.slice(-10000);
    });
    const abort = () => p.kill('SIGKILL');
    signal?.addEventListener('abort', abort, { once: true });
    p.on('error', reject);
    p.on('exit', (code) => {
      signal?.removeEventListener('abort', abort);
      if (signal?.aborted) return reject(new Error('cancelled'));
      if (code === 0) { onProgress?.(1); resolve(); }
      else reject(new Error(err.trim().split('\n').slice(-6).join('\n') || `ffmpeg exited with ${code}`));
    });
    if (stdin) stdin(p.stdin);
  });
}

// Remuxes a raw MediaRecorder/capture file without re-encoding so the result
// has a duration, seek index and zero-based timestamps. Picks the container
// from the codec: H.264 goes to MP4, VP8/VP9/AV1 stays WebM.
export async function remux(input, outBase) {
  const info = await probe(input);
  const vc = info.videoCodec;
  const ext = !info.hasVideo ? (info.audioCodec === 'opus' ? 'webm' : 'm4a')
    : (vc === 'h264' || vc === 'hevc') ? 'mp4' : 'webm';
  const out = `${outBase}.${ext}`;
  const args = ['-fflags', '+genpts+igndts', '-i', input, '-map', '0', '-c', 'copy', '-avoid_negative_ts', 'make_zero'];
  if (ext === 'mp4') args.push('-movflags', '+faststart');
  args.push(out);
  try {
    await runFfmpeg(args);
  } catch (e) {
    // Damaged tail (crash mid-write) or an odd codec mix: fall back to a re-encode
    // which tolerates broken packets.
    const safe = `${outBase}.mp4`;
    await runFfmpeg(['-err_detect', 'ignore_err', '-i', input, '-map', '0:v?', '-map', '0:a?',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart', safe]);
    return { file: safe, info: await probe(safe) };
  }
  return { file: out, info: await probe(out) };
}

export async function thumbnail(input, out, atSec, width = 640) {
  await runFfmpeg(['-ss', String(Math.max(0, atSec)), '-i', input, '-frames:v', '1',
    '-vf', `scale=${width}:-2`, '-q:v', '4', out]);
}

// A horizontal strip of evenly spaced frames, used as the timeline filmstrip.
export async function filmstrip(input, out, duration, count = 16, height = 72) {
  const fps = count / Math.max(duration, 0.1);
  await runFfmpeg(['-i', input, '-vf', `fps=${fps.toFixed(6)},scale=-2:${height},tile=${count}x1`,
    '-frames:v', '1', '-q:v', '5', out]);
}

// Peak amplitude per bucket for a waveform, 0..1 values.
export async function waveform(input, buckets = 400) {
  const { ffmpeg } = requireFfmpeg();
  const rate = 2000;
  const pcm = await new Promise((resolve, reject) => {
    const p = spawn(ffmpeg, ['-v', 'error', '-i', input, '-map', '0:a:0', '-ac', '1', '-ar', String(rate),
      '-f', 's16le', 'pipe:1'], { windowsHide: true });
    const chunks = [];
    p.stdout.on('data', (d) => chunks.push(d));
    p.on('error', reject);
    p.on('exit', (code) => (code === 0 ? resolve(Buffer.concat(chunks)) : resolve(Buffer.alloc(0))));
  });
  const samples = Math.floor(pcm.length / 2);
  if (!samples) return [];
  const per = Math.max(1, Math.floor(samples / buckets));
  const out = [];
  for (let b = 0; b < buckets && b * per < samples; b++) {
    let peak = 0;
    for (let i = b * per; i < Math.min(samples, (b + 1) * per); i++) {
      const v = Math.abs(pcm.readInt16LE(i * 2));
      if (v > peak) peak = v;
    }
    out.push(Math.round((peak / 32768) * 100) / 100);
  }
  return out;
}

// A grid of evenly spaced frames from a finished video, for checking a
// recording at a glance (or by an agent) without playing it.
export async function contactSheet(input, out, duration, { cols = 4, rows = 3, width = 400 } = {}) {
  const n = cols * rows;
  const d = Math.max(duration, 0.1);
  await runFfmpeg(['-ss', (d / n / 2).toFixed(3), '-i', input, '-vf',
    // One frame every d/n seconds from the first; fps= can round to n-1 frames.
    `select='isnan(prev_selected_t)+gte(t-prev_selected_t\,${(d / n * 0.98).toFixed(4)})',scale=${width}:-2,tile=${cols}x${rows}:padding=6:margin=6:color=0x1c1b19`,
    '-fps_mode', 'passthrough', '-frames:v', '1', '-q:v', '3', out]);
  return out;
}
