#!/usr/bin/env bash
# AWS CloudShell bootstrap: only IAM federation, no instance creation or billing.
set -euo pipefail
export AWS_PAGER=""
account=$(aws sts get-caller-identity --query Account --output text)
[[ "$account" =~ ^[0-9]{12}$ ]] || { echo 'Invalid AWS account'; exit 1; }
role=mtg-liga-probe-github
provider="arn:aws:iam::$account:oidc-provider/token.actions.githubusercontent.com"
echo "Configuring account $account, region sa-east-1, role $role."
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
if aws iam get-role --role-name "$role" >/dev/null 2>&1; then
  echo "Role already exists. No changes made; inspect its trust and inline policy before using."
  exit 1
fi
if ! aws iam get-open-id-connect-provider --open-id-connect-provider-arn "$provider" >"$tmp/provider.json" 2>"$tmp/provider.err"; then
  if ! grep -q 'NoSuchEntity' "$tmp/provider.err"; then cat "$tmp/provider.err"; exit 1; fi
  aws iam create-open-id-connect-provider --url https://token.actions.githubusercontent.com --client-id-list sts.amazonaws.com >/dev/null
else
  if ! jq -e '.ClientIDList | index("sts.amazonaws.com") != null' "$tmp/provider.json" >/dev/null; then
    echo 'Existing OIDC provider lacks sts.amazonaws.com audience; review manually.'; exit 1
  fi
fi
cat >"$tmp/trust.json" <<EOF
{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Federated":"$provider"},"Action":"sts:AssumeRoleWithWebIdentity","Condition":{"StringEquals":{"token.actions.githubusercontent.com:aud":"sts.amazonaws.com","token.actions.githubusercontent.com:sub":["repo:efddrsn/mtg-tracker:ref:refs/heads/codex/mtg-whatsapp-agent","repo:efddrsn@80856309/mtg-tracker@1238682850:ref:refs/heads/codex/mtg-whatsapp-agent"]}}}]}
EOF
cat >"$tmp/policy.json" <<EOF
{"Version":"2012-10-17","Statement":[
{"Sid":"RegionalCatalog","Effect":"Allow","Action":["lightsail:GetBundles","lightsail:GetBlueprints","lightsail:GetRegions","lightsail:GetInstances","lightsail:GetOperations","lightsail:GetOperation"],"Resource":"*","Condition":{"StringEquals":{"aws:RequestedRegion":"sa-east-1"}}},
{"Sid":"CreateTaggedProbe","Effect":"Allow","Action":"lightsail:CreateInstances","Resource":"*","Condition":{"StringEquals":{"aws:RequestedRegion":"sa-east-1","aws:RequestTag/Project":"mtg-liga-probe"},"ForAllValues:StringEquals":{"aws:TagKeys":["Project"]}}},
{"Sid":"ManageOnlyTaggedProbe","Effect":"Allow","Action":["lightsail:GetInstance","lightsail:GetInstanceState","lightsail:GetInstanceAccessDetails","lightsail:GetInstancePortStates","lightsail:PutInstancePublicPorts","lightsail:DeleteInstance"],"Resource":"arn:aws:lightsail:sa-east-1:$account:Instance/*","Condition":{"StringEquals":{"aws:RequestedRegion":"sa-east-1","aws:ResourceTag/Project":"mtg-liga-probe"}}}
]}
EOF
aws iam create-role --role-name "$role" --assume-role-policy-document "file://$tmp/trust.json" --max-session-duration 3600 --description "GitHub branch scoped Lightsail Liga probe in Sao Paulo" >/dev/null
if ! aws iam put-role-policy --role-name "$role" --policy-name "LigaProbeOnly" --policy-document "file://$tmp/policy.json"; then
  aws iam delete-role --role-name "$role" || true
  exit 1
fi
echo "AWS_ROLE_ARN=arn:aws:iam::$account:role/$role"
echo "No instances created. No access keys created."
