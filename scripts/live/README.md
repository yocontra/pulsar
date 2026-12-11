# Live test: two nodes and a phone

Manual scripts for testing Pulsar over Tailscale or a private Headscale Docker tailnet (`scripts/live/headscale.sh`). Not shipped in npm.

- `scripts/live/pack-and-push.sh [N]` — builds, packs, installs in `$CONTAINER` (`pulsar-meshnode`), runs `setup --mesh`, starts daemon + `fake-agents.ts` under tmux (`PULSAR_HOME=~/.pulsar-live`, `PULSAR_NO_SCAN=1`).
- `bun scripts/live/checks.ts [--no-pause]` — verifies `/hello`, `/tree`, cross-machine send/reply, remote transcript, 401 stop without session, dry-run broadcast, and outbox delivery across `docker pause`/`unpause`.
- `scripts/live/headscale.sh [all|up|install|checks|down]` — runs the same checks + TLS cert renewal on an internal Headscale Docker network (`KEEP=1` leaves it running).
