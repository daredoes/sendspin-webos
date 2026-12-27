/*
 * mqtt.js — just enough MQTT 3.1.1 for the Home Assistant bridge: connect with a
 * last will, publish and subscribe at QoS 0, ping, and reconnect. node 8.12 compatible.
 */
'use strict';

var net = require('net');

var PING_MS = 30000, DEAD_MS = 75000, RETRY_MS = 10000;

function str(s) {
  var b = Buffer.from(String(s), 'utf8');
  var len = Buffer.alloc(2);
  len.writeUInt16BE(b.length, 0);
  return Buffer.concat([len, b]);
}

function packet(header, parts) {
  var body = Buffer.concat(parts || []);
  var head = [header];
  var n = body.length;
  do {
    var digit = n % 128;
    n = Math.floor(n / 128);
    head.push(n ? digit | 128 : digit);
  } while (n);
  return Buffer.concat([Buffer.from(head), body]);
}

// Splits complete packets off the front of buf; returns { packets, rest }.
function parse(buf) {
  var packets = [];
  for (;;) {
    var len = 0, mult = 1, i = 1, digit = 128;
    while (digit & 128) {
      if (i >= buf.length) { return { packets: packets, rest: buf }; }
      digit = buf[i++];
      len += (digit & 127) * mult;
      mult *= 128;
    }
    if (buf.length < i + len) { return { packets: packets, rest: buf }; }
    packets.push({ header: buf[0], body: buf.slice(i, i + len) });
    buf = buf.slice(i + len);
  }
}

// opts: { host, port, clientId, username, password, willTopic, willPayload,
//         onConnect(), onMessage(topic, text), log(line) }
function connect(opts) {
  var sock = null, timer = null, retry = null, ready = false, ended = false, lastRx = 0, packetId = 0;
  var log = opts.log || function () {};

  function write(buf) { if (sock && ready) { sock.write(buf); } }

  function open() {
    var buf = Buffer.alloc(0);
    lastRx = Date.now();
    sock = net.connect(opts.port || 1883, opts.host, function () {
      var flags = 0x02; // clean session
      var tail = [str(opts.clientId)];
      if (opts.willTopic) { flags |= 0x24; tail.push(str(opts.willTopic), str(opts.willPayload)); }
      if (opts.username) { flags |= 0x80; }
      if (opts.password) { flags |= 0x40; }
      if (opts.username) { tail.push(str(opts.username)); }
      if (opts.password) { tail.push(str(opts.password)); }
      sock.write(packet(0x10, [str('MQTT'), Buffer.from([4, flags, 0, 60])].concat(tail)));
    });
    sock.on('data', function (chunk) {
      lastRx = Date.now();
      var out = parse(Buffer.concat([buf, chunk]));
      buf = out.rest;
      out.packets.forEach(function (p) {
        var type = p.header >> 4;
        if (type === 2) {
          if (p.body[1] !== 0) { log('mqtt refused, code ' + p.body[1]); sock.destroy(); return; }
          ready = true;
          if (opts.onConnect) { opts.onConnect(); }
        } else if (type === 3 && opts.onMessage) {
          var topicLen = p.body.readUInt16BE(0);
          var start = 2 + topicLen + (p.header & 0x06 ? 2 : 0);
          opts.onMessage(p.body.slice(2, 2 + topicLen).toString('utf8'), p.body.slice(start).toString('utf8'));
        }
      });
    });
    sock.on('error', function (e) { log('mqtt ' + e.message); });
    sock.on('close', function () {
      ready = false;
      if (!ended) { retry = setTimeout(open, RETRY_MS); }
    });
  }

  timer = setInterval(function () {
    if (sock && !sock.destroyed && Date.now() - lastRx > DEAD_MS) { sock.destroy(); return; }
    write(packet(0xc0));
  }, PING_MS);
  open();

  return {
    isConnected: function () { return ready; },
    publish: function (topic, payload, retain) {
      write(packet(retain ? 0x31 : 0x30, [str(topic), Buffer.from(String(payload), 'utf8')]));
    },
    subscribe: function (topic) {
      packetId = (packetId % 65535) + 1;
      write(packet(0x82, [Buffer.from([packetId >> 8, packetId & 255]), str(topic), Buffer.from([0])]));
    },
    end: function () {
      ended = true;
      ready = false;
      clearInterval(timer);
      clearTimeout(retry);
      if (sock) { sock.destroy(); }
    }
  };
}

module.exports = { connect: connect, packet: packet, parse: parse, str: str };
