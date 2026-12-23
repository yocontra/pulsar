#!/usr/bin/env bash
# Runs the built CLI on Node in a temporary home: start, setup and uninstall.
set -euo pipefail

unset PULSAR_SOCKET
SMOKE_DIR="$(node -e 'const fs=require("node:fs"),os=require("node:os"),p=require("node:path");console.log(fs.mkdtempSync(p.join(os.tmpdir(),"pulsar-smoke-")).replace(/\\/g,"/"))')"
export HOME="$SMOKE_DIR/home"
export USERPROFILE="$HOME"
export PULSAR_HOME="$SMOKE_DIR/state"
export PULSAR_INSTALL_ROOT="$SMOKE_DIR/install"
mkdir -p "$HOME" "$PULSAR_HOME"
cleanup() {
  node dist/cli.js stop || true
  rm -rf "$SMOKE_DIR"
}
trap cleanup EXIT
node dist/cli.js --version
node dist/cli.js ls
node dist/cli.js doctor || true
node dist/cli.js stop
node dist/cli.js setup --yes --client none
if [ "${RUNNER_OS:-}" = "Windows" ]; then
  SHIM="$HOME/.local/bin/pulsar.cmd"
  cmd.exe //c "$(cygpath -w "$SHIM")" --version
else
  SHIM="$HOME/.local/bin/pulsar"
  "$SHIM" --version
fi
node dist/cli.js setup --uninstall --yes
test ! -e "$SHIM"
