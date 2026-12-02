#!/usr/bin/env bash
# One-shot, native Lightsail launch script. No AWS or GitHub credentials.
set -Eeuo pipefail
umask 022
dir=/var/lib/mtg-liga-probe
install -d -m 0755 "$dir"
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
cat > "$dir/report-cert.pem" <<'CERTIFICATE'
__RUN_TLS_CERT__
CERTIFICATE
cat > "$dir/report-client-cert.pem" <<'CLIENT_CERTIFICATE'
__RUN_TLS_CLIENT_CERT__
CLIENT_CERTIFICATE
install -m 0400 -o nobody -g nogroup /dev/null "$dir/report-key.pem"
cat > "$dir/report-key.pem" <<'PRIVATE_KEY'
__RUN_TLS_KEY__
PRIVATE_KEY
cat > "$dir/report-server.py" <<'PY'
import ssl
from http.server import BaseHTTPRequestHandler,HTTPServer
from pathlib import Path
d=Path("/var/lib/mtg-liga-probe")
class Handler(BaseHTTPRequestHandler):
 def log_message(self,*args): pass
 def do_GET(self):
  if self.path!="/report":
   self.send_error(404); return
  try:
   data=(d/"state.json").read_bytes()
   if len(data)>65536: raise ValueError("oversized")
   self.send_response(200)
   self.send_header("Content-Type","application/json")
   self.send_header("Cache-Control","no-store")
   self.send_header("Content-Length",str(len(data)))
   self.end_headers()
   self.wfile.write(data)
  except Exception:
   self.send_error(503)
tls=ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
tls.load_cert_chain(d/"report-cert.pem",d/"report-key.pem")
tls.load_verify_locations(cafile=d/"report-client-cert.pem")
# The guest uses its own cert for its loopback startup check.
tls.load_verify_locations(cafile=d/"report-cert.pem")
tls.verify_mode=ssl.CERT_REQUIRED
class ReportServer(HTTPServer):
 def get_request(self):
  request,address=super().get_request()
  request.settimeout(2)
  try:
   return tls.wrap_socket(request,server_side=True),address
  except OSError:
   request.close()
   raise
ReportServer(("0.0.0.0",443),Handler).serve_forever()
PY
chmod 0644 "$dir/report-server.py"
stage=report-server
systemd-run --quiet --unit=mtg-liga-report \
 --property=User=nobody --property=Group=nogroup \
 --property=AmbientCapabilities=CAP_NET_BIND_SERVICE --property=NoNewPrivileges=yes \
 --property=PrivateTmp=yes --property=ProtectSystem=strict --property=ProtectHome=yes \
 /usr/bin/python3 "$dir/report-server.py"
python3 - "$dir/report-cert.pem" "$dir/report-key.pem" <<'PY'
import socket, ssl, sys, time

context = ssl.create_default_context(cafile=sys.argv[1])
context.load_cert_chain(sys.argv[1],sys.argv[2])
for attempt in range(15):
    try:
        with socket.create_connection(("127.0.0.1", 443), timeout=2) as connection:
            with context.wrap_socket(connection, server_hostname="liga-probe.invalid") as tls:
                tls.sendall(b"GET /report HTTP/1.0\r\n\r\n")
                if tls.makefile("rb").readline(256).startswith(b"HTTP/1.0 200 "):
                    break
    except OSError:
        pass
    time.sleep(1)
else:
    raise SystemExit("Local HTTPS report server failed health check")
PY
stage=install
status working "$stage"
export DEBIAN_FRONTEND=noninteractive
timeout 240 apt-get -o Acquire::Retries=1 update -qq
timeout 300 apt-get -o DPkg::Lock::Timeout=90 -o Dpkg::Use-Pty=0 install -y -qq docker.io git
stage=checkout
status working "$stage"
git init --quiet /opt/mtg-liga-probe
cd /opt/mtg-liga-probe
git remote add origin https://github.com/efddrsn/mtg-tracker.git
timeout 90 git fetch --quiet --depth=1 origin '__RUN_GIT_SHA__'
git checkout --quiet --detach FETCH_HEAD
test "$(git rev-parse HEAD)" = '__RUN_GIT_SHA__'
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
out=json.dumps({"stage":"complete","exitCode":rc,"revision":"__RUN_GIT_SHA__","report":report},ensure_ascii=False)
if len(out.encode())>65536: raise SystemExit("Oversized report")
(d/"state.json.tmp").write_text(out)
os.replace(d/"state.json.tmp",d/"state.json")
PY
trap - ERR
