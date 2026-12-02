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
[[ "$GITHUB_SHA" =~ ^[a-f0-9]{40}$ ]]
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj '/CN=liga-probe.invalid' \
 -addext 'subjectAltName=DNS:liga-probe.invalid' \
 -keyout "$tmp/report-key.pem" -out "$tmp/report-cert.pem" 2>"$tmp/openssl.log"
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj '/CN=liga-probe-runner' \
 -addext 'extendedKeyUsage=clientAuth' \
 -keyout "$tmp/report-client-key.pem" -out "$tmp/report-client-cert.pem" 2>>"$tmp/openssl.log"
python3 - "$tmp" "$GITHUB_SHA" <<'PY'
import sys
from pathlib import Path
directory=Path(sys.argv[1])
launch=Path("scripts/aws-liga-native-launch.sh").read_text()
for marker,path in [
    ("__RUN_TLS_CERT__","report-cert.pem"),
    ("__RUN_TLS_KEY__","report-key.pem"),
    ("__RUN_TLS_CLIENT_CERT__","report-client-cert.pem"),
]:
    assert launch.count(marker)==1
    launch=launch.replace(marker,(directory/path).read_text().strip())
(directory/"launch.sh").write_text(launch.replace("__RUN_GIT_SHA__",sys.argv[2]))
PY
rm -f "$tmp/report-key.pem"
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
aws lightsail put-instance-public-ports --instance-name "$name" \
 --port-infos '[{"fromPort":443,"toPort":443,"protocol":"tcp","cidrs":["0.0.0.0/0"]}]' \
 --query 'operation.{type:operationType,status:status,errorCode:errorCode}' --output json
echo "aws_liga_firewall_mtls_443_only"
previous_stage=
previous_error=
connect_deadline=$((SECONDS + 3 * 60))
report_deadline=$((SECONDS + 23 * 60))
while ((SECONDS < report_deadline));do
 if curl -4 -fsS --noproxy '*' --cacert "$tmp/report-cert.pem" \
  --cert "$tmp/report-client-cert.pem" --key "$tmp/report-client-key.pem" \
  --resolve "liga-probe.invalid:443:$host" --connect-timeout 4 --max-time 6 \
  --max-filesize 65536 -o "$tmp/body" https://liga-probe.invalid/report 2>"$tmp/curl-error";then
  stage=$(jq -er '.stage | select(.=="starting" or .=="working" or .=="failed" or .=="complete")' "$tmp/body")
  detail=$(jq -r '.detail // ""' "$tmp/body")
  if [[ "$stage:$detail" != "$previous_stage" ]];then
   echo "aws_liga_boot_stage $stage $detail"
   previous_stage="$stage:$detail"
  fi
  if [[ "$stage" == failed ]];then echo "::error::Native launch failed: $detail";exit 1;fi
  if [[ "$stage" == complete ]];then
   jq -e --arg revision "$GITHUB_SHA" '.revision==$revision and .report.environment=="aws-sao-paulo"' "$tmp/body" >/dev/null
   jq '.report' "$tmp/body" >"$tmp/report.json"
   echo 'AWS_LIGA_REPORT_BEGIN'
   cat "$tmp/report.json"
   echo 'AWS_LIGA_REPORT_END'
   if [[ -n "${AWS_LIGA_REPORT_PATH:-}" ]];then cp "$tmp/report.json" "$AWS_LIGA_REPORT_PATH";fi
   if ! jq -e '
    def positive_integer: if type=="number" then .>0 and floor==. else false end;
    def nonempty_string: type=="string" and length>0;
    def valid_offer:
      (.offer.priceCents|positive_integer) and (.offer.quantity|positive_integer)
      and .offer.currency=="BRL" and .offer.availability=="in_stock"
      and (.offer.url|if type=="string" then startswith("https://") else false end)
      and (.observedAt|nonempty_string)
      and (.storefront.priceText|nonempty_string) and (.storefront.stockText|nonempty_string)
      and .purchase.requested==1 and .purchase.fulfilled==1 and .purchase.totalCents==.offer.priceCents;
    ([.results[]|select(.result=="verified_sample")]|length) as $verified
    | ([.results[].storeId]|sort)==["bazar-bagda","bolsa-infinito","cardtutor","epicone","moxvault"]
    and all(.results[]|select(.result=="verified_sample"); valid_offer)
    and .summary.complete==true and .summary.targetStores==5 and .summary.minimumVerified==3
    and .summary.verified==$verified and $verified>=3 and .summary.majorityVerified==true
   ' "$tmp/report.json" >/dev/null;then
    echo "::error::Live price, stock and purchase not verified at three of five target stores"
    exit 2
   fi
   echo 'aws_liga_majority_verified'
   exit 0
  fi
 else
  poll_error=$(sed "s/$host/[instance-address]/g" "$tmp/curl-error")
  if [[ "$poll_error" != "$previous_error" ]];then
   echo "aws_liga_report_transport $poll_error"
   previous_error="$poll_error"
  fi
 fi
 if [[ -z "$previous_stage" ]] && ((SECONDS >= connect_deadline));then
  echo "::error::No authenticated startup stage within three minutes"
  exit 1
 fi
 sleep 10
done
echo "::error::Native report not received before deadline"
exit 1
