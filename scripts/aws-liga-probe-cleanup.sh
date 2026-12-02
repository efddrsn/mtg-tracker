#!/usr/bin/env bash
set -euo pipefail
export AWS_PAGER="" AWS_DEFAULT_REGION=sa-east-1
name="mtg-liga-probe-$GITHUB_RUN_ID-$GITHUB_RUN_ATTEMPT"
for attempt in $(seq 1 6); do
 if aws lightsail get-instance --instance-name "$name" >/tmp/liga-cleanup-instance.json 2>/tmp/liga-cleanup-error;then
  jq -e '.instance.tags|any(.key=="Project" and .value=="mtg-liga-probe")' /tmp/liga-cleanup-instance.json >/dev/null
  aws lightsail delete-instance --instance-name "$name" --output json >/dev/null
  echo "aws_liga_delete_requested $name"
  break
 elif grep -q 'NotFoundException' /tmp/liga-cleanup-error;then
  echo "aws_liga_instance_absent $name"
  exit 0
 fi
 sleep 5
done
for attempt in $(seq 1 18);do
 if ! aws lightsail get-instance --instance-name "$name" >/tmp/liga-cleanup-instance.json 2>/tmp/liga-cleanup-error;then
  if grep -q 'NotFoundException' /tmp/liga-cleanup-error;then echo "aws_liga_delete_verified $name";exit 0;fi
 fi
 sleep 10
done
echo "::error::Deletion not confirmed. Inspect Lightsail immediately: $name"
exit 1
