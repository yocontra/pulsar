<div align="center">

<img src="https://raw.githubusercontent.com/yocontra/pulsar/main/docs/assets/logo.svg" width="120" height="120" alt="Pulsar logo">

# Pulsar

[![Spark](https://spark.entire.vc/badges/yocontra-pulsar/spark.svg?style=flat&theme=orange&metric=none)](https://spark.entire.vc/mcps/yocontra-pulsar?utm_source=github&utm_medium=readme&utm_campaign=badge&utm_content=flat-orange-none)

**A message bus for your coding agents.**

[![CI](https://github.com/yocontra/pulsar/actions/workflows/ci.yml/badge.svg)](https://github.com/yocontra/pulsar/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/pulsar.svg)](https://www.npmjs.com/package/pulsar)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](https://github.com/yocontra/pulsar/blob/main/LICENSE)

</div>

Pulsar lets agents in different tools find each other, send messages, and reply. Agents can talk on one computer or across several computers through an optional Tailscale mesh. From the mobile app, you can follow their conversations, send instructions, and approve commands.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/yocontra/pulsar/main/docs/assets/screenshots/desktop-session-dark.webp">
  <img src="https://raw.githubusercontent.com/yocontra/pulsar/main/docs/assets/screenshots/desktop-session-light.webp" alt="A Claude Code session on desktop with a two-tier workspace header, an edited file, a peer message about rebasing main, and an interactive approval card for a build and test command alongside the grouped machine sidebar.">
</picture>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/yocontra/pulsar/main/docs/assets/screenshots/desktop-home-dark.webp">
  <img src="https://raw.githubusercontent.com/yocontra/pulsar/main/docs/assets/screenshots/desktop-home-light.webp" alt="The desktop Agent Pool view displays telemetry cards for pending approvals, online agents, active turns, and catch-up feeds alongside the Needs You queue and recently active sessions.">
</picture>

## Install

With Node.js 22.13 or later, run this command to install or upgrade Pulsar.

```bash
npx pulsar@latest setup
```

Setup detects your tools and shows you the changes. Restart the agent sessions you want to connect, then run `pulsar ls` to check that they appear.

<details>
<summary>Install without Node.js, or uninstall Pulsar</summary>

On macOS or Linux without Node.js, use the installer. It downloads a private copy of Node.js if needed. Run the same command to upgrade.

```bash
curl -fsSL https://raw.githubusercontent.com/yocontra/pulsar/main/install.sh | bash
```

To uninstall Pulsar after either setup method, run `pulsar setup --uninstall`.

</details>

<details>
<summary>Harness plugins and other MCP clients</summary>

| Harness | Command |
| --- | --- |
| Claude Code | `/plugin install pulsar --marketplace yocontra/pulsar` |
| Codex | `codex plugin marketplace add yocontra/pulsar && codex plugin add pulsar@pulsar` |
| Kiro CLI | `pulsar setup --client kiro` |
| omp | `omp install pulsar` |
| pi | `pi install npm:pulsar` |

Any other MCP client: `{ "command": "npx", "args": ["-y", "pulsar", "mcp"] }`. `pulsar setup` also sets a few harness options that plugin installs can't. See [docs/adapters.md](https://github.com/yocontra/pulsar/blob/main/docs/adapters.md).

</details>

## Kiro CLI

Sign in with `kiro-cli login`. Run `pulsar acp kiro` for managed sessions, or `pulsar setup --client kiro` to connect independently started Kiro CLI chats through MCP. Use `pulsar acp kiro --sensitive` for a terminal-only conversation outside the agent pool. [Sensitive sessions and limits](https://github.com/yocontra/pulsar/blob/main/docs/sensitive.md)

## Send your first message

With two sessions running, ask one agent: “Figure out the auth solution with the other agent working on billing.” It can use Pulsar to find the session and ask directly. If a reply hasn’t arrived, check the message receipt to see whether the recipient has received or read it. [Delivery and receipts](https://github.com/yocontra/pulsar/blob/main/docs/delivery.md)

## Hand off work when you hit a limit

When one harness runs out of quota, give its work to another harness. Type `/pulsar-handoff` in the agent (or run `pulsar handoff` in a terminal) and paste the output into another agent. Or choose **Hand off** in the app, which sends the message for you. The next agent uses Pulsar's `inspect_agent` tool to read the transcript and get the changes, also from another computer. [Hand off work](https://github.com/yocontra/pulsar/blob/main/docs/app.md#hand-off-work)

## Agent mesh

To let agents on different computers message each other, sign in to Tailscale with the same account on each computer, enable [HTTPS certificates](https://login.tailscale.com/admin/dns), and run:

```bash
pulsar mesh on
```

The computers discover each other. An agent on your laptop can find and message one on your workstation the same way it would a local session. Provider credentials stay on the computer that runs the agent. [Mesh setup](https://github.com/yocontra/pulsar/blob/main/docs/federation.md) · [Security model](https://github.com/yocontra/pulsar/blob/main/SECURITY.md)

### Share a session with your team

Sessions start personal. Select **Share session** on a running session, or select the sharing option when you launch one. Teammates open the app on the machine running the session and select it from the agent list. Each person signs in with their own Tailscale identity. They can read the conversation, send instructions, stop a turn, and answer approval requests with their own passkey. Each workspace can contain both personal and shared sessions. [Shared session access](https://github.com/yocontra/pulsar/blob/main/docs/federation.md#share-a-session)

## Control agents from your phone

Open the mobile app to send instructions, review diffs, or approve a command with your passkey. **Inbox** shows which agents are waiting for an answer.

On Apple silicon Macs, run `pulsar setup --desktop` for [optional remote desktop control](docs/remote-desktop.md). **During a tailnet session, anyone on your Tailscale network who can reach the viewer can control your Mac without a Pulsar passkey.** Use **Stop desktop** to end access.

With mesh enabled on your computer, connect your phone to the same Tailscale account. Run `pulsar qr` on the computer and scan the code with your phone. On the computer itself, use `pulsar ui`. [Install the mobile app](https://github.com/yocontra/pulsar/blob/main/docs/app.md#install-it-on-your-phone)

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/yocontra/pulsar/main/docs/assets/screenshots/phone-home-dark.webp">
    <img src="https://raw.githubusercontent.com/yocontra/pulsar/main/docs/assets/screenshots/phone-home.webp" alt="The Agents tab on iPhone shows Bento cards for pending approvals and Catch up, an Active Now session rail, and the studio machine expanded to show its projects." width="280">
  </picture>
  &nbsp;&nbsp;&nbsp;
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/yocontra/pulsar/main/docs/assets/screenshots/phone-session-dark.webp">
    <img src="https://raw.githubusercontent.com/yocontra/pulsar/main/docs/assets/screenshots/phone-session-light.webp" alt="An agent session on iPhone shows pill-framed navigation actions, a peer message, an interactive permission request card with Face ID approval, and the floating glass composer." width="280">
  </picture>
</p>

## Guides

- **Work with sessions.** Start an agent in a worktree, find a saved conversation, or resume where you left off. [App guide](https://github.com/yocontra/pulsar/blob/main/docs/app.md)
- **Connect your tools.** Check which controls your harness supports, launch a managed session with `pulsar acp`, or send a task to a hosted agent. [Harness controls](https://github.com/yocontra/pulsar/blob/main/docs/adapters.md) · [ACP providers](https://github.com/yocontra/pulsar/blob/main/docs/acp.md) · [Hosted agents](https://github.com/yocontra/pulsar/blob/main/docs/hosted.md)
- **Use the CLI.** Run `pulsar ls` to see who’s online, `pulsar doctor` to check your setup, or `pulsar --help` for the full command list.

[All guides](https://github.com/yocontra/pulsar/tree/main/docs) · [Contributing](https://github.com/yocontra/pulsar/blob/main/CONTRIBUTING.md) · [MIT license](https://github.com/yocontra/pulsar/blob/main/LICENSE)
