const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const script = path.join(__dirname, '../services/work.daredoes.sendspinwebos.service/uninstall-watch.sh');

test('once the app is gone the watcher restores the power setting and deletes the logins', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'watch-'));
  const config = path.join(dir, 'config.json');
  const calls = path.join(dir, 'calls');
  fs.writeFileSync(config, JSON.stringify({ password: 'x', noSignalAutoOff: 'on', autoOff15Min: 'on' }));
  fs.writeFileSync(path.join(dir, 'luna-send'), '#!/bin/sh\necho "$@" >> ' + calls + '\n', { mode: 0o755 });
  execFileSync('sh', [script, path.join(dir, 'gone.json'), '0', config],
    { env: { PATH: dir + ':' + process.env.PATH }, timeout: 10000 });
  assert.ok(!fs.existsSync(config));
  for (const key of ['noSignalAutoOff', 'autoOff15Min']) {
    assert.ok(fs.readFileSync(calls, 'utf8').includes('"' + key + '":"on"'));
  }
});
