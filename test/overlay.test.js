import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { INK_PALETTE, OVERLAY_SOURCE } from '../src/overlay.js';

test('overlay source is valid JavaScript and exposes the drawing protocol', () => {
  assert.doesNotThrow(() => new Function(OVERLAY_SOURCE));
  for (const cmd of ["case 'mode'", "case 'tool'", "case 'color'", "case 'fade'", "case 'undo'", "case 'clear'"]) assert.ok(OVERLAY_SOURCE.includes(cmd), cmd);
});

test('native overlay speaks the same commands and palette', () => {
  const cs = readFileSync(new URL('../src/ink/WeftInk.cs', import.meta.url), 'utf8');
  for (const cmd of ['"mode"', '"tool"', '"color"', '"fade"', '"undo"', '"clear"', '"state"', '"stroke"']) assert.ok(cs.includes(`case ${cmd}`), cmd);
  for (const c of INK_PALETTE) assert.ok(cs.includes(`"${c}"`), c);
});
