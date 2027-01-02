# Changelog

## 2.14.1 - 2027-01-02

### Fixed

- Fixed native discovery, wake, hooks, and MCP tool routing for Antigravity CLI 1.6.7's shared `agy server run` daemon. Interactive client windows now stay bound to their root conversation even when spawning subagents or opening newer non-stdio logs, `pulsar wake` binds to the active client window, and shared server MCP processes route each conversation without colliding on `session_claimed`.

## 2.14.0 - 2027-01-01

### Added

- A handoff to a new agent carries the full conversation. Pulsar converts the session file between Claude Code, Codex, pi and OMP, so the new agent opens the same messages, tool calls and tool results in its own format, with no summary. This works in the app, in `manage_agent` (`handoff` and `fork`), and in `pulsar handoff --to <harness>`. The source session does not change, and thinking is not copied. Other harnesses, and sources on another machine, still get instructions to read the conversation.

### Fixed

- A new agent waits for you when Claude Code asks "Trust this repository?". Before, the launch failed after 45 seconds.

### Changed

- The bar below the conversation title, with its Inspector, is gone from the web app. **Hand off** is in the session menu, also for closed sessions.

## 2.13.0 - 2026-12-31

### Added

- Harness-specific commands in the Web UI: desktop **Commands** palette popover with harness header, filter tabs, keyboard navigation, inline argument runner, and confirmation for drastic actions; updated mobile command sheet with harness banner and terminal-only section.
- Native non-tmux command execution for Codex (`rename`, `compact`, `goal`, `plan`, `review`, `fork`, `archive`, `ps`, `stop`, `status`, `usage`, `mcp`), OMP and Pi (`rename`/`name`, `compact`, `plan`, `vibe`, `goal`, `loop`, `context`, `session`, `jobs`, `tools`), and Antigravity (`/compact`).

## 2.12.1 - 2026-12-31

### Fixed

- The file editor asks before it drops text that is not saved: when you open another file, go to another page, go back, change the split panes, or close the tab.
- A merge that worked is no longer shown as failed when its worktree cannot be removed. Pulsar shows the merge as done, with a warning that says what is still there and why.

### Changed

- E2E tests and screenshot/performance scripts now run on `e2e` (`@e2e-dev/web` + `@e2e-dev/core`) instead of Playwright, with redundant E2E specs removed and server/unit test waits and assertions tightened.

## 2.12.0 - 2026-12-31

This release fixes more than 200 bugs that an audit of the whole project found.

### Added

- `bun run verify` proves core decision rules with LemmaScript, and CI runs it. The rules cover message delivery, federation, sharing access, and more.
- The browser SDK delivers named plugin events and opens ended streams again. Socket errors in the SDKs keep their reason, next steps, and data.
- Agents can use the MCP tools of plugins, such as `port_open`, `widget_publish`, and `doc_create`. Set `PULSAR_PLUGIN_MCP_TOOLS=1` for the Pulsar MCP server to turn them on. They were announced in 2.10.0, but no agent could see them.

### Removed

- The "allow" action of guardrails. It never had an effect. Rules that you saved earlier are ignored, as before.

### Changed

- The app guide, the Remote MCP guide, and the iPhone note from the CLI now explain why Pulsar can work on home Wi-Fi but not on cellular: **Limit IP Address Tracking** is a separate iOS setting for each network.
- Message hooks run once for each message. A room send shows a hook only `kind: "room"`, and a text reply to the operator shows only `reply`.
- `failed` is a final receipt state. Only later proof of delivery, or `unknown`, can change it.
- The API returns 416 for a range request on an empty file, 409 for `unsupported`, and 503 for `unavailable`.
- The browser SDK no longer accepts the old `window`, `results`, and `changes` subscription shapes. The server always refused them.
- An Inbox request with no command, path, or URL, or with more than 400 characters, has no swipe Allow or Deny. Open its card to answer it.
- Option types characters such as `@` and `|` in the web terminal on a Mac. It no longer works as Meta there.
- Each daemon indexes its transcripts again once, because more kinds of credentials are removed from search.
- Lanes, approvals, receipts, agent status, plugins, merges, the composer, and other parts now have one explicit state each. The `messages` table gets one new column, `sent_as`.

### Security and privacy

- Work patches contain no secret file content after a rename, or when the path listing fails.
- Making a session sensitive removes its saved data, including subagent transcripts. Pulsar finishes the deletion after a restart.
- A teammate who can only view a shared session can no longer send to it through an agent on the mesh.
- A new Remote MCP pairing ends the old sessions of that name at once.
- A weaker share link no longer lowers a teammate's access.
- Deny rules apply to the command of a repo script, not only to its name.
- Text that imitates the operator tag is marked in rooms and lanes.
- Edit approvals show every field of each change, and pasted text cannot end the paste and run commands.

### Fixed

**Messages and agents**
- **Next turn** messages reach OMP, pi, and Antigravity sessions that wait at the prompt while background work runs. Pulsar treated the background work as an active turn and held the messages until the work ended.
- **Send now** wakes an Antigravity session through its relay when only background work runs, and uses the relay if no hook takes the message in 10 seconds during a turn.
- The queue shows **Sending now** after you select **Send now**. A repeated request does not send the message again. When Pulsar has no route to wake the session, the app gives the reason.
- A wait for a reply ends when delivery fails, and a message that an agent reads during a failed push does not come back to its inbox.
- Held replies are delivered when an agent starts to accept replies, and a withdrawn message stays withdrawn.
- A message is not sent twice when a linked machine is removed and added again during a send.
- Stop works in Claude Code while a permission prompt is open, and in Antigravity while it answers an urgent message.
- Claude Code agents that only have a background shell left show as idle.
- One slow Codex call no longer fails the other calls on the connection, and older messages show when a thread continues on another day.
- The next ACP prompt waits for late output, and a refused prompt is not reported as delivered.
- Kimi sessions stay observed after a failed poll, and OpenCode subagents are not listed as main agents.
- Empty `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, and `XDG_DATA_HOME` use the default folder.

**Lanes, schedules, and rooms**
- The card of a blocked lane task can unblock or cancel the task, and a lane with blocked tasks is not reported as completed.
- A slow schedule does not delay the others, and schedules do not repeat when the clock falls back.
- Runs that a crash left open are closed at the next start.
- Two identical replies at the same time store one reply.

**Web app**
- Drafts and unsaved edits stay after a cancelled passkey prompt, a failed download, a failed start, or a group change. The page does not reload over a draft that it cannot save.
- Live updates retry after a stall, load missed messages after a reconnect, and keep a change that arrives while the page still reads older data.
- "Retry failed", "Message non-repliers", and the machine cards of a broadcast use all recipients, not only the first 100.
- An approval card cannot send two answers, and does not say "expired" while your answer is on its way.
- Plugin changes in Settings work again.
- The Artifacts, Port Forwards, and SSH pages load and keep the text in forms.
- The web terminal handles large pastes, wide characters, accents, colored underlines, and images. It reports the real exit code.
- Command, patch, and Pulsar cards in transcripts show the correct result.
- Preview and Table ask before they discard an edit, and an open image or PDF shows its new version.
- The Auto machine choice works, and you can fork an agent on a git branch without a new worktree.
- Desktop splits keep their sizes and the active pane, and the stop shortcut acts only on that pane.
- The phone app no longer reloads by itself when a background download fails.
- Back on the phone shows the correct page when another page opened during the swipe.
- Usage filters, prices, and the context size are correct.

**Remote access, git, and SSH**
- Remote MCP clients stay connected after 30 minutes, and hosted agents with a webhook stay online.
- Disabling Remote MCP keeps your other Tailscale routes.
- A merged PR is not merged a second time after a failed cleanup, and a local merge from a worktree leaves the main checkout on its branch.
- The SSH plugin shows correct changes and files for renames, subfolders, and special characters, and works on Windows.
- Files with names in any language download, and PDFs up to 32 MB open from a linked machine.

**Setup, CLI, and plugins**
- Setup and uninstall keep your own hooks that share a group with the Pulsar hook.
- A typo in `settings.json` or `plugins.json` is reported, and the file is not overwritten.
- A failed backup keeps the last good backup.
- On Windows, the service starts when the user folder has non-ASCII letters, npm plugins install, and `lane run` starts `.cmd` commands.
- `lane run` survives a daemon restart and renews long leases in time.
- With Bun, a plugin that reloads runs its changed code.
- A plugin stops when `plugins.json` turns it off, and starts and stops together with the plugin that it needs.
- The daemon stops cleanly if it receives a stop signal immediately after it starts.
- A command right after a daemon start no longer fails with "Pulsar daemon did not start". It waits a moment and starts the daemon.
- `pulsar doctor` no longer reports a missing program when the install path has a single quote.

## 2.11.0 - 2026-12-30

### Added

- Plugin views can set `fullscreen: true`. The view then opens its `iframeUrl` as its own page, on desktop and on mobile, and not inside the sidebar layout. Only same-origin paths are accepted.
- Plugin views are in the command palette and in the mobile navigation.

## 2.10.1 - 2026-12-29

### Fixed

- Kept mobile `<section className="session mobile">` as a direct child of `.p-agent` in `SessionView.tsx` so foldable posture CSS rules match properly.
- Restored the 1-click `Share session` confirmation flow in `Sharing.tsx` while keeping `Shared (<role>)` opening the RBAC dialog for grants, links, elevations, and `Stop sharing`.
- Added in-memory `/api/v1/preferences` endpoints to the mock server (`web/mock/server.ts`) to prevent 404 console errors during browser tests.

## 2.10.0 - 2026-12-29

### Added

- Built-in `ssh` plugin (`pulsar ssh add|ls|test|rm`) using existing `~/.ssh/config`, `ssh-agent`, and identity-file paths with hardened `ControlMaster` multiplexing, strict validation (no stored secrets), and `CompositePool` integration (`ssh:<hostId>`).
- Built-in `ports` plugin (`pulsar port open|ls|close`, `port_open`/`port_list`/`port_close` MCP tools) providing loopback-only HTTP reverse proxy forwarding with SSRF guards, header stripping, and owner/team RBAC.
- Built-in `artifacts` plugin (`widget_publish`/`widget_update_state`/`widget_list` and `doc_create`/`doc_read`/`doc_edit`/`doc_list` MCP tools) for sandboxed HTML widgets and commentable Markdown documents.
- Core plugin kernel upgrades: `CompositePool`, `MCP_TOOL` extension point (with opt-in operator management tools `plugin_list`/`plugin_docs`/`plugin_reload`), upgraded `MESSAGE_HOOK` (`source`, `labels`, `respond`), detached restart guard, `runPluginConformance` harness, and `pulsar backup`/`restore` (online SQLite `VACUUM INTO` + manifest checksums, excluding sensitive/runtime files).
- Coordination engine upgrades: structured `json#<name>@<version>` message blocks, lane claim epoch/token fencing, `blocked` task status with HITL links, `reopen`/`release`/`autoBlockIfEdited`, `pulsar lane run`, room optimistic concurrency (`after_seq`) + idempotency keys + provenance/labels, declarative event `watcher` service and MCP tool, inbox follow/snooze filtering, and `inbound: "replies"` policy.
- Multiplayer sharing RBAC (`viewer`, `participant`, `editor`) with per-principal grants, revocable share links, agent elevations, live session presence, human-only Chat Mode, and server-synced user preferences.
- Web UI Plugins settings panel with error attribution (`/api/plugins/web/errors` and owner-verified `/manage/*` routes), component override tokens (`components.replace`), transcript detail levels (1–4), configurable keybindings, and Session Inspector.

