#!/usr/bin/env bash
set -euo pipefail
HEADSCALE_IMAGE=headscale/headscale:v0.29.7
NODE_IMAGE=pulsar-hs-node:test
NET=pulsar-hs-net
CONTROL=pulsar-hs-control
NODES=(pulsar-hs-a pulsar-hs-b)
TAGGED=pulsar-hs-tagged
BASE_DOMAIN=mesh.corp.example
USER_NAME=ada
PORT=7337
N_FAKE="${N_FAKE:-6}"
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
HERE="$ROOT/scripts/live/headscale"
HS_WORK="${HS_WORK:-${TMPDIR:-/tmp}/pulsar-headscale-live}"
LIVE_ENV='export PULSAR_HOME=$HOME/.pulsar-live PULSAR_NO_SCAN=1;'
log() { printf '== %s\n' "$*"; }
dx() { docker exec "$@"; }

down() {
	log "remove containers, network and image"
	for c in "$TAGGED" "${NODES[@]}" "$CONTROL"; do docker rm -f "$c" >/dev/null 2>&1 || true; done
	docker network rm "$NET" >/dev/null 2>&1 || true
	docker image rm "$NODE_IMAGE" >/dev/null 2>&1 || true
}

leaf() {
	local d="$HS_WORK/pki" n="$1"
	(cd "$d" && openssl req -newkey rsa:2048 -nodes -keyout "$n.key" -out "$n.csr" -subj "/CN=$n" 2>/dev/null
		printf 'subjectAltName=DNS:%s\nextendedKeyUsage=serverAuth\nkeyUsage=critical,digitalSignature,keyEncipherment\nbasicConstraints=CA:FALSE\n' "$n" >"$n.ext"
		openssl x509 -req -in "$n.csr" -CA int.crt -CAkey int.key -CAcreateserial -out "$n.leaf" -days 397 -extfile "$n.ext" 2>/dev/null
		cat "$n.leaf" int.crt >"$n.crt" && chmod 644 "$n.key")
}

make_ca() {
	local d="$HS_WORK/pki"
	rm -rf "$d" && mkdir -p "$d"
	(cd "$d"
		openssl req -x509 -newkey rsa:2048 -nodes -keyout root.key -out root.crt -days 3650 -subj "/CN=Pulsar Headscale Test Root" \
			-addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign,cRLSign" 2>/dev/null
		openssl req -newkey rsa:2048 -nodes -keyout int.key -out int.csr -subj "/CN=Pulsar Headscale Test Intermediate" 2>/dev/null
		printf 'basicConstraints=critical,CA:TRUE,pathlen:0\nkeyUsage=critical,keyCertSign,cRLSign\n' >int.ext
		openssl x509 -req -in int.csr -CA root.crt -CAkey root.key -CAcreateserial -out int.crt -days 1825 -extfile int.ext 2>/dev/null)
	for name in "$CONTROL" "${NODES[@]/%/.$BASE_DOMAIN}"; do leaf "$name"; done
}

boot_node() {
	local n="$1" key="$2"
	log "node $n"
	docker run -d --name "$n" --hostname "$n" --network "$NET" --cap-add NET_ADMIN --cap-add NET_RAW --device /dev/net/tun "$NODE_IMAGE" sleep infinity >/dev/null
	docker cp "$HS_WORK/pki/root.crt" "$n:/usr/local/share/ca-certificates/pulsar-hs-root.crt"
	dx "$n" update-ca-certificates >/dev/null 2>&1
	dx -d "$n" sh -c 'tailscaled --state=/var/lib/tailscale/tailscaled.state >/var/log/tailscaled.log 2>&1'
	for _ in $(seq 1 20); do
		dx "$n" tailscale up --login-server "https://$CONTROL" --authkey "$key" --hostname "$n" --timeout 20s >/dev/null 2>&1 && break
		sleep 1
	done
}

