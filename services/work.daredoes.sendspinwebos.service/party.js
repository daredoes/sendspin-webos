/*
 * party.js — party mode settings. Precedence: built-in defaults, then the TV's config file,
 * then the toggles set from Home Assistant. node 8.12 compatible.
 */
'use strict';

var fs = require('fs');

var CONFIG_FILE = '/media/developer/sendspin-party.json';
var DEFAULTS = { enabled: false, screen: true, qr: true, toasts: true, remote: false, presets: 'all' };
var PRESETS = ['all', 'favorites'];
var ACTIONS = ['skip', 'volume_up', 'volume_down', 'preset_next', 'preset_previous', 'none'];
// Remote keys while the visualizer is on screen in party mode, used when `remote` is on.
var DEFAULT_KEYS = { ok: 'skip', up: 'volume_up', down: 'volume_down', left: 'preset_previous', right: 'preset_next' };
var KEYS = { party_mode: 'enabled', party_screen: 'screen', party_qr: 'qr', party_toasts: 'toasts', party_remote: 'remote', party_presets: 'presets' };

function valid(key, value) {
  return key === 'presets' ? PRESETS.indexOf(value) >= 0 : typeof value === 'boolean';
}

// Unknown keys and values of the wrong type are ignored.
function merge(file, toggled) {
  var out = {};
  Object.keys(DEFAULTS).forEach(function (key) {
    out[key] = DEFAULTS[key];
    [file, toggled].forEach(function (layer) {
      if (layer && valid(key, layer[key])) { out[key] = layer[key]; }
    });
  });
  out.keys = {};
  Object.keys(DEFAULT_KEYS).forEach(function (key) {
    var own = file && file.keys && file.keys[key];
    out.keys[key] = ACTIONS.indexOf(own) >= 0 ? own : DEFAULT_KEYS[key];
  });
  return out;
}

// The file the visualizer reads, one `name value` per line. qr is { size, bits };
// toast is { seq, text }.
function render(settings, qr, toast) {
  if (!settings.enabled) { return ''; }
  var lines = ['presets ' + settings.presets];
  if (settings.remote) {
    Object.keys(settings.keys).forEach(function (key) { lines.push('key ' + key + ' ' + settings.keys[key]); });
  }
  if (settings.qr && qr) { lines.push('qr ' + qr.size + ' ' + qr.bits); }
  if (settings.toasts && toast) { lines.push('toast ' + toast.seq + ' ' + toast.text.replace(/[\r\n]+/g, ' ')); }
  return lines.join('\n') + '\n';
}

function readFile(path) {
  try { return JSON.parse(fs.readFileSync(path || CONFIG_FILE, 'utf8')); } catch (e) { return null; }
}

// The toggle an MQTT command sets, as { key, value }, or null when it is not a party command.
function command(topicKey, payload) {
  var key = Object.prototype.hasOwnProperty.call(KEYS, topicKey) ? KEYS[topicKey] : null;
  if (!key) { return null; }
  var value = key === 'presets' ? payload : payload === 'ON' ? true : payload === 'OFF' ? false : null;
  return valid(key, value) ? { key: key, value: value } : null;
}

// The values Home Assistant shows, keyed by topic.
function values(settings) {
  var out = {};
  Object.keys(KEYS).forEach(function (topicKey) {
    var v = settings[KEYS[topicKey]];
    out[topicKey] = typeof v === 'boolean' ? (v ? 'ON' : 'OFF') : v;
  });
  return out;
}

module.exports = { CONFIG_FILE: CONFIG_FILE, PRESETS: PRESETS, merge: merge, readFile: readFile, command: command, values: values, render: render };