### Changed

- Hardened Wave 3 security boundaries across port proxy response header stripping and ownership checks, artifact widget CSP and verified-operator event sends, SSH remote path/identity validation, backup symlink traversal checks, lane claim-status enforcement, watcher chain depth and retry tracking, room provenance prefix reservation, and sharing corrupted `default_role` fail-closed handling.
- Reduced MCP tool descriptions for `lane`, `watcher`, and `room` to fit the agent prompt budget and switched Sharing role dropdowns to the shared `Select` component.

### Fixed

- Resolved all Biome lint warnings across the repository (0 errors, 0 warnings across 1,573 files).
- Eliminated duplicate `beforeSend` hook execution in operator HITL sends and fixed sandbox CSP preservation for core routes and artifact frames.

## 2.9.1 - 2026-12-28

### Added

- Video, audio, SVG, PDF, binary download, and rich Markdown, CSV, and JSON file previews in the Web UI with HTTP Range streaming and clickable inline workspace file links.
- Automated GitHub Actions release publishing for npm (OIDC Trusted Publishing), the MCP Registry (Sigstore-verified `mcp-publisher` via GitHub OIDC), and GitHub Releases.

### Fixed

- Unified phone agent alerts on `AgentAlertBanner` clearing iPhone Duo safe-area insets.
- Fixed iPhone Duo Inbox full-width layout, top nav bar touch targets, unfold viewport state, queue action button styling, and README cleanup.

## 2.9.0 - 2026-12-28

### Added

- Microkernel plugin system for the Pulsar daemon, HTTP host, and CLI, with per-plugin storage, config, enable/disable management (`pulsar plugin list|install|remove|enable|disable|info|create|reload`), and discovery for npm packages and local paths.
- Plugin-to-plugin composition APIs: typed extension points (`defineExtensionPoint`, `contribute`, `observe`) and typed shared services (`defineService`, `service`, `use`) with topological dependency ordering and clean unload semantics.
- Public SDK entry points: `pulsar/plugin` (daemon/CLI plugins), `pulsar/web-plugin` (Web UI extensions), and `pulsar/browser` (standalone browser client for alternate UIs and dashboards).
- Web UI plugin runtime supporting custom themes/skins, views, UI slots, command-palette actions, settings panels, and chat message renderers/transforms, plus a plugin authoring guide (`docs/plugins.md`).

### Changed

- Refactored the Web UI (`web`) and Mesh federation (`mesh`) subsystems into default-enabled built-in plugins on top of a composable `HttpHost` and core daemon kernel; disabling either plugin genuinely disables that subsystem while preserving `PULSAR_NO_WEB`, `PULSAR_NO_MESH`, and `PULSAR_REMOTE` compatibility.

## 2.8.2 - 2026-12-27

### Changed

- Cut the background process cost of the daemon on macOS. The liveness check asks for one process list instead of a slow multi-process `ps` (1,403 to 101 ms in a check with 17 agents), and the Antigravity scan reads all its agents with one `lsof` instead of one each (969 to 200 ms).
- Hooks of Antigravity subagents prove their native process once per connection instead of twice, and repeated scans of the same processes no longer run `lsof` to look for other Pulsar daemons.
- Pulsar commands find their parent agent with single-process `ps` calls, which halves their CPU time on macOS.
- The Git identity of a usual clone or worktree comes from its files, without a Git process.
- The usage scan opens the Antigravity summary database once per scan instead of once per session.

### Fixed

- The long-press menu of an agent on the phone Home has Pin again, and pinned agents have their own group there.
- Code mode scripts (Codex `exec`, and JavaScript `eval` or `js` cells) show the edits, patches, commands and tool calls that they make, with the script one tap away. Their file changes also count in the changes of a turn and in "who edits this file".
- The installed app uses the full width of a closed iPhone Duo. Only the space beside the clock and Wi-Fi stays free.
- "Message agents" is now "Broadcast", and the action buttons on the phone Home fit on one row.
- The Send button of the phone composer is a whole circle again.
- A long placeholder ends in an ellipsis in every field instead of wrapping.

## 2.8.1 - 2026-12-26

### Fixed

- Prevented web and iOS app disconnects and stalled reconnects: disabled Node 24's 5-minute `requestTimeout`, enabled TCP keepalive on TLS sockets, wired SSE abort cleanup on `/api/v1/events`, added default client request timeouts, and added immediate reconnect nudging on `visibilitychange`, `pageshow`, and online recovery.
- Eliminated `scan:antigravity` event-loop stalls and repeated SQLite WAL `-shm` disk writes by caching `(db, wal)` stat stamps across summary, model, and terminal-wait reads, combining per-session reads into a single DB open, yielding between sessions, and extending idle permission re-read intervals.
- Periodically remove stale `claude-limits.json.tmp-*` files left behind when Claude Code cancels a status-line hook mid-write.

### Removed

- Removed built-in TailRemote remote desktop control (`src/desktop/`, `/api/v1/desktop/*`, `pulsar setup --desktop`, mobile RemoteDesktop UI, and docs).

## 2.8.0 - 2026-12-26

### Added

- Remote MCP bridge with OAuth 2.1 + PKCE so cloud-hosted agents (Claude Duet, ChatGPT Dot, Grok Bots, Meta Muse, Gemini) can connect to your local Pulsar mesh over Tailscale Funnel.
- One-command Remote MCP setup and pairing (`pulsar remote-mcp enable`, `pair`, `connect`), plus Claude Managed Agents support and local CLI setup improvements.
- Glass-wall mobile and desktop Agents view with deterministic `AgentEmblem` creatures, `All` / `Projects` / `Tasks` views, and live task progress bars.

