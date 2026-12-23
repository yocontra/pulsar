# Reduce Pulsar to Agents and Inbox

Design direction for the web app, CLI, MCP tools, and skills. See the [app guide](../app.md) for current behavior.

**Agents** answers “Where is my work?” **Inbox** answers “What needs me?” Put Search, New, and Settings within reach on both phone and desktop. Remove the other permanent destinations. Do not add a replacement dashboard.

The biggest cut is the decision before work starts. A user should be able to ask for a review without choosing a coordination system. An agent should be able to delegate a change without creating a board, a lane, and a monitor.

## What the evidence supports

The [route definitions](../../web/src/lib/hash.ts), [phone tabs](../../web/src/mobile-ui/tabs.ts), [feature registrations](../../web/src/features), and [swarm guide](../swarm.md) present different maps of the same product. For example, the desktop has separate shortcuts for Rooms and Flight Deck. Someone following the swarm guide must use both to see the discussion and task state for one job.

Retained records on a single machine cannot establish page visits, team usage, or which features are safe to delete. Start by removing choices and duplicate interfaces. Keep existing data and automation callable.

## The default experience

- **Agents** opens to recent work, ordered by last meaningful activity. Show each conversation once. Distinguish a person’s direct session, a group, and a hosted task with an icon and a short label. Show machine and project when needed to disambiguate. Let people pin work and filter by project, machine, group, status, or archive. Keep the tree as an alternate grouping.
- **Inbox** opens to outstanding actions when there are any, otherwise unread updates. Only outstanding actions count toward the attention badge. Each item opens the exact request, turn, or failed delivery. Reading an item never resolves a request.
- **New** starts with a prompt and the current project. Reuse the last valid machine and harness, with the destination visible. Choose an existing agent or several recipients to send instead. For several recipients, explicitly choose a shared discussion or separate messages before sending. Never infer consent to share history.
- **In a conversation**, show the transcript and composer. Show an active goal or an outstanding request inline. Reveal Tasks only when work is tracked. Put participants, pins, files, and run controls in details as applicable. On a phone, open details as a full page. On desktop, use the same content in a side panel.

## View decisions

| Current surfaces | Decision | Where the capability goes |
| --- | --- | --- |
| Home, Agent Pool, Active now, machine/project tree, node detail | Merge duplicate lists | One Agents collection with Recent and Group by project or machine. A node link opens the matching filter. Machine administration stays separate. |
| Hosted agents, local sessions, saved sessions, archive | Merge discovery | One search and list. Hosted details retain provider, credentials source, freshness, and supported actions. Archived sessions have a Resume action only where supported. |
| Agent, subagent, saved transcript, turn preview | Share the conversation reader | Open a child from its parent with a return link. Keep child identity, access checks, event anchors, and read-only states. |
| Needs You on Home, Needs You page, Catch up, approval detail | Merge queues into Inbox | Action required and Updates share one item per event. Keep the decision form in context. A summary links back to its source turn. |
| Sidebar filter, search page, command palette | Share one search entry and result model | Default to the current scope with a visible way to search everywhere. Keep in-transcript Find local. Commands remain available by keyboard. |
| Rooms index, room detail, Swarm Boards, Committees | Retire separate browsers and creation types | Groups live alongside direct conversations. Show audience, notification rule, brief, and participants in the group. Keep legacy names searchable. |
| Ask Advisor, Start Committee, review from a change | Merge into **Request review** | Choose one reviewer or a panel. A single independent opinion can use a direct message. Use a shared discussion for deliberation. Keep reviewer selection, source context, and synthesis instructions. |
| Flight Deck, Lanes tab, board progress | Remove Flight Deck and the term Lane from normal UI | Show Tasks in the linked conversation. An Agents filter for Tasks includes standalone lists and lets coordinators see blocked work across groups. Support multiple lists per group. |
| Schedules tab, Workflows tab, run history | Remove top-level tabs | Offer Repeat on an eligible action. Settings → Automations lists active, paused, failed, and unlinked automations by machine. Open run history from the automation. Keep Pause and Stop easy to find where supported. |
| Broadcast, selected recipients, broadcast results | Merge into the composer and one delivery receipt | Show separate delivery states, retry only failed recipients, and open private replies directly. No shared room for a broadcast. |
| Local outbox, queued messages, send failures | One delivery timeline per message | Show pending items by the composer until sent. Show which device or host holds the item. Send failures requiring help also link from Inbox. |
| New agent, launch from issue, profiles, handoff, fork, resume | One launch form with contextual entry points | New starts fresh. Resume continues the same session. Fork starts a branch. Hand off transfers a brief to an existing or new agent. Prefill from the source instead of asking twice. |
| Changes, file viewer, Git actions, PR detail, review, checkpoints | One workspace inspector | Show the selected repository, branch, and comparison. Drill into files and PRs. Keep restore separate from viewing history and require the existing safeguards. |
| Terminal, project scripts, split panes, remote desktop | Move controls to their target | Terminal and project scripts belong to a workspace. Splits are a layout choice. Remote desktop belongs to a machine with its own access controls. |
| Usage, limits, provider setup | Remove Usage as a permanent tab | A compact quota indicator opens the full report. Show the relevant limit at launch or model selection. Link provider setup from missing data. |
| Settings, diagnostics, machines, sign-in and control pages | Group by user intent | Preferences for appearance, keyboard, notifications, and voice. Machines for connectivity and diagnostics. Access for devices, browsers, sharing, and control policy. Integrations for providers. Automations for recurring work. Keep verification accessible at the point of need. |

## Simplify the underlying features

