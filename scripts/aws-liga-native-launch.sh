#!/usr/bin/env bash
# One-shot, native Lightsail launch script. No AWS or GitHub credentials.
set -euo pipefail
umask 022
dir=/var/lib/mtg-liga-probe
install -d -m 0755 "$dir"
printf '%s' '__RUN_HMAC_KEY__' > "$dir/key"
chown nobody:nogroup "$dir/key"
chmod 0400 "$dir/key"
stage=boot
status() {
 python3 - "$dir/state.json" "$1" "$2" <<'PY'
import json,sys,os
p,s,detail=sys.argv[1:]
with open(p+".tmp","w") as f: json.dump({"stage":s,"detail":detail},f)
os.replace(p+".tmp",p)
PY
}
trap 'rc=$?; status failed "$stage (exit=$rc)" || true; exit "$rc"' ERR
status starting boot
cat > "$dir/report-server.py" <<'PY'
import hashlib,hmac,json
from http.server import BaseHTTPRequestHandler,HTTPServer
from pathlib import Path
d=Path("/var/lib/mtg-liga-probe")
key=bytes.fromhex((d/"key").read_text())
class Handler(BaseHTTPRequestHandler):
 def log_message(self,*args): pass
 def do_GET(self):
  if self.path!="/report":
   self.send_error(404); return
  try:
   data=(d/"state.json").read_bytes()
   if len(data)>65536: raise ValueError("oversized")
   sig=hmac.new(key,data,hashlib.sha256).hexdigest()
   self.send_response(200)
   self.send_header("Content-Type","application/json")
   self.send_header("Cache-Control","no-store")
   self.send_header("Content-Length",str(len(data)))
   self.send_header("X-Report-Signature",sig)
   self.end_headers()
   self.wfile.write(data)
  except Exception:
   self.send_error(503)
HTTPServer(("0.0.0.0",8765),Handler).serve_forever()
PY
chmod 0644 "$dir/report-server.py"
stage=report-server
systemd-run --quiet --unit=mtg-liga-report --property=User=nobody --property=Group=nogroup --property=NoNewPrivileges=yes --property=PrivateTmp=yes --property=ProtectSystem=strict --property=ProtectHome=yes /usr/bin/python3 "$dir/report-server.py"
stage=install
status working "$stage"
export DEBIAN_FRONTEND=noninteractive
timeout 300 apt-get -o Acquire::Retries=1 update -qq
timeout 420 apt-get -o Dpkg::Use-Pty=0 install -y -qq docker.io git
stage=checkout
status working "$stage"
git clone --quiet --no-checkout --filter=blob:none https://github.com/efddrsn/mtg-tracker.git /opt/mtg-liga-probe
cd /opt/mtg-liga-probe
git checkout --quiet 4edf11b9a85eb4b8a3453e33bb533d2bb50d39f3
stage=build
status working "$stage"
timeout 600 docker build -q -f Dockerfile.liga-probe -t mtg-liga-probe:local .
stage=collect
status working "$stage"
install -d -m 0700 -o 1000 -g 1000 "$dir/results"
rc=0
timeout 240 docker run --rm --init --shm-size=256m --memory=1300m --cpus=1 --user 1000:1000 -e SHOPPING_PROBE_ENVIRONMENT=aws-sao-paulo -v "$dir/results:/probe-results" mtg-liga-probe:local || rc=$?
stage=report
python3 - "$dir" "$rc" <<'PY'
import sys,json,os
from pathlib import Path
d=Path(sys.argv[1]); rc=int(sys.argv[2]); p=d/"results/liga-host-probe-v1.json"
if not p.exists(): raise SystemExit("No probe report")
report=json.loads(p.read_text())
if report.get("environment")!="aws-sao-paulo" or not isinstance(report.get("results"),list): raise SystemExit("Invalid probe report")
out=json.dumps({"stage":"complete","exitCode":rc,"report":report},ensure_ascii=False)
if len(out.encode())>65536: raise SystemExit("Oversized report")
(d/"state.json.tmp").write_text(out)
os.replace(d/"state.json.tmp",d/"state.json")
PY
trap - ERR
