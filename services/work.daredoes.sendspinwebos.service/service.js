/*
 * work.daredoes.sendspinwebos.service — background audio daemon for webOS.
 *
 * Headless JS service. Acts as a Sendspin / Music Assistant player: connects over
 * WebSocket, accepts pushed audio streams, and feeds each chunk's encoded payload
 * to gstreamer -> pulsesink, which mixes with live TV/HDMI audio (Phase 1 + Phase 2,
 * proven on hardware: node -> gst-launch stdin -> pulsesink, FLAC + PCM, clean EOS).
 *
 * Architecture:
 *   sendspin-core.js  (extracted protocol/time-sync/state/player from sendspin-lib.js;
 *                       transpiled to node 8 by build-core.mjs + esbuild)
 *     -> GstAudioProcessor (headless; forwards encoded payload to an injected sink)
 *        -> GstSink (this file; spawns gst-launch per negotiated codec)
 *   node-env.js       (installs WebSocket/performance/URL/window globals for node 8)
 *
 * node 8.12 compatible: no arrow fns, no optional chaining, no class fields.
 */

require('./node-env'); // must run before sendspin-core (installs globals)

var Service = require('webos-service');
var core = require('./sendspin-core');
var SendspinPlayer = core.SendspinPlayer;
var GstSink = require('./gst-sink').GstSink;
var maLogin = require('./ma-login');
var mdns = require('./mdns-discover');
var configHttp = require('./config-http');
var persist = require('./persist');
var haMqtt = require('./ha-mqtt');
var party = require('./party');
var partyFeed = require('./party-feed');
var qrcode = require('qrcode-generator');
var util = require('./util');
var os = require('os');
var path = require('path');
var childProcess = require('child_process');

var SERVICE_ID = 'work.daredoes.sendspinwebos.service';
var service = new Service(SERVICE_ID);

var CONFIG_HTTP_PORT = 3917; // LAN config web UI (browse http://<tv-ip>:3917)

// First non-internal IPv4 address, so the UI can show "configure from your computer".
function lanIp() {
  var ifaces = os.networkInterfaces();
  for (var name in ifaces) {
    var addrs = ifaces[name] || [];
    for (var i = 0; i < addrs.length; i++) {
      if (addrs[i].family === 'IPv4' && !addrs[i].internal) { return addrs[i].address; }
    }
  }
  return null;
}

/* Opt-in file log: webOS discards a JS service's stdout, so this is the only way
 * to see lifecycle events on-device. Off by default (zero cost); enable for
 * debugging by `touch /tmp/sendspin-debug.enable` before the service starts. */
var fs = require('fs');
var DBG_FILE = '/tmp/sendspin-debug.log';
var DBG_ON = false;
try { fs.statSync('/tmp/sendspin-debug.enable'); DBG_ON = true; } catch (e) { DBG_ON = false; }
function dbg(m) {
  if (!DBG_ON) { return; }
  try { fs.appendFileSync(DBG_FILE, new Date().toISOString() + ' ' + m + '\n'); } catch (e) {}
}
dbg('=== service process started ===');

var MA_SENDSPIN_PORT = util.MA_SENDSPIN_PORT; // Music Assistant webserver port

/* ------------------------------------------------------------------ state */

var state = {
  status: 'idle',          // idle | connecting | buffering | playing | paused | error
  server: null,            // Music Assistant host (ip or host[:port])
  username: null,          // MA login (required when the server has auth enabled)
  password: null,
  playerName: 'Sendspin WebOS',
  bootOnStart: true,
  defaultVolume: 30,       // 0..100 volume applied to a fresh player (until MA sets one)
  keepAwake: false,        // when true, veto the TV screensaver so the panel stays on
  visualizerScreensaver: false, // when true, open the projectM visualizer instead of the screensaver while playing
  tvVolume: false,         // when true, MA volume drives the TV volume and the stream plays at full level
  mqtt: null,              // { host, port, username, password } of the Home Assistant broker
  party: {},               // party mode toggles set from Home Assistant; see party.js
  configPin: null,         // 4-digit PIN required to change config from the LAN page
  retrying: false,         // true while a reconnect is scheduled after a failure
  nextRetryMs: null,       // backoff delay of the pending reconnect, if any
  track: null,             // { title, artist, artwork } when known
  error: null
};

var clampVol = util.clampVol;

var player = null;
var statusSubscribers = [];

/* ---------------------------------------------------------------- keep-alive */
/* webos-service exits the process (process.exit(0)) after ~5s with no held
 * activitymanager activity. A background audio daemon must stay resident to keep
 * its WebSocket to Music Assistant open, so while a server is configured we hold
 * one never-completed activity (created via the bundled ActivityManager, which
 * calls _stopTimer and cancels the idle-exit). Released on disconnect/idle. */
var keepAlive = null;

function startKeepAlive() {
  if (keepAlive) { return; }
  try {
    service.activityManager.create('sendspin-keepalive', function (activity) {
      keepAlive = activity;
      console.log('Sendspin: keep-alive activity held (service stays resident)');
    });
  } catch (e) {
    console.error('Sendspin: keep-alive create failed', e);
  }
}

function stopKeepAlive() {
  if (!keepAlive) { return; }
  try { service.activityManager.complete(keepAlive, function () {}); } catch (e) {}
  keepAlive = null;
  console.log('Sendspin: keep-alive released (service may idle-exit)');
}

/* ------------------------------------------ keep-TV-awake (screensaver veto) */
/* Separate from the keep-alive above: that keeps the *service process* resident;
 * this keeps the *TV panel* from blanking. webOS asks all registered clients
 * before starting its screensaver. We hold a subscription and, while keepAwake
 * is on, answer ack:false to veto it — so an audio-only session (no remote input
 * for long stretches) doesn't dim/turn the screen off. The service owns this (not
 * the foreground app) so it can be toggled from the LAN web page too: a remote
 * browser can't make this on-TV Luna call itself. */
