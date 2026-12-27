/*
 * config-http.js — a tiny LAN configuration web server (the "LG Input Hook" pattern).
 *
 * The TV's node service runs this on 0.0.0.0:<port> (verified reachable from another
 * computer on the LAN). Browse to http://<tv-ip>:<port> from any phone/laptop and
 * configure the player with a real keyboard instead of the TV remote. It also
 * exposes mDNS discovery so you can pick a Music Assistant server without typing an
 * IP.
 *
 * Dependency-free (node http). node 8.12 compatible.
 *
 * start(port, handlers) where handlers = {
 *   snapshot:   function() -> state object,
 *   discover:   function(cb(err, servers)),
 *   applyConfig:function({server, username, password, playerName}) -> state object,
 *   setKeepAwake:function(bool) -> bool,
 *   setBootOnStart:function(bool) -> bool,
 *   setTvVolume:function(bool) -> bool,
 *   setMqtt:    function({host, port, username, password}) -> state object,
 *   setVisualizerScreensaver: function(bool) -> bool,
 *   installVisualizer: function(),
 *   getPin:function() -> string|null   (writes require this PIN when set)
 * }
 * Returns the http.Server (or null if it could not bind).
 */
var http = require('http');

function send(res, code, obj) {
  var body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(body);
}

function readBody(req, cb) {
  var data = '';
  req.on('data', function (c) { data += c; if (data.length > 1e6) { req.destroy(); } });
  req.on('end', function () { var j = null; try { j = JSON.parse(data || '{}'); } catch (e) {} cb(j); });
}

// Gate write endpoints behind the PIN shown on the TV. Accept it from a header or
// the JSON body. If the service has no PIN set, writes are open (no regression for
// older setups). Reads (status/discover/page) stay open by design.
// Five wrong PINs close all writes for a minute, so four digits cannot be walked.
var MAX_WRONG = 5, LOCKOUT_MS = 60000;
function pinGate() {
  var wrong = 0, lockedUntil = 0;
  return function (handlers, req, body) {
    var want = handlers.getPin && handlers.getPin();
    if (!want) { return true; }
    if (Date.now() < lockedUntil) { return false; }
    var got = req.headers['x-sendspin-pin'] || (body && body.pin);
    if (String(got || '') === String(want)) { wrong = 0; return true; }
    if (++wrong >= MAX_WRONG) { wrong = 0; lockedUntil = Date.now() + LOCKOUT_MS; }
    return false;
  };
}

// The state as the LAN may see it. The PIN is shown only on the TV.
function publicState(state) {
  var out = {};
  Object.keys(state || {}).forEach(function (k) { if (k !== 'configPin') { out[k] = state[k]; } });
  return out;
}

