# Findings: desktop core (DC)

Scope: `desktop-light`, `desktop-dark`, `desktop-narrow`. Routes: home, tree, Inbox, session, approval, palette, help, broadcast, ids, node, prove, offline, slow, notfound, and the fallback routes (settings*, search*, ask). Desktop Settings was reviewed from code (it has no URL) plus one probe screenshot.

Notes on evidence:
- Screenshot paths start with `shots/` (temporary capture folder). `SHOTS` below means `shots`.
- Code paths are relative to the repository root.
- Every light screenshot in scope was read at full size. Dark and narrow: the session, Inbox, palette, broadcast, node, offline, help, prove and agent-missing screens were read at full size; the remaining home-family and fallback screens were read as 2x2 contact sheets (about 65 % scale).
- Settings findings DC-33 to DC-41 came from a code read in a separate pass. I opened and confirmed the cited lines for each one.
- Known issues 1 to 6 in the brief are not repeated. Where a finding extends one, it says so.

Counts: P0 = 2, P1 = 21, P2 = 18. Total 41.

---

## Session screen (header, transcript, approval, composer)

### DC-01: At 1100 px the session header drops the status and cuts off the last actions
- Screen: agent, agent-top, agent-needs, approval, agent-composer-typed / desktop / narrow (light)
- Severity: P0
- Evidence: SHOTS/desktop-narrow/agent.png, SHOTS/desktop-narrow/agent-top.png (title reads "apparish-…", no status pill, the Terminal button is a sliver at the right edge, "More actions" is not visible). Compare SHOTS/desktop-light/agent.png. Code: `web/src/styles/desktop.css:847-855` (`.d-sh-id` is `overflow-hidden`; the status has `flex-shrink: 2` and `truncate`), `web/src/styles/desktop.css:903-905` (`.d-sh-actions` is `flex: 0 1 auto; min-w-0` with no wrap and no overflow rule), `web/src/styles/desktop.css:1117-1148` (the container queries hide only labels, the timer and two stats), `web/src/components/desktop/SessionHeader.tsx:245-349` (order: slot items, Split, Terminal, More actions, then Stop last).
- Problem: At a 1100 px window the pane is about 800 px wide. The status ("Waiting for approval") shrinks to nothing first, the name is cut to 9 letters, and the action row overflows the pane. The last items (Terminal, More actions, and Stop when the agent works) are outside the visible area. Issue number, diff totals, PR number, context size and cost keep their space. This extends known issue 5: the least important items win the space.
- Fix: In `SessionHeader.tsx`, order the actions by priority (Stop, More actions, Terminal, Split first) and move the feature slot items (`session.header`: file count, issue, diff totals, PR, share, search, context, cost) into the second bar (`.d-sh-bar`) or into the More menu below a container width. In `desktop.css`, give `.d-sh-line1 > .ds-status` `flex-shrink: 0` (keep at least the shape and word), and add `@container sh (max-width: 900px)` rules that hide `.usage-agent`, the diff totals and the context item fully. Never let `.d-sh-actions` overflow: add `overflow: hidden` plus an overflow menu, or wrap.
- Owner: shell-desktop (with feature:usage, feature:issues, feature:changes for their slot items)
- Verify: e2e at 1100x720 on a busy agent: the status pill, Stop and More actions have bounding boxes fully inside the pane; `scrollWidth <= clientWidth` on `.d-sh-top`.

### DC-02: The main approve button says "Face ID" on a desktop browser
- Screen: agent, approval, agent-needs / desktop / light, dark, narrow
- Severity: P1
- Evidence: SHOTS/desktop-light/approval.png ("Allow once · Face ID" in Chromium). Code: `web/src/approval/faceid.ts:11-12` (`${label} · Face ID` on every platform), `web/src/approval/ApprovalCard.tsx:92` ("Confirm with Face ID / Touch ID…"), `web/src/approval/ApprovalCard.tsx:285`, `web/src/prove/ProveSheet.tsx:33` ("Face ID, Touch ID, Windows Hello, or your device PIN").
- Problem: The most important button in the app names a sensor that most desktops do not have. The same step has three names in three places ("Face ID", "Face ID / Touch ID", "passkey"). A user on Windows or Linux cannot tell what will happen.
- Fix: In `approval/faceid.ts`, return a platform-neutral suffix on desktop ("Allow once · passkey", or a lock icon and no words). Use the same word in `ApprovalCard.tsx:92` and `promptCard.tsx:143,273`. Keep "Face ID" only when the platform is an iPhone or iPad.
- Owner: feature:approval (`web/src/approval/*`)
- Verify: Desktop Chromium screenshot of `#/approval/<id>`: the button text has no "Face ID". `expectCleanCopy` rule: "Face ID" must not show when `data-platform` is not `phone`.

### DC-03: The approval card explains "Allow for session" after the button, and two labels are unclear
- Screen: agent, approval / desktop / light, dark, narrow
- Severity: P1
- Evidence: SHOTS/desktop-light/agent.png (rule line "For session: Bash(bun build *)" in small mono text under both buttons). Code: `web/src/approval/ApprovalCard.tsx:288-306` (button, rule only in `title`), `web/src/approval/ApprovalCard.tsx:301-305` (disabled button label becomes "No session rule"), `web/src/approval/ApprovalCard.tsx:307-313` ("Deny + note…"), `web/src/approval/ApprovalCard.tsx:315-325` (rule line below).
- Problem: "Allow for session" grants a wider rule (`bun build *`) than the command shown, but the rule sits below the buttons in 11.5 px tertiary text, so the user reads it after the decision point. "Deny + note…" reads like a formula; a user who wants a plain deny does not know if a note is required. A disabled button named "No session rule" looks like an action.
- Fix: In `ApprovalCard.tsx`, put the rule inside or directly above the session button ("Allow `bun build *` for this session"). Rename "Deny + note…" to "Deny…" and make the note optional in the form that opens. When there is no rule, hide the session button and keep the `NO_RULE` note.
- Owner: feature:approval
- Verify: Screenshot of the card: the rule text is above or inside the session button. e2e: with `sessionRules` empty, no button named "No session rule" exists.

### DC-04: Approval timers are ambiguous and in monospace; the command block is narrower than the buttons
- Screen: agent, approval / desktop / light, dark
- Severity: P2
- Evidence: SHOTS/desktop-light/agent.png ("Expires 7:59" pill in mono; header pill "Waiting for approval 06:23"; command block ends at x≈1138, buttons end at x≈1213). Code: `web/src/approval/ApprovalCard.tsx:249-255`, `web/src/styles/conversation.css:1452-1459` (`.countdown` uses `--ds-font-mono`), `web/src/approval/ApprovalCard.tsx:317` (`muted mono small session-rules` also sets the label "For session:" in mono), `web/src/components/desktop/SessionHeader.tsx:92-94` (timer with no unit).
- Problem: "Expires 7:59" reads as a clock time, not "in 7 min 59 s". The header shows a second number (06:23) that counts up, with no unit. DESIGN.md allows monospace only for code, paths and commands; the pill and the "For session:" label are neither. The argument block stops about 75 px short of the full-width buttons, so the card has two right edges.
- Fix: Change the text to "Expires in 7:59" (`ApprovalCard.tsx:254`), use the sans font with `tabular-nums` in `.countdown` (`conversation.css:1458`), and keep mono only on the `<Exact>` rule value. In the header use `since()` ("6m") or add "for". Let the `.exact` block fill the card width in `.ds-approval--desktop`.
- Owner: design-system (conversation.css, ApprovalDetails) and feature:approval
- Verify: Screenshot: the pill reads "Expires in m:ss" in sans; the command block and the primary button share a right edge within 1 px.

