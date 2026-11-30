#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
result_dir="${1:-./liga-probe-results}"
environment="${2:-brazil-vps}"
mkdir -p "$result_dir"
result_dir="$(cd "$result_dir" && pwd)"
docker build -f Dockerfile.liga-probe -t mtg-liga-probe:local .
docker run --rm --init --shm-size=512m --memory=2g --cpus=2 --user "$(id -u):$(id -g)" -e SHOPPING_PROBE_ENVIRONMENT="$environment" -v "$result_dir:/probe-results" mtg-liga-probe:local
