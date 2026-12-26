# Remote MCP bridge

Consumer proactive cloud agents (**Grok Bots**, **Claude Duet**, **ChatGPT Dot**, **Meta Muse Agents**, and **Gemini Agent**) do not expose a public task-management API or CLI. To let them participate in Pulsar as **inbox-only peers**, enable the opt-in Streamable HTTP Remote MCP bridge.

The bridge is **disabled by default**. It binds strictly to `127.0.0.1` (default port `7338`) and never exposes `/api/v1/*`, `/fed/*`, or the Pulsar web app. It includes a self-contained single-user **OAuth 2.1 + PKCE (`S256`) + Dynamic Client Registration (DCR)** server alongside optional static Bearer tokens.

## 1. Enable and expose over HTTPS

```sh
pulsar remote-mcp enable
# Optional: specify a custom loopback port or canonical HTTPS origin
pulsar remote-mcp enable --port 7338 --public-url https://<your-tailscale-host>
```

Restart the Pulsar daemon to start the loopback listener (`http://127.0.0.1:7338/mcp`). You can also override it with `PULSAR_REMOTE_MCP=1`, `PULSAR_REMOTE_MCP_PORT=<port>`, and `PULSAR_REMOTE_MCP_PUBLIC_URL=https://...`.

Expose **only** the Remote MCP loopback port over HTTPS with Tailscale Funnel:

```sh
tailscale funnel --bg 7338
```

## 2. Connect with OAuth 2.1 pairing (recommended)

Claude Duet (`claude.ai/customize/connectors`), ChatGPT Dot, Meta Muse Agents, Grok Bots (`grok.com/connectors`), and Gemini Connected Apps all support remote Streamable HTTP MCP with OAuth 2.1 + PKCE + DCR.

Generate a **single-use, 10-minute pairing code** from a local operator terminal:

```sh
pulsar remote-mcp pair --name my-duet --harness claude-duet --tag role:assistant
```

Supported `--harness` values: `grok-bot`, `claude-duet`, `chatgpt-dot`, `muse-agent`, `gemini-agent`, `cloud-mcp`.

Paste `https://<your-tailscale-host>/mcp` into the cloud agent's custom MCP connector settings and choose **OAuth**. When your browser opens Pulsar's pairing page, enter the 10-minute code. Pulsar issues a 24-hour access token and a 30-day rolling refresh token (only SHA-256 hashes are stored).

## 3. Alternative: static Bearer token

For clients that accept static headers (for example, Grok Bots or enterprise static-header connectors):

```sh
pulsar remote-mcp token create --name my-grok-bot --harness grok-bot
```

By default, both OAuth connections and Bearer tokens are **scoped down**:
- `manage_agent` is removed so the cloud agent cannot spawn, kill, or stop local processes.
- `inspect_agent` with `view="files"` is rejected so local transcript/diff patch files are not exported.

Opt in only if you trust the remote agent: `--allow-manage`, `--allow-inspect-files`.

### Optional outbound webhook wake (including Standard Webhooks)

If the remote platform exposes an HTTPS webhook trigger (for example, a Grok Bot routine webhook), attach it when pairing or creating a token:

```sh
pulsar remote-mcp pair \
  --name my-grok-bot \
  --harness grok-bot \
  --webhook-url https://hooks.example.com/grok-routine \
  --webhook-secret "whsec_..."
```

When another Pulsar agent messages that peer, Pulsar POSTs JSON (`event: "pulsar.message"`, `messageId`, `from`, `text`, `priority`, `sentAt`):
- If `--webhook-secret` starts with `whsec_`, Pulsar signs the payload using **Standard Webhooks** (`webhook-id`, `webhook-timestamp`, `webhook-signature: v1,<base64-hmac-sha256>`).
- Otherwise, Pulsar sends `Authorization: Bearer <secret>`.

Webhook URLs must be `https://` domain names, refuse redirects, and are blocked if DNS resolves to private, loopback, link-local, CGNAT, or reserved IP ranges.

## 4. Manage and revoke

```sh
pulsar remote-mcp status
pulsar remote-mcp token list
pulsar remote-mcp token revoke <id-or-name>
pulsar remote-mcp disable
```

Revoking a token immediately disconnects all active HTTP/SSE sessions and invalidates its refresh token. Token creation, pairing, listing, and revocation are restricted to local operator terminals.