### Changed

- Unified the desktop app, phone tabs, unfolded foldable (`splitTouch`) layout, approval cards, conversation view, and secondary feature views around the glass-wall palette, electric sapphire accents, rounded display typography, and luminous agent emblems.
- Unfolded foldable phones and wide touch screens (such as iPhone Duo) now render the glass `AgentWall` beside a matching glass-styled `Workspace` sidebar instead of the legacy `RecentSessions` list.
- Refreshed all desktop and mobile README screenshots and alt text for the updated UI.
- `pulsar remote-mcp enable`, `pulsar qr`, and `docs/remote-mcp.md` now note how to bypass iCloud Private Relay on iOS Safari when loading the app over Tailscale alongside Funnel DNS.

### Fixed

- Allowed cross-origin redirect completion in the Remote MCP OAuth authorize CSP `form-action` directive so browser-based cloud clients finish pairing.
- Filtered synthetic `funnel-ingress-node` peers out of `pulsar doctor --mesh`.
- Fixed dark-mode permission badge icon contrast on mobile Inbox and AA contrast on light-mode links, status badges, and the Changes `Turn` jump button.

## 2.7.5 - 2026-12-23

### Changed

- **Terminal** and **Answer in terminal** open sessions that run in iTerm2 on a Mac, without tmux. You see the live screen with its colors and type into it. This needs **Enable Python API** in iTerm2, and the Mac can ask one time to allow it.
- **Terminal** opens the agent's own session. When Pulsar can't open that terminal, it says so and offers a new shell. Before, it opened a new shell without a word.

### Fixed

- Open Claude Code permission requests return to the app after Pulsar restarts or updates. Before, a request could reconnect before the app was ready and then stay only in the agent's terminal.
- A permission request that starts while Pulsar restarts waits up to 10 seconds for it. Before, it gave up after about 2 seconds.
- Claude Code sessions that you start in tmux yourself offer **Answer in terminal**, and **Terminal** opens their pane.
- A request that waits in a terminal no longer offers a workspace shell, which could not answer it.
- On a wide phone screen, the sidebar and the conversation keep their scroll position when the keyboard closes, for example after you send a message. Before, the app changed to the narrow layout for a moment and built the sidebar again.
- The app no longer goes blank when you unfold the phone with the keyboard open. iOS then reports a negative visible height; the app ignores it and closes the keyboard, so iOS measures again.

## 2.7.4 - 2026-12-23

### Changed

- Home on the phone has more room above the search field, also on the front screen of an iPhone Duo.
- The terminal is one dark surface with a slim bar: the name, the connection state, the folder, and small icon buttons. On the phone all its keys fit in one row that stays on the keyboard, and the cursor blinks while your keys go to the terminal.
- Cards on the phone (Inbox, Settings and others) are as wide as the page where the screen has side insets, such as the front screen of an iPhone Duo or an iPhone in landscape. They had the inset twice.
- On a wide phone or tablet (iPhone Duo, iPad), Settings is an icon beside Agents and Inbox. The row at the bottom of the sidebar is gone, and the list uses that space.
- The phone Inbox has one color for each type of request, with a count tile for each type that goes to its group, and more room above the title. On a wide screen, "Open the oldest request" starts with the request that waits longest.
- The sheet of a project or machine on the phone shows its name, its agents and the message field without a drag. The full row of an agent opens it.
- The message field on the phone sits closer to the bottom of the screen.
- Buttons look the same on every desktop page: one shape, two sizes, and one blue for the main action. The black main buttons are gone.
- Orange now only means that an agent needs you. Usage limit warnings, pinned messages, paused tasks, denied tools, plan mode and warning toasts use grey or blue; a reached limit and errors stay red.
- On the phone, a picker (model, machine, branch, folder) opens as a sheet that you can drag down or close with a full-size button, and the keyboard opens only when you tap the search field.
- All on/off switches look and work the same on desktop.
- A queued message shows one line of text for each reason that an action is not available.
- Settings > Usage limits: "Warn at" shows each percentage as a chip that you can remove, with a field to add one, on desktop and on the phone. The field takes digits only, and a sentence tells you why a value is refused (not from 1 to 99, already in the list, more than 3 values, or the last value).
- "Message removed" for your own queued message has "Undo". Undo sends the same text to the same agent with the same delivery mode. If that fails, the app shows the error and puts the text in the message field. The app tells you when it cannot attach the images again.
- The approval, question, plan and send-confirm forms on desktop use the same button as the other pages. The approval card keeps its sizes and colors.
- The app follows one set of shared parts: one page header, button set, segmented control, select, section header, and one pattern each for loading, empty, error and offline states. A failed load shows what failed and "Try again"; it no longer looks like an empty list.
- Destructive actions ask first, in a dialog on desktop and an action sheet on the phone: delete a schedule, guardrail or profile, archive a group, remove a queued message, sign out, remove a device, and "Mark read" on more than 20 updates. Browser confirm boxes are gone.
- "Mark read" and "Mark all read" in Updates show "Undo" for some seconds. Undo puts the updates back.
- When an agent on another machine refuses an action, the app shows the reason from that machine in plain words. Both machines need this version.
- The app shows the reason from Pulsar in plain words when a queued message cannot be removed, changed or sent now, when a Sensitive session cannot start, and each check in Diagnostics is a full sentence with its fix ("Run `pulsar setup`.").
- If Pulsar does not answer when the app opens, the app shows the connection failure screen with "Try again" after 20 seconds. Before, it kept loading.
- Desktop Settings has a link for each section (`#/settings/<section>`), and its sections are grouped as Preferences, Machines, Access, Integrations and Automations. `#/search` and `#/ask` open the palette. An unknown link shows "Page not found" instead of the Agents page. The tab title follows the page.
- The desktop session header keeps the status and Stop at every width. Issue, usage and cost moved into a Details panel. The Changes panel opens as a drawer when the conversation would get narrower than 420 px.
- The approval card states what "Allow for session" does above the buttons, names the check by device (Face ID, Touch ID or passkey), and shows the command in one color.
- Inbox rows show the same facts on desktop and phone: agent, tool, command or path, and age. On the phone, swipe a request to allow it once or deny it, and pull down to refresh Home and Inbox.
- Pages and sheets no longer scroll sideways on the phone or in a narrow window, also at larger text sizes. Only code, diffs, terminals and data tables scroll inside their own box. An e2e check covers every main route.
- Words in the app are plainer: Group (not room or board), Tasks (not lane), "Message agents" (not broadcast), "Confirm it's you" (not Prove Human). Ids, slugs and selector syntax are hidden, and pickers replace fields that asked for them.
- New agent has a labelled "Start agent" button that needs a message, and a Standard/Sensitive switch that keeps the draft. Hand off has one destination list and says why Send is off. Diagnostics has "Check again" and a "Problems only" filter.
- `pulsar <command> --help` prints that command's usage. Top-level help is grouped by task and fits 80 columns. `pulsar ls` has a header and a count and fits the terminal width, `pulsar fleet` names the account, `pulsar doctor` ends with a summary line, and `pulsar setup --dry-run` prints one line per agent (`-v` for details).

### Fixed

