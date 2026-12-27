const test = require('node:test');
const assert = require('node:assert');
const nextVersion = require('../scripts/next-version');

test('the version bump follows the commit prefixes', () => {
  assert.strictEqual(nextVersion('1.4.2', 'fix: a\nchore: b'), '1.4.3');
  assert.strictEqual(nextVersion('1.4.2', 'fix: a\nfeat: b'), '1.5.0');
  assert.strictEqual(nextVersion('1.4.2', 'feat!: rename'), '2.0.0');
  assert.strictEqual(nextVersion('1.4.2', 'fix: a\n\nBREAKING CHANGE: b'), '2.0.0');
});
