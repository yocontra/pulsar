# The Pulsar app

For owner-only ACP conversations, see [Sensitive sessions](sensitive.md).

Run `pulsar ui` to open the app on a computer. With [mesh access](../README.md#agent-mesh) on, open the address of any machine you own on the mesh to see your pool. Run `pulsar mesh on` to enable mesh access and `pulsar qr` to get the address for your phone.

## Install it on your phone

1. Turn on Tailscale on the phone and sign in with the account you use for the mesh.
2. Scan the code from `pulsar qr`.
3. In Safari, select **Share → Add to Home Screen**. In Android Chrome, select **Install app** from the browser menu.
4. Open Pulsar from the home screen and turn on **Settings → Notifications → Operator push notifications**. On iPhone, push notifications require the installed app and iOS 16.4 or later.

## On a phone

Use **Agents** for work and **Inbox** for decisions and updates. The chart icon opens **Usage**. Open an agent from Agents, or tap **+** to start one. The agent header and its **•••** menu give you access to search, Git, changes, and files when available.

### iPhone Duo and iPad

On the Duo cover or in a narrow iPad window, open a conversation and use Back to return to the list. Open the Duo or widen the iPad window to see the list beside your conversation. You can switch agents or open a pending request from the sidebar. Your draft stays with the conversation as the window changes size.

On iPhone Duo, book pose puts the list and conversation on opposite sides of the fold. In laptop pose, read the conversation above the fold and write below it. Safari 27.1 exposes fold position as a developer preview. To try these two layouts, turn on **Device Posture API** and **Viewport Segments API** in **Settings → Apps → Safari → Advanced → Feature Flags**. With the default Safari settings, Pulsar adapts to the available window size. [WebKit’s Duo guide](https://webkit.org/blog/18486/webkit-features-for-safari-27-1/)

## Agents

Recent work includes conversations, groups and available hosted tasks. Select **Groups** for shared discussions or **Tasks** for assignments across groups. Select **Message agents** to send separate messages. With several agents selected, **Start group** lets you review participants before you create a shared conversation.

**Request review** sends a private request to one reviewer or opens a group for a panel. A request for read-only feedback does not restrict file access.

### Groups and tasks

A group can have multiple task lists. Open **Tasks** in a group and add the first task to create a linked list. An existing task list can also stand alone. A mentions-only group can be visible to agents outside its membership. In a member discussion, a message without mentions notifies the other live members.

### Automations

Open **Settings → Automations** to manage schedules and host workflows. Select **Repeat** on a workflow to prepare a schedule. Check the target and frequency before saving. Use a task claim heartbeat to renew a lease, not a recurring schedule.

### Machines and projects

The Agents list groups sessions by machine and project. Filter by a word or a selector such as `project=apparish status=busy`. Pin a machine, project, or agent to keep it at the top.

Open a project and expand **Overlapping edits** to see files that multiple agents recently edited. Pulsar distinguishes the same file from matching paths in separate worktrees linked to the same Git repository on one machine. Select a contributor to open the edit in its conversation, or choose **Message these agents** to address just that group.

Open **Inbox** for permissions, plans, questions, and prompts that need an answer in a terminal. Select the request to open it in its conversation.

### Inbox updates

Open **Inbox → Updates** for unread results grouped by project. The Inbox badge counts pending requests only. Choose **Review turn** to see the result, recorded diffs, and links to verified child contributions. When a tool confirms a file edit without recording its diff, the review lists the file and links to the source event. **Draft follow-up** adds an excerpt to the chat draft when the conversation accepts messages.

Open the result in its transcript or choose **Mark read** to advance to the next unread turn. Your read position follows you across devices that connect to the same Pulsar machine with the same login. Inbox reports when it is recovering missed results or cannot read part of the history.

## New agent

1. Choose **New agent** in the app or press Cmd-Option-N on a computer.
2. Select the machine, project, and harness. Use **Add path…** for a different folder, or **New worktree** to create a worktree and branch from the base you choose.
3. For a managed session, open **First-turn settings** to set the model or reasoning effort. Empty fields use the provider defaults.
4. Write the first message and send it. Pulsar sends it when the session is ready.

If the draft shows **Waiting in the terminal**, attach to the displayed tmux session on that machine and answer the prompt there. If the managed provider needs sign-in, **Use native terminal** is available when Pulsar finds its CLI. The draft keeps your first message if setup fails. If the connection drops during launch, choose **Check launch status** before starting another session.

## When a machine goes offline

After the first online visit, the web app can reopen saved conversations and other recent views on this browser. **Offline · Showing saved data** means the displayed status can be out of date. Pulsar refreshes the data when the machine responds again.

Send a direct message as usual. **Saved on this device** means the browser still has the message. Use **Cancel** to remove a waiting message or **Retry** to try again. Keep the app open or reopen it to deliver messages. If your sign-in changed, check the recipient and verify again. Broadcasts, approvals, commands, and new file uploads need a connection.

The personal cache holds up to 24 MiB of recent data for up to seven days. It excludes sensitive sessions, revealed sensitive files, and account credentials. Unsent messages stay in this browser until sent or canceled. After seven days, confirm a retry. Clearing site data removes both saved views and unsent messages.

## A session

Open an agent to follow its transcript. Expand **Worked for…** to see routine tool calls from a finished turn. Open the turn's changed-files summary to inspect edits reported by that turn, including subagent edits. Use **Load earlier messages** for older events. To link to an agent's reply on a computer, hover over it and choose **Copy message link**. On a phone, press and hold a message and choose **Copy Message Link**.

Select the delivery pill in the composer to change when your message arrives. It defaults to **Next turn**.

| Choice | When to use it |
| --- | --- |
| **Send now** | Send input into the current turn when the harness supports it. A session that shows **Urgent** controls when it accepts the input. |
| **Next turn** | Queue input for the next turn. A supported idle session can wake to receive it. |
| **Don't wake** | Leave input in the agent's inbox. |

Open **Queued** above the composer to see why a message is waiting. When the listed actions are available, select a message to edit your own text, promote the message with **Send now**, or cancel it before the agent receives it. A receipt tracks delivery. Pulsar keeps your draft when you switch conversations or reload the same tab.

- **Attach files** with the paperclip, by dropping files, or by pasting an image. You can attach up to 10 files per message. Images can be up to 10 MB each and other files up to 25 MB each. Send after all uploads finish. If the harness receives an image by path, the composer says so.
- Type `@` to find and mention files from the agent's workspace. The microphone supports dictation when your browser offers speech recognition.
- Use `/model` or `/effort` with a trailing space to see available settings in a managed ACP session or a native pi or OMP session with the Pulsar extension.
- Choose **Stop** to interrupt a supported session. See [harness support](adapters.md#stop).
- If a new session has no transcript yet, wait for its harness to write the log. Use **Retry** if the app offers it. You can still send a message.

### Change the model in a conversation

When the agent is idle, tap the model beside the chat input, search the list and select a model. Your draft stays in place. The change applies to that conversation only.

| Harness | What the picker needs |
| --- | --- |
| Codex | A loaded app-server thread. If a model requires a different reasoning effort, its label shows the new effort. |
| Claude Code | A tmux session with a model catalog and the **Use this session only** shortcut. |
| OpenCode | A confirmed session and an enabled chat model in its project. |
| pi and OMP | The Pulsar extension and an available model from the harness. |
| Managed ACP | A provider that advertises a model setting or the legacy session model list. |

Native Antigravity saves model changes as a default. Use a managed session with model selection or launch with `agy --model <name>`. MCP-only integrations such as Cursor, Copilot, Kiro and VS Code do not expose a session model selector.

### Share a session

On the machine running the agent, open its session and choose **Share session** (under **More** on a phone). Teammates open that machine's app and choose the agent from the list. They use their own identity and passkey to read the transcript, send instructions, and answer prompts. To end access, choose **Shared** on a computer or **More → Make personal** on a phone. [Who can access a shared session](federation.md#share-a-session)

### Hand off work

Use a handoff when an agent's harness hits a usage limit, or when another harness or machine should continue the work. When an agent stopped at a limit, the app shows **Hand off** next to the limit.

Choose **Hand off** in a conversation, or **Hand off this turn** on a message. Add a note if you want.

A new Claude Code, Codex, pi or OMP agent can continue the full conversation of any of these four harnesses. Pulsar converts the session file to the new harness's own format: messages, tool calls and tool results, with no summary. The source session does not change. Thinking is not copied. If the source was compacted, the new agent gets the source's summary and everything after it; from Codex, whose summaries are encrypted, it gets the full history. The new agent must start on the source's machine.

In all other cases, the next agent gets a short message that asks it to call Pulsar's `inspect_agent` tool with the source's id. It then reads the source's transcript and work itself, on any machine in the mesh, and gets the uncommitted and unpushed changes as git patches when it works in another folder.

- **Existing session:** choose it and **Send handoff**. The list shows the source's own folder first, then harnesses that have not reached a limit. "Limit reached" marks a harness that is out.
- **New agent:** choose **New agent…**. The next screen tells you if the harness continues the full conversation or gets the message.
- **Another tool:** choose **Copy instructions** and paste the message into any agent that has Pulsar.

A session without Pulsar's tools can run `pulsar inspect` in a shell instead. If the source is still working in the same folder, the app tells you: both agents can change the same files.

If the app loses the response, choose **Retry same send** to check the original request. Once the retry window ends, open the destination conversation and check whether the handoff arrived. You can then unlock the draft if another send is needed. For a new launch, use **Check launch status**.

A new agent that continues a session on the same machine shows the source in its header.

From a terminal or another agent:

- `pulsar handoff [agent] [--note text]` prints the same message. With no agent, it uses the session that runs it, or the latest session in the current folder.
- `pulsar handoff --to <agent>` sends it. `--to claude` (or `codex`, `opencode`, `pi`, `omp`, `cursor`, `copilot`, `antigravity`) starts that harness. Claude Code, Codex, pi and OMP continue the full conversation when the source session is on this machine; the others get the message as their first prompt.
- In an agent, type `/pulsar-handoff`. When the agent is out of quota and cannot run a skill, type `! pulsar handoff` in Claude Code instead.

## Approvals

Open a pending request from **Inbox** or the conversation. For a permission request, read the tool arguments and working folder, then choose **Allow once**, **Allow for session** when offered, or **Deny**. Review plans and answer questions from their own cards. You can also answer a request in its original terminal when it appears there. The first answer Pulsar or the harness accepts takes effect.

Approval notifications show the request type. Open the request to read the command. If only the terminal can answer, the card shows the command and, when available, a command to attach to the session's terminal.

Answer Claude Code sandbox network requests in Claude's terminal. Pulsar can open that terminal on your phone when the session runs in tmux, or in iTerm2 on a Mac. For iTerm2, turn on **Settings → General → Magic → Enable Python API** and allow the access when the Mac asks. For other terminal apps, start agents in tmux or from the app when you work away from the machine. Codex prompts require its daemon.

## Prove Human

The app uses a passkey to confirm actions such as sending as the operator, answering a request, stopping or launching a session, uploading files, changing Git state, and enabling notifications. Use your device's biometric check or PIN. The first check creates a passkey.

Confirmation usually lasts 12 hours in a desktop browser and 7 days on a phone or tablet. Use **Settings → Signed-in browsers** to sign out a browser. The agent's own machine controls confirmation for remote actions and can request a separate check for each step.

## Subagents

Expand a parent's subagent count or open **Subagents** on its session page. You can also open the child's conversation from its task card. If you need to see idle or recently finished children, turn on **Show idle and finished subagents** in Settings. Saved child transcripts open from their parent's task cards.

Read the recipient above the composer before sending. **Send directly** addresses the child when the harness supports it. **Send via parent** asks the parent to forward the message, and its receipt confirms delivery to the parent. For differences between harnesses, see [Adapters](adapters.md).

## Changes

Open **Changes** from the session header. Select **Working tree** for staged, unstaged, and new files, or **Branch vs base** for branch commits and local changes. Select a file to inspect its diff. On a phone, **Mark reviewed** saves progress for that file's revision.

To discuss a diff, use **Review lines**, select the lines to quote, then choose **Add to chat**. Use **Choose another chat** to send the quote to a different agent. In a subagent conversation, Changes shows the edits recorded for that child.

## Files

Choose **Files** in the agent's header or menu to browse its workspace. File links in a transcript open Changes or Files as applicable. A link with a line number opens that line, and a path outside the workspace is copied.

Use **Find** or **Go to line** in a text file. Choose **Open in Changes** to see its diff. The file viewer can show supported images and PDFs. It asks before opening files whose names indicate they may contain credentials.

## Commit, push and PR

Open the Git controls in the session header. Choose a combined action or select **Commit…**, **Push**, or **Create PR** individually. In the commit form, review the selected files and commit message. Use **Commit on new branch** to create a branch first.

PR actions need a GitHub remote and a signed-in `gh` on the agent's machine. If an action is unavailable, check the button's message. Open the PR card to see checks and reviews. **Ask {agent} to fix** prepares a message you can review before sending. The review keeps your drafts and records which files you reviewed at the current revision. You can go straight to the next outstanding file or thread. If the revision changes, check the new diff and select the line again before posting a saved inline comment.

## Issues

Open the issue number in the agent header to see its GitHub details. The agent's machine needs a signed-in `gh`. Use a selector such as `issue=1378` to find the agents working on an issue.

## Review a PR

Choose **Review** in the PR card. Use **Summary** for the description and reviews, **Files** for diffs and threads, and **Checks** for check results. Select a changed line to comment. Use **Submit review** to comment, approve, or request changes as allowed by the signed-in GitHub account. If the PR changes before an inline comment is submitted, review the refreshed diff before posting again.

## Broadcast

Use **Message agents** or Cmd-Shift-B. Choose filters or select **Edit selector**. The audience updates as you type and shows which agents would wake. Review the count before choosing **Send to**. Pulsar asks you to confirm a broadcast to multiple agents. A message to one selected agent can send immediately. To address only selected agents on a computer, select their rows and press `b`.

After sending, open **View recipients and follow up**. The results URL opens the same message after a reload. Select recipients and choose **Write follow-up** to start a new draft.

## Search messages

Press Cmd-K on a computer or use Search on the Agents tab. Open a match under **In messages** to jump to it. Choose **Find** in a conversation to search that transcript and move among matches.

To reopen a closed session, search by title, session name, project, or harness and select a **Saved conversations** result. On a phone, open the full search page from **In messages** using **Open in search** or **See all**. Select **Search saved messages** to look for text in saved transcripts. The results show which machines answered and which still have older pages. Select **Search older saved messages** to continue. A remote machine must be reachable and support saved message search. See [search configuration](adapters.md#environment) for the `PULSAR_NO_SEARCH` setting.

## Usage

Open **Usage** to compare tokens or estimated API cost by period, machine, or harness. Select the session's usage control to see its totals and model breakdown. Set custom token prices from **Model prices…** if needed. A subscription charge can differ from the API estimate.

**Session usage** separates the current context from all tokens processed in the session. Cache hit rate is the share of input tokens read from cache, including writes in the denominator. A dash means the harness did not provide a complete split. A subtotal includes only priced records.

Pulsar reads local history for Claude Code, Codex, OpenCode, pi, omp, Antigravity, Goose, Qwen, and Kimi. For OpenCode, native records take priority over ACP totals for the same session. Other ACP sessions show the counters their provider reports. A harness that supplies only context or limits cannot contribute token totals.

### Limits

The **Limits** section shows usage windows, reset times, and reached limits that harnesses report. Change alert thresholds under **Settings → Usage limits**.

- **Claude Code** — Pulsar reads the local `/usage` cache when available. If the limits are missing, run `pulsar setup --claude-limits` on the host and restart Claude Code. After a model response, the [Claude Code status line](https://code.claude.com/docs/en/statusline) can supply five-hour and weekly percentages for supported accounts. Pulsar saves only the percentages, reset times and sample time. To remove the integration, run `pulsar setup --claude-limits --uninstall`.
- **Custom status line** — Setup leaves your command in place. To keep its output, pass a copy of the original JSON to `pulsar hook claude-limits >/dev/null` from your script.
- **Antigravity** — Pulsar checks `agy usage --json` on the host. Verify that the command works under the user account that runs Pulsar.

## Settings

Use **Settings → Notifications** to turn on operator push for this device. By default, new subscriptions alert you about pending questions, permissions, command approvals, and terminal input. You can also enable finished turns, failed turns, usage limits, and security events. Existing subscriptions keep their command approval and activity choices. After an upgrade, open Pulsar once on each device so it can send its time zone.

Pulsar combines events for 1, 5, 15, or 30 minutes. The default is one minute. A request that you answer before delivery drops out of the batch. Tap a single request to open it, or tap a group of requests to open **Inbox**. Turn off **Show lock-screen previews** to hide names and message text.

By default, Pulsar sends pushes Monday through Friday from 9 AM to 5 PM in the device’s time zone. Choose delivery days and hours, select a fixed time zone, or turn off the schedule to receive pushes at any time. Overnight delivery starts on each selected day. When delivery resumes, Pulsar summarizes requests that still need an answer. You can open **Inbox** at any time.

## Diagnostics

Open **Settings → Diagnostics** or search for **Diagnostics** with Cmd-K. The page runs the checks from `pulsar doctor` on each reachable machine and shows what to fix. It also shows version differences and machines that could not answer.

## Keyboard shortcuts

| Shortcut | Action |
| --- | --- |
| Cmd-K | Search |
| Cmd-Option-N | New agent |
| Cmd-Shift-B | Broadcast |
| Cmd-. | Stop the current agent |
| Cmd-\ | Open or close Changes |
| Cmd-U | Open Usage |
| `?` | Show shortcuts |

Use Ctrl in place of Cmd on Linux or Windows.

## When something is wrong

- If the app cannot connect, check that Tailscale is on, signed in with your mesh account, and that the target machine is running Pulsar. If that machine is asleep, open the address of another connected machine.
- If Pulsar works on your iPhone at home but not on cellular or other Wi-Fi, and the [Remote MCP bridge](remote-mcp.md) is on, turn off **Limit IP Address Tracking** in **Settings → Cellular → Cellular Data Options**. Other Wi-Fi networks each have their own switch. [Why this happens](remote-mcp.md#iphone-safari-and-icloud-private-relay)
- If a message stays queued, open **Queued** to see what it is waiting for. A session without a push route receives inbox messages when it reads its inbox.
- If the app cannot tell whether a launch finished, use **Check launch status**. For hosted requests, use [the request receipt](hosted.md#recover-a-submission).
- Run `pulsar doctor` on the affected machine, or use [Diagnostics](#diagnostics) from another connected machine.