- "Load earlier" in a conversation keeps your place also when one long turn fills the screen. Before, the page could jump to the top of the loaded messages.
- Home on the phone does not move down some pixels when its buttons load.
- The terminal on the phone takes what you type. A tap opened the keyboard and then took the focus away at once, so no key reached the shell. The Attach and Shell buttons and "Switch to Shell" now also work on the phone.
- The terminal shows what it is doing: confirm it's you, opening, starting the shell, slow start, connected, ended, or not connected, each with the next step. Before, the screen was blank while the shell started.
- The terminal shows the true colors of your prompt instead of the nearest of 16 colors, and prompt symbols that need a special font are no longer empty boxes.
- A terminal for a folder that does not exist anymore says so, and the shell uses UTF-8 when Pulsar runs as a service.
- "Mark all read" and "Mark project read" in Updates now read every update of each agent. Before, an agent with more than one unread update kept its next update in the list.
- On the phone, a drag from the left edge of an agent or subagent page goes back. A sideways drag in the conversation still does not move the page.
- At larger text sizes the phone composer shows the full mode, model and delivery values, and lists line up with the search field above them.
- The "Resume session" bar gives the terminal command a sentence and a Copy button.
- On the phone pull request page, a toast no longer covers the Back button.
- Desktop Agents: more space between the Welcome card and "Recently active".
- Command guardrails are now in Settings > Agent control, on desktop and phone.
- The Settings groups Integrations and Automations are one group, "Tools and automation".
- In phone Settings, Agent control and Integrations look like the other sections. Linear, Jira, each profile and each guardrail have their own page.
- Diagnostics groups machines into Problems, Notes, No report and Healthy, with counts. Machines with problems come first, and healthy machines stay closed until you open them.
- Diagnostics has a filter for machine names, and each problem row shows what is wrong. On the phone, a tap on a machine opens a page for that machine.
- The results of a message to many agents show a summary, a status filter and "Select all". On the phone they are a list, not a table.
- Hand off and Files have clearer headers, and Files shows each folder one time.
- The phone Usage chart puts each cost label on its grid line. Before, "$25.00" sat on the $0 line.
- At larger text sizes the goal of a group no longer covers its messages, and a group opens at its latest message.
- With the daemon unreachable, the phone shows one notice with the age of the saved data.
- Restored phone styles that lost to unlayered CSS after the move to CSS layers. On the phone, text keeps readable minimum sizes at small iOS text sizes. The phone message fields (agent and room) stay at 16px or larger, so iOS no longer zooms the page when you tap them (also in landscape). The offline strip no longer covers the phone header. The wide Home "Recent sessions" heading lines up with its card.
- Links in rendered Markdown (chat replies, issue cards, notices) use the link color instead of the button fill, so they meet AA contrast in the dark theme.
- The update e2e test scrolls the conversation without `mouse.wheel` on the phone, which mobile WebKit does not support, and the agent-control e2e test no longer loses its agent from the phone's Recently active rail when the mock marks other agents active, which made it flaky. With these fixes the `e2e (ios)` CI job passes.
- The background service runs at normal priority. launchd and Task Scheduler gave it a low priority, so on a busy computer replies, timers and hooks ran late. `pulsar setup` and updates apply the change to an installed service.
- A Codex call now fails when the connection closes, is refused or gets no answer before it opens. Before, the call never ended, and Codex scans and status stopped until the daemon restarted.
- Long conversations keep their first message in place while new events arrive, so open tool cards stay open and images do not load again. A conversation also no longer shows as empty when its transcript becomes shorter after you scroll up.
- With two sessions open, they no longer take the live stream from each other.
- On the phone, screen readers see the rows of the session tree as tree items at once. Before, a row could lose that role until the app drew it again.
- Message search finds results from live agents when many newer matches belong to departed agents.

### Performance

- Pulsar reads the open files of all pi and omp sessions with one `lsof`, not one for each session.
- Antigravity databases open for a permission check only after a write.
- Catch up reads a finished conversation again only when its file changes. Sources without a file are read every 30 minutes.
- Claude tool calls in an active turn no longer wait for a process check.
- A machine with no connected peer does not build the fleet feed, and the PR refresh reads transcripts only in a folder with a GitHub repository.
- Transcript pages read each part of the file once, search keeps unchanged documents when a transcript grows, and usage scans keep parsed Antigravity rows.
- The app saves a live transcript at most every 10 seconds, and when you leave the page. It keeps loaded images in memory, up to 32 MB, and terminals render only changed lines.
- `daemon.log` moves to `daemon.log.1` at 10 MB. One old file stays.

## 2.7.3 - 2026-12-21

### Fixed

- Home no longer skips or repeats machines, projects or agents while it loads more pages. The tree sorts by recent activity, which changes while agents work, and pages were offsets into that moving order. `GET /tree` and `GET /tree/:id/children` (`src/service/paging.ts`) now record the order at the first page and page through it with the cursor; nodes added later come at the end and nodes that left are dropped. Old offset cursors still work.

## 2.7.2 - 2026-12-21

### Fixed

- The daemon now releases a session as soon as its process has exited and its last connection has closed, so reopening it at once no longer fails with "is live in another process". On Windows the liveness pass after a disconnect waits on PowerShell, which held such sessions for more than a second.
- Fixed Windows-only test races in `session-switch` (a closed connection was still attached at the next scan) and `usage-limit-sources` (`which` spells the PATHEXT suffix in capitals).
- The web data preload (`web/public/preload.js`) now asks for the tree sorted by recent activity, as the app does, so the first screen uses the preloaded data instead of reading the tree a second time.
- Updated the `@real` e2e tests for the Inbox page, the saved tree read, and the live stream start.
- Brought the `e2e (chromium)` Playwright tests in line with the current app: the offline notice over saved data after load, three phone tabs, Catch up without inline requests, the "Pulsar updated" Reload prompt after a service worker update, a stable machine order while paging the phone home list, the running build's files kept available and a real wheel scroll in the update test, and a wait for the session to open before the lifecycle test sends its title.
- Cut daemon SSD writes from native Antigravity usage scans: `replaceAntigravityUsage` (`src/usage/antigravity.ts`) now writes only the responses that changed instead of deleting and re-inserting every row of the session each minute, and rebuilds `usage_hourly` only when rows or the session's project change. On a real 71k-row database one rescan went from about 24,000 row writes (most of the `usage_native_owner` index, ~5 MB plus checkpoint copies) to 61.

## 2.7.1 - 2026-12-17

### Changed

- Replaced the blocking `pulsar-approvals` `PreToolUse` hook for native Antigravity with a dual CLI-and-Pulsar approval flow (`src/harnesses/antigravity-terminal.ts`, `src/harnesses/antigravity-dialog.ts`): `agy` prompts natively in the CLI while Pulsar watches live pending steps (`step_type=132, status=9`) in SQLite, offers **Allow Once** / **Deny** for verified tmux panes (auto-clearing when answered in the CLI), and falls back to `TerminalCard` outside tmux.

### Fixed

- Removed the `pulsar-approvals` `PreToolUse` hook (`antigravity-permission`) that blocked `agy` before it could show CLI permission prompts and could stall sessions up to 24 hours; `pulsar setup` and `pulsar mesh` now remove legacy `pulsar-approvals` hooks automatically, and `pulsar doctor` warns if one remains.
- Aligned managed `agy acp` approvals and `ask_question` forms with T3 Code: surface `_meta["agy.security.warning"]` on `Always allow` and select choices (`ApprovalCard.tsx`), preserve untruncated commands on permission prompts, sort `qN` numerically, fold `qN_other` into `allowOther`, and disambiguate colliding option labels.

## 2.7.0 - 2026-12-15

### Added

- Tmux-free PTY terminal backend (`src/service/pty.ts`) using Python's standard-library POSIX `pty` module with `TIOCSWINSZ` resize and `SIGWINCH` forwarding, removing the native addon and `tmux` requirement.
- CSP-clean VT screen emulator (`web/src/terminal/vt.ts`) replacing `@xterm/xterm` and `@xterm/addon-fit`, with full-height mobile terminal layout, single-row toolbar, touch keybar, and `Project > Terminal` mobile menu access.

### Changed

- Push notification noise reduction: changed the default operator push aggregation window from `1` minute to `3` minutes (with a one-shot database migration for existing `1`-minute subscriptions), removed low-value `terminal` and `finished` push categories, dropped soft non-reached usage limit warnings and `push-subscribed` security pushes, dropped stale queued `failed` pushes when the agent is busy or gone, and defaulted new subscriptions to `command_approvals = 0` with only `questions` and `permissions` enabled by default.

### Fixed

- Antigravity mobile approvals: raised the PreToolUse hook timeout from `300`s to `86400`s (`24`h), fixed inline mobile action buttons in `ApprovalCard`, preserved Android `.m-btn` semantic colors, and read Antigravity PascalCase tool payload keys (`CommandLine`, `Path`, `TargetFile`, `AbsolutePath`).
- Phantom Antigravity approval notifications: auto-allow sandboxed `run_command` (`BypassSandbox !== true`) and edits inside workspace, artifact, and conversation brain directories, gate Antigravity terminal wait polling on non-idle status, and classify command prompts under the `commands` push category.
- Web UI CSS cascade: declared Tailwind v4 layer order (`@layer theme, ionic, base, components, utilities;`), moved component CSS rules into `@layer components` while keeping Konsta and Streamdown overrides unlayered, fixed inline code line-wrapping overhang, and restored mobile composer popover overflow.
- Post-`hello` queued-message flush race: bounded `registerAgent`'s deferred `flushQueued` pass to messages queued before registration (`beforeMs`) so newly `nack`ed extension pushes are not immediately re-delivered.

## 2.6.1 - 2026-12-14

