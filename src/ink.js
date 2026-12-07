import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Native draw-on-screen overlay (Windows). The C# source is compiled on first
// use with the csc.exe that every Windows 10/11 install has, and cached by a
// hash of the source, so there is nothing to install or ship as a binary.
const SOURCE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'ink', 'WeftInk.cs');

function compilerPath() {
  if (process.platform !== 'win32') return null;
  const win = process.env.WINDIR || 'C:\\Windows';
  for (const fw of ['Framework64', 'Framework']) {
    const p = path.join(win, 'Microsoft.NET', fw, 'v4.0.30319', 'csc.exe');
    if (existsSync(p)) return p;
  }
  return null;
}

function cacheDir() {
  const base = process.env.LOCALAPPDATA || os.tmpdir();
  return path.join(base, 'weft');
}

let exeCache;

// Path of the compiled overlay, compiling it first if needed. Null when the
// platform has no native overlay.
export function inkExe() {
  if (exeCache !== undefined) return exeCache;
  if (process.platform !== 'win32') return (exeCache = null);
  const src = readFileSync(SOURCE);
  const hash = createHash('sha1').update(src).digest('hex').slice(0, 12);
  const dir = cacheDir();
  const exe = path.join(dir, `weft-ink-${hash}.exe`);
  if (existsSync(exe)) return (exeCache = exe);
  const csc = compilerPath();
  if (!csc) return (exeCache = null);
  mkdirSync(dir, { recursive: true });
  const tmp = `${exe}.${process.pid}.tmp.exe`;
  const r = spawnSync(csc, ['-nologo', '-optimize+', '-target:winexe', `-out:${tmp}`,
    '-r:System.Windows.Forms.dll', '-r:System.Drawing.dll', SOURCE], { windowsHide: true, encoding: 'utf8' });
  if (r.status !== 0) {
    rmSync(tmp, { force: true });
    throw new Error(`Could not build the drawing overlay: ${(r.stdout || r.stderr || '').trim().split('\n').pop()}`);
  }
  try { renameSync(tmp, exe); } catch { rmSync(tmp, { force: true }); } // another process won the race
  return (exeCache = exe);
}

export function nativeInkSupported() {
  return process.platform === 'win32' && (exeCache ? true : !!compilerPath());
}

// One overlay process. Emits 'state' with { drawing, tool, color, fade, strokes, hotkey }.
export class NativeInk extends EventEmitter {
  constructor() {
    super();
    this.state = null;
    this.proc = null;
  }

  async start() {
    if (this.proc) return this.state;
    const exe = inkExe();
    if (!exe) throw new Error('Drawing on the screen is available on Windows only.');
    const proc = spawn(exe, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    this.proc = proc;
    proc.stdin.on('error', () => {});
    let buf = '';
    const ready = new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('The drawing overlay did not start.')), 10000);
      proc.on('error', (e) => { clearTimeout(t); reject(e); });
      proc.stdout.on('data', (d) => {
        buf += d;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          if (line.startsWith('state ')) {
            try { this.state = JSON.parse(line.slice(6)); } catch { continue; }
            clearTimeout(t);
            resolve();
            this.emit('state', this.state);
          } else if (line.startsWith('error ')) this.emit('error', new Error(line.slice(6)));
        }
      });
    });
    proc.on('exit', () => {
      if (this.proc === proc) this.proc = null;
      this.state = null;
      this.emit('exit');
    });
    await ready;
    return this.state;
  }

  // Sends one protocol line and resolves with the state that follows it.
  command(line) {
    if (!this.proc) return Promise.resolve(null);
    return new Promise((resolve) => {
      const t = setTimeout(() => { this.off('state', on); resolve(this.state); }, 1500);
      const on = (s) => { clearTimeout(t); this.off('state', on); resolve(s); };
      this.on('state', on);
      this.proc.stdin.write(`${String(line).replace(/[\r\n]+/g, ' ')}\n`);
    });
  }

  async stop() {
    const p = this.proc;
    if (!p) return;
    this.proc = null;
    p.stdin.end();
    await new Promise((resolve) => {
      const t = setTimeout(() => { try { p.kill(); } catch { /* gone */ } resolve(); }, 2000);
      p.once('exit', () => { clearTimeout(t); resolve(); });
    });
  }
}
