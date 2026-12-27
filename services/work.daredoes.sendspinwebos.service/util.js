/*
 * util.js — pure, dependency-free helpers shared by the service. Kept separate
 * from service.js (which require()s the TV-only `webos-service` module) so these
 * can be unit-tested on plain node in CI with no TV. node 8.12 compatible.
 */
'use strict';

var MA_SENDSPIN_PORT = 8095; // Music Assistant webserver port (serves /ws + /sendspin)

// Clamp a volume to 0..100; returns null for non-numeric input.
function clampVol(v) {
  var n = parseInt(v, 10);
  if (isNaN(n)) { return null; }
  return Math.max(0, Math.min(100, n));
}

// Normalize a configured server into a base http(s) URL.
// Accepts "1.2.3.4", "1.2.3.4:8927", "http://host", "ws://host:port".
function buildBaseUrl(server, defaultPort) {
  var raw = server.indexOf('://') >= 0 ? server : 'http://' + server;
  var u = new URL(raw);
  var proto = (u.protocol === 'https:' || u.protocol === 'wss:') ? 'https:' : 'http:';
  var port = u.port || String(defaultPort || MA_SENDSPIN_PORT);
  return proto + '//' + u.hostname + ':' + port;
}

// Combine host + optional port into the "server" string the service parses.
// Mirrors the app-side buildServer so both ends agree on the format.
function buildServer(host, port) {
  host = (host || '').trim().replace(/\/+$/, '');
  if (!host) { return ''; }
  if (port !== undefined && port !== null && String(port).trim()) {
    var bare = host.replace(/^\w+:\/\//, '');
    var hasPort = /:\d+($|\/)/.test(bare);
    if (!hasPort) { host = host + ':' + String(port).trim(); }
  }
  return host;
}

// A 4-digit PIN as a zero-padded string ("0123").
function makePin() {
  return ('000' + Math.floor(Math.random() * 10000)).slice(-4);
}

// True when a periodic timer fired more than gapMs after the previous tick, which
// happens when the process was frozen by a suspend.
function resumedFromSuspend(prevMs, nowMs, gapMs) {
  return nowMs - prevMs > gapMs;
}

// True when a connect started more than stallMs ago has neither produced a live
// socket nor left a retry pending, so nothing else will ever reconnect.
function connectStalled(connected, retryPending, startedMs, nowMs, stallMs) {
  return !connected && !retryPending && nowMs - startedMs > stallMs;
}

// True when the foreground app (HDMI inputs included) changes to something other
// than the visualizer. The first report after start is not a change.
function shouldWakeScreen(prevAppId, appId, visualizerId) {
  return !!prevAppId && !!appId && appId !== prevAppId && appId !== visualizerId;
}

// The installable package in a Homebrew Channel repository index, or null unless it is
// the wanted app, downloaded from the wanted place, with a hash to check it against.
function repoPackage(json, id, urlPrefix) {
  var m;
  try { m = JSON.parse(json).packages[0].manifest; } catch (e) { return null; }
  if (!m || m.id !== id || String(m.ipkUrl).indexOf(urlPrefix) !== 0) { return null; }
  var hash = m.ipkHash && m.ipkHash.sha256;
  return /^[0-9a-f]{64}$/.test(hash) ? { id: id, ipkUrl: m.ipkUrl, ipkHash: hash } : null;
}

// Whether an HDMI input is in front with no picture, from videooutput/getStatus: the TV
// then draws its own "no signal" image on the main video sink instead of the input.
function noSignal(status) {
  return ((status && status.video) || []).some(function (v) {
    return v.sink === 'MAIN' && /^com\.webos\.app\.hdmi/.test(v.appId) && v.connectedSource !== 'HDMI';
  });
}

// An HDMI input on the main screen that is receiving a picture.
function liveHdmi(status) {
  return ((status && status.video) || []).some(function (v) {
    return v.sink === 'MAIN' && /^com\.webos\.app\.hdmi/.test(v.appId) && v.connectedSource === 'HDMI';
  });
}

module.exports = {
  liveHdmi: liveHdmi,
  noSignal: noSignal,
  repoPackage: repoPackage,
  shouldWakeScreen: shouldWakeScreen,
  MA_SENDSPIN_PORT: MA_SENDSPIN_PORT,
  resumedFromSuspend: resumedFromSuspend,
  connectStalled: connectStalled,
  clampVol: clampVol,
  buildBaseUrl: buildBaseUrl,
  buildServer: buildServer,
  makePin: makePin
};