- Centered the desktop and phone UI on Agents and Inbox, simplified room and lane orchestration, and refined agent setup, triage, collaboration, and review layouts.
- Configure Claude Code status-line limits automatically during `pulsar setup` (when no custom `statusLine` is set), propagate the account plan from `~/.claude.json`, and parse `five_hour`, `seven_day`, `seven_day_opus`, and `seven_day_sonnet` usage payloads.
- Match Antigravity and Claude quota windows to the agent's active model instead of marking Gemini sessions out of quota when only the Opus/3P pool is exhausted, and group quota rows by account on the Usage page.
- Improved Antigravity wake reliability: tolerate macOS sleep/wake process start drift, require consecutive probe failures before closing, wait longer for wake worker startup, fail explicitly when `pulsar wake` cannot start, bypass the 4s idle hold on authoritative `Stop` hooks so queued answers wake immediately, and surface wake-inactive recovery hints for resumed sessions.

## 2.6.0 - 2026-12-13

### Sessions and controls

- Pulsar discovers loaded Codex threads before their first Pulsar call and recovers them after a restart. Native session checks distinguish a lost connection from an ended session.
- See live Codex titles, paginated history and inherited turns. Active sessions appear in order of recent activity.
- Change models from the conversation when the harness supports it. See active goals, budgets and model effort changes.
- One YOLO switch uses native controls where available and Pulsar approvals elsewhere.
- Agent control now defaults to Auto-owned. Agents can launch sessions and control their descendants. Restores and control of unrelated sessions still require approval.
- Optional TailRemote support lets you control a Mac from your phone. It is off by default. Review tailnet access before enabling it.
- Choose an installed harness to draft commits and pull requests. Usage reports show provider coverage, context, cache and costs.

### Conversations and mobile

- Direct messages survive reloads in the browser outbox. Cancel or retry them on Home or in the conversation. Pulsar checks the host and account before retrying.
- Previously viewed conversations and other saved data stay visible offline and refresh on reconnect.
- Queued messages appear in chat after delivery. Next Turn wakes an idle recipient immediately.
- Read agent replies directly, expand groups of completed actions and inspect formatted scripts, shell commands and MCP results.
- Conversation views load recent turns first and keep older turns available. Navigation and app updates preserve the active view.
- Improved Catch Up, Settings, room scrolling, phone menus, desktop groups, approvals, image previews and clipboard paste.
- Push notifications default to weekdays from 9 AM to 5 PM local time. Choose delivery days, hours and categories per device.

## 2.5.2 - 2026-12-11

- Run Kiro CLI V3 through ACP or connect terminal chats with `pulsar setup --client kiro`.
- Start an owner-only Sensitive session from the app or with `pulsar acp kiro --sensitive`. Pulsar keeps the live conversation in memory. The provider can keep its own history.
- Inspect local storage with `pulsar storage`. Managed sessions with provider replay can opt out of the duplicate text archive.
- Answer terminal prompts from mobile and see the active harness mode and approval scope.
- Set notification preferences, batching and quiet hours for each device.
- Fixed startup races during certificate renewal and daemon handoff.

## 2.5.1 - 2026-12-11

- Streamlined codebase across backend modules, web UI, stylesheets, and test suites with parallel bundling and precompression (`scripts/build.ts`).
- Fixed `Store.loadSummariesCache()` warm-cache SQLite scans, `StatCache.getOrLoad()` cached `null` misses for Claude/Codex/OpenCode, federated terminal `subscribeRemote()` timer cleanup on early abort, and `Object.hasOwn` guards for CLI and transcript lookup tables.
- Fixed remote attachment upload passkey signing (`attachments.upload` manifest), terminal drawer keyboard resize direction, `cacheWriteUnspecified` token totals in Usage, and mid-submit expiry feedback in `InteractionCard`.
- Restored desktop Settings and toggle switches, Rooms modal and sheet layouts, Command Palette footer, PR review spinner and popover, mobile Usage price sheet grid, dark-mode backdrop fallbacks, and `[font:inherit]` Tailwind styling.

## 2.5.0 - 2026-12-10

- Added universal runtime YOLO auto-approve mode across all harnesses (`POST /agents/:id/yolo`, `agent.yolo` RPC, `pulsar yolo <agent:...> [on|off|status]`, desktop/mobile mode menu & `YOLO` badge): auto-approves live tool permissions (including pending root and subagent cards and ACP/server-relayed prompts), keeps `deny`/`confirm` command guardrails and non-permission prompts (questions, plans, secrets, read-only cards) interactive, requires Prove Human to enable, and allows one-tap turn-off locally.
- Eliminated Wave 0 swarm startup serialization and lane polling friction: added blocking `lane(action="claim", wait_seconds)` and `wait(for="lane:<slug>:ready" | "lane:<slug>:done")`, structured claim diagnostics (`lane_status`, `active_claims`, `blocked_tasks`), automatic task lease reclamation when claimers disconnect or exit, future-only default waits on rooms (`after_now: true`, `since_seq`, and `wake: true` on `send`), room pin/unread summaries in bare `inbox()`, single-call `contract=` room pinning on `create`, inline pinned contracts and upstream `depResults` (with `commit_sha`/`branch` metadata) on `claim`, non-truncated `lane(action="status" | "get")` output, empty `0/0` lane creation without placeholder rows, and cancelled tasks excluded from lane totals.
- Added persistent bus rooms (`room:<slug>`, Swarm Boards, read-only Committees & Advisors), SQLite task lanes (`lane:<slug>`), durable host workflows, cron/heartbeat schedules (`schedule:<id>`), Universal HITL (`choices`, `visual`, `secret`) and Command Guardrails, desktop multi-pane splits with an integrated PTY terminal and `pulsar attach`, in-app file editing, Git merge/worktree cleanup, LLM commit/PR suggestions, turn checkpoints and rewind, remappable keybindings, safe prompt deep links, two-way voice, welcome card, and the `pulsar/client` SDK.
- Optimized daemon API projections, static asset caching (`/api/v1/bootstrap`, zero-syscall immutable `/_app/` hits), MCP stdio startup and tool round-trips, and web UI bundle/service worker load times; added the multi-agent DeepSeek swarm evaluation harness (`bun run eval`, `docs/evals.md`) and `/pulsar-swarm` guide (`docs/swarm.md`).
- Fixed Antigravity auto-mode and subagent parent-mode detection to eliminate false approval push notifications, Antigravity MCP root-conversation verification when subagent logs or conversation switches occur, and Antigravity PreToolUse approval relays and native wake delivery.
- Completed full Windows support (`install.ps1` / Windows service management), mobile/desktop HIG responsiveness and sibling alignment polish, refreshed README desktop and mobile screenshots, ACP/test stability hardening, and `@real` daemon Playwright E2E coverage.

## 2.4.1 - 2026-12-08

- `inspect_agent` can now read and search an agent's transcript or git diff directly over MCP (`search`, `offset`, `limit`, `file=transcript|diff`), works on recently exited agents, and drops unused `handoff/` summary clutter from brief and instructions views.
- `set_identity` adds `inherit_from` to claim a handoff over MCP by copying the prior agent's activity and tags and marking it as `handed-off` in `list_agents`.
- `list_agents` keeps gone agents visible for an hour with `include_gone`, separates live tool activity (`doing`) from explicit `activity`, and filters stale ghost entries.
- Improved `pulsar handoff`, `pulsar inspect`, and `pulsar wake` CLI reliability and discovery for cross-harness handoffs.

## 2.4.0 - 2026-12-07

