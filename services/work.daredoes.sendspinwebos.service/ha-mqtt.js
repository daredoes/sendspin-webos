/*
 * ha-mqtt.js — present this TV to Home Assistant as one device through MQTT
 * discovery. node 8.12 compatible.
 */
'use strict';

var mqtt = require('./mqtt');

var ENTITIES = [
  { component: 'switch', key: 'screen', name: 'Screen', icon: 'mdi:television' },
  { component: 'switch', key: 'visualizer_screensaver', name: 'Visualizer screensaver', icon: 'mdi:sine-wave' },
  { component: 'switch', key: 'tv_volume', name: 'Link music volume to TV volume', icon: 'mdi:volume-source' },
  { component: 'switch', key: 'party_mode', name: 'Party mode', icon: 'mdi:party-popper' },
  { component: 'switch', key: 'party_screen', name: 'Party screen', icon: 'mdi:television-shimmer' },
  { component: 'switch', key: 'party_qr', name: 'Party QR code', icon: 'mdi:qrcode' },
  { component: 'switch', key: 'party_toasts', name: 'Party song toasts', icon: 'mdi:message-badge' },
  { component: 'switch', key: 'party_remote', name: 'Party remote keys', icon: 'mdi:remote-tv' },
  { component: 'select', key: 'party_presets', name: 'Party visuals', icon: 'mdi:palette', options: ['all', 'favorites'] },
  { component: 'button', key: 'visualizer', name: 'Visualizer', icon: 'mdi:sine-wave' },
  { component: 'button', key: 'screensaver', name: 'Screensaver', icon: 'mdi:power-sleep' },
  { component: 'sensor', key: 'app', name: 'Foreground app', icon: 'mdi:application' },
  { component: 'sensor', key: 'status', name: 'Sendspin status', icon: 'mdi:music' },
  { component: 'sensor', key: 'temperature', name: 'SoC temperature', device_class: 'temperature', unit_of_measurement: '°C' },
  { component: 'text', key: 'ma_server', name: 'Music Assistant server', icon: 'mdi:server', entity_category: 'config' },
  { component: 'text', key: 'ma_username', name: 'Music Assistant username', icon: 'mdi:account', entity_category: 'config' },
  // Write only: the password is never published.
  { component: 'text', key: 'ma_password', name: 'Music Assistant password', icon: 'mdi:key', entity_category: 'config', mode: 'password', writeOnly: true },
  { component: 'text', key: 'player_name', name: 'Player name', icon: 'mdi:rename', entity_category: 'config' }
];

// The retained discovery messages for a TV; mac identifies it across restarts.
function discovery(mac, name, version) {
  var node = 'sendspin_' + mac.replace(/:/g, '');
  var base = 'sendspin/' + node;
  var device = { identifiers: [node], connections: [['mac', mac]], name: name, manufacturer: 'LG', sw_version: version };
  return ENTITIES.map(function (e) {
    var config = { name: e.name, unique_id: node + '_' + e.key, availability_topic: base + '/availability', device: device };
    ['icon', 'device_class', 'unit_of_measurement', 'entity_category', 'mode', 'options'].forEach(function (k) { if (e[k]) { config[k] = e[k]; } });
    if (e.component !== 'button' && !e.writeOnly) { config.state_topic = base + '/' + e.key; }
    if (e.component !== 'sensor') { config.command_topic = base + '/' + e.key + '/set'; }
    return { topic: 'homeassistant/' + e.component + '/' + node + '/' + e.key + '/config', payload: JSON.stringify(config) };
  });
}

// opts: { host, port, username, password, mac, name, version, read() -> { key: value },
//         command(key, payload), log(line) }
function start(opts) {
  var base = 'sendspin/sendspin_' + opts.mac.replace(/:/g, '');
  var sent = {};
  var client = mqtt.connect({
    host: opts.host,
    port: opts.port,
    username: opts.username,
    password: opts.password,
    clientId: base.split('/')[1],
    willTopic: base + '/availability',
    willPayload: 'offline',
    log: opts.log,
    onConnect: function () {
      sent = {};
      discovery(opts.mac, opts.name, opts.version).forEach(function (m) { client.publish(m.topic, m.payload, true); });
      client.publish(base + '/availability', 'online', true);
      client.subscribe(base + '/+/set');
      update();
    },
    onMessage: function (topic, payload) {
      var parts = topic.split('/');
      if (parts[3] === 'set') { opts.command(parts[2], payload); }
    }
  });

  // Publishes the values that changed since the last call.
  function update() {
    if (!client.isConnected()) { return; }
    var values = opts.read();
    Object.keys(values).forEach(function (key) {
      if (values[key] === null || values[key] === undefined || values[key] === sent[key]) { return; }
      sent[key] = values[key];
      client.publish(base + '/' + key, values[key], true);
    });
  }

  return {
    update: update,
    isConnected: client.isConnected,
    end: function () { client.publish(base + '/availability', 'offline', true); client.end(); }
  };
}

module.exports = { start: start, discovery: discovery };