var SS_REGISTER = 'luna://com.webos.service.tvpower/power/registerScreenSaverRequest';
var SS_RESPONSE = 'luna://com.webos.service.tvpower/power/responseScreenSaverRequest';
var SS_TURNON = 'luna://com.webos.service.tvpower/power/turnOnScreen';
var SS_TURNOFF = 'luna://com.webos.service.tvpower/power/turnOffScreen';
var SS_CLIENT = 'work.daredoes.sendspinwebos.service';
var VIDEO_STATUS = 'luna://com.webos.service.videooutput/getStatus';
var screenSaverSub = null;

function startScreenSaverGuard() {
  if (screenSaverSub) { return; }
  try {
    screenSaverSub = service.subscribe(SS_REGISTER, { subscribe: true, clientName: SS_CLIENT });
    screenSaverSub.on('response', function (m) {
      var p = (m && m.payload) || {};
      // Fired when the TV is about to start its screensaver. Respond before it
      // times out: veto (ack:false) while keepAwake is on, or with the visualizer
      // screensaver on; else allow. The visualizer opens in its place unless an HDMI
      // input has a picture, since the request follows remote inactivity alone.
      if (p.state === 'Active' && p.timestamp != null) {
        var visualizer = state.visualizerScreensaver;
        service.call(SS_RESPONSE, { clientName: SS_CLIENT, ack: !(state.keepAwake || visualizer || partySettings().enabled), timestamp: p.timestamp }, function () {});
        if (visualizer && !partySettings().enabled) {
          lunaSend(VIDEO_STATUS, {}, function (v) {
            dbg('screensaver request, live HDMI ' + util.liveHdmi(v));
            if (!util.liveHdmi(v)) { startVisualizerScreensaver(); }
          });
        }
      }
    });
    screenSaverSub.on('cancel', function () { screenSaverSub = null; });
    console.log('Sendspin: screensaver guard registered');
  } catch (e) {
    console.error('Sendspin: screensaver guard failed', e);
    screenSaverSub = null;
  }
}

var VISUALIZER_ID = 'com.daredoes.projectm';

// Open the projectM visualizer app; as a screensaver, any key other than the arrows
// or a pointer click closes it and returns to what was on screen.
function launchVisualizer(asScreensaver) {
  service.call('luna://com.webos.applicationManager/launch', { id: VISUALIZER_ID, params: { screensaver: !!asScreensaver } },
    function (m) { dbg('visualizer launch -> ' + JSON.stringify(m && m.payload)); });
}

/* The visualizer is a separate native app, installed and updated from here through
 * Homebrew Channel, which downloads the release and checks its hash. */
var VISUALIZER_RELEASE = 'https://github.com/daredoes/projectm-webos/releases/';
var VISUALIZER_APPINFO = '/media/developer/apps/usr/palm/applications/' + VISUALIZER_ID + '/appinfo.json';
var visualizerInstall = null; // progress or error text of the last install

function visualizerVersion() {
  try { return JSON.parse(fs.readFileSync(VISUALIZER_APPINFO, 'utf8')).version; } catch (e) { return null; }
}

function installProgress(text) {
  visualizerInstall = text;
  pushStatus();
}

function installVisualizer() {
  if (visualizerInstall === 'Downloading\u2026' || visualizerInstall === 'Installing\u2026') { return; }
  installProgress('Downloading\u2026');
  childProcess.execFile('curl', ['-sfL', '--max-time', '30', VISUALIZER_RELEASE + 'latest/download/apps.json'], function (err, out) {
    var pkg = err ? null : util.repoPackage(out, VISUALIZER_ID, VISUALIZER_RELEASE + 'download/');
    if (!pkg) { installProgress('Install failed: could not read the release'); return; }
    pkg.subscribe = true;
    var sub = service.subscribe('luna://org.webosbrew.hbchannel.service/install', pkg);
    sub.on('response', function (m) {
      var p = (m && m.payload) || {};
      dbg('visualizer install ' + JSON.stringify(p));
      if (p.returnValue === false) { installProgress('Install failed: ' + (p.errorText || 'unknown error')); sub.cancel(); }
      else if (p.finished) { installProgress(null); sub.cancel(); }
      else if (p.statusText) { installProgress(p.statusText === 'Downloading\u2026' ? p.statusText : 'Installing\u2026'); }
    });
  });
}

function setVisualizerScreensaver(on) {
  state.visualizerScreensaver = !!on;
  savePersist();
  syncPowerOffHold();
  pushStatus();
  return state.visualizerScreensaver;
}

/* ------------------------------------------------- screen and foreground app */
/* A blanked panel stays blank across input and app switches, which strands anyone
 * without a screen-on button, so turn it back on when the foreground app changes.
 * The visualizer keeps rendering while blanked or in the background, so freeze it
 * behind a blanked panel and close it once something else is in front. Freezing
 * needs the elevated (root) service. */
var foregroundAppId = null;
var screenOff = false;

function signalVisualizer(signal) {
  var pids = [];
  try { pids = fs.readdirSync('/proc'); } catch (e) {}
  pids.forEach(function (pid) {
    if (!/^[0-9]+$/.test(pid)) { return; }
    try {
      if (fs.readlinkSync('/proc/' + pid + '/exe').indexOf(VISUALIZER_ID) >= 0) {
        process.kill(Number(pid), signal);
        dbg(signal + ' visualizer ' + pid);
      }
    } catch (e) {}
  });
}

function freezeHiddenVisualizer() {
  signalVisualizer(screenOff && foregroundAppId === VISUALIZER_ID ? 'SIGSTOP' : 'SIGCONT');
}

var HYPERHDR_START = 'luna://org.webosbrew.hyperhdr.loader.service/start';
var powerState = null;

