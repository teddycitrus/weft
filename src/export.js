// Builds ffmpeg arguments for an edited export. Kept pure so it can be unit
// tested without running ffmpeg.

export const DEFAULT_EDITS = Object.freeze({
  trim: null, // [in, out] seconds on the source timeline, null = whole thing
  cuts: [], // [[a, b], ...] ranges removed from the middle
  crop: null, // { x, y, w, h } as fractions of the source frame
  speed: 1,
  mute: false,
  camera: { visible: true, cx: 0.88, cy: 0.82, size: 0.18, shape: 'circle', mirror: false },
});

export function normalizeEdits(edits = {}) {
  const e = { ...DEFAULT_EDITS, ...edits };
  e.camera = { ...DEFAULT_EDITS.camera, ...(edits.camera || {}) };
  e.cuts = Array.isArray(e.cuts) ? e.cuts : [];
  e.speed = clampNum(e.speed, 0.25, 4, 1);
  if (e.crop) {
    const c = e.crop;
    const x = clampNum(c.x, 0, 1, 0);
    const y = clampNum(c.y, 0, 1, 0);
    const w = clampNum(c.w, 0.02, 1 - x, 1 - x);
    const h = clampNum(c.h, 0.02, 1 - y, 1 - y);
    e.crop = (x === 0 && y === 0 && w >= 0.999 && h >= 0.999) ? null : { x, y, w, h };
  }
  return e;
}

function clampNum(v, lo, hi, d) {
  const n = Number(v);
  if (!Number.isFinite(n)) return d;
  return Math.min(hi, Math.max(lo, n));
}

// Ranges of the source timeline that survive trimming and cuts, sorted and merged.
export function keepRanges(duration, trim, cuts = []) {
  let start = 0;
  let end = duration;
  if (trim) {
    start = Math.max(0, Math.min(duration, trim[0] ?? 0));
    end = Math.max(start, Math.min(duration, trim[1] ?? duration));
  }
  let ranges = [[start, end]];
  const sorted = cuts
    .map(([a, b]) => [Math.min(a, b), Math.max(a, b)])
    .filter(([a, b]) => b - a > 0.001)
    .sort((p, q) => p[0] - q[0]);
  for (const [a, b] of sorted) {
    const next = [];
    for (const [s, t] of ranges) {
      if (b <= s || a >= t) next.push([s, t]);
      else {
        if (a > s) next.push([s, a]);
        if (b < t) next.push([b, t]);
      }
    }
    ranges = next;
  }
  return ranges.filter(([s, t]) => t - s >= 0.05).map(([s, t]) => [round3(s), round3(t)]);
}

const round3 = (n) => Math.round(n * 1000) / 1000;
const even = (n) => Math.max(2, Math.round(n / 2) * 2);

export function editedDuration(duration, edits) {
  const e = normalizeEdits(edits);
  const total = keepRanges(duration, e.trim, e.cuts).reduce((s, [a, b]) => s + (b - a), 0);
  return total / e.speed;
}

// Output frame size after crop and the max width limit, rounded to even numbers
// so yuv420p encoders never reject it.
export function outputSize(srcW, srcH, crop, maxWidth = 0) {
  let w = srcW * (crop ? crop.w : 1);
  let h = srcH * (crop ? crop.h : 1);
  if (maxWidth && w > maxWidth) {
    h = (h * maxWidth) / w;
    w = maxWidth;
  }
  return { width: even(w), height: even(h) };
}

function cameraMask(shape) {
  if (shape === 'square') return null;
  if (shape === 'rounded') {
    const r = 'W*0.22';
    const d = `hypot(max(abs(X-W/2)-(W/2-${r}),0),max(abs(Y-H/2)-(H/2-${r}),0))`;
    return `clip(255*(${r}-${d}),0,255)`;
  }
  return 'clip(255*(W/2-hypot(X-W/2+0.5,Y-H/2+0.5)),0,255)';
}

function atempoChain(speed) {
  const parts = [];
  let s = speed;
  while (s > 2) { parts.push('atempo=2'); s /= 2; }
  while (s < 0.5) { parts.push('atempo=0.5'); s /= 0.5; }
  parts.push(`atempo=${s.toFixed(4)}`);
  return parts.join(',');
}

const QUALITY = {
  mp4: { high: ['medium', 18], balanced: ['veryfast', 22], small: ['medium', 28] },
  webm: { high: 28, balanced: 33, small: 40 },
};

// Frame memory a one-pass GIF may buffer before switching to two passes.
// Below it one pass is about 10% faster; above it memory grows without bound.
export const GIF_BUFFER_LIMIT = 1024 ** 3;

/**
 * @param {object} p
 * @param {{path:string,width:number,height:number,duration:number,hasAudio:boolean}} p.screen
 * @param {{path:string,offset:number,hasVideo:boolean,hasAudio:boolean}|null} p.camera
 * @param {object} p.edits
 * @param {'mp4'|'webm'|'gif'} p.format
 * @param {{width?:number,fps?:number,quality?:string,dither?:string}} p.options
 * @param {string} p.output
 */
