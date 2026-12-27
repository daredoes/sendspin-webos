// Prints the version after argv[2], given commit subjects and bodies on stdin.
function nextVersion(current, log) {
  var p = current.split('.').map(Number);
  if (/^\w+(\([^)]*\))?!:|^BREAKING CHANGE/m.test(log)) { return (p[0] + 1) + '.0.0'; }
  if (/^(feat|impl)(\([^)]*\))?:/m.test(log)) { return p[0] + '.' + (p[1] + 1) + '.0'; }
  return p[0] + '.' + p[1] + '.' + (p[2] + 1);
}

module.exports = nextVersion;

if (require.main === module) {
  var log = require('fs').readFileSync(0, 'utf8');
  if (!log.trim()) { console.error('nothing to release'); process.exit(1); }
  console.log(nextVersion(process.argv[2], log));
}