| Retire or combine | Canonical behavior |
| --- | --- |
| Three room types as user choices | One group with explicit audience and notification settings. Existing normal and committee posts can wake other live members. Swarm posts normally stay quiet except for mentions or explicit wake. Preserve these defaults, membership rules, and waiting readers. Show who will receive a post before dispatch. |
| Board plus lane setup | A group can have tasks. Adding the first tracked task can create the linked list internally. Keep the task engine responsible for dependencies, atomic claims, lease renewal, retries, owned files, and results. Never synthesize ownership from a chat message. |
| Room goal, pinned brief, lane goal, harness goal, handoff instructions | Show one primary objective and link its sources. Use the group brief for shared decisions. Keep a narrower list objective where needed. A native goal can drive execution, so never activate it by editing a pin. Generate handoff text from the current brief and progress, then allow edits. |
| Advisor and Committee implementations | Share reviewer selection, briefing, and result collection. Both already use committee rooms. Keep one-reviewer and panel presets. A prompt asking for read-only review does not enforce a security boundary. |
| Schedule, heartbeat, workflow, project script, launch profile | Separate **what runs** from **when it runs**. A profile supplies launch defaults. A project script runs repository code. A workflow runs host-local code. A schedule triggers an action. Show origin, execution machine, target, and permissions before running or repeating. |
| Heartbeat as three different concepts | Call a periodic user action a scheduled check. Keep task lease renewal and daemon presence checks automatic and internal. Never create a recurring check just to wait for a reply. |
| Agent tags, group roles, task owner | Tags help find agents. Roles describe participation. Only a valid task claim grants ownership. Derive the visible assignee from the claim. |
| Session status, message status, task status | Use one source per fact across views. Idle does not imply success. A delivered message does not complete a task. A disconnected machine means the last observation is stale. |
| Control mode, sensitive sessions, sharing, and human verification | Present one effective control mode with its source in details. Preserve independent privacy, access, and verification controls. Never make a permission change as a side effect of switching views. |

## Give agents one decision rule

**Send a message first. Add shared history only when participants need it. Add tasks only when ownership or ordering matters. Repeat only on explicit request.**

| Intent | Smallest sufficient path |
| --- | --- |
| Find information another agent already has | Inspect its accessible context. Ask a live question only if the answer is missing. |
| Ask for a second opinion or delegate one bounded job | Find an existing agent, send a direct request, and wait for its reply if needed. Use the original message ID to respond. |
| Tell several agents independently | Send to selected recipients. Keep replies private. |
| Let participants see and discuss each other's work | Reuse or create one group. Pin the agreed brief. |
| Coordinate dependent work, exclusive claims, retries, or a merge gate | Use Tasks. Link a group only if participants also need shared context. Wait for task results. |
| Continue elsewhere | Resume for the same session, fork for a branch, or hand off a brief to a different agent. Apply launch and control policy. |
| Run again on a cadence | Add a schedule to the chosen action. Use a workflow only for custom execution logic. |

For example, “have Codex review this diff” should produce one request and a reply. “Have two agents update the API and client, then verify both” needs two implementation tasks and a dependent verification task. The coordinator should define those tasks once. It should not have to configure a monitor or copy the same specification into three records.

### Reduce the tool and skill vocabulary

1. Teach one default sequence in the Pulsar skill and CLI help. Use `list_agents` to find, `inspect_agent` to read context, `send` to request, `respond` to reply, and `wait` when blocked. Use `inbox` to recover missed messages. Wait for the requested outcome, not a change to idle.
2. Fold Advisor, Committee, Handoff, and Swarm into optional recipes in the main skill. Keep old invocation names as aliases. Show the advanced task recipe only when the job requires it.
3. Give each read one documented path. Today `list_agents` also handles rooms, fleet, limits, overlaps, and quiet questions. `inspect_agent` can inspect rooms and lanes. Use discovery for lists, inspection for state, and inbox for message history. Document the difference between a lookup and asking a live agent. Keep existing forms working.
4. Collapse exact aliases first. The lane actions `get` and `status` already call the same RPC. Document one. Move workflow discovery and execution out of the lane instructions. Separate message composition from group administration in examples and schemas.
5. Keep lifecycle, task, and schedule actions available on demand. Where a harness requires static tools, use the same short intent descriptions and optional examples. Avoid another all-purpose router. Keep CLI, MCP, and web actions backed by the same service rules.

## Rollout and acceptance

1. **Remove duplicate entrances first.** Add Agents and Inbox, redirect existing URLs and shortcuts, and keep deep links to approvals, events, files, and runs. Test phone back navigation, desktop splits, scroll restoration, and offline snapshots.
2. **Unify group and task views.** Read existing records in place. Test a group with no list, multiple lists, a standalone lane, a quiet swarm, a committee, and a cross-machine group. Verify identical visible membership, wake targets, claim exclusivity, and permissions before and after.
3. **Simplify creation and agent guidance.** Test the same direct review, private broadcast, panel, dependent job, and recurring check across harnesses. Verify that a direct review creates zero rooms, lanes, or schedules. A retry must never duplicate an assignment or launch.
4. **Retire old UI after parity.** Keep redirects and compatibility aliases. Check whether people can find a failed automation, resume a session, and answer an approval without knowing the old names. Measure steps, wrong turns, duplicate sends, and unnecessary objects created. Do not delete stored records or public commands based on this sample.

## Source map

- [Rooms and Flight Deck registration](../../web/src/features/rooms/register.tsx), [room service](../../src/service/rooms.ts), and [lane service](../../src/service/lanes.ts)
- [Schedules](../../src/service/schedules.ts), [workflows](../../src/service/workflows.ts), and [hosted provider capabilities](../hosted.md)
- [MCP discovery](../../src/mcp/agents.ts), [messaging](../../src/mcp/messaging.ts), [control](../../src/mcp/control.ts), [coordination](../../src/mcp/coordination.ts), [CLI](../../src/cli.ts), and [skills](../../skills)
