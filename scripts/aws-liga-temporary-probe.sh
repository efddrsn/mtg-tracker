#!/usr/bin/env bash
set -euo pipefail
export AWS_PAGER="" AWS_DEFAULT_REGION=sa-east-1
name="mtg-liga-probe-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"
tmp=$(mktemp -d)
chmod 700 "$tmp"
trap 'rm -rf "$tmp"' EXIT
umask 077
aws lightsail get-bundles --output json | jq -e '[.bundles[]|select(.bundleId=="small_3_1" and .isActive==true)|.price]|length==1 and .[0]<=12' >/dev/null
aws lightsail get-instances --output json | jq -e '[.instances[]|select(any(.tags[]?;.key=="Project" and .value=="mtg-liga-probe"))]|length==0' >/dev/null
ip=$(curl --fail --silent --show-error --max-time 15 https://checkip.amazonaws.com | tr -d '\n')
python3 -c 'import ipaddress,sys;assert ipaddress.ip_address(sys.argv[1]).version==4' "$ip"
python3 - "$tmp" <<'PY'
import secrets,sys
from pathlib import Path
d=Path(sys.argv[1]);key=secrets.token_hex(32)
(d/"key").write_text(key)
src=Path("scripts/aws-liga-native-launch.sh").read_text()
assert src.count("__RUN_HMAC_KEY__")==1
(d/"launch.sh").write_text(src.replace("__RUN_HMAC_KEY__",key))
PY
aws lightsail create-instances --instance-names "$name" --availability-zone sa-east-1a --blueprint-id ubuntu_24_04 --bundle-id small_3_1 --ip-address-type ipv4 --tags key=Project,value=mtg-liga-probe --user-data "file://$tmp/launch.sh" --query 'operations[].{type:operationType,status:status}' --output json
rm -f "$tmp/launch.sh"
echo "aws_liga_instance_created $name"
state=unknown
host=
for attempt in $(seq 1 30);do
 aws lightsail get-instances --output json >"$tmp/instances.json"
 state=$(jq -r --arg n "$name" '[.instances[]|select(.name==$n and any(.tags[]?;.key=="Project" and .value=="mtg-liga-probe"))][0].state.name // "not-visible"' "$tmp/instances.json")
 host=$(jq -r --arg n "$name" '[.instances[]|select(.name==$n and any(.tags[]?;.key=="Project" and .value=="mtg-liga-probe"))][0].publicIpAddress // ""' "$tmp/instances.json")
 echo "aws_liga_instance_state $state"
 if [[ "$state" == running && -n "$host" ]];then break;fi
 sleep 8
done
[[ "$state" == running && -n "$host" ]]
python3 -c 'import ipaddress,sys;ip=ipaddress.ip_address(sys.argv[1]);assert ip.version==4 and ip.is_global' "$host"
aws lightsail put-instance-public-ports --instance-name "$name" --port-infos "[{\"fromPort\":8765,\"toPort\":8765,\"protocol\":\"tcp\",\"cidrs\":[\"$ip/32\"]}]" --output json >/dev/null
echo "aws_liga_firewall_restricted"
previous=
for attempt in $(seq 1 100);do
 if curl -fsS --noproxy '*' --connect-timeout 3 --max-time 5 --max-filesize 65536 -D "$tmp/headers" -o "$tmp/body" "http://$host:8765/report" 2>/dev/null;then
  if python3 - "$tmp" <<'PY'
import sys,hashlib,hmac,json
from pathlib import Path
d=Path(sys.argv[1]); raw=(d/"body").read_bytes()
hdr=(d/"headers").read_text().splitlines()
sig=next((x.split(":",1)[1].strip() for x in hdr if x.lower().startswith("x-report-signature:")),"")
key=bytes.fromhex((d/"key").read_text())
assert hmac.compare_digest(sig,hmac.new(key,raw,hashlib.sha256).hexdigest()),"Unauthenticated response"
data=json.loads(raw)
assert data["stage"] in ("starting","working","failed","complete")
PY
  then
   stage=$(jq -r '.stage' "$tmp/body")
   detail=$(jq -r '.detail // ""' "$tmp/body")
   if [[ "$stage:$detail" != "$previous" ]];then echo "aws_liga_boot_stage $stage $detail";previous="$stage:$detail";fi
   if [[ "$stage" == failed ]];then echo "::error::Native launch failed: $detail";exit 1;fi
   if [[ "$stage" == complete ]];then
    echo 'AWS_LIGA_REPORT_BEGIN'
    jq '.report' "$tmp/body"
    echo 'AWS_LIGA_REPORT_END'
    jq -e '.report.environment=="aws-sao-paulo" and (.report.results|length)==5 and ([.report.results[].storeId]|unique|length)==5 and any(.report.results[];.result=="verified_sample")' "$tmp/body" >/dev/null
    exit 0
   fi
  fi
 fi
 sleep 10
done
echo "::error::Native report not received before deadline"
exit 1
