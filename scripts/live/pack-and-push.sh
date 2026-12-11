#!/usr/bin/env bash
set -euo pipefail
C="${CONTAINER:-pulsar-meshnode}"
N="${1:-6}"
LIVE_ENV='export PULSAR_HOME=$HOME/.pulsar-live PULSAR_NO_SCAN=1;'
[ "$(docker inspect -f '{{.State.Running}}' "$C" 2>/dev/null)" = "true" ] || { echo "container $C is not running" >&2; exit 2; }
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT" && bun run build >/dev/null
TGZ="$(npm pack --silent | tail -1)"
trap 'rm -f "$ROOT/$TGZ"' EXIT
docker cp "$TGZ" "$C:/tmp/pulsar.tgz"
docker cp scripts/live/fake-agents.ts "$C:/home/dev/fake-agents.ts"
docker exec "$C" chown dev:dev /home/dev/fake-agents.ts
docker exec "$C" npm install -g /tmp/pulsar.tgz --silent
docker exec "$C" tailscale set --operator=dev
docker exec -u dev "$C" bash -lc "$LIVE_ENV tmux kill-session -t pulsar 2>/dev/null; tmux kill-session -t fake 2>/dev/null; pulsar stop >/dev/null 2>&1 || true"
PULSAR_BIN="$(docker exec "$C" npm prefix -g)/bin/pulsar"
docker exec -u dev "$C" bash -lc "$LIVE_ENV $PULSAR_BIN setup --yes --client none --mesh"
docker exec -u dev "$C" bash -lc "$LIVE_ENV pulsar stop >/dev/null 2>&1 || true"
docker exec -u dev "$C" bash -lc "$LIVE_ENV tmux new -d -s pulsar \"env PULSAR_HOME=\$PULSAR_HOME PULSAR_NO_SCAN=1 pulsar daemon --service 2>&1 | tee -a \$PULSAR_HOME/service.log\""
URL="https://$(docker exec "$C" tailscale status --json | jq -r '.Self.DNSName | rtrimstr(".")'):7337"
for _ in $(seq 1 30); do curl -fsS "$URL/api/v1/hello" >/dev/null 2>&1 && break; sleep 1; done
curl -fsS "$URL/api/v1/hello" | jq -c '{machine, version, machines, agents}'
docker exec -u dev "$C" bash -lc "$LIVE_ENV tmux new -d -s fake \"env PULSAR_HOME=\$PULSAR_HOME node ~/fake-agents.ts $N 2>&1 | tee ~/fake-agents.log\""
sleep 3 && docker exec -u dev "$C" bash -lc 'tail -3 ~/fake-agents.log'
