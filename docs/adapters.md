# Harness support

Use this guide to check how a native terminal or editor session receives messages and which controls Pulsar can show. For sessions started with `pulsar acp`, see [Managed sessions](acp.md).

## Session status

Pulsar checks whether a session still exists separately from whether it has a turn in progress. An MCP connection can close while the agent continues working.

| Integration | How Pulsar checks status |
| --- | --- |
| Codex | The shared app-server lists loaded threads and reports active turns. A loaded thread can stay idle after a terminal closes. Child threads stay under their parent. Standalone sessions use open rollout files and turn events. |
| Claude Code | Session files supply turn status. Pulsar checks the process and compares its start time with the file timestamp. |
| Antigravity | Process identity, conversation locks, turn hooks and the summaries database identify sessions and turns. |
| OpenCode | The local service reports active sessions. Idle tab discovery depends on the available terminal and tab information. |
| pi and omp | Extensions report turns and reconnect after a daemon restart. A single open session journal can identify a standalone process without an extension. |
| Managed ACP | The bridge reports turn state. Pulsar also checks the provider process. |
| MCP only | A connection identifies a client. A shared editor process cannot identify an individual chat. Without turn events, the status is unknown. |

When Pulsar cannot verify turn state, **Status unknown** means that work may still be in progress. A session can be visible even when it cannot receive a message.

## Kiro CLI

Use `pulsar setup --client kiro` for terminal chats. Restart Kiro and enable the Pulsar MCP server. Native sessions can use Pulsar tools and read the inbox. Choose [managed Kiro](acp.md) for live controls and [Sensitive](sensitive.md) for private ACP sessions.

## Names

An agent's name is the first of these that exists:

1. A name the agent chose: `set_identity name=…` or `PULSAR_NAME`. It stays across daemon restarts.
2. The name the harness gives the session: a rename (`/rename`, `/name`) or a title the harness generated. Pulsar follows it as it changes.
3. `<harness>@<project>`.

A harness name becomes a slug (`Recover TODO and audit game` → `recover-todo-and-audit-game`), cut to 40 characters at a word boundary. Placeholders such as OpenCode's `New session - <date>` are not names. Two agents with the same name get `-2`, `-3`. `operator`, `user`, `human` and `system` are reserved.

A rename keeps the agent id. For 15 minutes, `send`, `ask` and `wait idle:` with the old name still reach the agent on this machine. Other machines see the new name at once.

An idle wait follows one session. If a selector matches several agents, use the ID returned by `list_agents` or `pulsar ls`, for example `pulsar wait 'idle:codex:<thread-id>'`. A child can report idle when its turn ends, or gone when its session ends. Activity in the parent or another child does not satisfy the wait.

`PULSAR_HARNESS`, `PULSAR_SESSION_ID`, `PULSAR_NAME` and `PULSAR_TAGS` override detection.

## PR tags

Every minute Pulsar tags each agent with the PR it works on, with no network and no `gh`:

