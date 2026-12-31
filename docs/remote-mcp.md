# Remote MCP bridge

Consumer proactive cloud agents (**Grok Bots**, **Claude Duet**, **ChatGPT Dot**, **Meta Muse Agents**, and **Gemini Agent**) do not expose a public task-management API or CLI. To let them participate in Pulsar as **inbox-only peers**, enable the opt-in Streamable HTTP Remote MCP bridge.

The bridge is **disabled by default**. It binds strictly to `127.0.0.1` (default port `7338`) and never exposes `/api/v1/*`, `/fed/*`, or the Pulsar web app. It includes a self-contained single-user **OAuth 2.1 + PKCE (`S256`) + Dynamic Client Registration (DCR)** server alongside optional static Bearer tokens.

## Quick setup (2 commands)

Run both commands in a local operator terminal:

```sh
pulsar remote-mcp enable
pulsar remote-mcp connect claude-duet
```

`enable` (alias: `setup`) automatically:
1. Detects your Tailscale MagicDNS HTTPS origin (or accepts `--public-url https://...`).
2. Writes the Remote MCP settings and restarts the Pulsar daemon.
3. Verifies `http://127.0.0.1:7338/health`.
4. Configures `tailscale funnel --bg 7338` (and opens the Tailscale approval URL if your tailnet has not turned Funnel on yet).
5. Checks the public `/health` and OAuth protected-resource metadata endpoints.

`connect <target>` verifies the bridge is running, creates a **single-use, 10-minute pairing code**, copies `https://<your-tailscale-host>/mcp` to your clipboard, prints the setup steps, and opens the connector page in your browser.

Supported targets (and aliases):
- `claude-duet` (`duet`, `claude`) — `https://claude.ai/customize/connectors`
- `grok-bot` (`grok`, `xai`) — `https://grok.com/connectors`
- `chatgpt-dot` (`chatgpt`, `dot`) — `https://chatgpt.com/#settings/Connectors`
- `muse-agent` (`muse`)
- `gemini-agent` (`gemini`)
- `cloud-mcp` (`mcp`, `cloud`)

Useful flags on `enable`: `--port <n>`, `--public-url <https://...>`, `--no-funnel`, `--no-restart`, `--no-open`, `--no-wait`, `--json`. Without `--port` or `--public-url`, `enable` keeps the port and the non-Tailscale URL of an earlier `enable`.

Useful flags on `connect`: `--name <name>`, `--tag <tag>`, `--webhook-url <url>`, `--webhook-secret <secret>`, `--allow-manage`, `--allow-inspect-files`, `--no-open`, `--json`.

Environment overrides: `PULSAR_REMOTE_MCP=1`, `PULSAR_REMOTE_MCP_PORT=<port>`, and `PULSAR_REMOTE_MCP_PUBLIC_URL=https://...`.

## Health checks and troubleshooting

```sh
pulsar remote-mcp status
pulsar doctor
```

Both check the local listener, Tailscale Funnel routing for your port, and public HTTPS + OAuth metadata reachability.

## iPhone Safari and iCloud Private Relay

Enabling Tailscale Funnel publishes public DNS records for your Tailscale hostname (`<host>.ts.net`) pointing to Tailscale's Funnel ingress servers. Those ingress servers only accept traffic on port `443` (the Remote MCP bridge).

When iOS Safari has **iCloud Private Relay** enabled, it resolves the public DNS address instead of your tailnet's MagicDNS address (`100.x.y.z`). Connections to the Pulsar web app on port `7337` hit Funnel ingress and time out, leaving a blank page.

To fix it on iPhone:
1. Open the Pulsar URL in Safari, tap **Page Menu** → **`•••`** → **Show IP Address** (disables Private Relay for that site).
2. Or turn off **Limit IP Address Tracking** in iOS Settings. This setting is separate for each network, so Pulsar can work on your home Wi-Fi and fail everywhere else:
   - **Cellular:** **Settings → Cellular → Cellular Data Options**. With two SIMs, select the line first.
   - **Wi-Fi:** **Settings → Wi-Fi**, then tap **ⓘ** next to the network. Do this for each network you use.

If you want to avoid sharing a hostname between Funnel and the Pulsar web app, host the Remote MCP bridge on a separate Tailscale node or service.

## Manual pairing or static Bearer token

If you prefer not to open a browser or clipboard, use `pair` directly:

```sh
pulsar remote-mcp pair --harness claude-duet --tag role:assistant
```

For clients that accept static headers instead of OAuth:

```sh
pulsar remote-mcp token create --name my-grok-bot --harness grok-bot
```

By default, both OAuth connections and Bearer tokens are **scoped down**:
- `manage_agent` is removed so the cloud agent cannot spawn, kill, or stop local processes.
- `inspect_agent` with `view="files"` is rejected so local transcript/diff patch files are not exported.

Opt in only if you trust the remote agent: `--allow-manage`, `--allow-inspect-files`.

### Optional outbound webhook wake (including Standard Webhooks)

If the remote platform exposes an HTTPS webhook trigger (for example, a Grok Bot routine webhook), attach it when connecting, pairing, or creating a token:

```sh
pulsar remote-mcp connect grok-bot \
  --webhook-url https://hooks.example.com/grok-routine \
  --webhook-secret "whsec_..."
```

When another Pulsar agent messages that peer, Pulsar POSTs JSON (`event: "pulsar.message"`, `messageId`, `from`, `text`, `priority`, `sentAt`):
- If `--webhook-secret` starts with `whsec_`, Pulsar signs the payload using **Standard Webhooks** (`webhook-id`, `webhook-timestamp`, `webhook-signature: v1,<base64-hmac-sha256>`).
- Otherwise, Pulsar sends `Authorization: Bearer <secret>`.

Pulsar sends one webhook for each message, also when the peer has no open session and after a Pulsar restart. A repeat of the same message has the same `webhook-id`.

Webhook URLs must be `https://` domain names, refuse redirects, and are blocked if DNS resolves to private, loopback, link-local, CGNAT, or reserved IP ranges.

## Manage and revoke

```sh
pulsar remote-mcp token list
pulsar remote-mcp token revoke <id-or-name>
pulsar remote-mcp disable
```

`disable` turns off the bridge, resets Tailscale Funnel only if this node has no other `tailscale serve` or Funnel routes, and restarts the Pulsar daemon. Revoking a token immediately disconnects all active HTTP/SSE sessions and invalidates its refresh token. Pairing a client again under the same name also ends its old sessions, so the new permissions apply at once. Token creation, pairing, listing, and revocation are restricted to local operator terminals.
