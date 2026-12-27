# Uninstalling runs no hook and kills the service, so this runs detached from it. When the
# app stays gone, put back the power off settings the service held off and delete
# the saved logins. An update rewrites the app within seconds, so wait out a minute.
# Usage: uninstall-watch.sh <appinfo> <seconds between checks> <config file>...
appinfo=$1; every=$2; shift 2
missing=0
while [ $missing -lt 6 ]; do
  sleep "$every"
  if [ -f "$appinfo" ]; then missing=0; else missing=$((missing + 1)); fi
done
for f in "$@"; do
  for key in noSignalAutoOff autoOff15Min; do
    held=$(sed -n "s/.*\"$key\":\"\([a-zA-Z0-9]*\)\".*/\1/p" "$f" 2>/dev/null)
    if [ -n "$held" ]; then
      luna-send -n 1 luna://com.webos.settingsservice/setSystemSettings \
        "{\"category\":\"time\",\"settings\":{\"$key\":\"$held\"}}"
    fi
  done
  rm -f "$f" "$f.tmp"
done