1. A local PR ref that points at the agent's commit (`refs/pull/<n>/head`, or `refs/remotes/<remote>/pr/<n>` after `git config --add remote.origin.fetch '+refs/pull/*/head:refs/remotes/origin/pr/*'` and a fetch).
2. Otherwise, the last PR of the agent's repo named in its session log, such as `gh pr create` output.

Pulsar replaces only the `pr:` tag it added. A `pr:` tag the agent set itself stays.

## Waking an idle session

A wake starts a turn in the selected conversation. A connected managed ACP session starts a prompt on its existing provider ID. Native Claude Code, Codex, OpenCode, pi, and OMP need a route to the exact session. Antigravity needs a verified wake relay or an idle CLI that owns its tmux pane.

**Inbox only** means the agent can read a queued message through Pulsar. Cursor, Copilot, and VS Code chats with only MCP connected use this route. To start a new Cursor CLI or Copilot CLI conversation with remote wake, use [managed ACP](acp.md).

Pulsar retries eligible queued messages when the same conversation gains a wake connection. **Don't wake** leaves a message in the inbox. To reopen a closed conversation, use **Resume session**. An idle child needs its own verified delivery route. The composer shows **Send via parent** when the provider forwards through the parent.

## Per harness

| Native session | Send now during a turn | Next turn and idle wake |
| --- | --- | --- |
| Claude Code | The session inbox accepts urgent input between tool calls. | The inbox can wake the idle session. A host running without permission prompts can hold a peer message for approval. Setup offers `crossSessionInbound: "accept"` in `~/.claude/settings.json`. |
| Codex | Pulsar calls `turn/steer` for the expected active turn on the exact app-server thread. A child must permit direct input. | The app-server queue can start the next turn, including for a supported parent thread that needs loading. A loaded child uses its own queue. If the active turn ended before steering, Pulsar uses the thread queue. |
| OpenCode | Pulsar steers the verified session on the local OpenCode service. | The service starts a prompt for the selected session. For an idle TUI found by scanning, Pulsar checks that the same local client still has the verified tab. A folder guess for the last session stays inbox-only. |
| pi and OMP | The connected Pulsar extension asks its host to steer the turn. | The extension submits a follow-up, also while background tasks run after a turn. A native app launch can load the bundled extension. OMP's shared MCP worker alone has no session identity. |
| Antigravity | With verified hooks, the CLI checks for urgent input at model-call boundaries. If no hook takes the message in 10 seconds, Pulsar sends it through the relay. If only background work runs, Pulsar uses the relay immediately. | After a successful turn, a hook can continue with a queued normal message. A cancelled or failed turn leaves it queued. An idle CLI needs a verified relay or its own tmux pane. |
| MCP connection only | The agent reads its inbox or receives a message during an active Pulsar wait. | The message stays in the inbox. |

Native Codex needs a reachable app server for live input. A TUI that runs with `--no-daemon` can require manual continuation. `pulsar setup` sets Pulsar's tool approval and `tool_timeout_sec = 1900` for blocking tools such as `ask` and `wait`.

The pi and OMP extensions and managed ACP bridge can confirm delivery to the conversation. Native Claude Code, Codex, and OpenCode confirm handoff to the harness. See [Delivery and receipts](delivery.md) for confirmation and retry rules.

### Antigravity terminal setup

Run `pulsar setup` to install the native hooks (`SessionStart`, `PreInvocation`, `PostInvocation`, `PreToolUse`, and `Stop`), auto-allow `mcp(pulsar/*)` and `command(pulsar wake)` in `~/.gemini/antigravity-cli/settings.json`, install the Pulsar skill into `~/.gemini/config/skills/pulsar`, and install the rule that asks Antigravity to run `pulsar wake` on its first ordinary turn (outside the terminal sandbox when sandboxing is enabled). Native Antigravity handles permission prompts directly in its CLI while Pulsar watches live pending dialogs in SQLite: verified tmux sessions show **Needs You** approval cards with **Allow Once** and **Deny** (auto-clearing if you answer in the CLI), and sessions outside tmux show **Needs You** with terminal/tmux details. An existing idle terminal can remain inbox-only until it loads the rule and runs `pulsar wake`. For tmux wake and approval replies, start the CLI as the process that owns its pane. Pulsar requires pane synchronization to be off.

```sh
tmux new-window 'exec agy'
```

A verified hook can report turn activity and accept queued input while the CLI works. An idle relay can wake the exact conversation. If a relay disconnects after submission, Pulsar reports unknown delivery and requires an explicit retry. A child relay can wake just that child after Antigravity verifies its relationship to the parent. Resuming a conversation in a second process does not send input into the original terminal. To answer native terminal approvals from a phone using Google Remote Control, enter `/remote-control on` while the original terminal accepts input. Open the session link it prints on your phone and sign in with the same Google account. Managed ACP sessions send supported approval requests directly to Pulsar. [Antigravity CLI hooks](https://antigravity.google/docs/hooks#antigravity-cli) · [Google Remote Control](https://antigravity.google/docs/remote-control/)

<a name="harness-smoke-checks"></a>

For a disposable managed check, run `bun scripts/live/acp-smoke.ts <provider>` from the checkout. [Check a managed provider](acp.md#check-a-provider)

## Prompts in the app

| Harness | What Pulsar shows |
| --- | --- |
| Claude Code | Permissions, `AskUserQuestion`, and plan review from `ExitPlanMode`. |
| OpenCode | Permissions and the `question` tool. |
| OMP | `ask` forms, tool approvals, plan review, and extension dialogs. |
| pi | Extension dialogs for selection, confirmation, and input. |
| Codex | App-server commands, file changes, turn-scoped permissions, supported MCP forms, and questions. A native plan picker in a connected tmux pane or a managed ACP plan review shows the provider's choices. |
| Native Antigravity | Live CLI prompts watched in SQLite: verified tmux sessions show **Allow Once** and **Deny** (auto-clearing when answered in the CLI); questions and non-tmux prompts show **Needs You** with terminal/tmux info. |
| Managed ACP | Permissions (**Allow Once** and **Allow for Session** when supported, with security warnings) and supported question forms for the requesting provider session, including addressed children. |

**Allow for turn** grants the listed Codex permissions until the turn ends. **Allow for session** applies the listed rule to that session. ACP providers can offer persistent choices. Check the scope on the button. Pulsar shows the provider choices when arguments are missing or the provider offers only a persistent grant.

**YOLO** uses the session’s own permission control when available. Codex applies the change to subsequent turns. If the provider has no writable control, Pulsar can answer eligible one-time permission requests, including pending requests. Plans, questions, persistent-only grants and guardrail confirmations still need your answer in this fallback. A policy reported by a read-only provider must be turned off in that provider.

For commands, check the requested scope. For Codex network requests, check the host, protocol, port, and environment shown on the card. For Codex without a daemon, start the CLI as the process that owns its tmux pane. Pulsar can answer a single local command escalation when the live prompt matches the command and reason in the active turn. **Deny** interrupts that turn. Pulsar checks the result in the same thread before reporting success.

Use **Answer in terminal** on a terminal card to open the original pane from your phone. Use the arrow keys, Tab, Esc, Enter, or your keyboard to respond. This controls the live terminal. Check the prompt before typing. The pane must still belong to the agent and pane synchronization must be off. If the agent has no reachable terminal, answer in the original client. For new sessions, use the Codex app server or managed ACP for structured replies.

For a provider link, check the host, open the HTTPS link, and return to the card to confirm or decline. Pulsar keeps the link only while the request is pending.

A native Codex plan picker can offer **Yes, implement this plan**, **Yes, clear context and implement**, or **No, stay in Plan mode**. The clear-context choice opens a new thread. Pulsar checks the plan and the terminal choices before submission.

When Pulsar cannot reach the native picker, the latest completed proposal in an eligible idle Codex app-server thread can show **Implement in this thread**. The action starts a new turn in the same thread. The terminal picker may stay visible. Once Pulsar confirms the new turn, you can dismiss the picker with Escape.

Use the harness for provider verification, unsupported MCP elicitation or pi `custom()` dialogs. App cards expire after 9 minutes for permissions and 59 minutes for questions or plans. The terminal prompt stays open. Use `pulsar setup --no-approvals` to keep Claude Code permission prompts in the harness.

## Stop

Select **Stop** or press Cmd-. in the app. You can also run `pulsar interrupt <agent>`. Stop interrupts a turn and leaves the session open. The app shows the control when the selected session supports it.

| Harness | Route |
| --- | --- |
| Claude Code | Sends Escape in a dedicated tmux pane. Outside tmux, a verified hook can stop the original turn at a tool boundary. A pending request survives a Pulsar daemon restart for the same process and prompt. A turn without tool calls can finish normally. |
| Codex | Uses `turn/interrupt` on the app server. |
| OpenCode | Uses the local service's `session.interrupt`. A `--standalone` TUI has no service route. |
| pi and OMP | Requests an abort through the extension. The host can need time to finish its model call or tool. |
| Antigravity | A verified hook stops the original turn before its next tool. A verified tmux session can also accept Escape. |
| Managed ACP | Sends `session/cancel` for the active prompt. |

For children, direct Stop needs an addressable active turn. Supported routes include a connected OMP child, a first-level pi child with the pi-subagents v2 Stop API, and verified native Codex, OpenCode, or Antigravity children. A Claude child tool hook can deliver a message to the child and cannot independently stop that child. See [Managed ACP children](acp.md#child-sessions-and-attachments).

## Modes and slash commands

Use the mode picker or type `/` in the composer. These actions require Prove Human. Pulsar runs the action through the provider or through the agent's own terminal. Terminal actions require a verified pane with an idle, empty composer. An open dialog, menu, or unsent draft blocks input.

| Native harness | Mode control | Commands and skills |
| --- | --- | --- |
| Claude Code | Its tmux pane cycles Manual, Accept edits, Plan, Auto, and Bypass permissions. | Terminal commands use that pane. A verified native skill request can also reach Claude outside tmux. Manual-only skills still need the terminal. |
| Codex | Default and Plan through its tmux pane or app-server settings. | Built-ins use the terminal. Enabled skills can run on the exact loaded app-server thread. |
| OpenCode | Build and Plan through a pane started by Pulsar or the local service. A terminal may keep its previous display after a service change. | Service commands and skills use the selected session. Terminal-only commands use the pane. |
| pi | No mode picker. | The extension supports custom commands, templates, skills, model, and effort. Other built-ins use the idle pane. |
| OMP | The extension can report Default, Plan, and Vibe. Select Default before switching between Plan and Vibe. | The extension can select model or effort or invoke installed skills. Goal and Loop use the terminal. |
| Antigravity | Default, Accept edits, and Plan through the verified pane. Auto appears when the terminal shows it. | Built-ins use the pane. Help, changelog, usage, and skills also work through Pulsar. On the phone, use **+ → Skills & Commands**, `/skills <name>`, `/help <name>`, or `/usage`. [Antigravity CLI commands](https://antigravity.google/docs/cli/reference) |

Child controls require a catalog or capability for the selected child. An attached OpenCode child can run its workspace commands and skills. A connected OMP child can also expose model and effort controls. A running pi child uses its own SDK settings. A completed pi child can receive a parent follow-up and files. A completed OMP task cannot receive a follow-up from Pulsar because OMP addresses it by task name and can select a different conversation with the same name. A parent's workspace skill list does not establish what its children can run. [Antigravity subagents](https://antigravity.google/docs/subagents) · [Claude subagent skills](https://code.claude.com/docs/en/sub-agents#preload-skills-into-subagents)

Pulsar types into a terminal only when its pane owns the agent process and there is no other agent between them. One-tap command run excludes commands that need arguments or discard the session. Built-in catalogs are kept per CLI version in `src/harnesses/builtins.ts`. Run `pulsar doctor` to check the installed version and support.

## Setup options

`pulsar setup` copies Pulsar to `~/.local/share/pulsar/<version>-<build hash>` and puts a `pulsar` command in `~/.local/bin`. It also sets Claude Code's `crossSessionInbound` and Codex's tool approval, which plugin installs can't.

| Flag | Does |
| --- | --- |
| `--yes --all-detected` | No questions (scripts, dotfiles) |
| `--client claude,codex` | Only these harnesses (`--client none`: only the `pulsar` command, e.g. on a server) |
| `--dry-run` | Show the plan, change nothing |
| `--no-approvals` | Don't relay Claude Code prompts to the app |
| `--mesh` | Turn the agent mesh on without asking; takes the `pulsar mesh on` options (`--cert`, `--key`, `--ca`, `--rp-id`, `--prove`) |
| `--uninstall` | Undo everything setup did |

## Environment

| Variable | Default | Effect |
| --- | --- | --- |
| `PULSAR_HOME` | `~/.local/state/pulsar` | State folder: socket, message log, certificate |
| `PULSAR_HTTP_PORT` | `7337` | Port of the app and the mesh |
| `PULSAR_NAME` | detected | Name this agent registers under |
| `PULSAR_TAGS` | none | Extra tags for this agent |
| `PULSAR_NO_MESH` | unset | `pulsar mesh on` refuses to run (tests, sandboxes) |
| `PULSAR_NO_SEARCH` | unset | No message search: the daemon keeps no copy of transcript text and deletes the copy it has |
| `PULSAR_DEBUG` | unset | Log the MCP server to `mcp-debug.log` |

## Session links and saved conversations

A session link can open a saved transcript after the agent exits or Pulsar restarts. Search by name, project, or harness on desktop or phone. A reachable pool machine can also provide saved conversation search. **Files** shows the current contents of the saved workspace on its home machine, including a child's worktree while that folder exists.

**Session closed** means that saved conversation is no longer running. Another terminal in the same project may have a different conversation. **Resume session** reopens the selected ID in its original workspace. Managed sessions require provider resume or load support.

| Native harness | Resume command |
| --- | --- |
| Antigravity | `agy --conversation <id>` |
| Claude Code | `claude --resume <uuid>` after checking the saved transcript and workspace. |
| Codex | `codex resume <uuid>` after checking the saved parent thread. |
| OpenCode | `opencode --session <id>` after checking its session database. |
| pi and OMP | `--session <absolute journal path>` after checking the full session ID in the journal header. |

A native OMP child link keeps its identity across parent restarts when it contains the saved parent and child journal IDs. Open a child from its saved parent to get an exact link if an older link used a process ID and task name.

<a name="comparison-with-t3-code"></a>

For implementation details, see the [Codex app-server protocol](https://github.com/openai/codex/blob/main/codex-rs/app-server/README.md), [OpenCode adapter reference](https://github.com/pingdotgg/t3code/blob/37d3d199/packages/provider-opencode/src/server/v2/adapter.ts), and [Antigravity adapter reference](https://github.com/pingdotgg/t3code/blob/37d3d199/apps/server/src/orchestration-v2/Adapters/AntigravityAdapterV2.ts).