up() {
	command -v docker >/dev/null && command -v openssl >/dev/null
	down && mkdir -p "$HS_WORK/samples" && make_ca
	docker network create --internal "$NET" >/dev/null
	local cfg="$HS_WORK/headscale"
	rm -rf "$cfg" && mkdir -p "$cfg/tls"
	cp "$HERE/config.yaml" "$HERE/policy.hujson" "$cfg/"
	cp "$HS_WORK/pki/$CONTROL.crt" "$cfg/tls/control.crt" && cp "$HS_WORK/pki/$CONTROL.key" "$cfg/tls/control.key"
	docker run -d --name "$CONTROL" --hostname "$CONTROL" --network "$NET" -v "$cfg:/etc/headscale:ro" "$HEADSCALE_IMAGE" serve >/dev/null
	for _ in $(seq 1 30); do dx "$CONTROL" headscale users list >/dev/null 2>&1 && break; sleep 1; done
	dx "$CONTROL" headscale users create "$USER_NAME" >/dev/null
	local uid a="${NODES[0]}" b="${NODES[1]}"
	uid="$(dx "$CONTROL" headscale users list -o json | jq -r ".[] | select(.name==\"$USER_NAME\") | .id")"
	docker build -q -t "$NODE_IMAGE" -f "$HERE/Dockerfile.node" "$HERE" >/dev/null
	for n in "${NODES[@]}"; do
		boot_node "$n" "$(dx "$CONTROL" headscale preauthkeys create --user "$uid" -e 1h -o json | jq -r .key)"
	done
	boot_node "$TAGGED" "$(dx "$CONTROL" headscale preauthkeys create --tags tag:server -e 1h -o json | jq -r .key)"
	for _ in $(seq 1 30); do dx "$a" tailscale ping -c 1 "$b.$BASE_DOMAIN" >/dev/null 2>&1 && break; sleep 1; done
	dx "$a" tailscale ping -c 1 "$b.$BASE_DOMAIN" && dx "$a" getent hosts "$b.$BASE_DOMAIN"
	dx "$a" tailscale status --json >"$HS_WORK/samples/status-a.json"
	dx "$a" tailscale debug prefs >"$HS_WORK/samples/prefs-a.json" || true
	dx "$a" tailscale whois --json "$(dx "$b" tailscale ip -4):1" >"$HS_WORK/samples/whois-b.json"
	dx "$a" tailscale whois --json "$(dx "$TAGGED" tailscale ip -4):1" >"$HS_WORK/samples/whois-tagged.json"
	dx "$CONTROL" headscale nodes list
}

install() {
	cd "$ROOT" && bun run build >/dev/null
	local tgz a="${NODES[0]}" b="${NODES[1]}"
	tgz="$(npm pack --silent | tail -1)"
	trap 'rm -f "$ROOT/$tgz"' RETURN
	for n in "${NODES[@]}"; do
		local dns="$n.$BASE_DOMAIN"
		docker cp "$tgz" "$n:/tmp/pulsar.tgz"
		docker cp scripts/live/fake-agents.ts "$n:/home/dev/fake-agents.ts"
		dx "$n" mkdir -p /home/dev/tls
		docker cp "$HS_WORK/pki/$dns.crt" "$n:/home/dev/tls/node.crt"
		docker cp "$HS_WORK/pki/$dns.key" "$n:/home/dev/tls/node.key"
		docker cp "$HS_WORK/pki/root.crt" "$n:/home/dev/tls/root.crt"
		dx "$n" sh -c 'chown -R dev:dev /home/dev && chmod 600 /home/dev/tls/node.key'
		dx "$n" npm install -g /tmp/pulsar.tgz --silent --offline --no-audit --no-fund
		dx "$n" tailscale set --operator=dev
		dx -u dev "$n" bash -lc "$LIVE_ENV tmux kill-session -t pulsar 2>/dev/null; tmux kill-session -t fake 2>/dev/null; true"
		dx -u dev "$n" bash -lc "$LIVE_ENV pulsar setup --yes --client none --mesh --cert ~/tls/node.crt --key ~/tls/node.key --ca ~/tls/root.crt" | tee "$HS_WORK/setup-$n.log"
		dx -u dev "$n" bash -lc "$LIVE_ENV tmux new -d -s pulsar \"env PULSAR_HOME=\$PULSAR_HOME PULSAR_NO_SCAN=1 pulsar daemon --service 2>&1 | tee -a \$PULSAR_HOME/service.log\""
	done
	for n in "${NODES[@]}"; do
		local url="https://$n.$BASE_DOMAIN:$PORT"
		for _ in $(seq 1 30); do dx "$a" curl -fsS "$url/api/v1/hello" >/dev/null 2>&1 && break; sleep 1; done
		dx "$a" curl -fsS "$url/api/v1/hello" | jq -c '{machine, version, machines}'
	done
	dx -u dev "$b" bash -lc "$LIVE_ENV tmux new -d -s fake \"env PULSAR_HOME=\$PULSAR_HOME node ~/fake-agents.ts $N_FAKE 2>&1 | tee ~/fake-agents.log\""
	dx -u dev "$a" bash -lc "$LIVE_ENV tmux new -d -s fake \"env PULSAR_HOME=\$PULSAR_HOME FAKE_NAMES=docs-writer,infra node ~/fake-agents.ts 2>&1 | tee ~/fake-agents.log\""
	sleep 3
	for n in "${NODES[@]}"; do dx -u dev "$n" bash -lc "$LIVE_ENV pulsar doctor --mesh" | tee "$HS_WORK/doctor-$n.log" || true; done
}

