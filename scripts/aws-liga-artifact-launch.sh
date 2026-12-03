#!/bin/bash
# Lightsail user data. Embedded config grants access only to two preassigned blobs.
set -Eeuo pipefail
umask 077
dir=/var/lib/mtg-liga-relay
install -d -m 0700 "$dir"
base64 -d >"$dir/config.json" <<'CONFIG'
__RUN_RELAY_CONFIG__
CONFIG
cat >"$dir/relay.py" <<'RELAY'
__RUN_RELAY_PYTHON__
RELAY

stage=boot
packet="$dir/packet.json"
collector_log="$dir/collector.log"
container=
cleanup() {
 if [[ -n "$container" ]]; then docker rm -f "$container" >/dev/null 2>&1 || true; fi
}
trap cleanup EXIT
relay() {
 python3 "$dir/relay.py" stage "$1" "$packet" <"$dir/config.json"
}
failure() {
 local exit_code=$1
 trap - ERR
 python3 - "$stage" "$exit_code" "$collector_log" "$packet" <<'PY'
import json
import sys
from pathlib import Path

stage, exit_code, log_path, packet_path = sys.argv[1:]
result = {"stage": "failed", "detail": stage, "exitCode": int(exit_code)}
if Path(log_path).is_file():
    with open(log_path, "rb") as log:
        log.seek(0, 2)
        log.seek(max(0, log.tell() - 1200))
        result["diagnostic"] = log.read().decode("utf8", errors="replace").strip()
Path(packet_path).write_text(json.dumps(result))
PY
 relay final || true
 exit "$exit_code"
}
trap 'failure "$?"' ERR

printf '{"stage":"boot","detail":"cloud-init started"}\n' >"$packet"
relay boot
stage=install
if command -v dnf >/dev/null; then
 timeout 270 dnf install -y -q docker git
else
 export DEBIAN_FRONTEND=noninteractive
 timeout 180 apt-get -o Acquire::Retries=1 update -qq
 timeout 270 apt-get -o DPkg::Lock::Timeout=90 -o Dpkg::Use-Pty=0 install -y -qq docker.io git
fi
systemctl start docker
stage=checkout
git init --quiet /opt/mtg-liga-relay
cd /opt/mtg-liga-relay
git remote add origin https://github.com/efddrsn/mtg-tracker.git
timeout 90 git fetch --quiet --depth=1 origin '__RUN_GIT_SHA__'
git checkout --quiet --detach FETCH_HEAD
test "$(git rev-parse HEAD)" = '__RUN_GIT_SHA__'
stage=build
timeout 480 docker build -q -f Dockerfile.liga-probe -t mtg-liga-probe:local .
stage=collector_create
container=$(docker create --init --shm-size=256m --memory=1300m --cpus=1 \
 -e SHOPPING_PROBE_ENVIRONMENT=aws-sao-paulo mtg-liga-probe:local 2>"$collector_log")
stage=collector_run
exit_code=0
timeout 420 docker start --attach "$container" >"$collector_log" 2>&1 || exit_code=$?
stage=collector_report
report="$dir/liga-report.json"
if ! docker cp "$container:/probe-results/liga-host-probe-v1.json" "$report" 2>>"$collector_log"; then
 if [[ "$exit_code" == 0 ]]; then exit_code=1; fi
 failure "$exit_code"
fi

stage=report
python3 - "$report" "$exit_code" "$packet" <<'PY'
import json
import sys
from pathlib import Path

report_path, exit_code, packet_path = sys.argv[1:]
report = json.loads(Path(report_path).read_text())
if report.get("environment") != "aws-sao-paulo" or not isinstance(report.get("results"), list):
    raise ValueError("Invalid Lightsail guest report")
Path(packet_path).write_text(json.dumps({"stage": "complete", "exitCode": int(exit_code), "report": report}))
PY
relay final
trap - ERR