### DC-05: The sidebar does not show where you are when an agent is open
- Screen: agent, approval, ids, and the fallback routes / desktop / light, dark, narrow
- Severity: P1
- Evidence: SHOTS/desktop-light/agent.png (no nav item is selected; the tree shows studio > apparish collapsed, the open agent `apparish-auth` is not visible or marked). SHOTS/desktop-light/settings.png and SHOTS/desktop-light/search.png (Agents home is on screen but "Agents" is not selected). Code: `web/src/components/DesktopLayout.tsx:248-270` (`aria-current` only for `home` and `needs`), `web/src/components/TreeDesktop.tsx:80-91,294` (a row gets `current` only if it is already loaded and expanded), `web/src/components/Tree.tsx:69-74` (scroll follows keyboard focus only).
- Problem: On the most used screen the left side gives no position. The user cannot see which machine and project the open agent belongs to in the tree, cannot see its neighbours, and has no selected item to go "up" to. On cold links that fall back to Agents (known issue 1) the page shows Agents but nothing is selected.
- Fix: In `DesktopLayout.tsx`, mark "Agents" as current for `agent`, `subagent`, `approval`, `changes`, `node`, `ids` and for the default case. When the route is an agent, expand its machine and project branch once and scroll the row into view (a `revealAgent(id)` in the tree store, called from `SessionDesktop`), without stealing focus.
- Owner: shell-desktop
- Verify: e2e: cold-load `#/a/<id>`; `.d-row.agent[aria-current="page"]` exists and is in the viewport; exactly one `.d-nav-item[aria-current]` exists on every route.

### DC-06: Composer controls have no labels, and the delivery choice is built two ways with two defaults
- Screen: agent, ids, node-machine, node-project, broadcast / desktop / light, dark
- Severity: P1
- Evidence: SHOTS/desktop-light/agent.png (chips "Manual", "fable-5.2", "Next turn" with no label; hint "Queue message"), SHOTS/desktop-light/ids.png (segmented "Send now / Next turn / Don't wake", default "Next turn"), SHOTS/desktop-light/broadcast.png (same three choices, default "Don't wake", with a help sentence). Code: `web/src/components/Composer.tsx:474-477` (agent target gets `PriorityChip`), `web/src/components/Composer.tsx:575-581` (other targets get `PriorityPicker`), `web/src/components/Composer.tsx:573-574` (the mode and model chips come from the `composer.left` slot), `web/src/components/Composer.tsx:382` ("Queue message" vs "Send").
- Problem: "Manual" is the permission mode, but nothing says so; a new user reads it as a send mode. The same delivery setting is a dropdown chip for one agent and a segmented control for several, and its default changes between screens. Only Broadcast explains what each choice does.
- Fix: Give each chip a leading icon plus an accessible and visible prefix on first use ("Mode: Manual", "Model: fable-5.2", "Deliver: Next turn"), or group them under one "Options" popover with labelled rows. Use one delivery control on desktop (the segmented `PriorityPicker` fits at this width) with one default, and show the one-line help text from Broadcast under it in all three places.
- Owner: shell-desktop (`Composer.tsx`, `composer/PriorityPicker.tsx`) and the features that fill `composer.left`
- Verify: Screenshot of agent, ids and broadcast composers: the same control and the same default. `expectCleanCopy`: each composer chip has a visible label.

### DC-07: The slash menu hides the approval card, and every row has the same "Built-in" tag
- Screen: agent-composer-typed / desktop / light, dark, narrow
- Severity: P2
- Evidence: SHOTS/desktop-light/agent-composer-typed.png, SHOTS/desktop-narrow/agent-composer-typed.png (menu covers the approval buttons; last row cut in half; 11 "Built-in" pills in a column). Code: `web/src/features/slash/sheet.tsx:10` (`builtin: "Built-in"`).
- Problem: The list opens over the pending approval, so the user loses the request that the agent waits on. A tag that is the same on every visible row is noise; it should mark the exception (project or user commands).
- Fix: In `features/slash`, cap the menu height so it stays inside the composer-to-header gap minus the approval card when one is pending, or anchor it as a popover with a max of 6 rows and a full last row. Show a tag only for non-built-in sources, or use group headings ("Built-in", "Project").
- Owner: feature:slash
- Verify: Screenshot of `/` typed with a pending approval: the Allow and Deny buttons stay visible; no row is cut.

### DC-08: A missing agent shows a loading header forever, a raw error and a useless Retry
- Screen: agent-missing / desktop / light, dark, narrow
- Severity: P1
- Evidence: SHOTS/desktop-light/agent-missing.png, SHOTS/desktop-dark/agent-missing.png (two skeleton bars stay as the header; red box "No agent nope-does-not-exist Retry"; empty pane; no composer). Code: `web/src/components/desktop/SessionHeader.tsx:141` (`if (!agent) return <SessionHeaderSkeleton />`), `web/src/session/TranscriptMissing.tsx:23-36` (prints `error.message` and a `link` button "Retry").
- Problem: The skeleton says "still loading" while the banner says "failed". The sentence is the raw API text with the id, no full stop, and "Retry" cannot help when the agent does not exist (an old link, an ended session). There is no way out except the sidebar.
- Fix: In `SessionDesktop.tsx`, when `useAgent(id)` ends in a not-found error, render a pane state in place of header and transcript: title "This agent is not here", one line ("The session ended or the link is old."), primary "Back to Agents", secondary "Search" (opens the palette with the name), and Retry only for network errors. In `TranscriptMissing.tsx`, map 404 to that copy and do not print ids.
- Owner: shell-desktop and design-system (`session/TranscriptMissing.tsx`)
- Verify: e2e on `#/a/nope`: no `.ds-sk` remains after the error; a button "Back to Agents" exists; `expectCleanCopy` passes (no raw id).

### DC-09: The transcript runs under the composer label and the jump pill covers text
- Screen: agent-top / desktop / light, narrow
- Severity: P2
- Evidence: SHOTS/desktop-narrow/agent-top.png ("Jump to latest" sits on the line "Found 4 callers…", which is also cut by the "To apparish-auth on studio" row), SHOTS/desktop-light/agent-top.png (pill beside a half-cut bubble; timestamps "05:42 AM"). Code: `web/src/styles/conversation.css:11,22,36` (the column and the pill use `--ds-conv-inset-bottom`), `web/DESIGN.md:97-100` (the shell must set the inset), only `web/src/mobile/posture.css:31` sets it; `web/src/lib/format.ts:129-133` (`hour: "2-digit"` gives "05:42 AM").
- Problem: The last visible line is cut with no fade, and the pill covers content. Times with a leading zero plus AM/PM look like a raw format.
- Fix: In `desktop.css`, add a short fade (mask or gradient, 16 px) at the bottom of the desktop conversation scroller and keep the pill above it. In `format.ts`, use `hour: "numeric"` so the time reads "5:42 AM".
- Owner: shell-desktop and design-system (format helper)
- Verify: Screenshot of a scrolled-up transcript at 1100x720: no half line touches the "To" row; the pill does not overlap text.

### DC-10: Small unfinished surfaces on the session screen
- Screen: agent (archived agent, issue hover card) / desktop / light, dark
- Severity: P2
- Evidence: Code: `web/src/components/desktop/SessionDesktop.tsx:172-178` (raw `<button>Retry loading subagents</button>` and `<span>Loading subagents…</span>` with no class). SHOTS/desktop-light/agent-menu.png (issue card: the Markdown heading "Steps" is about 20 px and larger than the card title "#1378 Token refresh races with logout"; grey caption "From the branch name" beside the main button). Code: `web/src/features/issues/IssueCard.tsx:81`.
- Problem: The saved-subagents block uses a browser-default button and bare loading text. In the issue card the body heading outranks the title, and "From the branch name" does not say what came from the branch name (the issue link).
- Fix: Use `d-btn sm` and a `SkeletonText` row in `SavedChildren`. In `IssueCard.tsx`, cap Markdown headings at the body size plus weight, and reword the caption to "Linked by branch name fix-1378".
- Owner: shell-desktop (SavedChildren), feature:issues (card)
- Verify: Screenshot of an archived agent with children loading and failed; screenshot of the issue card with an `##` heading in the body.