function start(port, handlers) {
  var pinOk = pinGate();
  var server = http.createServer(function (req, res) {
    var url = req.url.split('?')[0];

    if (req.method === 'GET' && (url === '/' || url === '/index.html')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(PAGE);
      return;
    }
    if (req.method === 'GET' && url === '/api/status') {
      send(res, 200, { state: publicState(handlers.snapshot()) });
      return;
    }
    if (req.method === 'GET' && url === '/api/discover') {
      handlers.discover(function (err, servers) {
        send(res, 200, { servers: servers || [], error: err ? String(err.message || err) : null });
      });
      return;
    }
    if (req.method === 'POST' && url === '/api/config') {
      readBody(req, function (body) {
        if (!pinOk(handlers, req, body)) { send(res, 403, { error: 'wrong PIN (see the TV screen; after five tries wait a minute)' }); return; }
        if (!body || !body.server) { send(res, 400, { error: 'server is required' }); return; }
        var state = handlers.applyConfig({
          server: body.server,
          username: body.username || '',
          password: body.password || '',
          playerName: body.playerName || '',
          defaultVolume: body.defaultVolume,
          keepAwake: body.keepAwake,
          bootOnStart: body.bootOnStart
        });
        send(res, 200, { state: publicState(state) });
      });
      return;
    }
    // Toggle keep-awake on its own (no server required) so the checkbox applies
    // instantly, even before a server is configured.
    if (req.method === 'POST' && url === '/api/keepawake') {
      readBody(req, function (body) {
        if (!pinOk(handlers, req, body)) { send(res, 403, { error: 'wrong PIN' }); return; }
        var on = handlers.setKeepAwake(!!(body && body.keepAwake));
        send(res, 200, { keepAwake: on });
      });
      return;
    }
    if (req.method === 'POST' && url === '/api/tvvolume') {
      readBody(req, function (body) {
        if (!pinOk(handlers, req, body)) { send(res, 403, { error: 'wrong PIN' }); return; }
        var on = handlers.setTvVolume(!!(body && body.tvVolume));
        send(res, 200, { tvVolume: on });
      });
      return;
    }
    if (req.method === 'POST' && url === '/api/mqtt') {
      readBody(req, function (body) {
        if (!pinOk(handlers, req, body)) { send(res, 403, { error: 'wrong PIN' }); return; }
        send(res, 200, { state: publicState(handlers.setMqtt(body || {})) });
      });
      return;
    }
    if (req.method === 'POST' && url === '/api/visualizerscreensaver') {
      readBody(req, function (body) {
        if (!pinOk(handlers, req, body)) { send(res, 403, { error: 'wrong PIN' }); return; }
        send(res, 200, { visualizerScreensaver: handlers.setVisualizerScreensaver(!!(body && body.visualizerScreensaver)) });
      });
      return;
    }
    if (req.method === 'POST' && url === '/api/installvisualizer') {
      readBody(req, function (body) {
        if (!pinOk(handlers, req, body)) { send(res, 403, { error: 'wrong PIN' }); return; }
        handlers.installVisualizer();
        send(res, 200, { state: publicState(handlers.snapshot()) });
      });
      return;
    }
    // Toggle start-on-boot.
    if (req.method === 'POST' && url === '/api/bootonstart') {
      readBody(req, function (body) {
        if (!pinOk(handlers, req, body)) { send(res, 403, { error: 'wrong PIN' }); return; }
        var on = handlers.setBootOnStart(!!(body && body.bootOnStart));
        send(res, 200, { bootOnStart: on });
      });
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('not found');
  });

  server.on('error', function (e) {
    console.error('Sendspin config-http: listen failed', e && e.message);
  });
  try {
    server.listen(port, '0.0.0.0', function () {
      console.log('Sendspin config-http: listening on 0.0.0.0:' + port);
    });
  } catch (e) {
    console.error('Sendspin config-http: start threw', e && e.message);
    return null;
  }
  return server;
}

/* Self-contained config page. No external assets so it works offline on any LAN
 * device. Talks to the /api/* endpoints above. */
var PAGE = '<!DOCTYPE html>\n' +
'<html lang="en"><head><meta charset="utf-8">' +
'<meta name="viewport" content="width=device-width, initial-scale=1">' +
'<title>Sendspin WebOS setup</title><style>' +
'*{box-sizing:border-box}body{margin:0;font-family:-apple-system,Segoe UI,Roboto,sans-serif;background:#0b0d12;color:#eef;display:flex;justify-content:center}' +
'.wrap{width:100%;max-width:560px;padding:28px 20px 60px}h1{font-size:1.5rem;margin:0 0 4px}' +
'.sub{color:#8b93a7;margin:0 0 22px;font-size:.95rem}label{display:block;font-size:.82rem;text-transform:uppercase;letter-spacing:.06em;color:#8b93a7;margin:16px 0 6px}' +
'input{width:100%;padding:13px 14px;font-size:1.05rem;border:1px solid #29303f;border-radius:10px;background:#141823;color:#fff;outline:none}' +
'input:focus{border-color:#3b82f6}.row{display:flex;gap:12px}.row .host{flex:3}.row .port{flex:1}' +
'button{font:inherit;cursor:pointer;border:none;border-radius:10px;padding:14px;font-size:1rem}' +
'.primary{width:100%;margin-top:24px;background:#3b82f6;color:#fff;font-weight:600}.primary:active{background:#2f6ad9}' +
'.scan{margin-top:8px;background:#1c2230;color:#cdd6f4;width:100%;border:1px solid #29303f}' +
'#servers{margin-top:10px;display:flex;flex-direction:column;gap:8px}.srv{padding:12px 14px;background:#141823;border:1px solid #29303f;border-radius:10px;cursor:pointer}' +
'.srv:active{border-color:#3b82f6}.srv b{display:block}.srv span{color:#8b93a7;font-size:.85rem}' +
'#msg{margin-top:18px;min-height:1.2em;font-size:.95rem}.ok{color:#34d399}.err{color:#f87171}' +
'.pill{display:inline-block;padding:4px 10px;border-radius:20px;font-size:.8rem;background:#1c2230;color:#8b93a7;margin-bottom:18px}' +
'.check{display:flex;align-items:flex-start;gap:12px;margin-top:22px;padding:14px;background:#141823;border:1px solid #29303f;border-radius:10px;cursor:pointer}' +
'.check input{width:22px;height:22px;flex:0 0 auto;margin-top:2px;accent-color:#3b82f6}' +
'.check .t{font-size:.95rem}.check .t small{display:block;color:#8b93a7;margin-top:3px;font-size:.82rem;text-transform:none;letter-spacing:0}' +
'</style></head><body><div class="wrap">' +
'<h1>Sendspin WebOS</h1><p class="sub">Configure this TV player from your computer.</p>' +
'<div class="pill" id="conn">…</div>' +
'<label>PIN (shown on the TV screen)</label><input id="pin" inputmode="numeric" maxlength="4" placeholder="1234" autocomplete="off">' +
'<button class="scan" id="scanBtn" type="button">Scan for Music Assistant servers</button>' +
'<div id="servers"></div>' +
'<label>Server URL or IP</label><div class="row">' +
'<input class="host" id="host" placeholder="192.168.1.20 or http://mass.local" autocapitalize="off" autocomplete="off">' +
'<input class="port" id="port" placeholder="8095" inputmode="numeric"></div>' +
'<label>Username (optional)</label><input id="user" autocapitalize="off" autocomplete="username">' +
'<label>Password (optional)</label><input id="pass" type="password" autocomplete="current-password">' +
'<label>Player name</label><input id="name" placeholder="Cinema TV">' +
'<label>Default volume (0&ndash;100)</label><input id="vol" inputmode="numeric" placeholder="30">' +
'<label class="check"><input type="checkbox" id="keepAwake">' +
'<span class="t">Keep TV awake<small>Block the screensaver so the TV stays on while this player runs. Applies immediately.</small></span></label>' +
'<label class="check"><input type="checkbox" id="tvVolume">' +
'<span class="t">Link music volume to TV volume<small>Music Assistant volume sets the TV volume, and the TV remote changes it. Off: music has its own volume. Applies immediately.</small></span></label>' +
'<label class="check"><input type="checkbox" id="bootOnStart">' +
'<span class="t">Start on boot<small>Keep the player running after the TV restarts (best-effort; verify on your TV).</small></span></label>' +
'<button class="primary" id="saveBtn" type="button">Save &amp; Connect</button>' +
'<label class="check"><input type="checkbox" id="visss">' +
'<span class="t">Visualizer screensaver<small>Instead of the TV screensaver or no-signal power off, open the visualizer with the screen off. Applies immediately.</small></span></label>' +
'<button class="scan" id="visBtn" type="button">Install visualizer</button>' +
'<label>Home Assistant MQTT broker (empty to turn off)</label><div class="row">' +
'<input class="host" id="mqhost" placeholder="192.168.1.230" autocapitalize="off" autocomplete="off">' +
'<input class="port" id="mqport" placeholder="1883" inputmode="numeric"></div>' +
'<label>MQTT username</label><input id="mquser" autocapitalize="off" autocomplete="off">' +
'<label>MQTT password</label><input id="mqpass" type="password" autocomplete="off">' +
'<button class="scan" id="mqBtn" type="button">Save MQTT</button>' +
'<div id="msg"></div></div><script>' +
'function $(i){return document.getElementById(i)}' +
'function setMsg(t,c){var m=$("msg");m.textContent=t;m.className=c||""}' +
'function pin(){return $("pin").value.trim()}' +
'function refresh(){fetch("/api/status").then(function(r){return r.json()}).then(function(d){var s=d.state||{};' +
'$("conn").textContent=(s.connected?"Connected":(s.status||"idle"))+(s.retrying?(" — retrying in "+Math.round((s.nextRetryMs||0)/1000)+"s"):(s.error?(" — "+s.error):""));' +
'if(s.server&&!$("host").value)$("host").value=s.server;if(s.username&&!$("user").value)$("user").value=s.username;' +
'if(s.playerName&&!$("name").value)$("name").value=s.playerName;' +
'if(s.defaultVolume!=null&&$("vol").value==="")$("vol").value=s.defaultVolume;' +
'if(s.keepAwake!=null&&document.activeElement!==$("keepAwake"))$("keepAwake").checked=!!s.keepAwake;' +
'if(document.activeElement!==$("visss"))$("visss").checked=!!s.visualizerScreensaver;' +
'$("visBtn").textContent=s.visualizerInstall||(s.visualizerVersion?"Update visualizer (installed "+s.visualizerVersion+")":"Install visualizer");' +
'if(s.mqttServer&&!$("mqhost").value)$("mqhost").value=s.mqttServer;' +
'if(s.tvVolume!=null&&document.activeElement!==$("tvVolume"))$("tvVolume").checked=!!s.tvVolume;' +
'if(s.bootOnStart!=null&&document.activeElement!==$("bootOnStart"))$("bootOnStart").checked=!!s.bootOnStart}).catch(function(){})}' +
'$("keepAwake").onchange=function(){fetch("/api/keepawake",{method:"POST",headers:{"Content-Type":"application/json"},' +
'body:JSON.stringify({keepAwake:$("keepAwake").checked,pin:pin()})}).then(function(r){return r.json()}).then(function(d){' +
'if(d.error){setMsg("Error: "+d.error,"err");$("keepAwake").checked=!$("keepAwake").checked;return}' +
'setMsg(d.keepAwake?"Keep-awake on — screensaver blocked.":"Keep-awake off.","ok")}).catch(function(e){setMsg("Failed: "+e,"err")})};' +
'$("tvVolume").onchange=function(){fetch("/api/tvvolume",{method:"POST",headers:{"Content-Type":"application/json"},' +
'body:JSON.stringify({tvVolume:$("tvVolume").checked,pin:pin()})}).then(function(r){return r.json()}).then(function(d){' +
'if(d.error){setMsg("Error: "+d.error,"err");$("tvVolume").checked=!$("tvVolume").checked;return}' +
'setMsg(d.tvVolume?"Using the TV volume.":"Music has its own volume.","ok")}).catch(function(e){setMsg("Failed: "+e,"err")})};' +
'$("bootOnStart").onchange=function(){fetch("/api/bootonstart",{method:"POST",headers:{"Content-Type":"application/json"},' +
'body:JSON.stringify({bootOnStart:$("bootOnStart").checked,pin:pin()})}).then(function(r){return r.json()}).then(function(d){' +
'if(d.error){setMsg("Error: "+d.error,"err");$("bootOnStart").checked=!$("bootOnStart").checked;return}' +
'setMsg(d.bootOnStart?"Start-on-boot on.":"Start-on-boot off.","ok")}).catch(function(e){setMsg("Failed: "+e,"err")})};' +
'$("scanBtn").onclick=function(){setMsg("Scanning…");$("scanBtn").disabled=true;' +
'fetch("/api/discover").then(function(r){return r.json()}).then(function(d){$("scanBtn").disabled=false;' +
'var box=$("servers");box.innerHTML="";var list=d.servers||[];if(!list.length){setMsg("No servers found. Enter the address manually.","err");return}' +
'setMsg(list.length+" found");list.forEach(function(sv){var el=document.createElement("div");el.className="srv";' +
'el.innerHTML="<b>"+(sv.name||"Music Assistant")+"</b><span>"+(sv.url||"")+(sv.version?(" · v"+sv.version):"")+"</span>";' +
'el.onclick=function(){try{var u=new URL(sv.url);$("host").value=u.protocol+"//"+u.hostname;$("port").value=u.port||"";}catch(e){$("host").value=sv.url}' +
'setMsg("Selected "+(sv.name||sv.url),"ok")};box.appendChild(el)})}).catch(function(e){$("scanBtn").disabled=false;setMsg("Scan failed: "+e,"err")})};' +
'$("saveBtn").onclick=function(){var host=$("host").value.trim();if(!host){setMsg("Enter a server URL or IP","err");return}' +
'var server=host;var port=$("port").value.trim();if(port&&!/:[0-9]+($|\\/)/.test(host.replace(/^\\w+:\\/\\//,"")))server=host.replace(/\\/+$/,"")+":"+port;' +
'setMsg("Saving…");fetch("/api/config",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({' +
'server:server,username:$("user").value.trim(),password:$("pass").value,playerName:$("name").value.trim()||"Cinema TV",defaultVolume:$("vol").value.trim(),keepAwake:$("keepAwake").checked,bootOnStart:$("bootOnStart").checked,pin:pin()})})' +
'.then(function(r){return r.json()}).then(function(d){if(d.error){setMsg("Error: "+d.error,"err");return}' +
'setMsg("Saved. Connecting to Music Assistant…","ok");setTimeout(refresh,1500)}).catch(function(e){setMsg("Save failed: "+e,"err")})};' +
'function post(u,b){b.pin=pin();return fetch(u,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(b)}).then(function(r){return r.json()}).then(function(d){if(d.error){setMsg("Error: "+d.error,"err");throw d.error}refresh();return d}).catch(function(e){setMsg("Failed: "+e,"err");throw e})}' +
'$("visss").onchange=function(){post("/api/visualizerscreensaver",{visualizerScreensaver:$("visss").checked}).then(function(){setMsg("Saved.","ok")})};' +
'$("visBtn").onclick=function(){post("/api/installvisualizer",{}).then(function(){setMsg("Installing the visualizer\u2026","ok")})};' +
'$("mqBtn").onclick=function(){post("/api/mqtt",{host:$("mqhost").value.trim(),port:$("mqport").value.trim(),username:$("mquser").value.trim(),password:$("mqpass").value}).then(function(){setMsg("MQTT saved.","ok")})};' +
'refresh();setInterval(refresh,4000);</script></body></html>';

module.exports = { start: start };
