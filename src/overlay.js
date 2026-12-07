// Injected into recorded pages. The screencast never contains the OS cursor,
// so this draws one that follows real mouse events, plus click ripples,
// captions, key badges and drawing. It lives in a closed shadow root at max
// z-index and re-attaches itself if the page replaces <html> children.
//
// Drawing speaks the same line protocol as the native Windows overlay
// (src/ink/WeftInk.cs): mode on|off|toggle, tool pen|highlighter|arrow|box,
// color #rrggbb, fade <seconds>, undo, clear, state. Ctrl+Shift+D toggles it.
export const INK_PALETTE = ['#e5484d', '#ffd60a', '#3b82f6', '#22c55e', '#ffffff'];

export const OVERLAY_SOURCE = String.raw`(() => {
  if (window.__weft) return;
  const opts = window.__weftOptions || {};
  const PALETTE = ${JSON.stringify(INK_PALETTE)};
  const host = document.createElement('weft-overlay');
  host.style.cssText = 'all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483647;';
  const root = host.attachShadow({ mode: 'closed' });
  root.innerHTML = '<style>' +
    ':host{all:initial}' +
    'canvas{position:fixed;left:0;top:0;width:100vw;height:100vh;pointer-events:none;transition:opacity .4s}' +
    'canvas.on{pointer-events:auto;cursor:crosshair}canvas.fade{opacity:0}' +
    '.c{position:fixed;left:0;top:0;width:24px;height:24px;transform:translate(-100px,-100px);will-change:transform;filter:drop-shadow(0 1px 2px rgba(0,0,0,.45));transition:opacity .2s}' +
    '.c.hide{opacity:0}.c .pen{display:none}.c.ink .arrow{display:none}.c.ink .pen{display:inline}' +
    '.r{position:fixed;width:34px;height:34px;margin:-17px 0 0 -17px;border-radius:50%;border:2.5px solid rgba(255,196,0,.95);background:rgba(255,196,0,.22);animation:r .5s ease-out forwards}' +
    '@keyframes r{from{transform:scale(.3);opacity:1}to{transform:scale(1.5);opacity:0}}' +
    '.cap{position:fixed;left:50%;bottom:6%;transform:translateX(-50%) translateY(8px);max-width:80%;padding:12px 20px;border-radius:12px;background:rgba(17,17,17,.88);color:#fff;font:600 20px/1.35 system-ui,-apple-system,Segoe UI,sans-serif;text-align:center;opacity:0;transition:opacity .25s,transform .25s;box-shadow:0 6px 24px rgba(0,0,0,.3)}' +
    '.cap.on{opacity:1;transform:translateX(-50%) translateY(0)}' +
    '.keys{position:fixed;right:24px;bottom:24px;display:flex;gap:6px}' +
    '.k{padding:6px 11px;border-radius:8px;background:rgba(17,17,17,.85);color:#fff;font:600 15px/1 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;animation:k 1.4s ease forwards}' +
    '@keyframes k{0%{opacity:0;transform:translateY(4px)}10%{opacity:1;transform:none}75%{opacity:1}100%{opacity:0}}' +
    '</style><canvas></canvas>' +
    '<svg class="c hide" viewBox="0 0 24 24"><path class="arrow" d="M5 2.5v17.2l4.3-4.1 2.9 6.6 2.9-1.3-2.9-6.5h6z" fill="#111" stroke="#fff" stroke-width="1.6" stroke-linejoin="round"/>' +
    '<circle class="pen" cx="5" cy="2.5" r="3.2" stroke="#fff" stroke-width="1.4"/></svg>' +
    '<div class="cap"></div><div class="keys"></div>';
  const canvas = root.querySelector('canvas');
  const ctx = canvas.getContext('2d');
  const cursor = root.querySelector('.c');
  const penDot = root.querySelector('.pen');
  const cap = root.querySelector('.cap');
  const keys = root.querySelector('.keys');
  // Runs before the parser creates <html>, so wait for the root element.
  const attach = () => { const r = document.documentElement; if (r && !host.isConnected) r.appendChild(host); };
  const watchRoot = () => { attach(); new MutationObserver(attach).observe(document.documentElement, { childList: true }); };
  if (document.documentElement) watchRoot();
  else new MutationObserver((_, mo) => { if (document.documentElement) { mo.disconnect(); watchRoot(); } }).observe(document, { childList: true });

  const move = (x, y) => {
    cursor.style.transform = 'translate(' + (x - 5) + 'px,' + (y - 2.5) + 'px)';
    cursor.classList.remove('hide');
  };
  const showCursor = opts.cursor !== false;
  addEventListener('mousemove', (e) => { if (showCursor) move(e.clientX, e.clientY); }, { capture: true, passive: true });
  document.addEventListener('mouseleave', () => cursor.classList.add('hide'));

  // ---- drawing ----
  const ink = { mode: false, tool: 'pen', color: PALETTE[0], fade: opts.inkFade ?? 3, strokes: [], current: null, timer: 0, raf: 0, last: 0 };
  const widthOf = (tool) => (tool === 'highlighter' ? 18 : 4);
  const notify = () => { try { window.__weftInkNotify && window.__weftInkNotify(JSON.stringify(state())); } catch (e) {} };
  const state = () => ({ drawing: ink.mode, tool: ink.tool, color: ink.color, fade: ink.fade, strokes: ink.strokes.length, hotkey: true });
  let dpr = 1;
  // Keeps the backing store at viewport size times device pixels; checked
  // before every paint because the overlay can be injected before layout.
  const fit = () => {
    const d = devicePixelRatio || 1, w = Math.round(innerWidth * d), h = Math.round(innerHeight * d);
    if (canvas.width === w && canvas.height === h && dpr === d) return false;
    dpr = d;
    canvas.width = w;
    canvas.height = h;
    return true;
  };
  addEventListener('resize', () => { if (fit()) schedule(); }, { passive: true });

  const smooth = (p) => {
    ctx.moveTo(p[0][0], p[0][1]);
    if (p.length < 3) { ctx.lineTo(p[p.length - 1][0], p[p.length - 1][1]); return; }
    for (let i = 1; i < p.length - 1; i++) ctx.quadraticCurveTo(p[i][0], p[i][1], (p[i][0] + p[i + 1][0]) / 2, (p[i][1] + p[i + 1][1]) / 2);
    ctx.lineTo(p[p.length - 1][0], p[p.length - 1][1]);
  };
  const drawStroke = (s) => {
    const p = s.pts;
    const [a, b] = [p[0], p[p.length - 1]];
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.lineWidth = s.width;
    ctx.strokeStyle = s.color;
    ctx.globalAlpha = s.tool === 'highlighter' ? 0.38 : 1;
    ctx.beginPath();
    if (s.tool === 'box') {
      const x = Math.min(a[0], b[0]), y = Math.min(a[1], b[1]), w = Math.abs(b[0] - a[0]), h = Math.abs(b[1] - a[1]);
      ctx.roundRect(x, y, Math.max(w, 0.5), Math.max(h, 0.5), Math.min(8, w / 2, h / 2));
    } else if (s.tool === 'arrow') {
      ctx.moveTo(a[0], a[1]);
      ctx.lineTo(b[0], b[1]);
      const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (len > 2) {
        const head = Math.min(18, len * 0.4), ang = Math.atan2(b[1] - a[1], b[0] - a[0]);
        for (const side of [-1, 1]) {
          ctx.moveTo(b[0], b[1]);
          ctx.lineTo(b[0] + head * Math.cos(ang + Math.PI + side * 0.5), b[1] + head * Math.sin(ang + Math.PI + side * 0.5));
        }
      }
    } else if (p.length === 1) {
      ctx.globalAlpha = 1;
      ctx.fillStyle = s.color;
      ctx.arc(a[0], a[1], s.width / 2, 0, Math.PI * 2);
      ctx.fill();
      return;
    } else smooth(p);
    ctx.stroke();
  };
  // Repaints at most once per frame; a few hundred strokes take well under a millisecond.
  function paint() {
    ink.raf = 0;
    fit();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    for (const s of ink.strokes) drawStroke(s);
    if (ink.current) drawStroke(ink.current);
  }
  const schedule = () => { if (!ink.raf) ink.raf = requestAnimationFrame(paint); };

  // All strokes fade together once nothing has been drawn for ink.fade seconds.
  const armFade = () => {
    clearTimeout(ink.timer);
    if (!(ink.fade > 0) || !ink.strokes.length) return;
    ink.timer = setTimeout(() => {
      if (ink.current) return armFade();
      canvas.classList.add('fade');
      ink.timer = setTimeout(() => { ink.strokes = []; canvas.classList.remove('fade'); paint(); notify(); }, 420);
    }, ink.fade * 1000);
  };
  const setMode = (on) => {
    if (on === ink.mode) return;
    if (!on && ink.current) end();
    ink.mode = on;
    canvas.classList.toggle('on', on);
    cursor.classList.toggle('ink', on);
    penDot.setAttribute('fill', ink.color);
    notify();
  };
  const begin = (x, y) => {
    clearTimeout(ink.timer);
    if (canvas.classList.contains('fade')) { canvas.classList.remove('fade'); ink.strokes = []; }
    ink.current = { tool: ink.tool, color: ink.color, width: widthOf(ink.tool), pts: [[x, y]] };
    if (ink.tool === 'box' || ink.tool === 'arrow') ink.current.pts.push([x, y]);
    schedule();
  };
  const extend = (x, y) => {
    const s = ink.current;
    if (!s) return;
    if (s.tool === 'box' || s.tool === 'arrow') s.pts[1] = [x, y];
    else {
      const l = s.pts[s.pts.length - 1];
      if (Math.abs(x - l[0]) + Math.abs(y - l[1]) < 1.5) return;
      s.pts.push([x, y]);
    }
    schedule();
  };
  function end() {
    if (!ink.current) return;
    ink.strokes.push(ink.current);
    ink.current = null;
    schedule();
    armFade();
    notify();
  }
  canvas.addEventListener('pointerdown', (e) => {
    if (!ink.mode) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.button === 2) return setMode(false);
    if (e.button !== 0) return;
    canvas.setPointerCapture(e.pointerId);
    begin(e.clientX, e.clientY);
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!ink.current) return;
    for (const c of e.getCoalescedEvents ? e.getCoalescedEvents() : [e]) extend(c.clientX, c.clientY);
  });
  canvas.addEventListener('pointerup', (e) => { if (e.button === 0) end(); });
  canvas.addEventListener('pointercancel', end);
  canvas.addEventListener('contextmenu', (e) => e.preventDefault());

  const command = (line) => {
    const [cmd, ...rest] = String(line).trim().split(/\s+/);
    const arg = rest.join(' ');
    switch ((cmd || '').toLowerCase()) {
      case 'mode': setMode(opts.ink !== false && (arg === 'toggle' ? !ink.mode : arg === 'on')); break;
      case 'tool': if (['pen', 'highlighter', 'arrow', 'box'].includes(arg)) { ink.tool = arg; notify(); } break;
      case 'color': if (/^#[0-9a-f]{6}$/i.test(arg)) { ink.color = arg.toLowerCase(); penDot.setAttribute('fill', ink.color); notify(); } break;
      case 'fade': { const f = Number(arg); if (Number.isFinite(f)) { ink.fade = Math.max(0, f); armFade(); notify(); } break; }
      case 'undo': ink.strokes.pop(); paint(); notify(); break;
      case 'clear': clearTimeout(ink.timer); ink.strokes = []; ink.current = null; canvas.classList.remove('fade'); paint(); notify(); break;
    }
    return state();
  };

  // Registered before the key badge listener so ink shortcuts never show as badges.
  addEventListener('keydown', (e) => {
    const k = e.key;
    if (opts.ink === false) return;
    if (e.ctrlKey && e.shiftKey && (k === 'D' || k === 'd')) {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (!e.repeat) setMode(!ink.mode);
      return;
    }
    if (!ink.mode) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    const lower = k.toLowerCase();
    if (k === 'Escape') setMode(false);
    else if ((lower === 'z' && (e.ctrlKey || e.metaKey)) || k === 'Backspace') command('undo');
    else if (lower === 'c' || k === 'Delete') command('clear');
    else if (lower === 'p') command('tool pen');
    else if (lower === 'h') command('tool highlighter');
    else if (lower === 'a') command('tool arrow');
    else if (lower === 'b' || lower === 'r') command('tool box');
    else if (k >= '1' && k <= '5') command('color ' + PALETTE[Number(k) - 1]);
  }, { capture: true });

  addEventListener('pointerdown', (e) => {
    if (opts.clicks === false || ink.mode) return;
    const r = document.createElement('div');
    r.className = 'r';
    r.style.left = e.clientX + 'px';
    r.style.top = e.clientY + 'px';
    root.appendChild(r);
    setTimeout(() => r.remove(), 600);
  }, { capture: true, passive: true });

  const named = { ' ': 'Space', Enter: 'Enter', Escape: 'Esc', Backspace: 'Backspace', Tab: 'Tab', ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right' };
  addEventListener('keydown', (e) => {
    if (!opts.keys) return;
    const mods = (e.ctrlKey ? 'Ctrl+' : '') + (e.metaKey ? 'Cmd+' : '') + (e.altKey ? 'Alt+' : '');
    if (!mods && !named[e.key]) return;
    // Ordinary text editing inside a field is not worth a badge.
    const t = e.target;
    const editing = t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
    if (!mods && editing && !['Enter', 'Tab', 'Escape'].includes(e.key)) return;
    if (['Control', 'Meta', 'Alt', 'Shift'].includes(e.key)) return;
    const k = document.createElement('div');
    k.className = 'k';
    k.textContent = mods + (named[e.key] || e.key.toUpperCase());
    keys.appendChild(k);
    setTimeout(() => k.remove(), 1500);
  }, { capture: true, passive: true });

  let capTimer;
  window.__weft = {
    move,
    caption(text, ms) {
      clearTimeout(capTimer);
      if (!text) { cap.classList.remove('on'); return; }
      cap.textContent = text;
      cap.classList.add('on');
      if (ms) capTimer = setTimeout(() => cap.classList.remove('on'), ms);
    },
    hideCursor() { cursor.classList.add('hide'); },
    ink: command,
  };
})();`;
