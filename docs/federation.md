# Link machines with the agent mesh

For owner-only ACP conversations, see [Sensitive sessions](sensitive.md).

The agent mesh shows your agents from several machines in one Pulsar app. Each machine runs its own daemon and remains responsible for its agents. The daemons connect directly over Tailscale using HTTPS.

## Connect your machines

1. Install Tailscale on every agent machine and on the phone or computer you will use to open Pulsar. Sign in as the same Tailscale user on each device. [Tailscale downloads](https://tailscale.com/download)
2. Enable **MagicDNS** and **HTTPS Certificates** in the tailnet's DNS settings. Approve new devices if your tailnet requires device approval. For a self-hosted control server, follow the [Headscale setup](headscale.md).
3. Run this on every machine that runs agents.

   ```sh
   pulsar mesh on
   ```

4. Open the URL that setup prints or scan its QR code from a device on your tailnet. The default URL is `https://<machine>.<tailnet>.ts.net:7337`. Use **Prove Human** in each machine's app to register a passkey for that machine. [App setup](app.md#prove-human)

Mesh setup installs a launchd agent on macOS or a systemd user service on Linux. On Linux, run `loginctl enable-linger "$USER"` if the service must stay active after logout. If Tailscale denies certificate requests from your Linux user, set your Tailscale operator with `sudo tailscale set --operator="$USER"`.

Setup installs the Claude Code permission hook by default. Use `pulsar mesh on --no-approvals` to disable that hook. Set `PULSAR_HTTP_PORT` to choose another app port. See the [Headscale guide](headscale.md#install-a-certificate) to supply a certificate yourself.

Use `pulsar mesh status` to see the app URL and linked machines. Use `pulsar doctor --mesh` to check Tailscale, certificates, and peer links. To disable the app and remove the background service and Claude Code permission hook, run `pulsar mesh off`. Agent sessions can continue on the machine.

## Share a session

The machine running the session controls sharing. In its app, open the session, select **Share session** (under **More** on a phone), and complete **Prove Human** if prompted. To start a shared session, use the sharing option in the launch form. Pulsar needs a confirmed conversation ID. Moving a session to a different workspace does not change its audience.

Team members open the home machine’s app and select the agent from the usual session list. Each person uses their own network identity and passkey. Everyone sees the same transcript and approval outcomes. The first valid answer settles a pending prompt. A team member can send instructions, stop a turn, answer questions, and use the controls supported by that harness.

The current network adapter admits identified user devices in the same tailnet that can reach the daemon. A denied device loses access. A personal agent can start a thread with a shared agent. The shared agent can reply to the message. Each answer gives its recipient a new reply path. A shared agent can start a new thread with another shared agent.

Select **Shared** on the home session, or **More → Make personal** on a phone, to make it personal again. The daemon rejects requests using the old sharing revision, including after you share the session again. Other people can retain messages they have already read. Unsharing cannot undo actions the agent has started.

## Allow or remove a machine

Pulsar discovers devices owned by the same Tailscale user. A tagged server needs two explicit membership changes.

- On each owner machine that should link to it, run `pulsar mesh allow <server>`.
- On the tagged server, run `pulsar mesh owner <login>` with the owner's exact login.

Confirm each change when Pulsar asks. A tagged server can share its agents and exchange messages. Only the owner's own nodes can forward user actions or read remote transcripts and worktree changes. [Presence checks](presence.md)

| Command | Use |
| --- | --- |
| `pulsar mesh list` | View the pool owner and the membership entries on this machine. |
| `pulsar mesh deny <node>` | Block a node, including a device owned by the same user. |
| `pulsar mesh forget <node>` | Clear the node's entry and saved peer binding. An eligible node can link again. |

Pulsar binds membership to the stable Tailscale node ID, so a name change keeps the same allow or deny rule. The first connection also binds the peer's Pulsar machine ID and app port. If you intentionally change its port, check that you have the right device, then run `pulsar mesh forget <node>` on the peers that need to accept the new port. A conflicting identity or port is refused and appears as a security notice.

## Message and monitor agents

The app, CLI, and MCP selectors span the linked machines. Add `machine=<name>` when several machines have matching agents. If agent names collide, Pulsar adds the machine name to remote results. An exact remote address has the form `<machineId>/<localId>`.

- Send a message to one machine with `pulsar send 'machine=studio project=demo' 'Check the latest build'`.
- Wait for a remote agent with the MCP tool `wait` and `for=idle:<agent>`.
- See what a remote agent does with the MCP tool `inspect_agent <agent>` or `pulsar inspect <agent>`. Any agent can use it for any agent in the pool. The agent's home machine builds the answer. With `view=files`, the full transcript and the work as git patches come back in 1 MB parts and are written on the caller's machine. A machine with an older Pulsar answers with an error that tells you to update it.
- Open a remote session in the app to see its transcript, worktree changes, and prompts that need an answer. A remote **Ask** can return partial results when a machine is slow or offline.

Pulsar keeps messages for unavailable machines in its outbox. The recipient's home machine takes over delivery when it receives the message and sends receipt updates back. A retry of the same message ID returns the existing receipt. Replies go back to the sender's machine. [Message delivery and retries](delivery.md)

## Approve a prompt or stop a remote session

Register a passkey in the app served by the machine that runs the agent. Credentials and Prove Human sessions belong to that machine. The browser can sign a remote approval or Stop from another machine's app when both machines use a shared WebAuthn relying party ID.

The home machine issues and verifies a challenge for the exact action. It checks the browser's origin against the forwarding machine's trusted address and port. The first answer to a prompt wins. If Pulsar asks you to register a passkey on the home machine, open that machine's app and use **Prove Human** there. [Relying party configuration](headscale.md#configure-passkeys)

Normal messages sent across machines carry your identity as the sender and arrive with the label **not verified as your operator**. A passkey session on the sending machine does not prove an ordinary send to the recipient's home machine.

Push subscriptions belong to the app server that created them. If you subscribe to several machines, a shared prompt can notify you more than once.

## Diagnose an offline or unlinked machine

| What you see | What to check |
| --- | --- |
| Asleep | Wake the machine and check that Tailscale reconnects. Pulsar retries its outbox when the machine returns. |
| Daemon down | Check that Pulsar is running and that tailnet policy permits HTTPS to its app port. Run `pulsar doctor --mesh` on both machines. |
| Upgrade required | Update Pulsar on the machine named in the message. Messages wait while the two versions cannot link. |
| Identity or port conflict | Verify the peer in Tailscale and check its app URL. Clear the old binding only when you expect the change. |
| A tagged server is missing | Check its configured owner and the `mesh allow` entry on each owner machine. Check for a deny entry. |
| A message stays in the outbox | Check the receipt for the peer's link status or refusal. Pulsar stops trying an unreachable machine after 24 hours. |
| A remote action reports that the machine is unreachable | Get the home machine back online, then repeat the action from the app. |

## Registry sync and ordering

Each daemon publishes its own agents. Peers keep a copy in memory. A snapshot identifies the publishing daemon's current run (`bootId`) and revision (`seq`). Later updates carry the same run ID and consecutive revisions. A peer ignores a duplicate update and requests a fresh snapshot if a revision is missing or the publishing daemon restarted. Reconnecting can replay missed revisions while the publisher still has them.

A registry update shows which agents are available. Message receipts travel separately. If a connection drops after the receiving machine stored a message, the sending machine retries with the same message ID and receives the stored receipt. For wire types and endpoints, see the [federation protocol](../src/federation/protocol.ts).
