import { spawn, spawnSync } from 'node:child_process';
import { availableEncoders, hardwareH264, requireFfmpeg } from './ffmpeg.js';
import { isMac, isWin } from './util.js';

// Builds ffmpeg input args for native desktop capture.
// target: { display?: number, window?: string, region?: {x,y,w,h} }
export function captureInputArgs({ display = 0, window: win, region, fps = 30, cursor = true, audio = null } = {}) {
  const a = [];
  const filters = [];
  if (isWin) {
    const hasDdagrab = !win && ddagrabWorks(display);
    if (win) {
      a.push('-f', 'gdigrab', '-framerate', String(fps), '-draw_mouse', cursor ? '1' : '0', '-i', `title=${win}`);
    } else if (hasDdagrab) {
      // Desktop Duplication: GPU-side capture, far cheaper than GDI and smooth at 60 fps.
      let src = `ddagrab=output_idx=${display}:framerate=${fps}:draw_mouse=${cursor ? 1 : 0}`;
      if (region) src += `:offset_x=${region.x}:offset_y=${region.y}:video_size=${region.w}x${region.h}`;
      a.push('-f', 'lavfi', '-i', src);
      filters.push('hwdownload', 'format=bgra');
    } else {
      a.push('-f', 'gdigrab', '-framerate', String(fps), '-draw_mouse', cursor ? '1' : '0');
      if (region) a.push('-offset_x', String(region.x), '-offset_y', String(region.y), '-video_size', `${region.w}x${region.h}`);
      a.push('-i', 'desktop');
    }
    if (audio) a.push('-f', 'dshow', '-thread_queue_size', '4096', '-i', `audio=${audio}`);
  } else if (isMac) {
    a.push('-f', 'avfoundation', '-framerate', String(fps), '-capture_cursor', cursor ? '1' : '0', '-capture_mouse_clicks', '1',
      '-i', `${display}:${audio ?? 'none'}`);
    if (region) filters.push(`crop=${region.w}:${region.h}:${region.x}:${region.y}`);
  } else {
    const disp = process.env.DISPLAY || ':0';
    a.push('-f', 'x11grab', '-framerate', String(fps), '-draw_mouse', cursor ? '1' : '0');
    if (region) a.push('-video_size', `${region.w}x${region.h}`);
    a.push('-i', region ? `${disp}+${region.x},${region.y}` : disp);
    if (audio) a.push('-f', 'pulse', '-thread_queue_size', '4096', '-i', audio);
  }
  filters.push('scale=trunc(iw/2)*2:trunc(ih/2)*2', 'format=yuv420p');
  return { input: a, filter: filters.join(','), hasAudio: !!audio && !(isMac && audio === null) };
}

const ddaCache = new Map();

// Desktop Duplication can be unavailable (locked screen, remote session,
// protected content, old drivers). Probe one frame and fall back to GDI.
export function ddagrabWorks(display = 0) {
  if (ddaCache.has(display)) return ddaCache.get(display);
  const { ffmpeg } = requireFfmpeg();
  const r = spawnSync(ffmpeg, ['-hide_banner', '-v', 'error', '-f', 'lavfi', '-i', `ddagrab=output_idx=${display}:framerate=5`,
    '-vf', 'hwdownload,format=bgra', '-frames:v', '1', '-f', 'null', '-'], { windowsHide: true, encoding: 'utf8', timeout: 10000 });
  const ok = r.status === 0;
  ddaCache.set(display, ok);
  return ok;
}

