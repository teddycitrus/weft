// Injected into recorded pages. The screencast never contains the OS cursor,
// so this draws one that follows real mouse events, plus click ripples,
// captions and key badges. It lives in a closed shadow root at max z-index
// and re-attaches itself if the page replaces <html> children.
export const OVERLAY_SOURCE = String.raw`(() => {
  if (window.__weft) return;
  const opts = window.__weftOptions || {};
  const host = document.createElement('weft-overlay');
  host.style.cssText = 'all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483647;';
  const root = host.attachShadow({ mode: 'closed' });
  root.innerHTML = '<style>' +
    ':host{all:initial}' +
    '.c{position:fixed;left:0;top:0;width:24px;height:24px;transform:translate(-100px,-100px);will-change:transform;filter:drop-shadow(0 1px 2px rgba(0,0,0,.45));transition:opacity .2s}' +
    '.c.hide{opacity:0}' +
    '.r{position:fixed;width:34px;height:34px;margin:-17px 0 0 -17px;border-radius:50%;border:2.5px solid rgba(255,196,0,.95);background:rgba(255,196,0,.22);animation:r .5s ease-out forwards}' +
    '@keyframes r{from{transform:scale(.3);opacity:1}to{transform:scale(1.5);opacity:0}}' +
    '.cap{position:fixed;left:50%;bottom:6%;transform:translateX(-50%) translateY(8px);max-width:80%;padding:12px 20px;border-radius:12px;background:rgba(17,17,17,.88);color:#fff;font:600 20px/1.35 system-ui,-apple-system,Segoe UI,sans-serif;text-align:center;opacity:0;transition:opacity .25s,transform .25s;box-shadow:0 6px 24px rgba(0,0,0,.3)}' +
    '.cap.on{opacity:1;transform:translateX(-50%) translateY(0)}' +
    '.keys{position:fixed;right:24px;bottom:24px;display:flex;gap:6px}' +
    '.k{padding:6px 11px;border-radius:8px;background:rgba(17,17,17,.85);color:#fff;font:600 15px/1 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;animation:k 1.4s ease forwards}' +
    '@keyframes k{0%{opacity:0;transform:translateY(4px)}10%{opacity:1;transform:none}75%{opacity:1}100%{opacity:0}}' +
    '</style>' +
    '<svg class="c hide" viewBox="0 0 24 24"><path d="M5 2.5v17.2l4.3-4.1 2.9 6.6 2.9-1.3-2.9-6.5h6z" fill="#111" stroke="#fff" stroke-width="1.6" stroke-linejoin="round"/></svg>' +
    '<div class="cap"></div><div class="keys"></div>';
  const cursor = root.querySelector('.c');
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
  addEventListener('pointerdown', (e) => {
    if (opts.clicks === false) return;
    const r = document.createElement('div');
    r.className = 'r';
    r.style.left = e.clientX + 'px';
    r.style.top = e.clientY + 'px';
    root.appendChild(r);
    setTimeout(() => r.remove(), 600);
  }, { capture: true, passive: true });
  document.addEventListener('mouseleave', () => cursor.classList.add('hide'));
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
  };
})();`;
