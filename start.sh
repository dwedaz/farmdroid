#!/bin/sh
# start.sh: starts Farmdroid and opens it. start.sh stop: ends it; the phones go on.
cd "$(dirname "$0")/adb_monitor" || exit 1
url=http://127.0.0.1:8765
up() { curl -s -o /dev/null -m 2 "$url/"; }
if [ "${1:-}" = stop ]; then pkill -x adb_monitor && echo "Stopped"; exit; fi
[ -x ./adb_monitor ] || { echo "Run ./install.sh first"; exit 1; }
docker info >/dev/null 2>&1 || { echo "Docker is not running. Start it first."; exit 1; }
if ! up; then
  adb start-server >/dev/null 2>&1
  nohup ./adb_monitor > ../farmdroid.log 2>&1 &
  for i in 1 2 3 4 5 6 7 8 9 10; do up && break; sleep 1; done
fi
up || { echo "Farmdroid did not start:"; tail -5 ../farmdroid.log; exit 1; }
echo "$url"
command -v open >/dev/null && open "$url" || true
