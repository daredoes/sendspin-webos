'use strict';
const test = require('node:test');
const assert = require('node:assert');
const party = require('../services/work.daredoes.sendspinwebos.service/party');

test('party mode is off until asked for', () => {
  assert.strictEqual(party.merge(null, {}).enabled, false);
});

test('toggles override the file, which overrides the defaults', () => {
  const s = party.merge({ screen: false, qr: false, presets: 'favorites' }, { qr: true });
  assert.deepStrictEqual([s.screen, s.qr, s.presets, s.toasts], [false, true, 'favorites', true]);
});

test('bad file values and unknown commands are ignored', () => {
  assert.strictEqual(party.merge({ enabled: 'yes', presets: 'x' }, null).enabled, false);
  assert.strictEqual(party.command('party_mode', 'maybe'), null);
  assert.strictEqual(party.command('toString', 'ON'), null);
  assert.deepStrictEqual(party.command('party_presets', 'favorites'), { key: 'presets', value: 'favorites' });
});

test('remote keys are written only when the toggle is on', () => {
  const off = party.render(party.merge({ enabled: true }, null), null, null);
  assert.ok(!off.includes('key '));
  const on = party.render(party.merge({ enabled: true, remote: true, keys: { ok: 'none', up: 'rm -rf' } }, null), null, null);
  assert.ok(on.includes('key ok none\n') && on.includes('key up volume_up\n'));
});

test('a disabled party writes nothing, and hidden parts are left out', () => {
  assert.strictEqual(party.render(party.merge(null, null), { size: 1, bits: '1' }, null), '');
  const s = party.merge({ enabled: true, qr: false }, null);
  assert.strictEqual(party.render(s, { size: 1, bits: '1' }, { seq: 2, text: 'a\nb' }), 'presets all\ntoast 2 a b\n');
});
