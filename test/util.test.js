'use strict';
const test = require('node:test');
const assert = require('node:assert');
const util = require('../services/work.daredoes.sendspinwebos.service/util');

test('clampVol clamps and parses', () => {
  assert.strictEqual(util.clampVol(50), 50);
  assert.strictEqual(util.clampVol('70'), 70);
  assert.strictEqual(util.clampVol(-5), 0);
  assert.strictEqual(util.clampVol(150), 100);
  assert.strictEqual(util.clampVol('abc'), null);
  assert.strictEqual(util.clampVol(''), null);
});

test('buildBaseUrl normalizes server forms', () => {
  assert.strictEqual(util.buildBaseUrl('1.2.3.4'), 'http://1.2.3.4:8095');
  assert.strictEqual(util.buildBaseUrl('1.2.3.4:8927'), 'http://1.2.3.4:8927');
  assert.strictEqual(util.buildBaseUrl('http://host'), 'http://host:8095');
  assert.strictEqual(util.buildBaseUrl('ws://host:9000'), 'http://host:9000');
  assert.strictEqual(util.buildBaseUrl('https://host'), 'https://host:8095');
  assert.strictEqual(util.buildBaseUrl('wss://host:1'), 'https://host:1');
  assert.strictEqual(util.buildBaseUrl('1.2.3.4', 9999), 'http://1.2.3.4:9999');
});

test('buildServer combines host + optional port', () => {
  assert.strictEqual(util.buildServer('1.2.3.4', '8095'), '1.2.3.4:8095');
  assert.strictEqual(util.buildServer('1.2.3.4', ''), '1.2.3.4');
  assert.strictEqual(util.buildServer('1.2.3.4:9', '8095'), '1.2.3.4:9'); // existing port wins
  assert.strictEqual(util.buildServer('http://host/', '80'), 'http://host:80'); // trailing slash trimmed
  assert.strictEqual(util.buildServer('', '80'), '');
});

test('makePin is a 4-digit string', () => {
  for (let i = 0; i < 200; i++) {
    const pin = util.makePin();
    assert.match(pin, /^[0-9]{4}$/);
  }
});

test('resumedFromSuspend flags a tick that arrives far past its gap', () => {
  assert.strictEqual(util.resumedFromSuspend(0, 5000, 15000), false);
  assert.strictEqual(util.resumedFromSuspend(0, 15000, 15000), false);
  assert.strictEqual(util.resumedFromSuspend(0, 90000, 15000), true);
});

test('connectStalled flags only an old connect with no socket and no retry', () => {
  assert.strictEqual(util.connectStalled(false, false, 0, 31000, 30000), true);
  assert.strictEqual(util.connectStalled(false, false, 0, 20000, 30000), false);
  assert.strictEqual(util.connectStalled(true, false, 0, 31000, 30000), false);
  assert.strictEqual(util.connectStalled(false, true, 0, 31000, 30000), false);
});

test('shouldWakeScreen flags only a change to a non-visualizer app', () => {
  assert.strictEqual(util.shouldWakeScreen('hdmi1', 'hdmi2', 'vis'), true);
  assert.strictEqual(util.shouldWakeScreen('vis', 'hdmi1', 'vis'), true);
  assert.strictEqual(util.shouldWakeScreen('hdmi1', 'vis', 'vis'), false);
  assert.strictEqual(util.shouldWakeScreen('hdmi1', 'hdmi1', 'vis'), false);
  assert.strictEqual(util.shouldWakeScreen(null, 'hdmi1', 'vis'), false);
  assert.strictEqual(util.shouldWakeScreen('hdmi1', '', 'vis'), false);
});

test('repoPackage accepts only the wanted app from the wanted place with a hash', () => {
  const base = 'https://example.test/download/';
  const index = (m) => JSON.stringify({ packages: [{ manifest: Object.assign({ id: 'a', ipkUrl: base + 'a.ipk', ipkHash: { sha256: 'f'.repeat(64) } }, m) }] });
  assert.deepStrictEqual(util.repoPackage(index({}), 'a', base), { id: 'a', ipkUrl: base + 'a.ipk', ipkHash: 'f'.repeat(64) });
  assert.strictEqual(util.repoPackage(index({ id: 'b' }), 'a', base), null);
  assert.strictEqual(util.repoPackage(index({ ipkUrl: 'https://evil.test/a.ipk' }), 'a', base), null);
  assert.strictEqual(util.repoPackage(index({ ipkHash: {} }), 'a', base), null);
  assert.strictEqual(util.repoPackage('not json', 'a', base), null);
});

test('noSignal is an HDMI input in front without a picture', () => {
  const main = (appId, connectedSource) => ({ video: [{ sink: 'MAIN', appId, connectedSource }, { sink: 'SUB0', appId: 'unknown' }] });
  assert.strictEqual(util.noSignal(main('com.webos.app.hdmi3', 'JPEG')), true);
  assert.strictEqual(util.noSignal(main('com.webos.app.hdmi3', 'HDMI')), false);
  assert.strictEqual(util.noSignal(main('com.daredoes.projectm', 'JPEG')), false);
  assert.strictEqual(util.noSignal({ returnValue: false }), false);
});

test('liveHdmi is an HDMI input in front with a picture', () => {
  const main = (appId, connectedSource) => ({ video: [{ sink: 'MAIN', appId, connectedSource }] });
  assert.strictEqual(util.liveHdmi(main('com.webos.app.hdmi2', 'HDMI')), true);
  assert.strictEqual(util.liveHdmi(main('com.webos.app.hdmi2', 'JPEG')), false);
  assert.strictEqual(util.liveHdmi(main('com.daredoes.projectm', 'HDMI')), false);
  assert.strictEqual(util.liveHdmi({ returnValue: false }), false);
});
