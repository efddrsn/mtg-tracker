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
relay() {
 python3 "$dir/relay.py" stage "$1" "$packet" <"$dir/config.json"
}
failure() {
 local exit_code=$1
 trap - ERR
 printf '{"stage":"failed","detail":"%s","exitCode":%s}\n' "$stage" "$exit_code" >"$packet"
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
stage=collect
install -d -m 0700 -o 1000 -g 1000 "$dir/results"
exit_code=0
timeout 420 docker run --rm --init --shm-size=256m --memory=1300m --cpus=1 --user 1000:1000 \
 -e SHOPPING_PROBE_ENVIRONMENT=aws-sao-paulo -v "$dir/results:/probe-results" \
 mtg-liga-probe:local || exit_code=$?

stage=report
python3 - "$dir/results/liga-host-probe-v1.json" "$exit_code" "$packet" <<'PY'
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