function startForegroundWatch() {
  try {
    var sub = service.subscribe('luna://com.webos.applicationManager/getForegroundAppInfo', { subscribe: true });
    sub.on('response', function (m) {
      var appId = m && m.payload && m.payload.appId;
      dbg('foreground ' + JSON.stringify(m && m.payload));
      if (!appId || appId === foregroundAppId) { return; }
      var previous = foregroundAppId;
      foregroundAppId = appId;
      if (bridge) { bridge.update(); }
      if (util.shouldWakeScreen(previous, appId, VISUALIZER_ID)) {
        // Fails harmlessly when the screen is already on.
        lunaSend(SS_TURNON, {}, function (p) { dbg('wake on ' + appId + ' ' + JSON.stringify(p)); });
      }
      freezeHiddenVisualizer();
      if (previous === VISUALIZER_ID) {
        lunaSend('luna://com.webos.applicationManager/closeByAppId', { id: VISUALIZER_ID }, function (p) { dbg('visualizer close ' + JSON.stringify(p)); });
      }
    });
    var power = service.subscribe('luna://com.webos.service.tvpower/power/getPowerState', { subscribe: true });
    power.on('response', function (m) {
      var st = m && m.payload && m.payload.state;
      dbg('power ' + JSON.stringify(m && m.payload));
      if (!st) { return; }
      if (st === 'Active' && powerState !== 'Active') {
        // Starts HyperHDR if it is not running; fails harmlessly without it installed.
        lunaSend(HYPERHDR_START, {}, function (p) { dbg('hyperhdr start ' + JSON.stringify(p)); });
      }
      powerState = st;
      screenOff = st === 'Screen Off';
      if (bridge) { bridge.update(); }
      freezeHiddenVisualizer();
    });
  } catch (e) { dbg('foreground watch failed ' + e); }
}

// The visualizer as the screensaver: it stays in front so the TV stays awake, with
// the panel blanked. The delay lets the app finish starting before it is frozen.
function startVisualizerScreensaver() {
  launchVisualizer(true);
  setTimeout(function () {
    lunaSend(SS_TURNOFF, {}, function (p) { dbg('screen off ' + JSON.stringify(p)); });
  }, 5000);
}

/* ------------------------------------------------------------- party mode */
function partySettings() {
  return party.merge(party.readFile(), state.party);
}

/* The visualizer runs jailed, so it reads what to show from one file and asks for
 * actions through another. */
var PARTY_STATE = '/media/developer/projectm-webos-party';
var PARTY_ACTION = '/media/developer/projectm-webos-party-action';
var feed = null, partyQr = null, partyUrl = null, partyToast = null, partyToastSeq = 0;
var partyWritten = null, partyTimer = null, lastAction = null;

function encodeQr(text) {
  var qr = qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  var size = qr.getModuleCount(), bits = '';
  for (var y = 0; y < size; y++) {
    for (var x = 0; x < size; x++) { bits += qr.isDark(y, x) ? '1' : '0'; }
  }
  return { size: size, bits: bits };
}

function writePartyState() {
  var text = party.render(partySettings(), partyQr, partyToast);
  if (text === partyWritten) { return; }
  try { persist.writeAtomic(PARTY_STATE, text); partyWritten = text; } catch (e) { dbg('party state ' + e); }
}

function readAction() {
  try { return fs.readFileSync(PARTY_ACTION, 'utf8').trim(); } catch (e) { return ''; }
}

// Each request is "<sequence> <action>"; anything else is ignored.
function runPartyAction() {
  var text = readAction();
  if (text === lastAction) { return; }
  lastAction = text;
  var action = text.split(' ')[1];
  if (action === 'skip' && feed) { feed.skip(); }
  else if (action === 'volume_up') { lunaSend(TV_VOL + 'volumeUp', {}, function () {}); }
  else if (action === 'volume_down') { lunaSend(TV_VOL + 'volumeDown', {}, function () {}); }
}

