import { parseDuration, parseSize, sleep } from './util.js';

// A .weft script is one command per line. Arguments are separated by spaces;
// wrap text containing spaces in double quotes. Lines starting with # are comments.
//
//   viewport 1280x720 [@2x]      set the recorded page size (before goto)
//   goto <url>                   open a page; recording starts after the first load
//   wait <duration>              pause: 500ms, 1.5s, 2
//   wait-for <selector> [timeout]
//   move <selector | x,y>        glide the cursor there
//   click <selector | x,y>       glide and click
//   type <selector> "text"       click a field and type into it
//   type "text"                  type into whatever has focus
//   press <key>                  Enter, Tab, Escape, ArrowDown, Ctrl+A ...
//   scroll <pixels | selector>   smooth wheel scroll (negative goes up)
//   drag <from> <to>             press, glide and release
//   hover <selector>             alias for move
//   caption "text" [duration]    show a caption; caption off hides it
//   eval "js"                    run JavaScript in the page
//
// Selectors are CSS, or text=Something to match visible text.
export function tokenize(line) {
  const out = [];
  let i = 0;
  while (i < line.length) {
    if (/\s/.test(line[i])) { i++; continue; }
    if (line[i] === '"' || line[i] === "'") {
      const q = line[i++];
      let s = '';
      while (i < line.length && line[i] !== q) {
        if (line[i] === '\\' && i + 1 < line.length) { s += line[i + 1]; i += 2; } else s += line[i++];
      }
      if (line[i] !== q) throw new Error('unclosed quote');
      i++;
      out.push(s);
    } else {
      let s = '';
      while (i < line.length && !/\s/.test(line[i])) {
        if (line[i] === '"' || line[i] === "'") {
          // Quotes glued inside a token: text="Sign in" drops them, CSS like
          // [aria-label="Sign in"] keeps them.
          const q = line[i++];
          let inner = '';
          while (i < line.length && line[i] !== q) inner += line[i++];
          if (line[i] !== q) throw new Error('unclosed quote');
          i++;
          s += s === 'text=' ? inner : `${q}${inner}${q}`;
        } else s += line[i++];
      }
      out.push(s);
    }
  }
  return out;
}

const COMMANDS = {
  viewport: [1, 2], goto: [1, 1], wait: [1, 1], 'wait-for': [1, 2], move: [1, 1], hover: [1, 1],
  click: [1, 1], type: [1, 2], press: [1, 1], scroll: [1, 1], drag: [2, 2], caption: [1, 2], eval: [1, 1],
};

export function parseScript(text) {
  const cmds = [];
  text.split(/\r?\n/).forEach((raw, idx) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    let toks;
    try { toks = tokenize(line); } catch (e) { throw new Error(`line ${idx + 1}: ${e.message}`); }
    const [cmd, ...args] = toks;
    const name = cmd.toLowerCase();
    const spec = COMMANDS[name];
    if (!spec) throw new Error(`line ${idx + 1}: unknown command "${cmd}"`);
    if (args.length < spec[0] || args.length > spec[1]) {
      throw new Error(`line ${idx + 1}: ${name} takes ${spec[0] === spec[1] ? spec[0] : `${spec[0]}-${spec[1]}`} argument(s)`);
    }
    if (name === 'wait') parseDuration(args[0]);
    if (name === 'viewport') parseSize(args[0]);
    cmds.push({ cmd: name, args, line: idx + 1 });
  });
  return cmds;
}

export function scriptSettings(cmds) {
  const v = cmds.find((c) => c.cmd === 'viewport');
  const size = v ? parseSize(v.args[0]) : { width: 1280, height: 720 };
  const scale = v?.args[1] ? Number(v.args[1].replace(/[@x]/g, '')) || 1 : 1;
  return { ...size, scale };
}

