#!/usr/bin/env bash
# Runs spike80.mjs in parallel chunks (one headless Chrome each).
# Usage: run-chunks.sh <baseUrl> <outRoot> <baseline|hook> <dpr> <cdpPortBase> <scenarios,...>...
# Writes <outRoot>/<mode>-<dpr>-<i>/ (result JSON, screenshots, fixtures) and .log.
set -u
here="$(cd "$(dirname "$0")" && pwd)"
base=$1; root=$2; mode=$3; dpr=$4; port=$5; shift 5
mkdir -p "$root"
i=0
for chunk in "$@"; do
  timeout 1500 node "$here/spike80.mjs" "$base" "$root/$mode-$dpr-$i" "$dpr" $((port + i)) "$mode" "$chunk" \
    > "$root/$mode-$dpr-$i.log" 2>&1 &
  i=$((i + 1))
done
wait
echo "finished $mode dpr $dpr"
