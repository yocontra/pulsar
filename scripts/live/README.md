# Live test: two nodes and a phone

Manual scripts for testing Pulsar over Tailscale or a private Headscale Docker tailnet (`scripts/live/headscale.sh`). Not shipped in npm.

- `scripts/live/pack-and-push.sh [N]` — builds, packs, installs in `$CONTAINER` (`pulsar-meshnode`), runs `setup --mesh`, starts daemon + `fake-agents.ts` under tmux (`PULSAR_HOME=~/.pulsar-live`, `PULSAR_NO_SCAN=1`).
- `bun scripts/live/checks.ts [--no-pause]` — verifies `/hello`, `/tree`, cross-machine send/reply, remote transcript, 401 stop without session, dry-run broadcast, and outbox delivery across `docker pause`/`unpause`.
- `scripts/live/headscale.sh [all|up|install|checks|down]` — runs the same checks + TLS cert renewal on an internal Headscale Docker network (`KEEP=1` leaves it running).

## Kiro CLI V3

Sign in to the intended test profile and check `kiro-cli whoami`. Run `bun run build`, then `bun scripts/live/kiro-native.ts`, `bun scripts/live/acp-smoke.ts kiro` and `bun scripts/live/kiro.ts`. Use `PULSAR_TEST_PROTECT=1` or `PULSAR_TEST_STEER=1` with the managed smoke test for conversion or in-turn delivery. These send synthetic prompts to the signed-in provider. The last test approves a fixture file edit and checks history replay. The provider can retain test sessions.
