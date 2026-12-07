import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseScript, scriptSettings, tokenize } from '../src/script.js';

test('tokenize handles quotes, escapes and glued prefixes', () => {
  assert.deepEqual(tokenize('type "#email" "me@x.com"'), ['type', '#email', 'me@x.com']);
  assert.deepEqual(tokenize('click text="Sign in"'), ['click', 'text=Sign in']);
  assert.deepEqual(tokenize('caption "say \\"hi\\"" 2s'), ['caption', 'say "hi"', '2s']);
  assert.deepEqual(tokenize('click [aria-label="Land on Projects"]'), ['click', '[aria-label="Land on Projects"]']);
  assert.throws(() => tokenize('click "oops'), /unclosed/);
});

test('parseScript skips comments and validates commands', () => {
  const cmds = parseScript('# demo\nviewport 1440x900 @2x\n\ngoto https://example.com\nwait 1.5s\nclick "text=More"\n');
  assert.deepEqual(cmds.map((c) => c.cmd), ['viewport', 'goto', 'wait', 'click']);
  assert.equal(cmds[3].line, 6);
  assert.deepEqual(scriptSettings(cmds), { width: 1440, height: 900, scale: 2 });
});

test('parseScript reports the line of bad input', () => {
  assert.throws(() => parseScript('goto https://a.com\nfly away'), /line 2: unknown command "fly"/);
  assert.throws(() => parseScript('wait soon'), /Bad duration/);
  assert.throws(() => parseScript('drag a'), /line 1: drag takes 2 argument/);
});

test('default viewport is 1280x720 at 1x', () => {
  assert.deepEqual(scriptSettings(parseScript('goto https://a.com')), { width: 1280, height: 720, scale: 1 });
});
