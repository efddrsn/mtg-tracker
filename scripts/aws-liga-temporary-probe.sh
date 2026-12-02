#!/usr/bin/env bash
set -euo pipefail
export AWS_PAGER="" AWS_DEFAULT_REGION=sa-east-1
name="mtg-liga-probe-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"
tmp=$(mktemp -d)
chmod 700 "$tmp"
trap 'rm -rf "$tmp"' EXIT
bundle=small_3_1
aws lightsail get-bundles --output json | jq -e '[.bundles[]|select(.bundleId=="small_3_1" and .isActive==true)|.price]|length==1 and .[0]<=12' >/dev/null
aws lightsail get-instances --output json | jq -e '[.instances[]|select(any(.tags[]?;.key=="Project" and .value=="mtg-liga-probe"))]|length==0' >/dev/null
aws lightsail create-instances --instance-names "$name" --availability-zone sa-east-1a --blueprint-id ubuntu_24_04 --bundle-id "$bundle" --tags key=Project,value=mtg-liga-probe --output json > "$tmp/created.json"
echo "aws_liga_instance_created $name bundle=$bundle region=sa-east-1"
# GetInstance and GetInstanceState do not support tag-scoped authorization.
state=unknown
for attempt in $(seq 1 30); do
 aws lightsail get-instances --output json >"$tmp/instances.json"
 state=$(jq -r --arg n "$name" '[.instances[]|select(.name==$n and any(.tags[]?;.key=="Project" and .value=="mtg-liga-probe"))][0].state.name // "not-visible"' "$tmp/instances.json")
 echo "aws_liga_instance_state $state"
 if [[ "$state" == running ]];then break;fi
 sleep 8
done
if [[ "$state" != running ]];then echo "::error::Instance never became running: $state";exit 1;fi
ip=$(curl --fail --silent --show-error --max-time 15 https://checkip.amazonaws.com | tr -d '\n')
python3 -c 'import ipaddress,sys;assert ipaddress.ip_address(sys.argv[1]).version==4' "$ip"
aws lightsail put-instance-public-ports --instance-name "$name" --port-infos "[{\"fromPort\":22,\"toPort\":22,\"protocol\":\"tcp\",\"cidrs\":[\"$ip/32\"]}]" --output json >/dev/null
echo "aws_liga_firewall_restricted"
ready=false
for attempt in $(seq 1 18); do
 if aws lightsail get-instance-access-details --instance-name "$name" --protocol ssh --output json >"$tmp/access.json" 2>"$tmp/access.err";then
  if jq -e '.accessDetails|.privateKey and .certKey and .username and .ipAddress and (.hostKeys|length>0)' "$tmp/access.json" >/dev/null;then ready=true;break;fi
 fi
 sleep 10
done
if [[ "$ready" != true ]];then echo "::error::Temporary SSH details unavailable"; if [[ -s "$tmp/access.err" ]];then sed -E "s/[0-9]{12}/[masked-account]/g" "$tmp/access.err" | tail -n 3;fi;exit 1;fi
umask 077
jq -r '.accessDetails.privateKey' "$tmp/access.json" > "$tmp/tempkey"
jq -r '.accessDetails.certKey' "$tmp/access.json" > "$tmp/tempkey-cert.pub"
host=$(jq -r '.accessDetails.ipAddress' "$tmp/access.json")
user=$(jq -r '.accessDetails.username' "$tmp/access.json")
jq -r --arg host "$host" '.accessDetails.hostKeys[]|[$host,.algorithm,.publicKey]|join(" ")' "$tmp/access.json" >"$tmp/known_hosts"
rm "$tmp/access.json"
opts=(-i "$tmp/tempkey" -o "CertificateFile=$tmp/tempkey-cert.pub" -o "UserKnownHostsFile=$tmp/known_hosts" -o StrictHostKeyChecking=yes -o IdentitiesOnly=yes -o BatchMode=yes -o ConnectTimeout=10 -o ServerAliveInterval=15 -o ServerAliveCountMax=3)
connected=false
for attempt in $(seq 1 18); do
 if ssh "${opts[@]}" "$user@$host" true 2>"$tmp/ssh.err";then connected=true;break;fi
 sleep 10
done
if [[ "$connected" != true ]];then echo "::error::SSH connection failed";tail -n 3 "$tmp/ssh.err";exit 1;fi
echo "aws_liga_ssh_verified"
ssh "${opts[@]}" "$user@$host" 'bash -s' <<'REMOTE'
set -euo pipefail
sudo cloud-init status --wait || true
echo 'aws_liga_installing_dependencies'
sudo DEBIAN_FRONTEND=noninteractive apt-get update -qq
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq docker.io git >/dev/null
git clone --quiet --no-checkout --filter=blob:none https://github.com/efddrsn/mtg-tracker.git /tmp/mtg-probe
cd /tmp/mtg-probe
git checkout --quiet 4edf11b9a85eb4b8a3453e33bb533d2bb50d39f3
echo 'aws_liga_building_image'
sudo docker build -q -f Dockerfile.liga-probe -t mtg-liga-probe:local .
echo 'aws_liga_image_ready'
mkdir -p /tmp/liga-results
chmod 700 /tmp/liga-results
rc=0
sudo docker run --rm --init --shm-size=256m --memory=1300m --cpus=1 --user "$(id -u):$(id -g)" -e SHOPPING_PROBE_ENVIRONMENT=aws-sao-paulo -v /tmp/liga-results:/probe-results mtg-liga-probe:local || rc=$?
if [ -f /tmp/liga-results/liga-host-probe-v1.json ];then
 echo 'AWS_LIGA_REPORT_BEGIN'
 cat /tmp/liga-results/liga-host-probe-v1.json
 echo
 echo 'AWS_LIGA_REPORT_END'
else
 echo "::error::No probe report produced (exit=$rc)"
 exit 1
fi
REMOTE
