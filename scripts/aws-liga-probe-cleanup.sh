#!/usr/bin/env bash
set -euo pipefail
export AWS_PAGER="" AWS_DEFAULT_REGION=sa-east-1
name="mtg-liga-probe-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"
tmp=$(mktemp)
trap 'rm -f "$tmp"' EXIT
# Same listing and deletion path as successful emergency cleanup.
aws lightsail get-instances --output json >"$tmp"
count=$(jq --arg n "$name" '[.instances[]|select(.name==$n)]|length' "$tmp")
if [[ "$count" == 0 ]];then echo "aws_liga_delete_verified $name (already absent)";exit 0;fi
jq -e --arg n "$name" '.instances[]|select(.name==$n)|any(.tags[]?;.key=="Project" and .value=="mtg-liga-probe")' "$tmp" >/dev/null
aws lightsail delete-instance --instance-name "$name" --query 'operations[].{type:operationType,status:status}' --output json
for attempt in $(seq 1 25);do
 aws lightsail get-instances --output json >"$tmp"
 if jq -e --arg n "$name" 'all(.instances[];.name!=$n)' "$tmp" >/dev/null;then echo "aws_liga_delete_verified $name";exit 0;fi
 sleep 8
done
echo "::error::Deletion not confirmed. Inspect Lightsail immediately: $name"
exit 1