export function buildExportArgs({ screen, camera = null, edits, format = 'mp4', options = {}, output }) {
  const e = normalizeEdits(edits);
  const isGif = format === 'gif';
  const fps = Math.round(clampNum(options.fps, 1, 60, isGif ? 15 : 30));
  const maxW = Number(options.width) || (isGif ? 800 : 0);
  const { width: W, height: H } = outputSize(screen.width, screen.height, e.crop, maxW);
  const ranges = keepRanges(screen.duration, e.trim, e.cuts);
  if (!ranges.length) throw new Error('Nothing left to export: every part of the video was cut.');

  const inputs = ['-i', screen.path];
  const g = [];

  // Base: constant frame rate first so variable-rate screen captures (static
  // screens send few frames) never cause stutter or audio drift.
  let base = `[0:v]fps=${fps}`;
  if (e.crop) {
    const { x, y, w, h } = e.crop;
    base += `,crop=w=trunc(iw*${w.toFixed(5)}/2)*2:h=trunc(ih*${h.toFixed(5)}/2)*2:x=trunc(iw*${x.toFixed(5)}):y=trunc(ih*${y.toFixed(5)})`;
  }
  // Fit + pad keeps the output size fixed even if the captured window was
  // resized mid-recording.
  base += `,scale=${W}:${H}:force_original_aspect_ratio=decrease:flags=lanczos,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1`;
  g.push(`${base}[base]`);
  let vLabel = 'base';

  const useCamVideo = camera && camera.hasVideo && e.camera.visible;
  const useCamAudio = camera && camera.hasAudio;
  if (camera && (useCamVideo || useCamAudio)) inputs.push('-i', camera.path);
  const off = camera ? Number(camera.offset) || 0 : 0;

  if (useCamVideo) {
    const S = even(e.camera.size * W);
    const X = Math.round(Math.min(W - S, Math.max(0, e.camera.cx * W - S / 2)));
    const Y = Math.round(Math.min(H - S, Math.max(0, e.camera.cy * H - S / 2)));
    const shift = off >= 0 ? `setpts=PTS-STARTPTS+${off.toFixed(3)}/TB` : `trim=start=${(-off).toFixed(3)},setpts=PTS-STARTPTS`;
    let cam = `[1:v]${shift},fps=${fps},crop=min(iw\\,ih):min(iw\\,ih),scale=${S}:${S}:flags=lanczos`;
    if (e.camera.mirror) cam += ',hflip';
    const mask = cameraMask(e.camera.shape);
    if (mask) {
      // The shape never changes, so the mask is rendered once as a single
      // frame; alphamerge repeats it for every camera frame. Evaluating the
      // expression per pixel per frame cost about 4x the rest of the export.
      g.push(`color=c=black:s=${S}x${S}:r=${fps}:d=${(1 / fps).toFixed(4)},format=gray,geq=lum='${mask}'[cmask]`);
      g.push(`${cam}[camv]`);
      g.push('[camv][cmask]alphamerge[cam]');
    } else g.push(`${cam}[cam]`);
    g.push(`[${vLabel}][cam]overlay=${X}:${Y}:eof_action=pass:format=auto[ov]`);
    vLabel = 'ov';
  }

  // Audio: mix screen/system audio with the mic track, aligned by offset.
  const audioParts = [];
  if (!e.mute && !isGif) {
    if (screen.hasAudio) {
      g.push('[0:a]aresample=async=1:first_pts=0[a0]');
      audioParts.push('a0');
    }
    if (useCamAudio) {
      const shift = off >= 0 ? `adelay=${Math.round(off * 1000)}:all=1` : `atrim=start=${(-off).toFixed(3)},asetpts=PTS-STARTPTS`;
      g.push(`[1:a]aresample=async=1:first_pts=0,${shift}[a1]`);
      audioParts.push('a1');
    }
  }
  let aLabel = null;
  if (audioParts.length === 1) aLabel = audioParts[0];
  else if (audioParts.length === 2) {
    g.push('[a0][a1]amix=inputs=2:duration=first:normalize=0[amix]');
    aLabel = 'amix';
  }

  // Trimming and cuts. One range = plain trim; several = split + concat.
  const full = ranges.length === 1 && ranges[0][0] <= 0.001 && ranges[0][1] >= screen.duration - 0.001;
  if (!full) {
    if (ranges.length === 1) {
      const [a, b] = ranges[0];
      g.push(`[${vLabel}]trim=start=${a}:end=${b},setpts=PTS-STARTPTS[vt]`);
      vLabel = 'vt';
      if (aLabel) {
        g.push(`[${aLabel}]atrim=start=${a}:end=${b},asetpts=PTS-STARTPTS[at]`);
        aLabel = 'at';
      }
    } else {
      const n = ranges.length;
      g.push(`[${vLabel}]split=${n}${ranges.map((_, i) => `[vs${i}]`).join('')}`);
      if (aLabel) g.push(`[${aLabel}]asplit=${n}${ranges.map((_, i) => `[as${i}]`).join('')}`);
      let cat = '';
      ranges.forEach(([a, b], i) => {
        g.push(`[vs${i}]trim=start=${a}:end=${b},setpts=PTS-STARTPTS[vp${i}]`);
        cat += `[vp${i}]`;
        if (aLabel) {
          g.push(`[as${i}]atrim=start=${a}:end=${b},asetpts=PTS-STARTPTS[ap${i}]`);
          cat += `[ap${i}]`;
        }
      });
      g.push(`${cat}concat=n=${n}:v=1:a=${aLabel ? 1 : 0}[vc]${aLabel ? '[ac]' : ''}`);
      vLabel = 'vc';
      if (aLabel) aLabel = 'ac';
    }
  }

  if (e.speed !== 1) {
    g.push(`[${vLabel}]setpts=PTS/${e.speed},fps=${fps}[vsp]`);
    vLabel = 'vsp';
    if (aLabel) {
      g.push(`[${aLabel}]${atempoChain(e.speed)}[asp]`);
      aLabel = 'asp';
    }
  }

  const args = [...inputs];
  if (isGif) {
    // sharp: ordered dither, 256 colors (UI and text). smooth: error diffusion
    // for gradients and video. small: 128 colors, coarser dither, much smaller.
    const mode = ['smooth', 'small'].includes(options.dither) ? options.dither : 'sharp';
    const dither = mode === 'smooth' ? 'sierra2_4a' : mode === 'small' ? 'bayer:bayer_scale=5' : 'bayer:bayer_scale=4';
    // Drop repeated frames (static screens) so they cost nothing; GIF frames
    // carry their own delay. Capped at one second so timing stays exact.
    const decimate = `[${vLabel}]mpdecimate=max=${fps}`;
    const palettegen = `palettegen=max_colors=${mode === 'small' ? 128 : 256}:stats_mode=${mode === 'small' ? 'diff' : 'full'}`;
    const paletteuse = `paletteuse=dither=${dither}:diff_mode=rectangle[vout]`;
    const gifOut = ['-map', '[vout]', '-fps_mode', 'vfr', '-loop', '0', '-f', 'gif', output];
    // palettegen only emits at the end, so a single pass holds every frame
    // in memory (4 bytes a pixel). Past GIF_BUFFER_LIMIT, write the palette
    // in a first pass instead: same bytes out, memory stays flat.
    const buffered = W * H * 4 * fps * editedDuration(screen.duration, e);
    if (buffered > GIF_BUFFER_LIMIT) {
      const palette = `${output}.palette.png`;
      const prepass = [...inputs, '-filter_complex', [...g, `${decimate},${palettegen}[pal]`].join(';'),
        '-map', '[pal]', '-frames:v', '1', '-update', '1', palette];
      const nIn = inputs.filter((x) => x === '-i').length;
      args.push('-i', palette, '-filter_complex', [...g, `${decimate}[g2]`, `[g2][${nIn}:v]${paletteuse}`].join(';'), ...gifOut);
      return { format, args, prepass, temp: [palette], width: W, height: H, fps, duration: editedDuration(screen.duration, e) };
    }
    g.push(`${decimate},split[g1][g2]`);
    g.push(`[g1]${palettegen}[pal]`);
    g.push(`[g2][pal]${paletteuse}`);
    args.push('-filter_complex', g.join(';'), ...gifOut);
  } else {
    g.push(`[${vLabel}]format=yuv420p[vout]`);
    args.push('-filter_complex', g.join(';'), '-map', '[vout]');
    if (aLabel) args.push('-map', `[${aLabel}]`);
    const q = options.quality in QUALITY.mp4 ? options.quality : 'balanced';
    if (format === 'webm') {
      args.push('-c:v', 'libvpx-vp9', '-crf', String(QUALITY.webm[q]), '-b:v', '0', '-row-mt', '1',
        '-deadline', 'good', '-cpu-used', '4', '-r', String(fps));
      if (aLabel) args.push('-c:a', 'libopus', '-b:a', '128k');
    } else {
      const [preset, crf] = QUALITY.mp4[q];
      args.push('-c:v', 'libx264', '-preset', preset, '-crf', String(crf), '-r', String(fps),
        '-profile:v', 'high', '-g', String(fps * 4));
      if (aLabel) args.push('-c:a', 'aac', '-b:a', '160k', '-ac', '2');
      args.push('-movflags', '+faststart');
    }
    args.push(output);
  }
  return { format, args, width: W, height: H, fps, duration: editedDuration(screen.duration, e) };
}
