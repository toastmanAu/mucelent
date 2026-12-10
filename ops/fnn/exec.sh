#!/usr/bin/env bash
# Foreground fnn for systemd: ops/fnn/exec.sh provider-a|provider-b
# Same binary, config and data dir as run.sh; the wallet password is read from the data dir
# (never from the unit file or the repo) and fnn replaces this shell.
set -euo pipefail
name="${1:?node name, e.g. provider-a}"
here="$(cd "$(dirname "$0")" && pwd)"
data="$HOME/.local/share/mucelent/fnn/$name"
FIBER_SECRET_KEY_PASSWORD="$(cat "$data/password")"
export FIBER_SECRET_KEY_PASSWORD
export RUST_LOG="${RUST_LOG:-info}"
exec "$HOME/.local/share/mucelent/bin/fnn" -c "$here/$name/config.yml" -d "$data"