export function encoderArgs(fps) {
  const hw = hardwareH264();
  const v = hw === 'h264_nvenc' ? ['-c:v', hw, '-preset', 'p4', '-rc', 'vbr', '-cq', '20', '-b:v', '0']
    : hw === 'h264_qsv' ? ['-c:v', hw, '-global_quality', '22']
      : hw === 'h264_amf' ? ['-c:v', hw, '-quality', 'speed', '-rc', 'cqp', '-qp_i', '20', '-qp_p', '22']
        : hw === 'h264_videotoolbox' ? ['-c:v', hw, '-q:v', '65']
          : ['-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '20'];
  return [...v, '-g', String(fps * 2), '-r', String(fps)];
}

// Starts a native capture to a Matroska file (still playable if the process dies).
// Returns { stop(), done } where stop() asks ffmpeg to finish cleanly.
export function startCapture(opts, output) {
  const { ffmpeg } = requireFfmpeg();
  const fps = opts.fps || 30;
  const { input, filter, hasAudio } = captureInputArgs(opts);
  const args = ['-hide_banner', '-loglevel', 'error', '-y', ...input, '-map', '0:v'];
  if (hasAudio) args.push('-map', '1:a', '-c:a', availableEncoders().has('libopus') ? 'libopus' : 'aac', '-b:a', '128k');
  args.push('-vf', filter, ...encoderArgs(fps));
  if (opts.duration) args.push('-t', String(opts.duration));
  args.push(output);
  const p = spawn(ffmpeg, args, { windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] });
  let err = '';
  p.stderr.on('data', (d) => (err += d));
  const done = new Promise((resolve, reject) => {
    p.on('error', reject);
    p.on('exit', (code) => {
      // 255 is ffmpeg's normal exit after "q" on some builds.
      if (code === 0 || code === 255) resolve();
      else reject(new Error(err.trim().split('\n').slice(-4).join('\n') || `capture exited with ${code}`));
    });
  });
  const stop = () => {
    try { p.stdin.write('q'); p.stdin.end(); } catch { /* exited */ }
    setTimeout(() => { if (p.exitCode === null) p.kill('SIGINT'); }, 5000).unref();
    return done;
  };
  return { stop, done, process: p };
}

// Lists capture sources: audio devices, and on Windows the open windows and monitors.
export function listDevices() {
  const { ffmpeg } = requireFfmpeg();
  const out = { audio: [], windows: [], displays: [] };
  if (isWin) {
    const r = spawnSync(ffmpeg, ['-hide_banner', '-list_devices', 'true', '-f', 'dshow', '-i', 'dummy'], { windowsHide: true, encoding: 'utf8' });
    for (const m of (r.stderr || '').matchAll(/"([^"]+)"\s+\(audio\)/g)) out.audio.push(m[1]);
    const ps = spawnSync('powershell.exe', ['-NoProfile', '-Command',
      'Get-Process | Where-Object { $_.MainWindowTitle } | ForEach-Object { $_.MainWindowTitle };' +
      'Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Screen]::AllScreens | ForEach-Object { "SCREEN " + $_.Bounds.Width + "x" + $_.Bounds.Height + " " + $_.Primary }'],
    { windowsHide: true, encoding: 'utf8' });
    for (const line of (ps.stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) {
      if (line.startsWith('SCREEN ')) {
        const [, size, primary] = line.split(' ');
        out.displays.push({ index: out.displays.length, size, primary: primary === 'True' });
      } else out.windows.push(line);
    }
  } else if (isMac) {
    const r = spawnSync(ffmpeg, ['-hide_banner', '-f', 'avfoundation', '-list_devices', 'true', '-i', ''], { windowsHide: true, encoding: 'utf8' });
    let section = '';
    for (const line of (r.stderr || '').split('\n')) {
      if (/video devices/i.test(line)) section = 'v';
      else if (/audio devices/i.test(line)) section = 'a';
      const m = line.match(/\[(\d+)\] (.+)$/);
      if (!m) continue;
      if (section === 'a') out.audio.push(`${m[1]}: ${m[2]}`);
      else if (/screen/i.test(m[2])) out.displays.push({ index: Number(m[1]), size: m[2] });
    }
  } else {
    const r = spawnSync('pactl', ['list', 'short', 'sources'], { windowsHide: true, encoding: 'utf8' });
    for (const line of (r.stdout || '').split('\n')) if (line.trim()) out.audio.push(line.split('\t')[1]);
    out.displays.push({ index: 0, size: process.env.DISPLAY || ':0' });
  }
  return out;
}
