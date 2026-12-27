const test = require('node:test');
const assert = require('node:assert');
const net = require('node:net');
const mqtt = require('../services/work.daredoes.sendspinwebos.service/mqtt');
const ha = require('../services/work.daredoes.sendspinwebos.service/ha-mqtt');

test('parse returns whole packets and keeps the partial tail', () => {
  const big = mqtt.packet(0x30, [mqtt.str('t'), Buffer.alloc(300, 'a')]);
  const out = mqtt.parse(Buffer.concat([big, Buffer.from([0xd0, 0x00]), big.slice(0, 5)]));
  assert.strictEqual(out.packets.length, 2);
  assert.strictEqual(out.packets[0].body.length, 303);
  assert.strictEqual(out.rest.length, 5);
});

test('the password entity is write only', () => {
  const find = (key) => JSON.parse(ha.discovery('aa:bb', 'TV', '1').find((m) => m.topic.includes('/' + key + '/')).payload);
  assert.strictEqual(find('ma_password').state_topic, undefined);
  assert.strictEqual(find('ma_password').mode, 'password');
  assert.ok(find('ma_server').state_topic);
});

test('bridge announces the TV, publishes state and runs commands', (t, done) => {
  const published = {};
  const server = net.createServer((sock) => {
    let buf = Buffer.alloc(0);
    sock.on('data', (chunk) => {
      const out = mqtt.parse(Buffer.concat([buf, chunk]));
      buf = out.rest;
      for (const p of out.packets) {
        const type = p.header >> 4;
        if (type === 1) { sock.write(Buffer.from([0x20, 2, 0, 0])); }
        if (type === 3) {
          const len = p.body.readUInt16BE(0);
          published[p.body.slice(2, 2 + len).toString()] = p.body.slice(2 + len).toString();
        }
        if (type === 8) {
          sock.write(mqtt.packet(0x30, [mqtt.str('sendspin/sendspin_aabb/screen/set'), Buffer.from('OFF')]));
        }
      }
    });
  });
  server.listen(0, '127.0.0.1', () => {
    const bridge = ha.start({
      host: '127.0.0.1', port: server.address().port, mac: 'aa:bb', name: 'TV', version: '1',
      read: () => ({ screen: 'ON', app: null }),
      command: (key, payload) => {
        assert.deepStrictEqual([key, payload], ['screen', 'OFF']);
        setTimeout(() => {
          assert.strictEqual(published['sendspin/sendspin_aabb/availability'], 'online');
          assert.strictEqual(published['sendspin/sendspin_aabb/screen'], 'ON');
          assert.strictEqual('sendspin/sendspin_aabb/app' in published, false);
          assert.ok(published['homeassistant/switch/sendspin_aabb/screen/config']);
          bridge.end();
          server.close();
          done();
        }, 50);
      }
    });
  });
});
