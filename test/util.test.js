import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeUrl, parseArgs, parseDuration } from '../src/util.js';

test('normalizeUrl picks http for local hosts and https elsewhere', () => {
  assert.equal(normalizeUrl('localhost:3000'), 'http://localhost:3000');
  assert.equal(normalizeUrl('127.0.0.1:5199/app'), 'http://127.0.0.1:5199/app');
  assert.equal(normalizeUrl('192.168.1.20'), 'http://192.168.1.20');
  assert.equal(normalizeUrl('myapp.test'), 'http://myapp.test');
  assert.equal(normalizeUrl('example.com/pricing'), 'https://example.com/pricing');
  assert.equal(normalizeUrl('https://a.dev'), 'https://a.dev');
  assert.equal(normalizeUrl('file:///C:/x.html'), 'file:///C:/x.html');
  assert.equal(normalizeUrl('  '), '');
});

test('parseArgs handles flags, values, negation and aliases', () => {
  const a = parseArgs(['run', 'x.weft', '--gif', 'out.gif', '--headed', '--no-open', '-o', 'v.mp4', '--width=640'], { boolean: ['headed'], alias: { o: 'out' } });
  assert.deepEqual(a._, ['run', 'x.weft']);
  assert.equal(a.gif, 'out.gif');
  assert.equal(a.headed, true);
  assert.equal(a.open, false);
  assert.equal(a.out, 'v.mp4');
  assert.equal(a.width, '640');
});

test('parseDuration understands ms, s and m', () => {
  assert.equal(parseDuration('500ms'), 500);
  assert.equal(parseDuration('1.5s'), 1500);
  assert.equal(parseDuration('2'), 2000);
  assert.equal(parseDuration('1m'), 60000);
});
