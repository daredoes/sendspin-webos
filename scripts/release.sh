#!/bin/sh
# Cut a release from main. The bump comes from the commit subjects since the last tag:
# "type!:" or a BREAKING CHANGE body is major, "feat:"/"impl:" is minor, else patch.
# Publishing the GitHub release makes CI build the IPK and the Homebrew Channel index.
#   scripts/release.sh            release
#   scripts/release.sh --dry-run  print the next version and stop
set -e
cd "$(dirname "$0")/.."

last="$(git describe --tags --abbrev=0 --match 'v*')"
next="$(git log --format='%s%n%b' "$last..HEAD" | node scripts/next-version.js "${last#v}")"
echo "$last -> v$next"
[ "$1" = "--dry-run" ] && exit 0

[ "$(git rev-parse --abbrev-ref HEAD)" = main ] || { echo "release from main only"; exit 1; }
[ -z "$(git status --porcelain)" ] || { echo "working tree is not clean"; exit 1; }
git fetch -q origin main
[ -z "$(git log HEAD..origin/main --oneline)" ] || { echo "origin/main is ahead: pull first"; exit 1; }
npm run -s ci

node -e '
var fs = require("fs");
["appinfo.json", "package.json", "services/work.daredoes.sendspinwebos.service/package.json"].forEach(function (f) {
  fs.writeFileSync(f, fs.readFileSync(f, "utf8").replace(/("version":\s*")[^"]*/, "$1" + process.argv[1]));
});' "$next"
git commit -qam "chore: Release v$next"
git tag "v$next"
git push -q origin main "v$next"
gh release create "v$next" --verify-tag --title "Sendspin WebOS $next" --generate-notes