const KEYS = {
  Enter: [13, 'Enter', '\r'], Tab: [9, 'Tab', '\t'], Escape: [27, 'Escape'], Backspace: [8, 'Backspace'],
  Delete: [46, 'Delete'], ArrowUp: [38, 'ArrowUp'], ArrowDown: [40, 'ArrowDown'], ArrowLeft: [37, 'ArrowLeft'],
  ArrowRight: [39, 'ArrowRight'], Home: [36, 'Home'], End: [35, 'End'], PageUp: [33, 'PageUp'], PageDown: [34, 'PageDown'],
  Space: [32, 'Space', ' '],
};

const easeInOut = (t) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);

// Drives a page like a person would: the cursor glides with easing, clicks
// land on element centers, typing has a natural rhythm.
export class ScriptRunner {
  constructor(page, { log = () => {} } = {}) {
    this.page = page;
    this.x = 40;
    this.y = 40;
    this.buttons = 0;
    this.log = log;
  }

  async point(target) {
    const m = String(target).match(/^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/);
    if (m) return { x: Number(m[1]), y: Number(m[2]) };
    const found = await this.page.evaluate(`(async () => {
      const sel = ${JSON.stringify(target)};
      const visible = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
      let el = null;
      if (sel.startsWith('text=')) {
        const want = sel.slice(5).trim().toLowerCase();
        const all = [...document.querySelectorAll('body *')].filter((e) => !['SCRIPT','STYLE','WEFT-OVERLAY'].includes(e.tagName));
        const hits = all.filter((e) => visible(e) && (e.innerText || e.value || e.getAttribute('aria-label') || '').trim().toLowerCase().includes(want));
        // Exact text before partial, then the deepest (fewest descendants) element.
        const exact = (e) => ((e.innerText || e.value || '').trim().toLowerCase() === want ? 0 : 1);
        hits.sort((a, b) => (exact(a) - exact(b)) || (a.querySelectorAll('*').length - b.querySelectorAll('*').length));
        el = hits[0];
      } else {
        el = [...document.querySelectorAll(sel)].find(visible) || document.querySelector(sel);
      }
      if (!el) return null;
      const r0 = el.getBoundingClientRect();
      if (r0.top < 0 || r0.bottom > innerHeight || r0.left < 0 || r0.right > innerWidth) {
        el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'smooth' });
        await new Promise((res) => setTimeout(res, 700));
      }
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    if (!found) throw new Error(`nothing matches ${target}`);
    return found;
  }

  async mouse(type, x, y, extra = {}) {
    await this.page.send('Input.dispatchMouseEvent', { type, x, y, button: extra.button || 'none', buttons: this.buttons, clickCount: extra.clickCount || 0, ...extra });
  }

  async glide(x, y, ms) {
    const dx = x - this.x;
    const dy = y - this.y;
    const dist = Math.hypot(dx, dy);
    const dur = ms ?? Math.min(900, Math.max(250, dist * 1.1));
    const steps = Math.max(2, Math.round(dur / 16));
    const sx = this.x;
    const sy = this.y;
    // Slight arc looks more like a hand than a straight line.
    const bend = Math.min(60, dist * 0.12);
    const nx = dist ? -dy / dist : 0;
    const ny = dist ? dx / dist : 0;
    for (let i = 1; i <= steps; i++) {
      const t = easeInOut(i / steps);
      const arc = Math.sin(Math.PI * t) * bend;
      const px = sx + dx * t + nx * arc;
      const py = sy + dy * t + ny * arc;
      await this.mouse('mouseMoved', px, py, this.buttons ? { button: 'left' } : {});
      await sleep(dur / steps);
    }
    this.x = x;
    this.y = y;
  }

  async click(target) {
    const p = await this.point(target);
    await this.glide(p.x, p.y);
    await sleep(120);
    this.buttons = 1;
    await this.mouse('mousePressed', p.x, p.y, { button: 'left', clickCount: 1 });
    await sleep(70);
    this.buttons = 0;
    await this.mouse('mouseReleased', p.x, p.y, { button: 'left', clickCount: 1 });
    await sleep(250);
  }

  async typeText(text) {
    let seed = 7;
    for (const ch of text) {
      await this.page.send('Input.dispatchKeyEvent', { type: 'keyDown', text: ch, unmodifiedText: ch, key: ch });
      await this.page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: ch });
      seed = (seed * 9301 + 49297) % 233280;
      await sleep(45 + (seed / 233280) * 70);
    }
  }

  async press(combo) {
    const parts = combo.split('+');
    const keyName = parts.pop();
    let modifiers = 0;
    for (const m of parts) modifiers |= { Alt: 1, Ctrl: 2, Control: 2, Meta: 4, Cmd: 4, Shift: 8 }[m] || 0;
    const known = KEYS[keyName];
    const key = known ? known[1] : keyName;
    const code = known ? known[0] : keyName.toUpperCase().charCodeAt(0);
    const text = known ? known[2] : (modifiers & 6 ? undefined : keyName);
    await this.page.send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', key, code: known ? key : `Key${keyName.toUpperCase()}`, windowsVirtualKeyCode: code, modifiers, text });
    await this.page.send('Input.dispatchKeyEvent', { type: 'keyUp', key, windowsVirtualKeyCode: code, modifiers });
    await sleep(200);
  }

  async scroll(arg) {
    let dy = Number(arg);
    if (!Number.isFinite(dy)) {
      const p = await this.page.evaluate(`(() => { const el = document.querySelector(${JSON.stringify(arg)}); return el ? el.getBoundingClientRect().top - innerHeight * 0.2 : null; })()`);
      if (p === null) throw new Error(`nothing matches ${arg}`);
      dy = p;
    }
    const steps = Math.max(6, Math.min(40, Math.round(Math.abs(dy) / 40)));
    let done = 0;
    for (let i = 1; i <= steps; i++) {
      const want = Math.round(dy * easeInOut(i / steps));
      await this.mouse('mouseWheel', this.x, this.y, { deltaX: 0, deltaY: want - done });
      done = want;
      await sleep(16);
    }
    await sleep(300);
  }

  async run(c) {
    const [a, b] = c.args;
    switch (c.cmd) {
      case 'viewport': return;
      case 'goto': return this.page.navigate(a);
      case 'wait': return sleep(parseDuration(a));
      case 'wait-for': {
        const until = Date.now() + parseDuration(b, 15000);
        while (Date.now() < until) {
          if (await this.page.evaluate(`!!document.querySelector(${JSON.stringify(a)})`).catch(() => false)) return;
          await sleep(100);
        }
        throw new Error(`timed out waiting for ${a}`);
      }
      case 'move':
      case 'hover': {
        const p = await this.point(a);
        return this.glide(p.x, p.y);
      }
      case 'click': return this.click(a);
      case 'type':
        if (b !== undefined) {
          await this.click(a);
          return this.typeText(b);
        }
        return this.typeText(a);
      case 'press': return this.press(a);
      case 'scroll': return this.scroll(a);
      case 'drag': {
        const p1 = await this.point(a);
        const p2 = await this.point(b);
        await this.glide(p1.x, p1.y);
        this.buttons = 1;
        await this.mouse('mousePressed', p1.x, p1.y, { button: 'left', clickCount: 1 });
        await this.glide(p2.x, p2.y, 900);
        this.buttons = 0;
        await this.mouse('mouseReleased', p2.x, p2.y, { button: 'left', clickCount: 1 });
        return sleep(200);
      }
      case 'caption':
        if (a === 'off') return this.page.evaluate('window.__weft && window.__weft.caption("")');
        return this.page.evaluate(`window.__weft && window.__weft.caption(${JSON.stringify(a)}, ${b ? parseDuration(b) : 0})`);
      case 'eval': return this.page.evaluate(a);
      default: throw new Error(`unknown command ${c.cmd}`);
    }
  }
}
