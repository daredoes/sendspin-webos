#!/bin/sh
# package-ipk.sh — build a single webOS IPK containing the Sendspin WebOS app
# AND the background audio daemon service (work.daredoes.sendspinwebos.service).
#
# Stages clean app/ and service/ trees (so dev/build/test files, docs, native/,
# and the repo layout don't leak into the package), then runs ares-package.
#
# Requires a host with ares-cli + node/npx. Run from the repo root.
set -e
ROOT="$(cd "$(dirname "$0")" && pwd)"
SVC="$ROOT/services/work.daredoes.sendspinwebos.service"
STAGE="$ROOT/.ipk-stage"
DIST="$ROOT/dist"

# 1. Ensure the service is built: bundled `ws` + transpiled sendspin-core.js.
if [ ! -f "$SVC/sendspin-core.js" ] || [ ! -d "$SVC/node_modules/ws" ]; then
  echo "[pkg] building service (build.sh)"
  ( cd "$SVC" && ./build.sh )
fi

rm -rf "$STAGE"
mkdir -p "$STAGE/app" "$STAGE/service/node_modules" "$DIST"

# 2. Stage the app — only the runtime files appinfo.json points at. The UI is now
#    a thin Luna client of the background service (it no longer imports
#    sendspin-lib.js in the browser), so that 24k-line bundle is not shipped with
#    the app; build-core.mjs still derives the service core from it at the repo root.
cp "$ROOT/appinfo.json" \
   "$ROOT/index.html" \
   "$ROOT/Vibrant.min.js" \
   "$ROOT/icon.png" \
   "$STAGE/app/"

# 3. Stage the service — runtime files + bundled deps only. Explicitly omit
#    build.sh, build-core.mjs, src/, smoke-test.js, test-real-sink.js, .gitignore.
cp "$SVC/package.json" \
   "$SVC/services.json" \
   "$SVC/service.js" \
   "$SVC/sendspin-core.js" \
   "$SVC/node-env.js" "$SVC/party.js" "$SVC/party-feed.js" \
   "$SVC/gst-sink.js" \
   "$SVC/ma-login.js" \
   "$SVC/mdns-discover.js" \
   "$SVC/config-http.js" \
   "$SVC/persist.js" \
   "$SVC/util.js" \
   "$SVC/mqtt.js" \
   "$SVC/ha-mqtt.js" \
   "$SVC/uninstall-watch.sh" \
   "$STAGE/service/"
cp -R "$SVC/node_modules/ws" "$SVC/node_modules/qrcode-generator" "$STAGE/service/node_modules/"

# 3b. Single version source: stamp the staged service package.json with the app's
#     version (appinfo.json) so the two can never drift in the shipped IPK.
APP_VER="$(node -e "process.stdout.write(require('$ROOT/appinfo.json').version)")"
node -e "var fs=require('fs');var p='$STAGE/service/package.json';var j=JSON.parse(fs.readFileSync(p,'utf8'));j.version='$APP_VER';fs.writeFileSync(p,JSON.stringify(j,null,2)+'\n');"
echo "[pkg] service version stamped to $APP_VER (from appinfo.json)"

# 4. Validate, then package both into one IPK.
echo "[pkg] validating staged app + service"
ares-package --check "$STAGE/app" "$STAGE/service"
echo "[pkg] packaging -> $DIST"
# -n/--no-minify: keep the app's JS verbatim (ares' bundled terser has aborted on
# this tree before); the package is small and minification buys little here.
ares-package -n "$STAGE/app" "$STAGE/service" -o "$DIST"

echo "[pkg] done:"
ls -la "$DIST"/*.ipk
