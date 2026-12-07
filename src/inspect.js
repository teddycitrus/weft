import fs from 'node:fs/promises';
import { launchBrowser } from './browser.js';
import { sleep } from './util.js';

// Opens a page in a headless browser and lists what a script can act on:
// links, buttons, fields and headings, each with a selector that is checked
// to match exactly one element. Nothing appears on screen.
const PAGE_SCRIPT = String.raw`(() => {
  const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 1 && r.height > 1 && s.visibility !== 'hidden' && s.display !== 'none' && s.opacity !== '0'; };
  const clean = (t) => (t || '').replace(/\s+/g, ' ').trim();
  const label = (el) => clean(el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('alt') || '');
  const q = (v) => JSON.stringify(v);
  const unique = (sel, el) => { try { const m = document.querySelectorAll(sel); return m.length === 1 && m[0] === el; } catch { return false; } };
  // Mirrors the script runner: exact text first, then the deepest element.
  const textTarget = (el, text) => {
    if (!text || text.length > 40) return null;
    const want = text.toLowerCase();
    const hits = [...document.querySelectorAll('body *')].filter((e) => !['SCRIPT', 'STYLE', 'WEFT-OVERLAY'].includes(e.tagName) && vis(e) && (e.innerText || e.value || e.getAttribute('aria-label') || '').trim().toLowerCase().includes(want));
    const exact = (e) => ((e.innerText || e.value || '').trim().toLowerCase() === want ? 0 : 1);
    hits.sort((a, b) => (exact(a) - exact(b)) || (a.querySelectorAll('*').length - b.querySelectorAll('*').length));
    const top = hits[0];
    return top && (top === el || el.contains(top) || top.contains(el)) ? 'text=' + text : null;
  };
  const cssPath = (el) => {
    const parts = [];
    for (let e = el; e && e.nodeType === 1 && parts.length < 5; e = e.parentElement) {
      if (e.id && /^[A-Za-z][\w-]*$/.test(e.id)) { parts.unshift('#' + e.id); break; }
      let p = e.tagName.toLowerCase();
      const sib = e.parentElement ? [...e.parentElement.children].filter((c) => c.tagName === e.tagName) : [];
      if (sib.length > 1) p += ':nth-of-type(' + (sib.indexOf(e) + 1) + ')';
      parts.unshift(p);
      if (unique(parts.join(' > '), el)) break;
    }
    return parts.join(' > ');
  };
  const selector = (el, text) => {
    const tag = el.tagName.toLowerCase();
    const c = [];
    if (el.id && /^[A-Za-z][\w-]*$/.test(el.id) && !/\d{3,}|[a-f0-9]{8}/i.test(el.id)) c.push('#' + el.id);
    for (const a of ['data-testid', 'data-test', 'data-cy', 'name', 'aria-label', 'placeholder']) {
      const v = el.getAttribute(a);
      if (v) c.push((a === 'name' || a === 'placeholder' ? tag : '') + '[' + a + '=' + q(v) + ']');
    }
    if (tag === 'a' && el.getAttribute('href') && !el.getAttribute('href').startsWith('javascript')) c.push('a[href=' + q(el.getAttribute('href')) + ']');
    for (const s of c) if (unique(s, el)) return s;
    return textTarget(el, text) || cssPath(el);
  };
  const box = (el) => { const r = el.getBoundingClientRect(); return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height), inView: r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth }; };
  const seen = new Set();
  const interactive = [];
  const sel = 'a[href], button, input:not([type=hidden]), textarea, select, summary, [role=button], [role=link], [role=tab], [role=menuitem], [role=checkbox], [role=switch], [contenteditable=true], [onclick], [tabindex]:not([tabindex="-1"])';
  for (const el of document.querySelectorAll(sel)) {
    if (!vis(el) || seen.has(el) || el.closest('weft-overlay')) continue;
    // Skip wrappers whose clickable child is already listed.
    if ([...seen].some((s) => el.contains(s) && s !== el)) continue;
    seen.add(el);
    const text = label(el).slice(0, 80);
    const kind = el.getAttribute('role') || (el.tagName === 'INPUT' ? 'input:' + (el.type || 'text') : el.tagName.toLowerCase());
    interactive.push({ kind, text, selector: selector(el, text), ...box(el) });
    if (interactive.length >= 150) break;
  }
  const headings = [...document.querySelectorAll('h1, h2, h3')].filter(vis).slice(0, 40).map((el) => {
    const text = clean(el.innerText).slice(0, 80);
    return { kind: el.tagName.toLowerCase(), text, selector: selector(el, text), ...box(el) };
  });
  return { title: document.title, url: location.href, viewport: { width: innerWidth, height: innerHeight }, pageHeight: document.documentElement.scrollHeight, interactive, headings };
})()`;

export async function inspectPage(url, { width = 1280, height = 720, shot = null, waitMs = 600 } = {}) {
  const b = await launchBrowser({ headless: true, width, height });
  try {
    await b.page.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    await b.page.navigate(url);
    await sleep(waitMs);
    const info = await b.page.evaluate(PAGE_SCRIPT);
    if (shot) {
      const { data } = await b.page.send('Page.captureScreenshot', { format: shot.endsWith('.jpg') || shot.endsWith('.jpeg') ? 'jpeg' : 'png', quality: 85 });
      await fs.writeFile(shot, Buffer.from(data, 'base64'));
      info.screenshot = shot;
    }
    return info;
  } finally {
    await b.close();
  }
}

export function formatInspect(info) {
  const lines = [`${info.title || '(no title)'}  ${info.url}`,
    `viewport ${info.viewport.width}x${info.viewport.height}, page height ${info.pageHeight}px${info.pageHeight > info.viewport.height ? ' (scrolls)' : ''}`];
  const row = (e) => `  ${e.kind.padEnd(14)} ${JSON.stringify(e.text).slice(0, 46).padEnd(46)} ${e.selector}${e.inView ? '' : '  (below the fold)'}`;
  if (info.headings.length) lines.push('', 'Headings', ...info.headings.map(row));
  lines.push('', 'Interactive', ...(info.interactive.length ? info.interactive.map(row) : ['  none found']));
  if (info.screenshot) lines.push('', `Screenshot: ${info.screenshot}`);
  return lines.join('\n');
}
