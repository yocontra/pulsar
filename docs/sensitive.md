# Sensitive sessions

Select **New agent**, choose a local ACP provider and folder, then select **Sensitive** before typing a prompt. Verify with **Prove Human**. Check the folder on the machine serving the app. Select **Open sensitive session**. Use **New agent → Sensitive** on that machine to return from your verified desktop or phone. Closing the session discards its live buffer.

For a terminal-only session, run `pulsar acp kiro --sensitive` from the workspace and confirm the terminal request. Only previously protected IDs can be resumed in Sensitive mode. Use `/stop` to cancel a turn and `/quit` to exit. The terminal runs its own ACP client. Only the terminal displays that conversation. To resume, use the provider ID with `pulsar acp kiro --sensitive --resume <id>` or enter it in the app after closing the first client. This requires provider replay support.

## Access

| Session | Your verified app | Your other agents | Teammates |
| --- | --- | --- | --- |
| Personal | Yes | Yes | No |
| Shared | Yes | Subject to sharing rules | Yes |
| Sensitive | Yes for app sessions | No | No |

Sensitive sessions stay outside the agent directory, shared feeds, search, notifications, automatic handoffs and workflows. Pulsar passes no MCP servers to the sensitive client. Providers can load their own settings and tools. Review those settings separately.

For an eligible idle managed session, select **Make sensitive** in the header or phone menu. This ends the ordinary connection and reopens the conversation using provider history. The provider must support replay. Pulsar removes the local ACP archive and direct conversation records. If the agent does not disconnect or the daemon stops, Pulsar continues the removal after a restart and until the agent process ends. This can lose history the provider cannot replay. Earlier messages, exports, backups, files on other devices and copies already read by another party cannot be recalled. For confidential work start sensitive from the first prompt.

The folder option requires sensitive Kiro launches for that directory and its descendants on this machine. It does not stop existing processes. Apply the option separately to other checkouts.

## Storage and limits

Pulsar retains a bounded live window in memory. The daemon keeps opaque local policy markers for protected sessions and folders. No persistent queue, transcript search, attachment staging, or automatic retries are available in a sensitive session. A daemon restart loses live app state. The harness controls its own history, files, permissions and network traffic. An OS account with filesystem access can still read workspace and provider files. Review device, provider and service policies before processing regulated data.

For ordinary managed sessions set `PULSAR_ACP_HISTORY=provider` on the bridge to keep a bounded text window and use provider replay when available. Providers without load support retain the file archive. This setting affects the transcript only. Search indexing, message delivery, media, and usage have separate storage. Set `PULSAR_NO_SEARCH=1` on the daemon to disable its search copy. Use `pulsar storage` for usage, `pulsar storage clean` to preview expired inspection snapshots and `pulsar storage clean --apply` to remove them.
