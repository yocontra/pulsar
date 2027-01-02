#!/usr/bin/env bash
# Builds vendor/txcript from a commit of github.com/skillsynchq/txcript.
# Needs cargo with the wasm32-unknown-unknown target.
set -euo pipefail
commit=${1:?usage: scripts/vendor-txcript.sh <commit>}
out=$(cd "$(dirname "$0")/.." && pwd)/vendor/txcript
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
git clone -q https://github.com/skillsynchq/txcript.git "$tmp/src"
cd "$tmp/src"
git checkout -q "$commit"
bindgen=$(sed -n '/name = "wasm-bindgen"$/{n;s/version = "\(.*\)"/\1/p;}' Cargo.lock)
cargo install wasm-bindgen-cli --version "$bindgen" --locked --root "$tmp/bin"
cargo build -p txcript --lib --release --locked --target wasm32-unknown-unknown \
	--no-default-features --features wasm
"$tmp/bin/bin/wasm-bindgen" target/wasm32-unknown-unknown/release/txcript.wasm \
	--out-dir pkg --target nodejs
cp pkg/txcript.js "$out/txcript.cjs"
cp pkg/txcript_bg.wasm LICENSE "$out/"
sed -i.bak "s/^- Commit: \`[0-9a-f]*\`/- Commit: \`$(git rev-parse HEAD)\`/" "$out/README.md"
rm "$out/README.md.bak"