// Starts or stops the Music Assistant feed to match the settings and the server login.
function syncPartyFeed() {
  if (feed) { feed.end(); feed = null; }
  clearInterval(partyTimer);
  partyQr = partyUrl = partyToast = null;
  if (partySettings().enabled && state.server) {
    var base = buildBaseUrl(state.server);
    lastAction = readAction(); // a request left from last time is not run again
    partyTimer = setInterval(function () { runPartyAction(); writePartyState(); }, 500);
    feed = partyFeed.start({
      hostPort: base.replace(/^\w+:\/\//, ''),
      username: state.username,
      password: state.password,
      onUrl: function (url) {
        if (url === partyUrl) { return; }
        partyUrl = url;
        partyQr = url ? encodeQr(url) : null;
      },
      onToast: function (text) { partyToast = { seq: ++partyToastSeq, text: text }; writePartyState(); },
      log: dbg
    });
  }
  writePartyState();
}

// Shows the visualizer, with the panel on or off.
function applyParty() {
  var settings = partySettings();
  if (!settings.enabled) { lunaSend(SS_TURNON, {}, function () {}); return; }
  lunaSend(SS_TURNON, {}, function () {});
  launchVisualizer(false);
  if (!settings.screen) {
    setTimeout(function () { lunaSend(SS_TURNOFF, {}, function (p) { dbg('party screen off ' + JSON.stringify(p)); }); }, 5000);
  }
}

function setParty(change) {
  state.party[change.key] = change.value;
  savePersist();
  // The other settings only change what the visualizer draws.
  if (change.key === 'enabled') { syncPartyFeed(); syncPowerOffHold(); }
  if (change.key === 'enabled' || (change.key === 'screen' && partySettings().enabled)) { applyParty(); }
  writePartyState();
  pushStatus();
}

/* ---------------------------------------------------------- TV volume mode */
/* Off: MA volume scales only our stream, so music and the TV remote have separate
 * volumes. On: MA volume/mute set the TV's master volume, the stream plays at full
 * level, and TV remote changes are reported back to MA. */
var TV_VOL = 'luna://com.webos.service.audio/master/';
var tvVol = { volume: null, muted: false };

function startTvVolumeWatch() {
  try {
    var sub = service.subscribe(TV_VOL + 'getVolume', { subscribe: true });
    sub.on('response', function (m) {
      var v = (m && m.payload && m.payload.volumeStatus) || {};
      if (typeof v.volume !== 'number') { return; }
      var changed = v.volume !== tvVol.volume || !!v.muteStatus !== tvVol.muted;
      tvVol.volume = v.volume;
      tvVol.muted = !!v.muteStatus;
      if (changed && state.tvVolume && player && player.isConnected) {
        try { player.protocolHandler.sendStateUpdate(); } catch (e) {}
      }
    });
  } catch (e) { dbg('tv volume watch failed ' + e); }
}

function setTvVolumeLevel(volume, muted) {
  service.call(TV_VOL + 'setVolume', { volume: clampVol(volume) }, function () {});
  service.call(TV_VOL + 'muteVolume', { mute: !!muted }, function () {});
}

function externalVolume() {
  var sm = player && player.stateManager;
  return tvVol.volume === null
    ? { volume: sm ? sm.volume : 100, muted: sm ? sm.muted : false }
    : { volume: tvVol.volume, muted: tvVol.muted };
}

// Applies the mode to a live player without reconnecting.
function applyTvVolumeMode() {
  if (!player) { return; }
  try {
    player.protocolHandler.useHardwareVolume = state.tvVolume;
    player.audioProcessor.updateVolume();
    if (player.isConnected) { player.protocolHandler.sendStateUpdate(); }
  } catch (e) { dbg('applyTvVolumeMode failed ' + e); }
}

function setTvVolume(on) {
  state.tvVolume = !!on;
  savePersist();
  applyTvVolumeMode();
  pushStatus();
  return state.tvVolume;
}

function setKeepAwake(on) {
  state.keepAwake = !!on;
  savePersist();
  // If turning on after the panel already blanked, wake it now.
  if (state.keepAwake) { try { service.call(SS_TURNON, {}, function () {}); } catch (e) {} }
  pushStatus();
  return state.keepAwake;
}

/* ------------------------------------------------------ boot autostart */
/* Without this the daemon only becomes resident once the app is opened (it grabs
 * the keep-alive then). To survive a reboot we register a persistent ActivityManager
 * activity with a `boot` trigger that relaunches the service. NOTE: autostart for
 * unprivileged dev-mode services is firmware-dependent — wrapped in try/catch and
 * must be verified on hardware across a real power cycle. */
var BOOT_ACTIVITY = SERVICE_ID + '.boot';
var bootActivityId = null;

function setBootOnStart(on) {
  state.bootOnStart = !!on;
  savePersist();
  if (state.bootOnStart) { createBootActivity(); } else { removeBootActivity(); }
  pushStatus();
  return state.bootOnStart;
}

function createBootActivity() {
  try {
    service.call('luna://com.webos.service.activitymanager/create', {
      activity: {
        name: BOOT_ACTIVITY,
        description: 'Relaunch Sendspin daemon at boot',
        type: { persist: true, explicit: true, continuous: true },
        requirements: { boot: true },
        callback: { method: 'luna://' + SERVICE_ID + '/status', params: {} }
      },
      start: true, replace: true, subscribe: false
    }, function (m) {
      var p = (m && m.payload) || {};
      if (p.activityId != null) { bootActivityId = p.activityId; }
      dbg('boot activity create -> ' + JSON.stringify(p));
    });
  } catch (e) { dbg('createBootActivity failed ' + e); }
}

function removeBootActivity() {
  try {
    var params = bootActivityId != null ? { activityId: bootActivityId } : { activityName: BOOT_ACTIVITY };
    service.call('luna://com.webos.service.activitymanager/cancel', params, function () {});
    bootActivityId = null;
  } catch (e) { dbg('removeBootActivity failed ' + e); }
}

function snapshot() {
  return {
    status: state.status,
    elevated: process.getuid() === 0,
    server: state.server,
    username: state.username,        // password is never echoed back
    playerName: state.playerName,
    bootOnStart: state.bootOnStart,
    defaultVolume: state.defaultVolume,
    keepAwake: state.keepAwake,
    visualizerScreensaver: state.visualizerScreensaver,
    visualizerVersion: visualizerVersion(),
    visualizerInstall: visualizerInstall,
    tvVolume: state.tvVolume,
    mqttServer: state.mqtt ? state.mqtt.host : null,
    mqttConnected: !!(bridge && bridge.isConnected()),
    configPin: state.configPin,      // shown on the TV; required by the LAN page
    retrying: state.retrying,
    nextRetryMs: state.nextRetryMs,
    track: state.track,
    error: state.error,
    connected: !!(player && player.isConnected),
    configUrl: lanIp() ? ('http://' + lanIp() + ':' + CONFIG_HTTP_PORT) : null
  };
}

function pushStatus() {
  if (bridge) { bridge.update(); }
  for (var i = statusSubscribers.length - 1; i >= 0; i--) {
    try {
      statusSubscribers[i].respond({ returnValue: true, subscribed: true, state: snapshot() });
    } catch (e) {
      statusSubscribers.splice(i, 1);
    }
  }
}

function setStatus(s, err) {
  state.status = s;
  state.error = err || null;
  if (err) { console.error('Sendspin service:', err); }
  syncPowerOffHold();
  pushStatus();
}

/* The TV turns itself off after 15 min on an input with no signal, through either of two
 * settings. Hold both off while music plays, or while the visualizer screensaver replaces
 * that shutdown, and put the user's values back after. settingsservice denies this service's
 * own Luna handle even when elevated, so the calls go through a root luna-send instead. */
var SETTINGS = 'luna://com.webos.settingsservice/';
var POWER_OFF_KEYS = ['noSignalAutoOff', 'autoOff15Min'];
var savedPowerOff = {}; // the user's values while held off, by key
var holdingPowerOff = false;

// A luna-send started on the heels of another can abort before it answers, so try again
// a moment later.
var SEND_TRIES = 3, SEND_RETRY_MS = 2000;
function lunaSend(uri, params, cb, tries) {
  tries = tries || 1;
  childProcess.execFile('luna-send', ['-n', '1', uri, JSON.stringify(params)], { timeout: 10000 }, function (err, out) {
    var payload = null;
    try { payload = JSON.parse(out); } catch (e) {
      if (tries < SEND_TRIES) { setTimeout(function () { lunaSend(uri, params, cb, tries + 1); }, SEND_RETRY_MS); return; }
      payload = { returnValue: false, errorText: String(err || out) };
    }
    cb(payload);
  });
}

function syncPowerOffHold() {
  holdPowerOff(partySettings().enabled || state.visualizerScreensaver || state.status === 'playing' || state.status === 'buffering');
}

function holdPowerOff(hold) {
  if (hold === holdingPowerOff) { return; }
  holdingPowerOff = hold;
  if (hold) {
    lunaSend(SETTINGS + 'getSystemSettings', { category: 'time', keys: POWER_OFF_KEYS }, function (p) {
      dbg('power-off settings ' + JSON.stringify(p));
      if (!holdingPowerOff) { return; }
      var off = {};
      POWER_OFF_KEYS.forEach(function (k) {
        var v = p.settings && p.settings[k];
        if (v && v !== 'off') { savedPowerOff[k] = v; off[k] = 'off'; }
      });
      if (Object.keys(off).length) { savePersist(); setPowerOff(off); }
    });
  } else if (Object.keys(savedPowerOff).length) {
    setPowerOff(savedPowerOff);
    savedPowerOff = {};
    savePersist();
  }
}

function setPowerOff(settings) {
  lunaSend(SETTINGS + 'setSystemSettings', { category: 'time', settings: settings }, function (p) {
    dbg('power-off set ' + JSON.stringify(settings) + ' ' + JSON.stringify(p));
  });
}

/* With those held off, do their job: after as long with no signal, show the visualizer
 * with the panel off. */
var NO_SIGNAL_MS = 15 * 60000, NO_SIGNAL_POLL_MS = 30000;
var noSignalSince = null;

setInterval(function () {
  if (!state.visualizerScreensaver || partySettings().enabled) { noSignalSince = null; return; }
  lunaSend(VIDEO_STATUS, {}, function (p) {
    if (!util.noSignal(p)) { noSignalSince = null; return; }
    if (noSignalSince === null) { noSignalSince = Date.now(); }
    if (Date.now() - noSignalSince < NO_SIGNAL_MS) { return; }
    dbg('no signal: visualizer screensaver');
    noSignalSince = null;
    startVisualizerScreensaver();
  });
}, NO_SIGNAL_POLL_MS);

/* ------------------------------------------------------ Home Assistant (MQTT) */
var bridge = null;

// The address of the LAN interface, which names this TV across restarts.
function lanMac() {
  var ifaces = os.networkInterfaces();
  var ip = lanIp();
  for (var name in ifaces) {
    var addrs = ifaces[name] || [];
    for (var i = 0; i < addrs.length; i++) {
      if (addrs[i].address === ip) { return addrs[i].mac; }
    }
  }
  return null;
}

function socTemperature() {
  try { return Math.round(Number(fs.readFileSync('/sys/class/thermal/thermal_zone0/temp', 'utf8')) / 1000); }
  catch (e) { return null; }
}

function onOff(v) { return v ? 'ON' : 'OFF'; }

function bridgeValues() {
  return Object.assign(party.values(partySettings()), {
    screen: onOff(!screenOff),
    visualizer_screensaver: onOff(state.visualizerScreensaver),
    tv_volume: onOff(state.tvVolume),
    app: foregroundAppId,
    status: state.status,
    temperature: socTemperature(),
    ma_server: state.server || '',
    ma_username: state.username || '',
    player_name: state.playerName
  });
}

function bridgeCommand(key, payload) {
  var on = payload === 'ON';
  var change = party.command(key, payload);
  if (change) {
    setParty(change);
  } else if (key === 'screen') {
    lunaSend(on ? SS_TURNON : SS_TURNOFF, {}, function (p) { dbg('mqtt screen ' + payload + ' ' + JSON.stringify(p)); });
  } else if (key === 'visualizer_screensaver') {
    setVisualizerScreensaver(on);
  } else if (key === 'tv_volume') {
    setTvVolume(on);
  } else if (key === 'visualizer') {
    lunaSend(SS_TURNON, {}, function () {});
    launchVisualizer(true);
  } else if (key === 'screensaver') {
    startVisualizerScreensaver();
  } else if (key === 'ma_server') {
    // A new server starts without the old login, so a stored password never goes to it.
    var server = payload.trim();
    if (server === (state.server || '')) { return; }
    applyConfig({ server: server, username: '', password: '' });
  } else if (key === 'ma_username') {
    applyConfig({ server: state.server, username: payload.trim() });
  } else if (key === 'ma_password') {
    applyConfig({ server: state.server, password: payload });
  } else if (key === 'player_name' && payload.trim()) {
    applyConfig({ server: state.server, playerName: payload.trim() });
  }
}

// (Re)connects to the configured broker. The network may not be up yet at boot.
function startBridge() {
  if (bridge) { bridge.end(); bridge = null; }
  if (!state.mqtt) { return; }
  var mac = lanMac();
  if (!mac) { setTimeout(startBridge, 10000); return; }
  bridge = haMqtt.start({
    host: state.mqtt.host,
    port: state.mqtt.port,
    username: state.mqtt.username,
    password: state.mqtt.password,
    mac: mac,
    name: state.playerName,
    version: require('./package.json').version,
    read: bridgeValues,
    command: bridgeCommand,
    log: dbg
  });
}

setInterval(function () { if (bridge) { bridge.update(); } }, 30000);

// Replaces the broker settings as a whole, so a stored password never goes to a new host.
function setMqtt(p) {
  state.mqtt = p && p.host
    ? { host: p.host, port: Number(p.port) || 1883, username: p.username || '', password: p.password || '' }
    : null;
  savePersist();
  startBridge();
  return snapshot();
}

/* ----------------------------------------------------------------- sink */
/* GstSink lives in gst-sink.js (reusable + on-device testable). Wrap each one so
 * its lifecycle events drive the service status. */

function makeSink(format) {
  var sink = new GstSink(format, function (name, detail) {
    if (name === 'error') { setStatus('error', 'gst: ' + detail); }
    else if (name === 'exit') { if (state.status === 'playing') { setStatus('buffering'); } }
    else if (name === 'write') {
      if (state.status === 'buffering' || state.status === 'connecting') { setStatus('playing'); }
    }
  });
  // In TV volume mode the TV applies volume/mute, so the stream stays at full level.
  var setStreamVolume = sink.setVolume;
  sink.setVolume = function (volumePct, muted) {
    if (state.tvVolume) { setStreamVolume.call(sink, 100, false); }
    else { setStreamVolume.call(sink, volumePct, muted); }
  };
  return sink;
}

/* ---------------------------------------------------- Music Assistant player */

function buildBaseUrl(server) { return util.buildBaseUrl(server, MA_SENDSPIN_PORT); }

function onCoreState(s) {
  if (s.serverState && s.serverState.metadata) {
    var m = s.serverState.metadata;
    state.track = {
      title: m.title || null,
      artist: m.artist || null,
      artwork: m.artwork_url || m.art || m.image || null,
      duration: (m.progress && m.progress.track_duration) || null,
      position: (m.progress && m.progress.track_progress) || null
    };
  }
  if (s.groupState && s.groupState.playback_state) {
    state.status = (s.groupState.playback_state === 'playing') ? 'playing' : 'paused';
    syncPowerOffHold();
  }
  // A live connection means any pending reconnect backoff can be reset.
  if (player && player.isConnected) { clearReconnect(); }
  dbg('onCoreState pb=' + (s.groupState && s.groupState.playback_state) + ' isConnected=' + !!(player && player.isConnected));
  pushStatus();
}

/* ------------------------------------------------------ reconnect backoff */
/* The WebSocket to MA can drop (server restart, network blip). Rather than sit in
 * an error state until the user re-saves, retry with capped exponential backoff,
 * and surface the pending retry in status so the UIs can show it. */
var RECONNECT_BASE = 2000, RECONNECT_MAX = 60000;
var reconnectTimer = null, reconnectDelay = RECONNECT_BASE;

// Cancel a pending retry without touching the backoff delay (used when a connect
// is starting for another reason, so we don't fire two connects at once).
function cancelReconnectTimer() {
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
}

function scheduleReconnect(reason) {
  if (!state.server || reconnectTimer) { return; }
  state.retrying = true;
  state.nextRetryMs = reconnectDelay;
  dbg('reconnect in ' + reconnectDelay + 'ms (' + reason + ')');
  pushStatus();
  var delay = reconnectDelay;
  reconnectDelay = Math.min(RECONNECT_MAX, reconnectDelay * 2); // grow for next time
  reconnectTimer = setTimeout(function () {
    reconnectTimer = null;
    if (state.server) { connect(); }
  }, delay);
}

// Full reset: cancel any retry AND drop the backoff back to base. Called on a
// successful connection and on user-initiated (re)configuration.
function clearReconnect() {
  cancelReconnectTimer();
  reconnectDelay = RECONNECT_BASE;
  if (state.retrying) { state.retrying = false; state.nextRetryMs = null; }
}

// Monotonic connect generation. Every connect() bumps it; any async work (login,
// player creation) carries the generation it started under and bails if a newer
// connect() has superseded it. This collapses duplicate/rapid setServer calls
// into a single live player — critical because MA dedups players by client_id, so
// multiple players sharing our client_id would evict each other and flap.
var connectGen = 0;
var connectStartedAt = 0;

function startPlayer(baseUrl, authToken, gen) {
  if (gen !== connectGen) { dbg('startPlayer superseded gen=' + gen + ' cur=' + connectGen); return; }
  if (player) { try { player.disconnect(); } catch (e) {} player = null; }
  var safeId = 'webos-' + state.playerName.toLowerCase().replace(/[^a-z0-9]/g, '-');
  var thisPlayer = new SendspinPlayer({
    playerId: safeId,
    clientName: state.playerName,
    baseUrl: baseUrl,
    authToken: authToken,               // null when MA has no auth; else MA access token
    codecs: ['flac', 'pcm'],            // on-device gstreamer decoders (no Opus)
    storage: null,
    createSink: makeSink,
    useHardwareVolume: state.tvVolume,
    onVolumeCommand: setTvVolumeLevel,
    getExternalVolume: externalVolume,
    onStateChange: function (s) { if (thisPlayer === player) { onCoreState(s); } }
  });
  player = thisPlayer;
  // Seed the player with the configured default volume; MA may override it on
  // connect if it remembers a volume for this player. Applied to the stream when
  // the first sink is created.
  try { thisPlayer.setVolume(state.defaultVolume); } catch (e) { dbg('setVolume default failed ' + e); }
  dbg('startPlayer connecting gen=' + gen + ' to ' + baseUrl);
  player.connect()
    .then(function () { dbg('player.connect() resolved isConnected=' + thisPlayer.isConnected); })
    .catch(function (e) {
      dbg('player.connect() rejected ' + (e && (e.message || e)));
      if (thisPlayer === player) { setStatus('error', 'connect ' + baseUrl + ': ' + e); scheduleReconnect('connect failed'); }
    });
}

function connect() {
  var gen = ++connectGen;
  connectStartedAt = Date.now();
  cancelReconnectTimer();                // a connect is starting; don't double-fire
  if (player) { try { player.disconnect(); } catch (e) {} player = null; }
  if (!state.server) { clearReconnect(); setStatus('idle'); return; } // keep-alive stays (LAN config server)
  var baseUrl;
  try { baseUrl = buildBaseUrl(state.server); }
  catch (e) { setStatus('error', 'bad server "' + state.server + '": ' + e); return; }
  startKeepAlive();                      // stay resident while we hold a connection
  setStatus('connecting');

  if (state.username) {
    // MA has auth: exchange username/password for an access token, then connect.
    var hostPort = new URL(baseUrl).host;
    maLogin.getToken(hostPort, state.username, state.password, function (err, token) {
      if (gen !== connectGen) { dbg('login superseded gen=' + gen + ' cur=' + connectGen); return; }
      if (err) { setStatus('error', 'login: ' + (err.message || err)); scheduleReconnect('login failed'); return; }
      startPlayer(baseUrl, token, gen);
    });
  } else {
    startPlayer(baseUrl, null, gen);
  }
}

function forward(command) {
  if (!player || !player.isConnected) { return { ok: false, reason: 'not connected' }; }
  try { player.sendCommand(command); return { ok: true }; }
  catch (e) { return { ok: false, reason: String(e) }; }
}

/* Shared config entry point used by both the Luna API (setServer) and the LAN
 * config web server (POST /api/config). Sets server/creds/name and (re)connects. */
function savePersist() {
  persist.save({
    server: state.server,
    username: state.username,
    password: state.password,
    playerName: state.playerName,
    bootOnStart: state.bootOnStart,
    defaultVolume: state.defaultVolume,
    keepAwake: state.keepAwake,
    visualizerScreensaver: state.visualizerScreensaver,
    tvVolume: state.tvVolume,
    mqtt: state.mqtt,
    party: state.party,
    noSignalAutoOff: savedPowerOff.noSignalAutoOff,
    autoOff15Min: savedPowerOff.autoOff15Min,
    configPin: state.configPin
  });
}

function applyConfig(p) {
  p = p || {};
  dbg('applyConfig server=' + p.server);
  if (p.playerName) { state.playerName = p.playerName; }
  if (p.defaultVolume !== undefined && p.defaultVolume !== null && p.defaultVolume !== '') {
    var dv = clampVol(p.defaultVolume);
    if (dv !== null) { state.defaultVolume = dv; }
  }
  if (p.keepAwake !== undefined) { setKeepAwake(p.keepAwake); }
  if (p.visualizerScreensaver !== undefined) { setVisualizerScreensaver(p.visualizerScreensaver); }
  if (p.tvVolume !== undefined) { setTvVolume(p.tvVolume); }
  if (p.bootOnStart !== undefined) { setBootOnStart(p.bootOnStart); }
  state.server = p.server || null;
  if (p.username !== undefined) { state.username = p.username || null; }
  if (p.password !== undefined) { state.password = p.password || null; }
  savePersist();   // survive app reinstall / reboot
  clearReconnect(); // a fresh user-initiated config resets the backoff
  connect();
  syncPartyFeed(); // the server or login may have changed
  return snapshot();
}

/* --------------------------------------------------------------- Luna API */

/* Wrap service.register so every inbound Luna method call is traced to the debug
 * log. Invaluable on-device: webOS discards a JS service's stdout, so this is the
 * only way to confirm the app's transport/config calls actually reach the service
 * (e.g. after an id rename, where a bad bus name silently drops every call). */
function reg(name, handler) {
  service.register(name, function (msg) {
    try { dbg('luna ' + name + ' ' + JSON.stringify((msg && msg.payload) || {}, function (k, v) { return k === 'password' ? '***' : v; })); } catch (e) {}
    return handler(msg);
  });
}

reg('setServer', function (msg) {
  var state2 = applyConfig(msg.payload || {});
  msg.respond({ returnValue: true, state: state2 });
});

reg('discover', function (msg) {
  var timeout = (msg.payload && msg.payload.timeoutMs) || 3000;
  mdns.discover(timeout, function (err, servers) {
    msg.respond({ returnValue: !err, error: err ? String(err.message || err) : null, servers: servers || [] });
  });
});

reg('setPlayerName', function (msg) {
  state.playerName = (msg.payload && msg.payload.playerName) || state.playerName;
  savePersist();
  if (state.server) { connect(); } // re-register under the new name
  msg.respond({ returnValue: true, state: snapshot() });
});

reg('setKeepAwake', function (msg) {
  var on = setKeepAwake(!!(msg.payload && msg.payload.keepAwake));
  msg.respond({ returnValue: true, keepAwake: on, state: snapshot() });
});

// Open the visualizer on demand (e.g. from a remapped remote button). Opens it as a
// screensaver unless called with { screensaver: false }.
reg('showVisualizer', function (msg) {
  var asScreensaver = !(msg.payload && msg.payload.screensaver === false);
  launchVisualizer(asScreensaver);
  msg.respond({ returnValue: true, screensaver: asScreensaver });
});

reg('setVisualizerScreensaver', function (msg) {
  var on = setVisualizerScreensaver(!!(msg.payload && msg.payload.visualizerScreensaver));
  msg.respond({ returnValue: true, visualizerScreensaver: on, state: snapshot() });
});

reg('installVisualizer', function (msg) {
  installVisualizer();
  msg.respond({ returnValue: true, state: snapshot() });
});

reg('setMqtt', function (msg) {
  msg.respond({ returnValue: true, state: setMqtt(msg.payload || {}) });
});

reg('setTvVolume', function (msg) {
  var on = setTvVolume(!!(msg.payload && msg.payload.tvVolume));
  msg.respond({ returnValue: true, tvVolume: on, state: snapshot() });
});

reg('setBootOnStart', function (msg) {
  var on = setBootOnStart(!!(msg.payload && msg.payload.bootOnStart));
  msg.respond({ returnValue: true, bootOnStart: on, state: snapshot() });
});

reg('play', function (msg) {
  if (!player) { connect(); }
  var r = forward('play');
  msg.respond({ returnValue: r.ok, reason: r.reason, state: snapshot() });
});

reg('pause', function (msg) {
  var r = forward('pause');
  msg.respond({ returnValue: r.ok, reason: r.reason, state: snapshot() });
});

reg('stop', function (msg) {
  var r = forward('stop');
  msg.respond({ returnValue: r.ok, reason: r.reason, state: snapshot() });
});

reg('next', function (msg) {
  var r = forward('next');
  msg.respond({ returnValue: r.ok, reason: r.reason, state: snapshot() });
});

reg('previous', function (msg) {
  var r = forward('previous');
  msg.respond({ returnValue: r.ok, reason: r.reason, state: snapshot() });
});

reg('disconnect', function (msg) {
  state.server = null;
  savePersist();                         // forget the server across reinstall/reboot too
  clearReconnect();                      // stop any pending retry
  if (player) { try { player.disconnect(); } catch (e) {} player = null; }
  setStatus('idle');                     // keep-alive stays so the LAN config UI lives on
  msg.respond({ returnValue: true, state: snapshot() });
});

reg('status', function (msg) {
  if (msg.isSubscription) { statusSubscribers.push(msg); }
  msg.respond({ returnValue: true, subscribed: !!msg.isSubscription, state: snapshot() });
});

/* ----------------------------------------------------- LAN config web server */
/* Serve the config page (and /api/discover + /api/config) to any device on the
 * LAN, so the player can be set up from a computer/phone keyboard. Holding the
 * keep-alive while it runs keeps the service (and the page, and any MA connection)
 * resident after the app has been opened once — until the TV reboots or a bootd
 * autostart (Phase 5b) makes it always-on. */
configHttp.start(CONFIG_HTTP_PORT, {
  snapshot: snapshot,
  discover: function (cb) { mdns.discover(3000, cb); }, // config-http calls discover(cb)
  applyConfig: applyConfig,
  setKeepAwake: setKeepAwake,
  setBootOnStart: setBootOnStart,
  setTvVolume: setTvVolume,
  setMqtt: setMqtt,
  installVisualizer: installVisualizer,
  setVisualizerScreensaver: setVisualizerScreensaver,
  getPin: function () { return state.configPin; }
});
startKeepAlive();
startScreenSaverGuard();
startTvVolumeWatch();
startForegroundWatch();

/* Standby suspends the TV: this process freezes and the network drops, but the socket
 * to Music Assistant still looks open until TCP gives up, over a minute after resume.
 * A tick that arrives far later than scheduled means the process was suspended, so
 * reconnect at once. The same tick reconnects when a connect stalls: a socket that
 * never opens or fails, or one that drops later, leaves no retry scheduled. */
var WAKE_TICK_MS = 5000, WAKE_GAP_MS = 15000, CONNECT_STALL_MS = 30000, lastWakeTick = Date.now();
setInterval(function () {
  var now = Date.now();
  if (util.resumedFromSuspend(lastWakeTick, now, WAKE_GAP_MS) && state.server) {
    dbg('resumed after ' + (now - lastWakeTick) + 'ms: reconnecting');
    connect();
  } else if (state.server && util.connectStalled(!!(player && player.isConnected), !!reconnectTimer, connectStartedAt, now, CONNECT_STALL_MS)) {
    dbg('no connection ' + (now - connectStartedAt) + 'ms after connect: reconnecting');
    connect();
  }
  lastWakeTick = now;
}, WAKE_TICK_MS);

/* Restore config saved on the persistent partition (survives app reinstall/reboot)
 * and reconnect on our own — no need to wait for the app to re-push it. */
(function restorePersisted() {
  var saved = persist.load();
  if (saved) {
    if (saved.playerName) { state.playerName = saved.playerName; }
    if (typeof saved.bootOnStart === 'boolean') { state.bootOnStart = saved.bootOnStart; }
    if (saved.defaultVolume !== undefined) { var sv = clampVol(saved.defaultVolume); if (sv !== null) { state.defaultVolume = sv; } }
    if (typeof saved.keepAwake === 'boolean') { state.keepAwake = saved.keepAwake; }
    // winampScreensaver is the name this setting had in v1.2.0.
    var vis = typeof saved.visualizerScreensaver === 'boolean' ? saved.visualizerScreensaver : saved.winampScreensaver;
    if (typeof vis === 'boolean') { state.visualizerScreensaver = vis; }
    if (typeof saved.tvVolume === 'boolean') { state.tvVolume = saved.tvVolume; }
    if (saved.configPin) { state.configPin = String(saved.configPin); }
    state.server = saved.server || null;
    state.mqtt = saved.mqtt || null;
    state.party = saved.party || {};
    POWER_OFF_KEYS.forEach(function (k) { if (saved[k]) { savedPowerOff[k] = saved[k]; } });
    state.username = saved.username || null;
    state.password = saved.password || null;
    dbg('restored persisted config server=' + state.server + ' (' + persist.path() + ')');
  } else {
    dbg('no persisted config');
  }
  // Generate a stable LAN-config PIN once, then persist it so it doesn't churn.
  if (!state.configPin) { state.configPin = util.makePin(); savePersist(); }
  // Honor the boot-autostart flag (registers/cancels the boot activity).
  if (state.bootOnStart) { createBootActivity(); } else { removeBootActivity(); }
  if (state.server) { connect(); }
  syncPartyFeed();
  syncPowerOffHold();
  startBridge();
})();

/* The watcher outlives this process, which an uninstall kills; see uninstall-watch.sh.
 * Only root can delete the saved config, and one watcher is enough. */
var WATCH_PID = '/tmp/sendspin-uninstall-watch.pid';
function startUninstallWatch() {
  var appinfo = __dirname + '/../../applications/' + SERVICE_ID.replace(/\.service$/, '') + '/appinfo.json';
  if (process.getuid() !== 0 || !fs.existsSync(appinfo)) { return; }
  try {
    var old = fs.readFileSync(WATCH_PID, 'utf8');
    if (fs.readFileSync('/proc/' + old + '/cmdline', 'utf8').indexOf('uninstall-watch') >= 0) { process.kill(+old); }
  } catch (e) { /* none running */ }
  var script = fs.readFileSync(__dirname + '/uninstall-watch.sh', 'utf8');
  var child = childProcess.spawn('sh', ['-c', script, 'uninstall-watch', appinfo, '10'].concat(persist.paths),
    { detached: true, stdio: 'ignore' });
  child.unref();
  fs.writeFileSync(WATCH_PID, String(child.pid));
}
startUninstallWatch();

console.log('Sendspin WebOS service ready:', SERVICE_ID);
