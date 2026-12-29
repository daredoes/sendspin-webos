/*
 * party-feed.js — what party mode shows, read from Music Assistant: the guest link and
 * song toasts. Polls, so a dropped connection needs no resubscribing. node 8.12 compatible.
 */
'use strict';

var POLL_MS = 3000, WINDOW = 50, BULK = 3;

// Toast texts for what changed between two looks at the queue. A queue that grew by a few
// items was added to; a whole album or playlist is not announced song by song.
function changes(before, now) {
  var out = [];
  if (!before || before.queueId !== now.queueId) { return out; }
  var grew = now.total - before.total;
  if (grew > 0 && grew <= BULK) {
    now.items.filter(function (i) { return before.ids.indexOf(i.id) < 0; }).slice(0, grew)
      .forEach(function (i) { out.push('Added: ' + i.name); });
  }
  if (now.current && now.current !== before.current) { out.push('Now playing: ' + now.current); }
  return out;
}

// opts: { hostPort, username, password, onUrl(url), onToast(text), log(line) }
function start(opts) {
  // Loaded here so that `changes` can be tested without the installed dependencies.
  var WS = require('ws');
  var maLogin = require('./ma-login');
  var ws = null, timer = null, ended = false, last = null, playerId = null, pending = {}, id = 0;
  var log = opts.log || function () {};

  function call(command, args, cb) {
    if (!ws || ws.readyState !== 1) { return; }
    var messageId = 'party' + (++id);
    pending[messageId] = cb || function () {};
    ws.send(JSON.stringify({ command: command, message_id: messageId, args: args || {} }));
  }

  function poll() {
    call('party/url', {}, function (url) { opts.onUrl(url || null); });
    call('party/player', {}, function (player) {
      if (!player) { return; }
      playerId = player;
      call('player_queues/get_active_queue', { player_id: player }, function (queue) {
        if (!queue) { return; }
        call('player_queues/items', { queue_id: queue.queue_id, limit: WINDOW, offset: queue.current_index || 0 }, function (items) {
          var now = {
            queueId: queue.queue_id,
            total: queue.items,
            current: queue.current_item ? queue.current_item.name : null,
            items: (items || []).map(function (i) { return { id: i.queue_item_id, name: i.name }; })
          };
          now.ids = now.items.map(function (i) { return i.id; });
          changes(last, now).forEach(opts.onToast);
          last = now;
        });
      });
    });
  }

  function open(token) {
    ws = new WS('ws://' + opts.hostPort + '/ws');
    ws.on('message', function (data) {
      var m;
      try { m = JSON.parse(data.toString()); } catch (e) { return; }
      if (m.server_id) {
        if (token) { call('auth', { token: token }, poll); } else { poll(); }
        return;
      }
      var cb = pending[m.message_id];
      delete pending[m.message_id];
      if (m.error_code) { log('party ' + m.details); return; }
      if (cb) { cb(m.result); }
    });
    ws.on('error', function (e) { log('party ' + e.message); });
    ws.on('close', function () {
      pending = {};
      if (!ended) { setTimeout(connect, POLL_MS); }
    });
  }

  function connect() {
    if (ended) { return; }
    if (!opts.username) { open(null); return; }
    maLogin.getToken(opts.hostPort, opts.username, opts.password, function (err, token) {
      if (ended) { return; }
      if (err) { log('party login ' + err.message); setTimeout(connect, 30000); return; }
      open(token);
    });
  }

  timer = setInterval(poll, POLL_MS);
  connect();

  return {
    skip: function () { if (playerId) { call('players/cmd/next', { player_id: playerId }); } },
    end: function () { ended = true; clearInterval(timer); if (ws) { ws.close(); } }
  };
}

module.exports = { start: start, changes: changes };