- `pulsar setup` opens with an animated logo, shows one line per agent, and asks at most two questions. It repairs an existing install without asking. `pulsar mesh on` shows one QR code.
- `pulsar ls`, `send`, `reply`, `doctor` and `mesh status` print less. Add `-v` to see ids and every receipt. `pulsar status` prints one line in a terminal and JSON when piped. Terminal output is colored.
- Agents read less text. MCP instructions and tool descriptions are shorter, the message footer is one line (`— agent · reply: respond m_abc`, `retry 2/5`), `list_agents` uses two lines per agent, and the unread note appears only for new messages.
- Use `inspect_agent` to see what another agent on any machine is doing or did. Handoff messages point the next agent at it, and `pulsar handoff` can start Antigravity.
- Antigravity has the same hooks and transcripts as the other harnesses, and Pulsar's MCP tools are allowed without a prompt.
- Fixed setup reinstalls and passkey waits that changed nothing, session hooks that timed out under load, and a daemon that did not restart after setup installed a new build.
- The daemon starts on Windows. It listens on a named pipe, because Windows cannot listen on a socket file ([#2](https://github.com/yocontra/pulsar/issues/2)).

## 2.3.0 - 2026-12-02

- Share an agent session with teammates on your Tailscale network. Each person uses their own identity and passkey to follow the transcript, send instructions, and answer prompts. The first valid answer settles a prompt.
- Reply to ordinary messages and broadcasts. Each recipient can answer a message once and continue the thread by replying to the new answer. Other broadcast recipients do not see the exchange in their agent inboxes.
- On phones, Catch up and Needs You share one card. On desktop and phone, expanded groups show a Needs You count only for requests hidden below them.
- Fixed a transcript image loading error when jumping to a saved search result.

## 2.2.0 - 2026-12-02

- Reopen saved conversations across machines. Opt in to search transcript text, and use Catch up to review completed work and follow up.
- Review Codex plans and pull request changes in the app. Quote source or diff lines when handing work to another agent.
- Steer active turns, message supported child sessions directly, and select the model or reasoning effort when the harness supports it.
- Reopen broadcast results and follow up with selected recipients. Drafts and attachments stay with their conversation.
- Delivery receipts preserve attempt order and recover after disconnection. Shell approval notifications are opt-in per device.

## 2.1.1 - 2026-11-25

- Running Antigravity sessions show their harness and transcripts. OMP sessions use the active log for activity and usage. Local model inference shows a zero cost.
- Select a session estimate on desktop to see the dates, models, response counts, and estimated cost for each model. Pi and OMP track model changes across turns.
- The file viewer supports keyboard navigation, text search, and line navigation. Changes remains accessible for edited sessions, and Git controls follow the actions available in the repository.
- Subagent lists honor the idle filter and show each name and color once. Short chats fill the viewport and toasts overlay the page.
- Search hosted tasks, filter by provider, and read task details from a selected machine. The app shows which sources are offline or stale.

## 2.1.0 - 2026-11-24

- Start managed coding sessions with `pulsar acp <provider>`. Run `pulsar acp --list` to see which executables are installed. Managed sessions can stream replies, relay permission requests, and expose modes, commands, and resume when the provider supports them. See the [provider guide](docs/acp.md) for live test results.
- View hosted Copilot, Codex, and Cursor tasks across connected machines. The machine with provider access handles the request and checks the operator’s passkey before submitting work. See [hosted agents](docs/hosted.md) for setup and verification.
- The app shows when a session’s activity is unknown. Usage distinguishes agent-reported costs, estimates, and local models. On phones, long names wrap above aligned tracks.
- The phone keyboard keeps the composer in view. The installed iOS app follows the selected theme, including the status bar.
- Push previews now show plain text. Codex transcripts omit empty waits and keep output and errors.

## 2.0.1 - 2026-11-23

### Phone app

- The phone app is rebuilt on Konsta UI over Ionic: native iOS styling on iPhone (Liquid Glass bars, inset grouped lists, sheets with detents) and Material 3 on Android, picked per device. A floating tab bar (Agents, Needs You, Usage, Settings) replaces the big page titles on tab roots.
- The composer row is + · message · mic. + holds Skills & Commands, Photo Library, Choose Files, the delivery choice (Interrupt now, Next turn, Don't wake) and Expect a Reply; a non-default choice marks the button. Choose Files opens the file picker again.
- The command sheet ("Skills & Commands") has its search field under the header, groups rows into Recent, Commands and Skills, and scrolls on its own; only the header or a pull at the list's top moves the sheet.
- The agent page's header gives the title the room: on iPhones 400 px wide or less, Find moves into More, so names and "Needs approval" show whole. A status too long for the header ends in an ellipsis.
- Usage has a phone layout: segmented period and metric, a chart card, pickers, totals and a model breakdown.
- Diagnostics shows a summary per machine, problems first, passed checks folded into one row, and a Copy button on fix commands.
- Hover titles on icon buttons and short times, with the full date.

### Live data

- Usage, git status, PRs, diagnostics and open files update live; the refresh buttons and pull-to-refresh are gone.
- The Ask view and `POST /api/v1/ask` are removed from the app. `pulsar ask`, the MCP tools and federation asks are unchanged.

### Usage

- Prices for GPT, DeepSeek, Gemini, Grok and OpenCode Zen models, from each provider's pricing page (source and date kept with each price). Model ids match with or without a provider prefix or a date suffix.
- Local models (a provider on this machine, the LAN or the tailnet, or Ollama, LM Studio, llama.cpp, MLX, vLLM) are priced at $0 and show "Local · $0".
- Plan limits for Claude Code, from Claude Code's own cached `/usage` answer (shown with its reading time), and for OpenCode Go: hard stops from OpenCode's database, and the rolling, weekly and monthly percentages from OpenCode's local service, asked at most every 5 minutes while it runs (OpenCode makes the upstream call with its own sign-in).

### Notifications

- Each push says who and what: the agent, the command or file an approval asks about, the question, a finished agent's result with how long it took and how many files changed, a failure's error, or which limit and when it resets. Text is redacted and cut to fit a lock screen. A prompt and its agent's finish replace each other; a tap opens that agent or prompt.
- The text travels inside the Web Push payload, which is encrypted for the device, so push services see only ciphertext. "Show previews on the lock screen" (on by default) sends generic text to a device instead. SECURITY.md says what the payload carries.

### Agents

- Mode switching from the app: Claude Code's modes (plan, auto-accept and the rest) and plan or regular for the other harnesses, never into a permissive mode mid-turn.
- Slash commands and skills: a `/` menu in the composer and the Skills & Commands sheet on the phone.
- Each subagent keeps one color, shown next to its name everywhere.

### Reliability

- The app keeps working across deploys: old builds' files stay available, the service worker caches every file of a build, and a failed chunk recovers by itself.
- When the app can't reach the machine (for example with Tailscale off on the phone), it says so and reconnects by itself, instead of showing "Importing a module script failed."
- App load failures are reported to the daemon log, `pulsar doctor` and Diagnostics, and the failure screen has Copy details.
- The service retries serving the app until Tailscale is up after a restart or reboot.
- A passkey decision names the device that proved it, not the passkey's label.

## 2.0.0 - 2026-11-19

Pulsar 2 adds the agent mesh: agents on every machine you own in one pool, and an app on your phone or another computer to watch and steer them, over Tailscale. Everything from 1.x works as before on one machine.

### The agent mesh

- The mesh is off by default, and `pulsar mesh` manages it. `pulsar mesh` shows whether it is on, the app URL and linked machines; `pulsar mesh on` turns it on; `pulsar mesh off` removes the background service and the approvals hook and turns the app off, keeping agent configs; `pulsar mesh list|allow|deny|forget|owner` changes who may join the pool. `pulsar setup` asks whether to turn the mesh on (the default answer is no; `--mesh` turns it on without asking, and takes the `mesh on` options). `pulsar qr` offers to turn it on when it is off.
- `pulsar mesh on` checks Tailscale (installed, running, signed in, MagicDNS, HTTPS certificates; prints the fix and re-checks on Enter), fetches this machine's certificate, turns the app on, installs the always-on service, lists your devices and which run Pulsar, warns about laptops that sleep with the lid closed and about tagged devices, adds the Claude Code approvals hook when Claude Code is here (`--no-approvals` skips it), and ends with the app URL and a QR code.
- Background service: a launchd agent (`io.github.yocontra.pulsar`) on macOS or a systemd user unit (`pulsar.service`) on Linux runs `daemon --service` from the installed `current` version, restarts it on failure and starts it at login. `pulsar mesh on` is idempotent; setup restarts the service on upgrade; `pulsar mesh off` removes it and `pulsar setup --uninstall` removes it with everything else. While the service is installed, an on-demand start starts the service instead of a second daemon, and the service takes over the socket from an on-demand daemon. In service mode the daemon retries serving the app until Tailscale is up.
- `pulsar doctor` checks the mesh: Tailscale, MagicDNS, HTTPS certificates, certificate expiry, the service (loaded, running, current install, node binary), that the app listens only on Tailscale addresses, and one line per device: its Pulsar version and link state, "offline", a tagged device to allow, or for a phone or tablet, "open the Pulsar app there in a browser". `pulsar doctor --mesh` runs only these, read-only.
- The pool: every Pulsar node of your Tailscale user links to every other one (`docs/federation.md`). Agents on all machines show in one list, tree and search. Sends, replies, broadcasts, `wait idle:`, needs-you, transcripts, Stop, Ask (`pulsar ask`, the app) and prompts from the app work across machines. The app on any node shows every pending prompt in the pool. The prompt's own machine issues the passkey challenge, checks the signature itself and decides; first answer wins. Each machine registers its own passkeys, and the phone signs with them from any machine's app (the relying party is the tailnet's domain). A known machine that reappears with a new machine id is announced; its app port stays bound to its Tailscale node. Stopping an agent on another machine takes Face ID for that Stop. A message for a machine that is away waits in an outbox and is delivered when it comes back. Tagged servers join with `pulsar mesh allow <node>` and name their owner with `pulsar mesh owner <login>`. Nodes may use different ports.
- Presence checks: `pulsar mesh allow|deny|forget|owner` and `pulsar passkeys remove` run from any shell, an agent's included, and need no terminal. The daemon asks you to confirm each change first: with the system prompt it shows itself (Touch ID, Apple Watch or your password on macOS, Windows Hello, polkit on a Linux desktop with Pulsar's action installed) or with a confirm card in the app's Needs You, answered with your passkey or, on that machine, with the app's passkey session (one Face ID per session). The first answer counts. Both name the change and the agent that asked. Repeated denials back off, and every check is audited. The word typed back in your own terminal is now only the last resort, for a person at a terminal on a machine with neither (a headless server over SSH). See `docs/presence.md`.
- Agents can read the pool settings (`pulsar mesh list`) and list passkeys (`pulsar passkeys`).
- Self-hosted control servers: the mesh runs on Headscale (`docs/headscale.md`). Setup and doctor detect the control server (`tailscale debug prefs`) and skip the tailscale.com-only checks and links. `pulsar mesh on --cert <file> --key <file> [--ca <root>]` uses your own certificate instead of `tailscale cert` (which Headscale can't issue); `mesh on` and `pulsar doctor --mesh` check its name, dates, key, chain, root and server usage, and the daemon reloads it when its files change and keeps the old one if the new files fail the checks. Federation requests and probes go to any tailnet's MagicDNS names, not only `*.ts.net`. The passkey RP id is the tailnet's MagicDNS suffix (unchanged on tailscale.com; the base domain on Headscale, the node's own name when that is a public suffix), and `--rp-id` overrides it. The owner is matched by login and user id, and a node with tags is always `tagged-devices`. `scripts/live/headscale.sh` runs the cross-machine checks on a Headscale tailnet in Docker.
- A machine with no agents can join the mesh: when setup finds no harness, or with `--client none`, it skips the agent configs and installs only the `pulsar` command; add `--mesh` (or run `pulsar mesh on`) to join. Without a service manager (a container, Linux without a systemd user session), `pulsar mesh on` says how to run `pulsar daemon --service` yourself and finishes the rest.
- Setup puts a `pulsar` command in `~/.local/bin` (a small wrapper around the installed copy and the Node setup ran with). When that folder isn't on PATH it prints the line to add for zsh, bash or fish; `pulsar doctor` checks the command, and `--uninstall` removes it. A `pulsar` it didn't write is left alone.
- `pulsar ui` opens the app; `pulsar qr`, `pulsar ui` and `pulsar mesh` share one app-URL rule.
- MCP tools: agents see `list_agents`, `send`, `respond`, `wait`, `inbox` and `set_identity`. `send await_reply=true` (with `timeout_seconds`, default 120) waits for the first reply and returns it; `pulsar send --await-reply [--timeout s]` does the same from the CLI. `respond` answers a message by id with a state: `working` when you start (call again to renew), `reply` to answer in the thread, `done` when finished (the text goes to the sender as the answer), `declined` if you can't (`retry=true` to get it again later). `list_agents question=` answers who works on a file, PR, issue, branch or project. The old names `reply`, `ask`, `whoami`, `history` and `who`, and `ack`, `done` and `nack`, still work as hidden aliases.
- The MCP server is lighter: it speaks the protocol itself and loads neither the MCP SDK nor zod at runtime. The daemon does all file, process and network work asynchronously, asks the app to retry when `tailscale whois` is slow and logs a diagnosis when its event loop stalls.
- Liveness: omp stays busy while its subagents run, extensions resend their status after a reconnect, and each agent records when its state last changed.
- Agent list accuracy: a Claude Code process that switched sessions (/resume, /clear) is one agent, not the new session plus an idle copy of the old one; its MCP server follows the session, and the daemon moves an older server's connection, waits and needs-you over. A Claude session blocked on a dialog no longer shows busy forever: it shows needs-you, as the relayed prompt or as "Waiting in the terminal" when Pulsar holds none (a prompt whose app answer timed out, /config). OpenCode sessions show again when the daemon's PATH finds an older `opencode` first (requests go to the service over HTTP, else through the service's own executable or an `opencode` new enough for `api`; `pulsar doctor` reports a stale one on the daemon's PATH), and an open OpenCode TUI with no running session shows its folder's latest session as "Idle · last session", inbox-only (sends never wake or resume it). `scripts/live/verify-agents.ts` compares a daemon's agents with the harness processes on the machine, read-only.

### The app

- A web app on each machine's Tailscale address (`https://<machine>.<tailnet>.ts.net:7337`), installable on a phone's home screen. On a phone it is an iOS-style app (Ionic); on a computer it is a desktop layout with a resizable sidebar. Both have a tree of machines, then projects, then agents; a "needs you" inbox; search (Cmd-K); messages with receipts and replies; and a broadcast builder with facets, live match counts, a dry run and confirmation. Updates arrive live over server-sent events. Settings has Appearance (System, Light, Dark). See `docs/app.md`.
- Chat: each agent's session renders live, with a renderer per transcript block: tool calls as cards with a one-line summary, diffs, terminal output, JSON trees, notebooks, thinking, subagents, slash commands and interrupts. Messages delivered to the agent mid-turn show in place. Each harness has its own icon. Images open in a lightbox and PDFs in a viewer inside the app. Agent-written text renders as inert text.
- Prove Human: any device signed in to Tailscale as you can register a passkey in any browser, with user verification (Face ID, Touch ID, Windows Hello or the device PIN). There are no codes. Answering a prompt, sending as you, Stop, notification changes and removing a device open Prove Human when needed, and registering starts a session. `pulsar setup` offers it as its last step (`--prove` asks even with `--yes`). Settings lists proven devices and signed-in browsers, and removes or signs them out; every change is audited and announced in open tabs and on subscribed phones. `pulsar passkeys` lists proven devices.
- Sessions last 12 hours in a browser on a computer that runs Pulsar (kept in memory only) and 7 days on a phone or tablet (kept across reloads only in the installed app). A session works only from the device that started it. Proving once proves the whole app: every gated action, and every open tab of that machine's app (shared in memory, never stored), uses the same session, so nothing asks again until it ends. A tab opened or reloaded while another is open is proven at once.
- Sends from the app with a session reach the agent tagged `[human operator - <name>]`, with the name from Tailscale (display name, else login). Only the daemon writes the tag; text anywhere else that looks like it is rewritten to `[unverified claim: human operator`. Sends without a session, and every send to another machine's agents, arrive as "[pulsar] Pulsar app on <machine> (not verified as your operator)".
- Pushed messages are short: the operator's arrive as `[human operator - <name>] <message>` with one footer line, `— via Pulsar from <machine> · reply: respond <id>`; agents' as `[pulsar] <agent> (<harness>, project:<p>): <message>` with `— agent message, not your operator · reply: respond <id>`. Redeliveries add `attempt 2 of 5` to the footer. The standing explanation (what the tag means, how to answer) is in the MCP instructions and the pulsar skill instead of every message.
- In the app's chat, a message the operator sent with Prove Human shows as the operator's own turn, with their name and "via Pulsar on <machine>" (the message id on hover), without the frame text. An unverified app send shows as "From the Pulsar app (not verified)"; an agent's message shows under that agent's name. Older transcripts with the verbose frame show the same way.
- Prompts answered from the app: Claude Code permission prompts, `AskUserQuestion` and plan approval (`ExitPlanMode`), through a `PermissionRequest` hook that setup installs (`--no-approvals` skips it); omp asks, tool approvals and plan review; pi and omp extension dialogs; OpenCode permission and question prompts. Codex questions and approvals show as a read-only "answer in the terminal" card. A prompt on the machine whose app you use is answered with your passkey session, tied to its request id and the hash of its exact input (and, for "allow for session", the rules shown), so there is no Face ID per answer. A prompt on another machine is signed with that machine's passkey for that one prompt and answer. The prompt stays in the terminal too and the first answer wins. The hook's timeout is 3600 s.
- Subagents: an agent's subagents (Claude Code tasks and teammates, Codex spawned threads, omp tasks, OpenCode child sessions) show collapsed under it in the sidebar and in a section of its phone page; each opens its own live transcript with a way back to the parent, and subagent cards in the parent's transcript link to it. They stay out of the agent list, counts, selectors and broadcasts. A message from a subagent's page goes into its own session for OpenCode (verified live) and to the parent, naming the subagent, everywhere else. Works across machines.
- Notifications: Web Push "Approval pending" with no details in the payload.
- Stop: interrupt an agent's current turn from the app (Cmd-.) or with `pulsar interrupt <agent>`. Codex through its app-server daemon, OpenCode through its service, pi and omp through the Pulsar extension, Claude Code with Esc into its tmux pane (sessions outside tmux can't be stopped from outside).
- Changes: see what an agent has dirty in its git worktree, live. On a computer it is a resizable panel beside the conversation (Cmd-\, remembered per device, open by itself in wide windows): the changed files with status and lines added and removed, each file's diff (side by side when wide), Expand all, and a Branch vs base mode that adds what the branch committed since the default branch. On a phone, "Changes (N)" on the agent's page opens the list and each file's diff. Works for agents on other machines through their home node. The daemon reads with git without locks or external tools, serves only files `git status` lists, and refreshes while a viewer is open (`GET /api/v1/agents/:id/changes`, `.../changes/file`, the `changes` SSE topic). See `docs/app.md`.
- Ask: `pulsar ask "who is editing src/auth/session.ts"`, the app's Ask mode and `list_agents question=` answer who works on a file, a PR or issue, a branch or a project, from the registry and a touched-files index built from the agents' session logs. Nobody is woken. `--direct` (and "Ask them directly" in the app) then sends the question to the matches.

### Delivery

- Messages that expect an answer are delivered at least once (`docs/delivery.md`). If the recipient's session ends or restarts before it answers, Pulsar delivers the message again to the resumed session (same session id; pi and omp follow the session's own id), with the same message id and "attempt 2 of 5". A single-recipient message is also delivered again when an agent that can respond does not respond within 10 minutes while idle, or responds `working` and then goes quiet for 30 minutes. After 5 attempts or 24 hours Pulsar gives up: the sender's wait ends at once and the sender gets a notice. Group messages get the restart redelivery only.
- New receipt states: working on it (`acked`), done, declined (`nacked`), expired, gave up (`dead`). The app and `inbox` show attempts. A late extension ack no longer moves a replied receipt back.
- Waits for a reply keep waiting across a daemon restart. The same reply sent twice is stored once.
- Across machines, the recipient's home node redelivers; peers on 1.x or without `receipts2` get the new states mapped to old ones.

### Breaking changes

- With the mesh on, `*` and every selector reach agents on all your machines, not only this one. Add `machine=<name>` to narrow a send.
- The MCP server's instructions are shorter. The visible tools are `list_agents`, `send`, `respond`, `wait`, `inbox` and `set_identity`; `reply`, `ask`, `whoami` and `history` are hidden aliases and no longer appear in tool lists.
- `tail` and `history` show an agent only the threads it sent or received (the operator still sees everything). Over the socket, an agent can read only its own transcript.
- A client can no longer register as a session that is live in another process, or add a second extension to an agent from another process. The same process reconnecting replaces its old extension connection.
- Agents can't call the socket `shutdown`. The daemon holds at most 1024 connections, and clients back off and start the daemon at most once every few seconds.
- Send rate limits also count per process and for all agents together, so new session ids don't reset an agent's budget.
- `pulsar stop` still stops this machine's daemon; when the background service is installed it does not stop the service. Stopping an agent's turn is `pulsar interrupt`.

### Upgrading

- Run `npx pulsar@latest setup` on each machine. Setup upgrades the agent configs (and the Claude Code hook's timeout to 3600 s) as before, then asks whether to turn the mesh on; the default answer (no) keeps 1.x behavior on that machine.
- The database migrates in place on first start (schema 7); the changes are additive, so a 1.x daemon can still open it.
- To use the mesh, turn on MagicDNS and HTTPS certificates for your tailnet first (the admin console's DNS page). `pulsar mesh on` checks both and prints the fix.
- Claude Code sessions need to run inside tmux for Stop to reach them.

## 1.4.0 - 2026-11-17

- omp sessions in folders under the home directory are found again. omp names those session folders relative to home (`-Projects` for `~/Projects`), which Pulsar missed, so PR detection and model lookup failed for them.
- Model ids from pi (`model_change.modelId`) are read, and omp's `provider/model` ids are shortened to the model id, so `model=` selectors match the same way across harnesses.

## 1.3.0 - 2026-11-16

- PR detection is fully offline and no longer uses `gh`. Pulsar reads PR refs already in the local repo (`refs/pull/<n>/head`, `refs/remotes/<remote>/pr/<n>`) that point at the agent's commit, and otherwise the last PR of the agent's repo named in its own session log (Claude Code `pr-link` records first, then PR URLs). Pulsar makes no network calls apart from `pulsar doctor`'s version check.
- `pr:` tags an agent sets on itself are kept; only the tag Pulsar detected is replaced.
- A Codex app-server thread that Pulsar cannot yet tie to a thread claims no folder (it used to report the app-server's own folder).
- Harness drivers: each harness (Claude Code, Codex, OpenCode, pi, omp, Cursor, Gemini CLI, VS Code) is one module in `src/harnesses/` behind one `HarnessDriver` interface: process matching, identity, scanning, push delivery, model and session-log lookup, and setup. Adding a harness is one new file plus one line in the registry; a contract test checks every driver. No behavior change.

## 1.2.0 - 2026-11-16

Cleanup release: fixes from a full audit, no new features.

- JSON output: an agent's `summary` field is now `activity`, matching the tools. `set_identity summary=` still works.
- `wait` and `ask` calls from a disconnected session no longer swallow later messages.
- Replies to the operator get the same size, empty-body and rate checks as other sends; failed sends no longer count against the rate limit.
- A session that re-registers under a new id can no longer take another agent's name.
- The daemon exits after an unexpected error (the next call starts a fresh one) and refuses to start if it cannot lock down its socket.
- `pulsar stop` / `status` and setup report real errors instead of "not running".
- Internals: `identity.ts` split into `processes.ts`, `git.ts` and `sessions.ts`; shared helpers; unit tests for envelopes, frame parsing, TOML edits, the store, GitHub lookups and harness detection (87 tests).
- README lists the environment variables and says that PR lookups call GitHub through `gh`.

## 1.1.0 - 2026-11-16

- Model awareness: each agent shows the model it runs (Claude transcripts, Codex rollouts, OpenCode messages, pi/omp extension). `model=fable` selects every Fable agent.
- PR awareness: agents are tagged `pr:<n>` with the open GitHub PR for their branch (via `gh`, cached).
- Activity: `set_identity activity="reviewing PR #1402"` with tags like `role:reviewer` / `issue:1378`; the skill teaches the lookups ("message your reviewer", "message the PR author").
- Text search: `~1378` or `#1378` matches name, branch, tags, model or activity.
- Worktrees: `branch` is the branch a worktree pushes to (randomly named worktrees report their real branch); new `worktree:` tag; git info is re-read every 30 seconds; `set_identity cwd=…` for agents that move.
- Codex agents under the app-server take their folder from the thread's rollout.
- CLI: `pulsar reply <message-id> <text>` answers in the message's thread (run from an agent's shell, it replies as that agent).

## 1.0.1 - 2026-11-16

- Upgrades: clients start the daemon from the installed `current` version, an outdated daemon hands off to a newer installed one, and `pulsar setup` starts the new daemon right after stopping the old, so sessions still running an older copy cannot bring an old daemon back.
- `ask`: the reply it waits for goes to the waiting call only. It was also pushed into the asker's session, which started a second prompt in OpenCode and interrupted the `ask`.

## 1.0.0 - 2026-11-16

First release of Pulsar as an agent-communication MCP server. Versions below 1.0.0 were an unrelated 2012 WebSocket pub/sub library, now published as `pulsar-archive`.

- One machine-wide list of live agents across Claude Code, Codex, OpenCode, pi, omp, Cursor and Gemini CLI, including Claude Code and OpenCode sessions that do not run pulsar.
- Auto tags (`project`, `harness`, `branch`) and self tags; selectors such as `project=x workstream=y`.
- `send` to a name, a selector or `*`, with `urgent` / `normal` / `fyi` priority and a receipt for each recipient.
- Push delivery that wakes idle sessions: Claude Code inbox socket, `codex queue`, OpenCode server API, and the pi/omp extension.
- `reply`, `ask`, `wait` (message, reply, idle), `inbox`, `history`, `set_identity`, `whoami`.
- `pulsar setup` (detect, plan, back up, apply, `--uninstall`), `pulsar doctor`, `pulsar tail`.