served_until() {
	dx -u dev -e NODE_EXTRA_CA_CERTS=/home/dev/tls/root.crt "${NODES[0]}" node -e '
		const s = require("tls").connect({ host: process.argv[1], port: +process.argv[2], servername: process.argv[1] }, () => {
			console.log(s.getPeerCertificate().valid_to); s.end();
		});' "${NODES[1]}.$BASE_DOMAIN" "$PORT"
}

push_cert() {
	local node="$1" name="$2" pat="$3"
	leaf "$name"
	docker cp "$HS_WORK/pki/$name.crt" "$node:/home/dev/tls/node.crt.new"
	docker cp "$HS_WORK/pki/$name.key" "$node:/home/dev/tls/node.key.new"
	dx "$node" sh -c 'cd /home/dev/tls && chown dev:dev node.*.new && chmod 600 node.key.new && mv node.key.new node.key && mv node.crt.new node.crt'
	for _ in $(seq 1 90); do dx -u dev "$node" bash -lc "grep -q '$pat' ~/.pulsar-live/daemon.log" && return 0; sleep 1; done
	return 1
}

checks() {
	local a="${NODES[0]}" b="${NODES[1]}" before after dns="$b.$BASE_DOMAIN" failed=0
	cd "$ROOT"
	VIA_CONTAINER="$a" VIA_CA=/home/dev/tls/root.crt MAC_URL="https://$a.$BASE_DOMAIN:$PORT" REMOTE_URL="https://$b.$BASE_DOMAIN:$PORT" \
		REMOTE_MACHINE="$b" CONTAINER="$b" bun scripts/live/checks.ts | tee "$HS_WORK/checks.log"
	before="$(served_until)"
	push_cert "$b" "wrong.$BASE_DOMAIN" "new certificate not loaded" && after="$(served_until)" && [ "$after" = "$before" ] || { echo "FAIL wrong-name renewal"; failed=1; }
	sleep 2
	push_cert "$b" "$dns" "certificate reloaded" && after="$(served_until)" && [ -n "$after" ] && [ "$after" != "$before" ] || { echo "FAIL valid renewal"; failed=1; }
	return "$failed"
}

mkdir -p "$HS_WORK"
case "${1:-all}" in
up|install|checks|down) "$1" ;;
all) [ "${KEEP:-}" = 1 ] || trap down EXIT; up; install; checks ;;
*) echo "usage: $0 [all|up|install|checks|down]" >&2; exit 2 ;;
esac