### DC-11: One terminal, two names and two shortcuts
- Screen: agent, help / desktop
- Severity: P2
- Evidence: `web/src/components/desktop/SessionHeader.tsx:203-205` (title "Open integrated terminal (Ctrl+`)"), `web/src/lib/keybindings.ts:62` ("Toggle docked terminal", shown in Help as ⌘J), `web/src/components/desktop/SessionDesktop.tsx:91-107` (a hard-coded Ctrl+` handler). SHOTS/desktop-light/help.png.
- Problem: The tooltip teaches Ctrl+` and the name "integrated terminal". The Help dialog teaches ⌘J and "docked terminal". Ctrl+` is not listed in Help and cannot be remapped.
- Fix: Pick one name ("Terminal") and build the tooltip with `withKeys("Toggle terminal", binding)` from the keybinding table. List Ctrl+` in Help as a fixed alias or remove it.
- Owner: shell-desktop
- Verify: The tooltip text and the Help row show the same name and the same keys after a remap.

---

## Shell, Agents home and sidebar

### DC-12: The Agents page has no primary action, and the welcome card is below 20 rows
- Screen: home, home-scrolled / desktop / light, dark, narrow
- Severity: P1
- Evidence: SHOTS/desktop-light/home.png (four equal buttons: Groups, Tasks, Hosted, Message agents; "New agent" exists only as an icon in the sidebar header), SHOTS/desktop-light/home-scrolled.png (Welcome card with "Start a session" after the list). Code: `web/src/components/desktop/Home.tsx:28-30` (order: `AgentScopes`, `RecentWork`, `WelcomeCard`), `web/src/components/AgentScopes.tsx:11-56`, `web/src/components/WelcomeCard.tsx:89-99`, `web/src/features/launch/register.tsx:33` (the icon button).
- Problem: The first thing a user does (start an agent) has no labelled button on the landing page. The onboarding card that holds it sits below the fold, where a new user does not look. The card says "Start a session" and "rooms, lanes … one deck", while the rest of the UI says "New agent", "Groups" and "Tasks".
- Fix: In `Home.tsx`, put a primary "New agent" button in `.d-page-head` (right side, with its shortcut). Render `WelcomeCard` above `RecentWork` until it is dismissed. In `WelcomeCard.tsx`, use the product words ("New agent", "groups, tasks and approvals").
- Owner: shell-desktop
- Verify: Screenshot of `/` at 1440x900 with the welcome card not dismissed: the card and a "New agent" button are in the first screen. `expectCleanCopy`: no "Start a session", "rooms", "lanes", "deck" on home.

### DC-13: The Agents page does not show the state of the fleet
- Screen: home, home-scrolled / desktop / light, dark, narrow
- Severity: P1
- Evidence: SHOTS/desktop-light/home.png (3,042 agents on 200 machines, 26 requests waiting; the page shows a title and 20 rows of "Working" or "Idle"; group rows sit in the same card under "Recently active"). Code: `web/src/components/desktop/Home.tsx:18-52` (no summary, no needs-you entry), `web/src/components/desktop/RecentWork.tsx:42-92` (agents, groups and hosted tasks in one `ul`; error and empty states at lines 84-88 are one grey sentence with no retry; the heading says "Recently active" and the empty text says "recent sessions"), `web/DESIGN-REVIEW.md:20-21` (earlier review: "no overview of what needs you or what is running").
- Problem: The page is a wall of equal rows. It does not say how many agents work, wait or are idle, and it has no path to the 26 waiting requests except the sidebar badge. Three kinds of object share one list with no grouping. If the list fails to load, the user gets "Couldn't load recent sessions." and nothing to press.
- Fix: In `Home.tsx`, add one summary line or three stat links under the title (for example "26 need you · N working · N idle" with real counts, each a filter or a link to Inbox), using `NeedsBadge` for the first. In `RecentWork.tsx`, give groups and hosted tasks their own short block or a type label, and replace the error sentence with a row that has a "Try again" button (`recentRead` refetch).
- Owner: shell-desktop
- Verify: Screenshot of `/` with pending requests: the needs-you count is in the main pane and links to `#/needs`. e2e: force the recent request to fail; a retry button exists.

### DC-14: The tree filter hides its matches inside collapsed machines and gives a bare empty state
- Screen: tree-filter, tree-filter-empty / desktop / light, dark, narrow
- Severity: P1
- Evidence: SHOTS/desktop-light/tree-filter.png (query "appari": about 20 machine rows such as build-01 and lab-02 show collapsed, with no matching text; the main list is not filtered), SHOTS/desktop-light/tree-filter-empty.png ("Nothing matches “zzqqxx”." as one line). Code: `web/src/components/DesktopLayout.tsx:140-185` (the filter sets the store and resets the tree), `web/src/components/Tree.tsx:107-109`, `web/src/styles/desktop.css:1106-1109`.
- Problem: After typing, the user sees machine names that do not contain the query and must open each one to find the match. Nothing marks why a row is there or how many matches exist. The empty state has no action and no hint that ⌘K searches more (conversations and messages).
- Fix: While a filter is active, render matching branches expanded (or show a flat result list: agent, then "machine / project" as the second line), bold the matched text, and show a count next to "Machines". In `Tree.tsx:108`, add "Clear filter" and "Search everywhere ⌘K" (opens the palette with the query) under the sentence.
- Owner: shell-desktop
- Verify: e2e: type a project name; at least one row that contains the query text is visible without a click. Empty state has two buttons.

### DC-15: A click on a machine or project name opens a "Message everyone" composer
- Screen: node-machine, node-project, home (tree) / desktop / light, dark, narrow
- Severity: P1
- Evidence: SHOTS/desktop-light/node-machine.png (title "Everyone on studio", cursor in "Message everyone on studio…"). Code: `web/src/components/TreeDesktop.tsx:428-453` (row body calls `openNode(n)`; expand is the chevron or a double click), `web/src/styles/desktop.css:170-171` (chevron is `w-5 h-5`, 20 px), `web/src/styles/tokens.css:46` (`--ds-hit: 28px`), `web/src/components/ScopeView.tsx:457-464` (composer with `autofocus`). Metrics file: every tree chevron is listed as `20x20 button.chev`.
- Problem: In a tree, a click on a folder name is expected to open the folder. Here it moves the main pane to a mass-message screen with the text cursor active, and the only way to expand is a 20 px target (under the project's own 28 px minimum) or a double click that nothing teaches.
- Fix: Make a single click on the row body expand or collapse the node, and keep the scope page behind an explicit affordance (a "Message" icon button that shows on row hover and focus, the context menu item, and key `B`). Or keep the navigation but remove `autofocus` and lead the scope page with the agent list (see DC-31). Raise the chevron to 28 px (`w-7 h-7`, negative margins to keep the layout).
- Owner: shell-desktop
- Verify: e2e: click `.d-row.machine .row-main`; `aria-expanded` changes and the route stays. Metrics: no `button.chev` under 24 px.

### DC-16: Tree row actions exist only behind a right click, and two items use internal words
- Screen: tree-context / desktop / light, dark, narrow
- Severity: P2
- Evidence: SHOTS/desktop-light/tree-context.png ("Message everyone…", "Open in Broadcast", "Pin to sidebar", "Copy address", "Copy selector"). Code: `web/src/components/TreeDesktop.tsx:383,426` (`onContextMenu` only), `web/src/components/desktopKeys.tsx:93-171` (menu also holds Open in split pane, Open terminal, New agent in project, Stop…, Archive).
- Problem: Pin, Archive, Stop, "New agent in <project>" and split view for a tree row have no visible control; a user who does not right-click never finds them. "Copy address" and "Copy selector" do not say what they copy or why.
- Fix: Show a "…" button on row hover and keyboard focus that opens the same menu (and open it on Shift+F10 / the Menu key). Rename to "Copy agent address (for other agents)" and "Copy filter text", or move both into a "Copy" submenu with a one-line hint.
- Owner: shell-desktop
- Verify: e2e: hover a tree row; a button with `aria-haspopup="menu"` is visible and opens the menu.

### DC-17: The offline strip covers the top of the app, and offline gives three messages and no retry
- Screen: offline / desktop / light, dark, narrow
- Severity: P1
- Evidence: SHOTS/desktop-light/offline.png and SHOTS/desktop-narrow/offline.png (the amber strip hides the "Pulsar" name and the top half of the three sidebar buttons, and covers the top edge of the main pane; a dark toast "Reconnecting…" sits on the list; the footer says "Reconnecting…", cut with an ellipsis), SHOTS/desktop-dark/offline.png (the strip is translucent, text shows through it). Code: `web/src/components/App.tsx:44-48`, `web/src/styles/app.css:800-818` (fixed strip, `pointer-events: none`, reserves `--sat`, but the screenshot shows the desktop shell did not move down), `web/src/components/DesktopApp.tsx:36-40` (toast), `web/src/components/DesktopLayout.tsx:120-137` (footer word).
- Problem: The strip overlaps controls; on the session screen it would cover the top 28 px of the 50 px header row (name, status, buttons). The same fact shows three times in three styles. No message says how old the saved data is, and the rows still show a live "Working" state. There is no "Try now" control.
- Fix: Make the strip part of the layout on desktop (a grid row above `.d-app`, or fix why `--sat` does not reach `.d-app`'s padding), use an opaque `--ds-needs-soft` over `--ds-bg` in dark, and drop the toast while the strip shows. Put the text "Offline. Saved data from 10:42." and a "Try now" button in the strip (enable pointer events for the button). Dim status words or show "last seen" for saved rows.
- Owner: shell-desktop (strip CSS is in `app.css`, shared with the phone)
- Verify: Screenshot with the API blocked on `/` and on `#/a/<id>`: the brand row and the session header are fully visible below the strip; one offline message; a retry button exists.

### DC-18: During a slow connection the app looks live, and the Inbox badge can be missing
- Screen: slow / desktop / light, dark, narrow
- Severity: P1
- Evidence: SHOTS/desktop-light/slow.png and SHOTS/desktop-narrow/slow.png (saved agent rows show as normal; the only sign is "Connecting…" in 11.5 px mono text in the footer, cut with an ellipsis; "Inbox" has no badge. In SHOTS/desktop-dark/slow.png the badge shows 29, so the result depends on timing). Code: `web/src/components/DesktopLayout.tsx:120-137` (`Connection`), `web/src/components/DesktopLayout.tsx:265-269` (badge renders only when `attention.value.length > 0`; it does not look at `attentionRead`), `web/src/styles/desktop.css:519-531`.
- Problem: For up to 15 s the user reads saved rows as current. A missing badge means "nothing waits for you", which can be false while the request list is still loading.
- Fix: In `DesktopLayout.tsx`, show a small skeleton pill in the Inbox item while `attentionRead.value === "pending"` and a "?" state on error. Raise the connecting state: a thin progress line under the brand row or the same strip as offline with "Connecting… showing saved data". Give `.d-conn` a `min-width` so the word is not cut.
- Owner: shell-desktop
- Verify: e2e with the API delayed 15 s: the Inbox item has a loading marker, not an empty slot; the word "Connecting" is fully visible.

### DC-19: Monospace and amber are used outside their rules (regression against the design review)
- Screen: all shell screens / desktop / light, dark
- Severity: P2
- Evidence: `web/src/styles/desktop.css:519-523` (footer "Live / Connecting…" in `--ds-font-mono`), `web/src/styles/desktop.css:529-531` (the not-live dot uses `--d-needs`), `web/src/styles/desktop.css:109-116` (active nav icon uses `--ds-accent`), `web/src/styles/tokens.css:86,107,218,234` (`--ds-accent` #d96d0b and `--ds-needs` #df740c in light; both #f59e2d in dark), `web/src/styles/app.css:702-705` (Prove shield in `--ds-needs`), `web/src/components/ScopeView.tsx:182` ("Held" and "Refuses" in `--d-needs-fg`), `web/src/styles/conversation.css:1458` (countdown in mono). SHOTS/desktop-dark/home.png (the selected "Agents" icon, the Inbox badge, the tree badges and the Prove shield are the same amber). Rule text: `web/DESIGN.md:51` and `web/DESIGN.md:153-154`; earlier state: `web/DESIGN-REVIEW.md:102-108`.
- Problem: The design review recorded "monospace only in code, commands, paths and the selector" and "amber means waits on you in every place it appears". Now status words are in mono, and amber also marks the selected nav item, the connection state, the proof state and delivery states. In dark mode four different meanings share one colour in the sidebar, so the needs-you badges lose their signal.
- Fix: `.d-conn`: sans font, grey or `--ds-offline` dot when not live. Active nav icon: `--ds-text` or `--ds-primary`. Prove shield when not proven: `--ds-text-3` (amber only when an action is blocked by it). Wake words "Held" and "Refuses": `--ds-text-2` with a shape.
- Owner: shell-desktop (and design-system for the token note: document that `--ds-accent` must not be used for selection)
- Verify: Screenshot of `#/needs` in dark: amber appears only on the Inbox badge, tree badges, avatar badges and approval surfaces. Add a CSS lint or e2e check that `.d-conn` computed font family is the sans stack.

### DC-20: The two main pages use different columns, and the Updates feed is indented again
- Screen: home, needs, needs-updates / desktop / light, dark, narrow
- Severity: P2
- Evidence: SHOTS/desktop-light/home.png (title at x=333, y=55; content 1,062 px wide), SHOTS/desktop-light/needs.png (title at x=514, y=75; content 700 px wide), SHOTS/desktop-light/needs-updates.png (the feed starts 36 px to the right of the tabs and the title). Code: `web/src/styles/desktop.css:536-543` (`.d-page` 780 px with 48 px top padding; `.d-home-deck` 1180 px with 28 px).
- Problem: When the user moves between Agents and Inbox, the title jumps 180 px sideways and 20 px down. Inside Inbox the Updates content has its own inner padding, so the tabs and the list do not share a left edge.
- Fix: Use one page head position for all top-level pages (same left edge and same top padding; the body may keep a narrower measure). Remove the extra horizontal padding of the catch-up feed when it renders inside `InboxSections`.
- Owner: shell-desktop (page CSS), feature:catch-up (feed padding)
- Verify: e2e: the `h1.d-title` bounding box has the same `x` and `y` on `/` and `#/needs`; the feed's left edge equals the tab group's left edge.

### DC-21: The browser tab title is always "Pulsar"
- Screen: all / desktop
- Severity: P2
- Evidence: The metrics file records `title: "Pulsar"` for the agent route. Code: `web/src/features/notify/coordinator.ts:70-71` is the only writer of `document.title` in `web/src` (it adds a count prefix only).
- Problem: A user with several agent tabs open cannot tell them apart in the tab bar, in history or in the window list.
- Fix: Set the title from the route in the shell: "apparish-auth · studio · Pulsar", "Inbox (26) · Pulsar", "Agents · Pulsar". Keep the notify prefix logic.
- Owner: shell-desktop
- Verify: e2e: `await expect(page).toHaveTitle(/apparish-auth/)` on `#/a/<id>`.

---

## Inbox

### DC-22: The Inbox load error is a bare sentence with no retry
- Screen: needs (error state, from code) / desktop
- Severity: P1
- Evidence: `web/src/components/Screens.tsx:197-198` (`<p role="alert">Couldn’t load requests.</p>`, no class, no button). State not captured in screenshots.
- Problem: When the request list fails, the page under the "Inbox" title is one unstyled line. The user cannot retry without a page reload, on the screen that holds blocked agents.
- Fix: In `Screens.tsx`, render a `d-card` state with an icon, "Couldn't load requests", the reason if known (offline or server), and a "Try again" button that refetches attention.
- Owner: shell-desktop
- Verify: e2e: fail the attention request; a button "Try again" exists and a second click loads the list.

### DC-23: The request filter shows a double focus ring, has no clear control and cannot find a command
- Screen: needs-filter-empty, needs / desktop / light, dark, narrow
- Severity: P2
- Evidence: SHOTS/desktop-light/needs-filter-empty.png, SHOTS/desktop-dark/needs-filter-empty.png (a blue ring around the field plus a second ring around the inner input; the typed text touches the inner ring; "No matching requests" in small grey text). Code: `web/src/components/list-filter.css:16-32` (`outline: none` on the input, ring on `:focus-within`), `web/src/styles/desktop.css:64-69` (`.d-app :focus-visible` outline wins), `web/src/components/ListFilter.tsx:25-38` (no clear button), `web/src/components/ListFilter.tsx:44-52` (the filter text is name, machine, title, tool, type: not the command), `web/src/components/Screens.tsx:202-204`.
- Problem: The field looks broken when focused. The empty result has no "Clear" action. This extends known issue 3: the command is not shown in the row, and it also cannot be searched.
- Fix: In `list-filter.css`, raise specificity (`.d-app .list-filter input:focus-visible { outline: none }`). Add a clear button when `term` is set and a "Clear filter" link in the no-match line. Add the approval command or summary to the `describe` text in `useRequestFilter`.
- Owner: shell-desktop (`ListFilter.tsx`, `list-filter.css`)
- Verify: Screenshot of the focused field: one ring. e2e: type part of a pending command; the row stays.

### DC-24: The Updates tab uses a browser select, marks 1,443 items read with one click, and names its items three ways
- Screen: needs-updates / desktop / light, dark, narrow
- Severity: P1
- Evidence: SHOTS/desktop-light/needs-updates.png (native "All projects (77)" select; "Mark all read" beside the count 1,443; rows show 40m, 15m, 10s, 2h in that order; tab "Updates" has no count while "Requests (26)" has one). Code: `web/src/features/catch-up/CatchUp.tsx:234-243` (`markBatch(filteredItems)` on click; no confirm step, and the word "undo" does not occur in the file), `web/src/features/catch-up/CatchUp.tsx:267-280` (`<select>`), `web/src/features/catch-up/CatchUp.tsx:229,287-290` ("Unread results", "No matching turns", "unread turns"), `web/src/components/InboxSections.tsx:20` (the tab is local state, not in the URL), `web/src/components/InboxSections.tsx:42-46`.
- Problem: One wrong click clears 1,443 unread items with no way back. A 77-option native select is the only project filter. The same thing is called "Updates", "results" and "turns". The tab has no count, cannot be linked, and resets on reload. In the mock data the rows inside a project are not in time order.
- Fix: In `CatchUp.tsx`, show an undo toast after a bulk mark (or ask to confirm above a threshold such as 50). Replace the select with the desktop `select` primitive or a searchable popover. Pick one noun ("updates") for tab, heading, empty text and buttons ("Open update", "Mark read"). In `InboxSections.tsx`, show the unread count on the tab and keep the tab in the route (`#/needs/updates`). Sort items newest first inside a project.
- Owner: feature:catch-up and shell-desktop (`InboxSections.tsx`)
- Verify: e2e: click "Mark all read", then "Undo"; the count returns. No `select` element in the feed. `#/needs/updates` opens the Updates tab on a cold load.

### DC-25: One state has four names, and the Inbox row holds a fake button
- Screen: needs, palette, palette-query, ids, node-machine, agent / desktop / light, dark
- Severity: P2
- Evidence: SHOTS/desktop-light/agent.png (header: "Waiting for approval"), SHOTS/desktop-light/ids.png and SHOTS/desktop-light/node-machine.png (badge: "Needs approval"), SHOTS/desktop-light/palette-query.png (one row "Waiting for approval", next row "Needs you"), SHOTS/desktop-light/needs.png (button "Review permission"; section "Permissions"), SHOTS/desktop-light/palette.png (three rows all titled "Wants to run Bash"). Code: `web/src/components/desktop/SessionHeader.tsx:65-79`, `web/src/components/desktop/NeedsRow.tsx:40-68` (the whole row is one `button`; "Review permission" at line 67 is a `span.d-btn` inside it).
- Problem: The user must learn that approval, permission, "needs you" and "needs approval" are one thing. In the Inbox the grey button is not a real control: it has no own focus, hover or keyboard stop, and 26 copies of it add weight without adding an action. This extends known issue 3 to the palette, which repeats the title-only rows.
- Fix: Use `STATUS_LABEL` and one reason word everywhere ("Needs approval" for badges, "Wants to run Bash: `rm -rf dist…`" for row titles). In `NeedsRow.tsx`, drop the fake button and show a chevron, or make real inline "Allow once" and "Deny" buttons outside the row link for low-risk review. Add the command summary as the second line in `Palette` Inbox rows.
- Owner: shell-desktop, design-system (`AgentStatus` short labels)
- Verify: `expectCleanCopy` rule: only one of the four phrases appears across home, Inbox, palette, ids and session for an approval state.

### DC-26: The Inbox tabs are a hand-built segmented control, and their selected state is weak in dark
- Screen: needs, needs-updates, ids, broadcast, node-project / desktop / light, dark
- Severity: P2
- Evidence: SHOTS/desktop-dark/needs.png and SHOTS/desktop-dark/needs-updates.png (the selected tab is a slightly darker pill on a dark track; weak contrast), SHOTS/desktop-light/ids.png and SHOTS/desktop-light/node-project.png (the shared `d-seg` look: smaller, other radius, other selected style). Code: `web/src/components/InboxSections.tsx:29-48` (built with Tailwind classes, 36 px tall, `rounded-xl`), `web/src/components/ScopeView.tsx:406-427` and `web/src/components/composer/PriorityPicker.tsx:106` and `web/src/features/catch-up/CatchUp.tsx:250` (all use `d-seg`).
- Problem: The Inbox page holds two segmented looks at once (the tabs, and the `d-seg` filter inside Updates), with different size, radius and selected style. In dark mode the Inbox tabs are hard to read as "which one is on".
- Fix: Use the `d-seg` class (or a DS `Segmented` primitive) in `InboxSections.tsx`; in dark, give the selected segment `--ds-surface-3` and a 1 px `--ds-border-strong`.
- Owner: design-system (primitive), shell-desktop (use it)
- Verify: Dark screenshot of `#/needs`: selected segment contrast against the track is at least 3:1. One class for all segmented controls.

---

## Palette and dialogs

### DC-27: When some machines cannot be searched, the palette hides "No matches" and lists every failed machine
- Screen: palette-nomatch / desktop / light, dark, narrow
- Severity: P1
- Evidence: SHOTS/desktop-light/palette-nomatch.png ("Could not search mbp-b, dev-vm-02, build-03, lab-03, rack-06, dev-vm-07, worker-07, build-08, dev-vm-08, edge-09, build-11, dev-vm-16. [Retry]"; no line about the query "zzqqxx"). Code: `web/src/components/Palette.tsx:419-443` (the `partial.length` branch comes before the "No matches for …" branch, so the two never show together; names are joined with no limit).
- Problem: The user cannot tell "nothing matches" from "the search failed". With 200 machines the name list can fill the dialog. The message reads as an error for a normal case (asleep or offline machines).
- Fix: In `Palette.tsx`, always show the result line first ("No matches for “zzqqxx” on 188 machines"), then a quiet second line ("12 machines did not answer: mbp-b, dev-vm-02 and 10 more. Retry"). Cap the names at 2 and put the full list in a `title` or a disclosure.
- Owner: shell-desktop
- Verify: e2e with a partial search and zero hits: both the "No matches" text and a retry control exist; at most 2 machine names are in the text.

### DC-28: The palette needs a second click for saved messages, and "Recent" rows show different facts
- Screen: palette, palette-query, palette-nomatch / desktop / light, dark, narrow
- Severity: P2
- Evidence: SHOTS/desktop-light/palette-query.png (a second footer bar with one button "Search saved messages" above the key hints), SHOTS/desktop-light/palette.png (Recent rows: "claude@billing  lab-01", "claude@docs  updating docs for invoices"; some rows show a machine, others a task). Code: `web/src/components/Palette.tsx:445-498` (manual saved search bar), `web/src/components/Palette.tsx:499-509`.
- Problem: The placeholder promises "Search agents, conversations, messages…", but message search does not start until the user finds a grey button in the footer. Two stacked footers make the dialog bottom heavy. Rows in one group do not share a pattern, so the eye cannot scan a column.
- Fix: Make "Search saved messages for “auth”" the last selectable row in the list (reachable with the arrow keys and Enter), and remove the extra bar. Give Recent rows a fixed second field order: "machine · activity".
- Owner: shell-desktop
- Verify: e2e: type a query, press End then Enter; saved search runs. Screenshot: one footer.

### DC-29: The Prove dialog does not match the other dialogs, and its title is weaker than its body
- Screen: prove / desktop / light, dark, narrow
- Severity: P2
- Evidence: SHOTS/desktop-light/prove.png (plain dim backdrop, page fully readable behind; title "Prove Human" in regular weight above a bold two-line sentence), SHOTS/desktop-light/help.png and SHOTS/desktop-light/palette.png (8 px blur backdrop). Code: `web/src/styles/app.css:653-655` (`.prove-overlay`, no blur), `web/src/styles/desktop.css:682-683` (layer blur), `web/src/prove/ProveSheet.tsx:254-265`, `web/src/prove/ProveNav.tsx:23-36` (footer button always reads "Prove Human"; the state "Not proven" or "Proven as … until 3:40" is only in the `title` tooltip).
- Problem: Two backdrop styles for the same kind of layer. The bold body line outranks the title. "Prove Human" is title case and jargon; the footer control looks the same before and after proof except for a 14 px icon, so the user cannot see if proof is active or when it ends.
- Fix: Render the desktop Prove dialog through the shared `Layer` (same backdrop, close button and focus rules). Make the title the bold line ("Confirm it's you") and the explanation normal weight. In `ProveNav.tsx`, show the state in the label: "Confirm it's you" when not proven, "Confirmed until 3:40" when proven.
- Owner: shell-desktop (`web/src/prove/*`)
- Verify: Screenshot: same backdrop as Help. e2e: after proof the footer text contains "until".

### DC-30: The shortcuts dialog gives every row a "Remap" button and is cut off at 720 px height
- Screen: help / desktop / light, dark, narrow
- Severity: P2
- Evidence: SHOTS/desktop-light/help.png (11 "Remap" buttons in a column; rows with a button are 37 px tall, rows without are 34 px, so the two columns do not line up), SHOTS/desktop-narrow/help.png (the last rows are below the dialog edge with no scroll cue). Code: `web/src/components/Screens.tsx:39-42` (row classes), `web/src/components/Screens.tsx:247-268` (static rows; group name "Agent & Panes").
- Problem: The dialog is a reference list first, but the remap buttons are the strongest elements in it. Rows that cannot be remapped give no reason. At a short window the user does not know more rows exist.
- Fix: Show the remap control on row hover or focus only (a pencil icon button with `aria-label="Remap <action>"`), or move remapping into Settings > Shortcuts and keep Help read-only. Give all rows one height. Add a bottom fade when the body can scroll. Use sentence case: "Agent and panes".
- Owner: shell-desktop
- Verify: Screenshot at 1100x720: a fade or scrollbar shows; all rows have one height.

---

## Message scope and Broadcast

### DC-31: The machine and project page shows raw filter text and jargon, and its agent list is a dead end
- Screen: node-machine, node-project, ids / desktop / light, dark, narrow
- Severity: P1
- Evidence: SHOTS/desktop-light/node-machine.png (chip `machine=studio`; "Wake policy: Wakes 41 · Inbox only 2"; 12 rows, then "And 31 more agents" as plain text pressed against the composer label), SHOTS/desktop-light/node-project.png (`machine=studio project=apparish`), SHOTS/desktop-light/ids.png (3 selected agents, no way to remove one). Code: `web/src/components/ScopeView.tsx:326` (12 agents loaded), `web/src/components/ScopeView.tsx:190-194` ("And N more agents", no control), `web/src/components/ScopeView.tsx:429-447` (selector line and wake summary), `web/src/components/ScopeView.tsx:159-165` (only the name is clickable; underline on hover only), `web/src/components/ScopeView.tsx:327-335` (unknown node: "Open this group from the tree to load it." plus a `btn` "Back").
- Problem: This is the page a user gets for a machine or project, but it cannot list all its agents: 31 of 43 are hidden with no "Show all". The filter syntax and "Wake policy: Wakes 41" are internal terms shown before the content. In the selected-agents view the user cannot drop one recipient without going back to the tree. A cold link to a node that is not loaded gives one sentence and an old-style button.
- Fix: In `ScopeView.tsx`, add "Show all 43" (page the list or open the tree branch), make the whole row a link like the Home rows, and add a remove "x" per row in `IdsView`. Replace the wake line with plain words beside the count ("41 will get it now · 2 will see it in their inbox") and move the raw selector behind a "Copy filter" action. For the unknown node, load the node by id or show a proper not-found state with "Back to Agents".
- Owner: shell-desktop
- Verify: e2e on `#/n/m:studio`: a control that reveals all agents exists; no text matches `/\w+=\w+/` in the pane; `#/ids?...` rows have a remove button.

### DC-32: Broadcast shows a raw selector, an unexplained legend and a card that is not a control
- Screen: broadcast, broadcast-all / desktop / light, dark, narrow
- Severity: P2
- Evidence: SHOTS/desktop-light/broadcast-all.png (a lone "*" before "Edit selector"; legend "2,734 to inbox · 86 held · 23 refuse · 199 queued"; 6 px status dots on 24 px avatars; the card "192 more machines · Add a machine to narrow the selection." in the same style as the machine cards; an empty band of about 90 px above the message box), SHOTS/desktop-narrow/broadcast.png (that card is cut by the message box). Code: `web/src/builder/Builder.tsx:590-599` (`<code>{selector}</code>` always shown on desktop), `web/src/builder/Builder.tsx:114-116` (legend words), `web/src/builder/Builder.tsx:1032` (`moreNote`).
- Problem: "*" alone means nothing to most users. The four delivery words are not explained anywhere in the dialog, and the per-avatar meaning is carried by a 6 px colour dot. The "more machines" tile looks like its neighbours but tells the user to act somewhere else. With 3,042 recipients the only audience view is 8 machines.
- Fix: Show the selector only after "Edit selector" is opened (keep the link). Add `title` plus a visible "What do these mean?" popover to the legend, and use the DS shapes at 8 px. Turn the "more machines" tile into a button that opens the machine picker (`setWho("machine")`). Let the audience grid grow to fill the free height.
- Owner: feature:broadcast (`web/src/builder`)
- Verify: Screenshot of `#/broadcast`: no bare "*"; click on the "more machines" tile opens the picker.

---

## Settings (from code; the layer has no URL)

Probe screenshot: shots/probe-settings.png (General section).

### DC-33: Command guardrails show "none configured" while loading or after a failed load, and "Add" can then replace the saved list
- Screen: settings / Integrations / desktop
- Severity: P0
- Evidence: `web/src/settings/IntegrationsSection.tsx:22` (`useState<CommandRule[]>([])`), `web/src/settings/IntegrationsSection.tsx:41-47` (load, then `.catch(() => {})`), `web/src/settings/IntegrationsSection.tsx:356-358` ("No command guardrails configured."), `web/src/settings/IntegrationsSection.tsx:74-80` (PUT `{ rules: nextRules }`), `web/src/settings/IntegrationsSection.tsx:478-483` (`saveGuardrails([...rules, next])`).
- Problem: The empty text shows before the list arrives and stays if the request fails, so a user with rules is told there are none. If the user then adds a rule, the client sends a list with only the new rule, which can remove the existing safety rules without a warning.
- Fix: Hold `rules` as `null` until loaded. Show a two-row skeleton for `null`, an error row with "Try again" on failure, and disable "Add guardrail" until the list is loaded.
- Owner: shell-desktop (`web/src/settings/IntegrationsSection.tsx`)
- Verify: e2e: fail `GET /settings/guardrails`; the card shows an error and a retry button, and the add button is disabled.

### DC-34: A failed load of browsers or passkeys shows "None yet."
- Screen: settings / Signed-in browsers, Proven devices / desktop
- Severity: P1
- Evidence: `web/src/settings/useSettings.ts:36-39` (`?? (sessionsQ.isError ? [] : null)`, same for keys), `web/src/settings/Settings.tsx:94` (`if (items.length === 0) return <p …>{empty}</p>`).
- Problem: An error becomes an empty list. The user reads "None yet." for signed-in browsers while this browser is signed in, in a security section, with no error text and no retry.
- Fix: Return `isError` and `refetch` from `useSettings` for both lists; add an error branch to `ListState` with one sentence and a "Try again" `d-btn sm`.
- Owner: shell-desktop
- Verify: e2e: fail `/sessions`; the section shows an error row, not the empty text.

### DC-35: Destructive actions in Settings act on one click, and the one two-step button never resets
- Screen: settings / Signed-in browsers, Proven devices, Agent control, Integrations / desktop
- Severity: P1
- Evidence: `web/src/settings/Settings.tsx:400-407` ("Sign out" calls `revoke(x)` at once, also on this browser's own row), `web/src/features/control/ControlSettings.tsx:527-531` (`deleteProfile(p)` on click), `web/src/settings/Settings.tsx:350-359` (passkey: "Remove" then "Remove for good"), `web/src/settings/useSettings.ts:71-78` (`arming` is cleared only by the second click).
- Problem: Three patterns for the same risk. Sign out and Delete have no confirm and no undo. The armed passkey button stays red and live until pressed, even after the user scrolls away and comes back.
- Fix: One shared confirm pattern (a `ConfirmButton` in `components/ui/`: first click arms, second confirms, it disarms on blur or after about 4 s), used in all places. Label this browser's row "Sign out here".
- Owner: design-system (primitive), shell-desktop and feature:control (use it)
- Verify: e2e: click each destructive button once; nothing is removed; after blur the button returns to rest.

### DC-36: Settings errors are bare, one points to the wrong cause, and one option looks selected before data loads
- Screen: settings / Notifications, Agent control, Integrations, Agent activity / desktop
- Severity: P1
- Evidence: `web/src/features/notify/OperatorSettings.tsx:77-80` (every failed save shows "Choose different start and end times and select at least one day."), `web/src/features/control/ControlSettings.tsx:155-157` (draft policy starts as "auto-owned"), `web/src/features/control/ControlSettings.tsx:308-313` (`checked={selected}` while disabled until loaded), `web/src/features/control/ControlSettings.tsx:470-471` (profiles skeleton stays while `profiles === null`, also after an error), `web/src/settings/IntegrationsSection.tsx:159-161` ("Could not load integrations. Reopen settings to retry."), `web/src/features/notify/Section.tsx:40` (`<li role="alert">{error}</li>`).
- Problem: A network failure on a notification toggle tells the user to change schedule times. The control-policy card shows "Auto-owned" as the current security policy before the server answers, and after a failed load. Integrations tells the user to close and reopen the dialog. None of these has a retry button.
- Fix: One inline error row in the settings kit (danger text, message, "Try again"). In `OperatorSettings.tsx`, show the schedule text only for a validation error. In `ControlSettings.tsx`, render a skeleton for the three options while `policy === null`, show no selection on error, and stop the profiles skeleton when `profilesError` is set.
- Owner: feature:notify, feature:control, shell-desktop
- Verify: e2e: go offline and toggle a category; the message does not mention times. Slow the policy request; no radio is checked.

### DC-37: The Settings dialog cuts off its nav with no scroll cue, wastes the top of the pane, and groups do not match their names
- Screen: settings / shell and navigation / desktop
- Severity: P1
- Evidence: shots/probe-settings.png ("Usage limits" is cut in half at the bottom of the nav; the "General" heading starts about 100 px below the dialog top). Code: `web/src/settings/Settings.tsx:131` (600 px dialog), `web/src/settings/Settings.tsx:133-134` (`overflow-y-auto` nav, no fade), `web/src/settings/Settings.tsx:154-156` (`pt-11` plus `pt-[52px]`), `web/src/settings/groups.ts:8` (group "Integrations" holds `x-usage-limits` and `x-automations`), `web/src/settings/Settings.tsx:45` vs `web/src/settings/Settings.tsx:450` (nav "Integrations", heading "Integrations & AI").
- Problem: The last nav items can go unseen. Each section loses 96 px of a 600 px dialog to empty space. Usage limits and Automations are not integrations; notification settings are split across Notifications, Agent activity and Usage limits; command guardrails (a safety rule) sit under Integrations while Agent control is under Access.
- Fix: In `Settings.tsx`, add a bottom fade to the nav and reduce the pane top padding to one `pt-6`. In `groups.ts`, move `x-usage-limits` next to Notifications and rename the last group ("Tools and automation"). Move the guardrails card to Agent control. Use one name for nav item and heading.
- Owner: shell-desktop
- Verify: Screenshot of Settings at 1440x900 with all capabilities: every nav item is visible or a fade shows; the section heading is within 32 px of the pane top.

### DC-38: Settings sections are built from three component sets, and Notifications uses browser-default controls
- Screen: settings / all sections / desktop
- Severity: P1
- Evidence: `web/src/settings/Settings.tsx:188` (`d-btn sm`), `web/src/features/diagnostics/Section.tsx:14-16` (`d-btn`), `web/src/features/control/ControlSettings.tsx:527-528` (`ds-btn is-sm is-danger`), `web/src/features/notify/OperatorSettings.tsx:112-116` (checkbox with `role="switch"` and no `d-switch`), `web/src/features/notify/OperatorSettings.tsx:179,244` (bare `<select>`), `web/src/features/notify/OperatorSettings.tsx:143` (selected days use `--ds-accent`, the needs-you amber).
- Problem: Buttons, inputs and section titles change size and style from one section to the next. In Notifications the first switch is the styled one and the eight below it are default checkboxes; selects and time inputs are unstyled; selected weekdays are amber, which the design rules keep for needs-you.
- Fix: Export `SetRow`, a section header and a card sub-header from one settings kit and use `d-btn sm`, `d-input`, `d-switch` and the DS `select` in every section. Use `--ds-primary` for selected days.
- Owner: design-system (kit), feature:notify, feature:control, feature:diagnostics
- Verify: Screenshots of each section: one button height, one input style, one switch style; no amber in Notifications.

### DC-39: A passkey's "last used" shows a time with no date
- Screen: settings / Proven devices / desktop
- Severity: P1
- Evidence: `web/src/settings/Settings.tsx:343-346` (`` ` · last used ${clock(k.lastUsedAt)}` ``), `web/src/lib/format.ts:129-133` (`clock` formats hour and minute only).
- Problem: A key last used months ago reads "last used 02:32 PM". The user cannot tell an old key from one used today, and this is the fact they need before they remove a key.
- Fix: Use the relative helper (`ago()` from `src/ds/index.ts`) or a date plus time, in the same style as "Added …".
- Owner: shell-desktop
- Verify: Mock a key with `lastUsedAt` 40 days ago; the row shows a day or "40d ago".

### DC-40: Settings copy uses internal words and raw values
- Screen: settings / General, Notifications, Machines, Integrations, Agent control / desktop
- Severity: P2
- Evidence: `web/src/settings/Settings.tsx:166` ("Served by"), `web/src/settings/Settings.tsx:305` ("Operator push notifications"), `web/src/settings/Settings.tsx:424` ("In the pool"), `web/src/settings/useSettings.ts:24` ("Prove you're human to enable push notifications in this browser."), `web/src/settings/IntegrationsSection.tsx:369` (`{r.pattern} · {r.action} ({r.match})` prints enum values such as "confirm (prefix)"). Probe screenshot: rows "Served by", "Operator".
- Problem: "Served by", "Operator" and "In the pool" are system terms. A guardrail row prints stored enum values, while the form that made it uses other words. A disabled rule looks the same as an active one except for the button word.
- Fix: Reword in the same files: "This computer", "Signed in as", "Connected machines", "Push notifications". Map action and match to words ("Asks for your passkey · starts with"), dim a disabled rule and add a "Paused" tag.
- Owner: shell-desktop
- Verify: `expectCleanCopy` on each Settings section (no raw enums); a new user can explain each label.

### DC-41: Some Settings items only leave Settings, one embeds a full page, and loading states are placeholders
- Screen: settings / Diagnostics, Shortcuts, Automations, lists / desktop
- Severity: P2
- Evidence: `web/src/features/diagnostics/Section.tsx:14-20` (the section's one button calls `close()` then navigates), `web/src/features/rooms/register.tsx:58` (`<FlightDeckBody initialTab="schedules" …/>` inside the dialog: its own tabs and scroll area), `web/src/settings/Settings.tsx:86-93` (the list skeleton is one `d-skel h-3 w-[40%]` bar), `web/src/settings/Settings.tsx:424-426` (Machines shows "…" while loading).
- Problem: A nav item that looks like a section closes the dialog and moves the user elsewhere with no warning. Automations nests a page with a second scroll area. Lists load as one short bar, so the layout jumps (DESIGN.md asks for skeletons shaped like the real row).
- Fix: Mark rows that leave Settings with an arrow icon and "Opens the Diagnostics page". Make Automations a link row too, or give it a settings-native summary. In `ListState`, render two `d-set-row` skeletons with `SkeletonText` for label and help.
- Owner: shell-desktop, feature:rooms, feature:diagnostics
- Verify: Slow the network: each list keeps its final height while it loads. Each row that closes Settings has the arrow and the help line.

---

## Screens reviewed

Legend: ✓ = reviewed at full size. ✓c = reviewed on a contact sheet (reduced). "known 1" = shows Agents home (known issue 1). "not captured" = the screenshot does not show the intended state.

| Route | desktop-light | desktop-dark | desktop-narrow |
| --- | --- | --- | --- |
| home | ✓ | ✓ | ✓ |
| home-scrolled | ✓ | ✓c | ✓c |
| tree-filter | ✓ | ✓c | ✓c |
| tree-filter-empty | ✓ | ✓c | ✓c |
| tree-context | ✓ | ✓c | ✓c |
| needs | ✓ | ✓ | ✓ |
| needs-updates | ✓ | ✓ | ✓ |
| needs-filter-empty | ✓ | ✓c | ✓c |
| agent | ✓ | ✓ | ✓ |
| agent-top | ✓ | ✓c | ✓ |
| agent-composer-typed | ✓ | ✓c | ✓ |
| agent-needs | ✓ | ✓c | ✓c |
| agent-menu | not captured: shows the issue hover card, not the "More actions" menu. Menu reviewed from `SessionHeader.tsx:245-339`. | same (✓c) | same (✓c) |
| approval | ✓ | ✓c | ✓c |
| agent-missing | ✓ | ✓ | ✓c |
| palette | ✓ | ✓ | ✓c |
| palette-query | ✓ | ✓c (caught mid-search: "Searching…") | ✓c |
| palette-nomatch | ✓ (shows the partial-failure state, see DC-27; a clean "No matches" state not captured, reviewed from `Palette.tsx:439-443`) | ✓c | ✓ |
| help | ✓ | ✓ | ✓ |
| broadcast | ✓ | ✓ | ✓ |
| broadcast-all | ✓ | ✓c | ✓c |
| ids | ✓ | ✓c | ✓ |
| node-machine | ✓ | ✓ | ✓ |
| node-project | ✓ | ✓c | ✓c |
| prove | ✓ | ✓ | ✓c |
| offline | ✓ | ✓ | ✓ |
| slow | ✓ | ✓c | ✓c |
| notfound | ✓ (known 1) | ✓c (known 1) | ✓c (known 1) |
| settings | ✓c (known 1; nav has no selected item, see DC-05) | ✓c (known 1) | ✓c (known 1) |
| settings-{push,keys,sessions,machines,voice,control,integrations,agent-activity,usage-limits,diagnostics,automations} | not opened one by one (known 1; file sizes match `settings.png`). Reviewed from code: DC-33 to DC-41 | not opened (known 1) | settings-keys ✓c (known 1); the others not opened |
| search | ✓c (known 1) | not opened (known 1) | ✓c (known 1) |
| search-query | not captured: the typed query went into the sidebar tree filter ("Nothing matches “auth token”.") | same (✓c) | same (✓c) |
| ask | ✓c (known 1; "Agents" is selected here) | ✓c (known 1) | ✓c (known 1) |
| Desktop Settings (layer) | General section: probe-settings.png ✓. All other sections: from code | from code | from code |

States reviewed from code because no screenshot shows them: Inbox load error (DC-22), Recently active error and empty (DC-13), unknown node (DC-31), Stop confirm (`web/src/components/desktop/StopConfirm.tsx:27-55`: clear title, plain sentence, Cancel plus a red "Stop this turn"; no finding), "More actions" menu (grouped under "Workspace" and "Session"; no finding beyond DC-01).

## Cross-cutting patterns

1. Error states are one sentence with no retry. Seen in the session (DC-08), Agents home (DC-13), Inbox (DC-22), scope page (DC-31) and six Settings sections (DC-33, DC-34, DC-36). One shared "error row with Try again" component would fix all of them.
2. Loading or failed data is shown as "empty" or as "current". "None yet." and "No command guardrails configured." on failure (DC-33, DC-34), a pre-selected policy (DC-36), a missing Inbox badge while requests load (DC-18), a skeleton header after a failure (DC-08), live-looking rows when offline (DC-17).
3. Internal vocabulary reaches the user: selector text (`machine=studio`, `*`), "Wake policy", "held / refuse / queued", "Copy selector", "Manual", "Served by", "Operator", "In the pool", "Prove Human" (DC-06, DC-16, DC-29, DC-31, DC-32, DC-40).
4. One concept, several names. Approval state: four names (DC-25). The proof step: "Face ID", "Face ID / Touch ID", "passkey" (DC-02). Start an agent: "New agent", "Start a session" (DC-12). Updates: "updates", "results", "turns" (DC-24). Terminal: "integrated", "docked" (DC-11).
5. The same control is built more than once: two segmented controls (DC-26), two delivery pickers with two defaults (DC-06), three button and input sets in Settings (DC-38), two dialog backdrops (DC-29), three confirm patterns for destructive actions (DC-35), native `<select>` in the Updates feed and Settings (DC-24, DC-38).
6. Amber and monospace have leaked out of their rules (DC-04, DC-19, DC-38): amber now marks selection, connection, proof and schedule days; mono marks status words and timers.
7. Width below 1280 px is not designed: the session header (DC-01), the jump pill and transcript edge (DC-09), the Help dialog (DC-30), the Broadcast audience grid (DC-32). There are container queries for labels only; nothing reorders by priority.
8. Position and orientation are weak: no selected nav item or tree reveal on the session screen (DC-05), one tab title for every route (DC-21), an Inbox tab that is not in the URL (DC-24), Settings sections with no URL (known issue 1) and Settings rows that silently leave the dialog (DC-41).
9. Actions hidden behind non-obvious gestures: right click for row actions (DC-16), double click or a 20 px chevron to expand (DC-15), a footer button for message search (DC-28), an icon-only "New agent" (DC-12).
