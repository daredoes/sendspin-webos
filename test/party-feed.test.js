'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { changes } = require('../services/work.daredoes.sendspinwebos.service/party-feed');

const look = (total, current, ids) => ({ queueId: 'q', total, current, ids, items: ids.map((id) => ({ id, name: id })) });

test('a requested song and a new track are announced', () => {
  assert.deepStrictEqual(changes(look(2, 'a', ['a', 'b']), look(3, 'a', ['a', 'c', 'b'])), ['Added: c']);
  assert.deepStrictEqual(changes(look(2, 'a', ['a']), look(2, 'b', ['b'])), ['Now playing: b']);
});

test('a first look, another queue and a whole playlist are not', () => {
  assert.deepStrictEqual(changes(null, look(1, 'a', ['a'])), []);
  assert.deepStrictEqual(changes(look(1, 'a', ['a']), look(9, 'a', ['a', 'b', 'c', 'd', 'e'])), []);
});
