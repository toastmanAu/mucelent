#!/usr/bin/env bash
# Usage: ops/fnn/run.sh provider-a|provider-b|listener  (starts fnn in background, logs under the node data dir)
set -euo pipefail
name="${1:?node name, e.g. provider-a}"
here="$(cd "$(dirname "$0")" && pwd)"
data="$HOME/.local/share/mucelent/fnn/$name"
bin="$HOME/.local/share/mucelent/bin/fnn"
mkdir -p "$data/log"
export FIBER_SECRET_KEY_PASSWORD="$(cat "$data/password")"
export RUST_LOG="${RUST_LOG:-info}"
nohup "$bin" -c "$here/$name/config.yml" -d "$data" >>"$data/log/fnn.log" 2>&1 &
echo $! > "$data/fnn.pid"
echo "$name started pid $(cat "$data/fnn.pid")"
