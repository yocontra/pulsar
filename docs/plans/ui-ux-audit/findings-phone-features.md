# Findings: phone feature pages (PF)

Scope: phone shell feature pages. Routes: catch-up, catch-up-agent, rooms, room, flightdeck, usage, diagnostics, new, hosted, broadcast-results, file, changes, pr, handoff. Variants: `phone-light`, `phone-dark`, `phone-large-text`. Features with no route (queue, issues, terminal, limits, sharing, slash, git sheets, RemoteDesktop, usage sheets) were reviewed from code: see PF-37 and after.

Paths: Code paths are relative to the repository root.

## Read this first: capture caveat (affects every phone screenshot)

The phone root font follows `font: -apple-system-body` (`web/src/styles/ios.css:163-172`). A real iPhone resolves this to 17 px at the default text size. Playwright WebKit on macOS resolves it to 13 px. The metrics file confirms it: caption text measures 9.178 px (0.706 rem x 13) and subheadline 11.466 px (0.882 rem x 13).

Effects:
- `phone-light` and `phone-dark` show rem-based text and rem-based spacing about 24 % smaller than a real iPhone at the default size. A real phone has LESS room than these screenshots show. Crowding findings below are therefore conservative.
- `phone-large-text` (23 px root) equals the largest standard iOS size (xxxLarge), about 135 % of the real default.
- The `tiny` metric (text under 11 px) is a capture artifact for rem-sized text. I did not report it.
- The `small` metric is valid only for sizes written in px. I report a hit target only where the CSS shows a px size below 44, or a rem size that stays below 44 px at a 17 px root.
- The Safari viewport in the captures is 375 x 629. The installed app has about 180 px more height.

Recommended: recapture the phone variants with `html { font-size: 17px }` forced, so that the default screenshots match a real device.

---

## P0

### PF-01: Usage chart: Y-axis labels do not line up with the grid, values read wrong
- Screen: usage / phone (same component on desktop) / light, dark, large text
- Severity: P0 (misleads)
- Evidence: `shots/phone-light/usage.png`, `shots/phone-dark/usage.png`; `web/src/usage/UsageChart.tsx:54-65` (four labels: 100 %, 75 %, 50 %, 25 %), `web/src/usage/UsageChart.tsx:99-115` (grid lines at the true positions plus a baseline), `web/src/usage/usage.css:25-27` (`flex flex-col justify-between`)
- Problem: The four labels are spread evenly from the top edge to the bottom edge of the plot. The grid lines are at the true 25/50/75/100 % positions. So "$25.00" sits on the $0 baseline, "$50.00" sits at about 33 % and "$75.00" at about 67 %. With the captured scale ($100 top), a true $50 point sits level with a point between the "$75.00" and "$50.00" labels and reads as about $62; a true $0 reads as $25; only the top value is correct. This is a cost chart, so the user reads wrong money values.
- Fix: In `UsageChart.tsx`, position each label absolutely at the same `y(top * t)` as its grid line (percent of plot height, `transform: translateY(-50%)`), and add a "$0" label at the baseline. Remove `justify-between` from `.usage-chart-y` in `usage.css`. Format axis ticks without cents ("$100", "$75").
- Owner: feature:usage
- Verify: e2e: for each tick, the label's vertical centre is within 2 px of its `.usage-grid` line; a "$0" label exists at the baseline. Screenshot `usage` in all three phone variants.

### PF-02: Group conversation is unreadable at Larger Text: the goal banner fills the message area
- Screen: room / phone / large text (and very tight at the real default size)
- Severity: P0 at Larger Text (blocks the task: no message is visible), P1 at default
- Evidence: `shots/phone-large-text/room.png`; `web/src/features/rooms/RoomWorkspace.tsx:745-775` (goal text and two buttons in one flex row), `web/src/features/rooms/rooms.css:201-216`, `web/src/features/rooms/RoomWorkspace.tsx:959` (composer `max-h-[60%]`), `web/src/features/rooms/RoomsPhone.tsx:60` (`scrollY={false}`)
- Problem: At Larger Text the "Edit goal" and "Clear" buttons keep their width, so the goal text wraps into a column about 70 px wide, one word fragment per line ("Coordin / ate JWT / refresh / mutex,"). The banner then takes all the space between the nav bar and the composer. The composer takes the bottom 42 %. No message, no member row and no pinned brief can be seen, and the page itself does not scroll. The nav title is also cut to "Auth Migration …".
- Fix: In `rooms.css` (`.rooms-workspace.is-mobile .rooms-goal-banner`): stack the goal text above the buttons (`grid-template-columns: 1fr`), clamp the goal to 2 lines with a "More" disclosure, and move "Edit goal" / "Clear" into a menu (`mobile-ui/ActionsSheet.tsx`) opened from the banner or the nav bar. Give the header block (`goal + members + pinned`) a max height of about 30 % and let it collapse when the message list scrolls.
- Owner: feature:rooms
- Verify: Screenshot `room` at 23 px root: at least 3 messages visible, goal text is at most 2 lines, no word breaks inside a word. e2e: `.rooms-msg` count in viewport >= 1 at 23 px root.

---

## P1

### PF-03: Group conversation page is the desktop workspace squeezed into a phone
- Screen: room / phone / light, dark
- Severity: P1
- Evidence: `shots/phone-light/room.png`, `shots/phone-dark/room.png`; `web/src/features/rooms/RoomsPhone.tsx:89-95` (reuses `RoomWorkspace` with `mobile`), `web/src/features/rooms/RoomWorkspace.tsx:887-939` (message header), `web/src/features/rooms/RoomWorkspace.tsx:958-1077` (composer)
- Problem: The job of this page is "read the group and send a message". In the captured 629 px viewport only about 60 px shows a message (one header row, no body). The rest is chrome: goal card, member row, pinned strip (horizontal carousel that hides brief #3 behind the edge), and a five-row composer (hint + "Tasks" button, mention chips, a 3-line textarea with a desktop resize handle, "Pin as brief" checkbox, Send). The message header packs seven items in one line: avatar, name, "Operator" pill, "#1", time, Reply, Unpin. On a real phone (17 px root) this is tighter still.
- Fix: Build a phone composer like the agent page composer: one-line auto-growing field + Send, with mention chips shown only when the field has focus or after "@", and "Pin as brief" and "Tasks" in a "+" menu. Remove `resize-y` on phone (`RoomWorkspace.tsx:1029`). Collapse the pinned strip to one row "2 pinned briefs >" that opens a sheet. Move Reply / Pin to swipe or long-press actions and keep only name + time in the message header.
- Owner: feature:rooms
- Verify: Screenshot `room` (375 x 629, 17 px root): composer height <= 25 % of the viewport when empty, at least 2 full messages visible.

### PF-04: Changes, dark mode: the selected segment label is dark text on a dark thumb
- Screen: changes / phone / dark
- Severity: P1 (contrast failure on the current selection)
- Evidence: `shots/phone-dark/changes.png` ("Working tree"); `web/src/changes/ChangesPage.tsx:43-45` (`className="w-full"`), `web/src/mobile-ui/SegmentedControl.tsx:14` (default `className = "p-seg"` is replaced, not merged), `web/src/mobile-ui/ui.css:393-395` (`.p-seg .k-button { color: var(--ds-text) !important }`), compare `web/src/features/prreview/ReviewPhone.tsx:123` (`"p-seg prv-seg w-full"`, correct in `shots/phone-dark/pr.png`)
- Problem: The Changes page passes `className="w-full"`, which removes the `p-seg` class. The text colour rule is lost, so the selected segment shows near-black text on a dark grey thumb. The user cannot read which compare mode is active.
- Fix: In `SegmentedControl.tsx` always apply `p-seg` and append the caller's class (`className={cx("p-seg", className)}`). Then `ChangesPage.tsx` can keep `w-full`.
- Owner: shell-phone (mobile-ui) + feature:changes
- Verify: Screenshot `changes` in `phone-dark`: selected label is light text. Add the pair to `web/test/ds.test.ts`. e2e: computed colour of `[aria-checked=true]` equals `--ds-text`.

### PF-05: Dynamic Type is half applied: many rows are in px and do not grow
- Screen: catch-up, changes, file, diagnostics, pr, broadcast-results, usage / phone / large text
- Severity: P1 (accessibility; also makes hierarchy invert)
- Evidence: `shots/phone-large-text/catch-up.png` (rows same size as default, title 77 % larger), `shots/phone-large-text/changes.png`, `shots/phone-large-text/file.png`, `shots/phone-large-text/diagnostics.png` (machine name "studio" is now smaller than its subtitle "Pulsar 2.1.0 · checked 22s ago"), `shots/phone-large-text/pr.png` (description body small, "DESCRIPTION" label and chips large), `shots/phone-large-text/usage.png` (segment labels stay small inside taller pills), `shots/phone-large-text/broadcast-results.png` (button label small); `web/src/features/catch-up/catch-up.css:33-51,75,86` and `web/src/features/catch-up/CatchUp.tsx:286-371` (`text-[15px]`, `text-[14px]`, `text-[13px]`), `web/src/changes/ChangesPage.tsx:61-76` (`text-[12.5px]`), `web/src/features/prreview/ReviewPhone.tsx:145,152,173` (`text-[13px]`, `text-[12.5px]`), `web/src/mobile-ui/ui.css:411,431` (sheet title 17px)
- Problem: `web/DESIGN.md:187-189` says every phone size is in rem and follows the user's text size. Nav bars, titles and token-based text do. Konsta list row titles, the Catch up feed, the Changes list, PR body text and several buttons use px and stay fixed. At Larger Text the page looks broken: big titles over small content, and in Diagnostics the secondary line is bigger than the primary line.
- Fix: Replace px font sizes in the listed files with the phone tokens (`--ds-text-body`, `--ds-text-secondary`, `--ds-text-footnote`, `--ds-text-caption`). Set the Konsta list title and segmented label size from tokens in `web/src/mobile-ui/konsta.css` / `ui.css`. Add a lint rule or e2e check that no phone text node has a px-defined size.
- Owner: design-system (Konsta theme, tokens) + feature:catch-up, feature:changes, feature:prreview
- Verify: Capture each route at 17 px and 23 px root; every text node's computed size must scale by 23/17 (script it in `capture.mjs`).

### PF-06: Catch up: "Mark all read" clears 1,300+ results with one tap, no confirm, no undo
- Screen: catch-up / phone / all
- Severity: P1 (data-loss class action; also a request storm)
- Evidence: `shots/phone-light/catch-up.png` ("Unread results 1,356", "Mark all read"); `web/src/features/catch-up/CatchUp.tsx:99-110` (`Promise.allSettled(items.map(saveRead))`), `web/src/features/catch-up/CatchUp.tsx:234-243`
- Problem: "Mark all read" sits in thumb reach of the title, next to the count. One tap sends one request per item (1,356 parallel requests on this fleet) and removes the whole list. There is no confirmation, no progress and no undo. If some fail, only the first failed item gets a retry banner. "Mark project read" has the same behaviour.
- Fix: Ask in an action sheet ("Mark 1,356 results read?") when the count is above a small threshold, or show an Undo toast for 5 s before sending. Add a batch endpoint or send in chunks, show progress ("Marking 400 of 1,356"), and report how many failed.
- Owner: feature:catch-up
- Verify: e2e: tap "Mark all read" with 50+ items, expect an action sheet or an Undo toast; network log shows chunked or batched requests.

### PF-07: Catch up is the desktop feed in a phone shell: double-height rows, no paging
- Screen: catch-up / phone / all
- Severity: P1
- Evidence: `shots/phone-light/catch-up.png`; `web/src/features/catch-up/Phone.tsx:14-18` (wraps the desktop `Feed`), `web/src/features/catch-up/CatchUp.tsx:327-396` (all items mapped, each with a two-button footer), `web/src/features/catch-up/CatchUp.tsx:266-281` (native `<select>`), `web/src/features/catch-up/catch-up.css:111-120`
- Problem: Each result is a card row plus a full-width "Review turn | Mark read" footer, so one result takes about 130-180 px. Two results fill the screen; 1,356 are rendered at once with no paging or virtual list. The row tap ("open conversation") and "Review turn" go to two different places, and the difference is not explained. The project filter is a bare native select showing "All projects (76)". The green dot before "Unread results" is a status shape with no meaning (`CatchUp.tsx:228`).
- Fix: Phone-specific list: a two-line row (name + time, summary, machine) in an inset grouped list, swipe left for "Mark read", tap opens the turn review (one destination). Collapse projects to headers with counts and "Show all 338". Page or virtualise the list. Replace the select with a filter chip that opens a sheet. Remove the decorative dot.
- Owner: feature:catch-up
- Verify: Screenshot `catch-up`: at least 5 results visible in 629 px. DOM row count stays under about 100 with 1,356 items.

### PF-08: Groups list: zero groups shows "No groups match this filter." and no way to create one
- Screen: rooms / phone / all (state reviewed from code)
- Severity: P1
- Evidence: `web/src/features/rooms/RoomWorkspace.tsx:125-141` (same text for "no groups at all" and "filter has no match"; the create button needs `onCreate`), `web/src/features/rooms/RoomsPhone.tsx:131-137` (no `onCreate` passed)
- Problem: A new user with no groups sees "No groups match this filter." although no filter is set. The page does not say what a group is. The only way to create one is the "+" icon in the nav bar, far from the thumb. The error state is a bare `ds-alert` paragraph with the raw error string and no retry (`RoomWorkspace.tsx:119-124`).
- Fix: Split the two states in `RoomListPane`. Zero data: icon, "No groups yet", one line on what groups do, and a filled "New group" button. Filter miss: "No groups match this filter" + "Show all". Error: sentence + "Try again" button. Pass `onCreate` from `RoomsPhone.tsx`.
- Owner: feature:rooms
- Verify: e2e with an empty rooms API: text "No groups yet" and a "New group" button are visible.

### PF-09: Group page: one-tap destructive actions, and the Archive button is a folder icon
- Screen: room / phone / all
- Severity: P1
- Evidence: `shots/phone-light/room.png` (folder icon top right, "Clear" in the goal card); `web/src/features/rooms/RoomsPhone.tsx:35-51,63-77` (folder icon = archive, immediate; toast `Archived room:${slug}`), `web/src/features/rooms/RoomWorkspace.tsx:763-772` ("Clear" calls `saveGoal(null)` at once), `web/src/features/rooms/RoomWorkspace.tsx:396-402` (18 px "x" removes a member at once)
- Problem: The folder icon in the nav bar means "project" on Home and "folder" in Files. Here one tap archives the group with no confirmation. "Clear" deletes the shared goal at once. The small "x" on a member removes the member at once. None of the three has undo. The toast shows the raw address "Archived room:swarm-auth-migration".
- Fix: Replace the nav button with a "…" menu (`mobile-ui/Menu.tsx`) holding "Archive group" (archive-box icon), "Edit goal", "Clear goal". Confirm archive, clear and remove-member in an action sheet, or give each an Undo toast. Toast copy: "Archived Auth Migration Swarm".
- Owner: feature:rooms
- Verify: e2e: tap the nav action, expect a menu; "Archive group" shows a confirm sheet or an Undo toast; toast text has no "room:".

### PF-10: Amber is used for many things that are not "needs you"
- Screen: rooms, room, hosted, file, diagnostics / phone / light, dark
- Severity: P1 (regression against the project rule; weakens the one signal that matters)
- Evidence: `shots/phone-light/rooms.png` ("Mentions only" badge, "Request review" eye icon), `shots/phone-light/room.png` (pinned message card, "Pinned briefs (2)", orange Unpin button), `shots/phone-light/hosted.png` (error banner), `shots/phone-light/file.png` (folder icons), `shots/phone-light/diagnostics.png` ("4 Notes", "1 note", version banner); `web/src/features/rooms/RoomWorkspace.tsx:157-161` (`swarm: "ds-tone-accent"`), `web/src/features/rooms/rooms.css:54-67,100-102`, `web/src/features/hosted/hosted.css:23-25` (`--ds-needs-text` on `--ds-needs-soft` for a load error), `web/src/features/hosted/HostedView.tsx:419-421`, `web/src/features/hosted/HostedAction.tsx:305` (form submit button in accent amber), `web/src/features/files/files.css:45-49`, `web/src/features/diagnostics/diagnostics.css:29-30,52-53` (`--ds-needs-text` for notes)
- Problem: `web/DESIGN.md:153-154` says only needs-you is amber and red means failure. On these pages amber means: a group type, a pinned message, a folder, a diagnostics note, and a failed request. On the Groups list the amber "Mentions only" badge looks like an Inbox alert.
- Fix: Group kind badges: neutral or `ds-tone-primary` / `ds-tone-peer`. Pinned: neutral surface with a pin glyph. Folder icons: `--ds-text-2` or `--ds-primary`. Hosted error: `--ds-danger-text` on `--ds-danger-soft`. Diagnostics notes need a decision: either a separate "caution" token that is not the needs-you amber, or neutral with the "!" shape.
- Owner: design-system (decide the caution token) + feature:rooms, feature:hosted, feature:files, feature:diagnostics
- Verify: Grep for `ds-accent`, `ds-needs`, `ds-tone-accent` in these features: only needs-you uses remain. Screenshots of the five routes show no amber without a needs-you meaning.

### PF-11: Group pages have hard-coded hit targets below 44 pt
- Screen: rooms, room / phone / all
- Severity: P1
- Evidence: `web/src/features/rooms/rooms.css:211-229` (`min-height: 38px` for goal buttons, roster buttons, message actions, composer buttons; `min-width: 32px` for remove-member), `web/src/features/rooms/RoomWorkspace.tsx:657-658` (mention chips `min-h-[26px]`), `web/src/features/rooms/RoomWorkspace.tsx:1017` (clear-reply button 22 x 22), `web/src/features/rooms/rooms.css:119,128-135` (filter tabs 40 px, "Show archived" label 36 px with an 18 px box), `web/src/features/rooms/rooms.css:236-239` (19 px checkbox); metrics `phone-light/room.small` lists nine controls
- Problem: The phone rule is 44 pt (`--ds-hit`, `web/DESIGN.md:53-54,214`). This page writes 38, 32, 26 and 22 px by hand. Reply and Unpin sit side by side at 38 px, next to each other, where a miss pins or unpins a brief for every agent.
- Fix: Use `min-height: var(--ds-hit)` and `min-width: var(--ds-hit)` in the `.rooms-workspace.is-mobile` block; make mention chips 44 px tall touch areas (visual pill may stay smaller with padding); make the clear-reply button 44 x 44.
- Owner: feature:rooms
- Verify: Metrics `small` count for `rooms` and `room` is 0 at a 17 px root.

### PF-12: Tasks page: raw ids and slugs everywhere, and the forms ask the user to type them
- Screen: flightdeck / phone / all
- Severity: P1
- Evidence: `shots/phone-light/flightdeck.png` ("t_docs", "Depends on t_verify", "Group · swarm-auth-migration", "P0"); `web/src/features/rooms/LanesTab.tsx:441-442` (task id beside the title), `:456-459` (dependency shown as id), `:326` (group slug, not the group title), `:450` (`P{priority}`), `:227,241` (success messages "Added task to <slug>", "t_docs -> complete", shown as toasts by `web/src/features/rooms/FlightDeckBody.tsx:37`), `:72-88` (form fields "Slug" (required) and "Dependencies (comma-separated task IDs)")
- Problem: The user sees internal ids instead of names: the dependency is "t_verify", not "Verify refresh". The toast after "Done" reads "t_docs -> complete". To create a list on a phone the user must invent a slug; to add a dependency the user must remember and type task ids with commas. "P0" has no legend (0 is high or low?).
- Fix: Show dependency titles ("After: Verify refresh"), the group title, and "Priority 0 (highest)" or drop it. Generate the slug from the title. Replace the dependency text field with a multi-select sheet of the list's tasks. Toast copy: "Marked "Update security runbook" done".
- Owner: feature:rooms (flight deck)
- Verify: `expectCleanCopy(page, "flightdeck")` from `web/e2e/copy.ts` passes (no raw ids). The New list form has no "Slug" field.

### PF-13: Tasks page is a desktop master-detail stacked in one column
- Screen: flightdeck / phone / all
- Severity: P1
- Evidence: `shots/phone-light/flightdeck.png`, `shots/phone-large-text/flightdeck.png`; `web/src/features/rooms/FlightDeckBody.tsx:148,177-199` ("Task lists" + Refresh row), `web/src/features/rooms/LanesTab.tsx:246-256` (hint + "New list"), `:306-352` (list cards), `:354-389` (selected list detail under the cards, with "Open group" and "Add task")
- Problem: Before the first task the user passes: large title "Tasks", a second title "Task lists", a "Refresh" button alone on a row, a hint line with a filled "New list" button, the selected list card, then the same list title again with "Open group" and a second filled button "Add task". Two filled primary buttons compete. The list title "Auth Migration Rollout" shows twice, 60 px apart. With 20 lists the detail is far below the fold and nothing tells the user that a tap on a card changed content further down. "Open group" is jammed between the list title and the goal text with no spacing. Tasks "Done" and "Cancel" act at once; "Cancel" has no confirmation (`LanesTab.tsx:234-242`), and the status word shows twice ("PENDING (1)" header and a "Pending" pill on each task, `:429-444`).
- Fix: Phone flow: list of task lists (inset grouped rows with progress) -> push a detail page per list with "Add task" in the nav bar or a bottom bar. Replace Refresh with pull-to-refresh. Put "New list" as "+" in the nav bar, like Groups. Drop the per-task status pill inside a status section. Confirm "Cancel task".
- Owner: feature:rooms (flight deck)
- Verify: Screenshot `flightdeck`: first task list row starts within 150 px of the title; one filled button at most. e2e: tap a list, expect a pushed page with a back button.

### PF-14: New agent: the Start action is an unlabeled arrow that also starts an agent with no message
- Screen: new / phone / all
- Severity: P1
- Evidence: `shots/phone-light/new.png` (blue arrow enabled with an empty field); `web/src/features/launch/Draft.tsx:789-799` (`aria-label="Start agent"`, disabled only by `draftWhy`), `:1142-1156` (the desktop hint "Start" / "Start without a message" is not shown on phone), `:1112` (placeholder "Ask anything")
- Problem: The page looks like a chat composer: "Ask anything" and a send arrow. The arrow is active with an empty field. One tap starts a real agent process on the selected machine, possibly in a new worktree. Nothing on the phone says "Start", or that an empty start is allowed. This also carries the known square send button (brief item 4) to a second page.
- Fix: On phone show a labeled primary button "Start agent" (capsule, full width or right of the field) and, when the field is empty, the helper "Starts without a first message". Keep the arrow only when there is text, or disable empty starts on phone.
- Owner: feature:launch
- Verify: Screenshot `new`: a control with visible text "Start" exists. e2e: with empty text, either the control is disabled or a helper text is visible.

### PF-15: New agent: "Sensitive" looks like an option but switches mode and throws away the draft
- Screen: new / phone / all
- Severity: P1
- Evidence: `shots/phone-light/new.png` (chip row: "Claude Code v", "Current checkout v", "Sensitive", "[ ] Share session", "From issue…"); `web/src/features/launch/Draft.tsx:714-725` (`removeStorage(draftStorageKey…); setSensitive(true)`), `:726-735` (native checkbox inside a chip), `:763-771`
- Problem: Five chips in one row use four different interaction types with the same look: two pickers, one mode switch, one checkbox, one disclosure. "Sensitive" has no explanation; a tap deletes the saved draft and replaces the page. "Share session" does not say with whom. The chips are centred while every other control on the page is left-aligned.
- Fix: Turn the options into an inset grouped list under the target card: "Harness  Claude Code >", "Workspace  Current checkout >", "Share session [switch]" with a footer line, "Start from issue >", and "Sensitive session >" with a one-line description, opening as a pushed page that keeps the draft or warns before discarding.
- Owner: feature:launch
- Verify: Screenshot `new`: options are rows with labels and values; e2e: type a prompt, open Sensitive, go back: the prompt is still there or a warning was shown.

### PF-16: New agent: type scale and layout break; at Larger Text the target card is hidden
- Screen: new / phone / all, worst at large text
- Severity: P1
- Evidence: `shots/phone-light/new.png` ("Project" / "Machine" in about 22 px light type, larger than the nav title and the profile names; 60 px empty band above the card), `shots/phone-large-text/new.png` (Project/Machine card scrolled under the nav bar; chips one per line and cut off by the composer; "From issue…" not visible); `web/src/features/launch/launch.css:109-124,296-309`
- Problem: The label "Project" is the largest text on the page, with a desktop hero look, while the profile cards under it use small type and untinted black harness glyphs (Home uses tinted avatar tiles for the same harnesses). At Larger Text the most important choice (which project, which machine) is out of view when the page opens, and the option chips collide with the composer.
- Fix: Remove `text-[22px]` for `.ld-phone .ld-headline` and use `--ds-text-body` rows (label left in `--ds-text`, value right in `--ds-link`). Use `AgentAvatar` for profile rows. Remove the top band (`pt-8`). Make `.ld-body` scroll from the top and add bottom padding equal to the composer height.
- Owner: feature:launch
- Verify: Screenshot `new` at 23 px root: the Project/Machine card is fully visible below the nav bar on load; no chip is clipped by the composer.

### PF-17: Hosted agents: the failed-load state does not say that anything failed
- Screen: hosted / phone / all
- Severity: P1
- Evidence: `shots/phone-light/hosted.png`, `shots/phone-dark/hosted.png` (the mock API returned 404, so this is the real error state); `web/src/features/hosted/HostedView.tsx:374-380` ("Refresh to load hosted agents again."), `:343-355` (native select), `web/src/features/hosted/hosted.css:23-25,30-40`
- Problem: The page shows a search field, a provider filter, a Refresh button and an amber strip "Refresh to load hosted agents again." It does not say the load failed or why, and the strip has no button. The search field and the filter stay active with nothing to search. The native select ignores the CSS height in Safari, so it is about half the height of the Refresh button beside it and looks unstyled. The page never explains what a hosted agent is. When no provider is connected, each provider card says "No live connection · 0 tasks" and "No task list available." with no next step (`HostedView.tsx:428-433,458-465`).
- Fix: Error block in the content area: "Couldn't load hosted agents" + reason if known + "Try again" button (danger tone, not amber). Hide or disable search and filter until data exists. Replace the select with a filter chip that opens an action sheet (`mobile-ui/ActionsSheet.tsx`). For a provider with no connection, say what to do ("Connect <provider> on a machine" + link to Settings > Integrations) in place of "No task list available."
- Owner: feature:hosted
- Verify: Screenshot `hosted` with the API blocked: a sentence with "Couldn't load" and a "Try again" button; no enabled search field.

### PF-18: Broadcast results: "unavailable" is a dead end with a retry that cannot work
- Screen: broadcast-results / phone / all
- Severity: P1
- Evidence: `shots/phone-light/broadcast-results.png`, `shots/phone-large-text/broadcast-results.png` (title cut to "Broadcast re…"); `web/src/features/broadcast-results/Results.tsx:48-63` (for `not_found`: "This broadcast is unavailable." + "Retry loading receipts"), `web/src/features/broadcast-results/Phone.tsx:7`
- Problem: When the broadcast does not exist, the page shows one sentence and a grey desktop button (`d-btn`, 26 px tall in the metrics) that retries a request that will fail again. There is no reason (expired? deleted?) and no next step such as "Message agents". Three nouns name one thing: "results" (title), "receipts" (button), "recipients" (list). At Larger Text the large title is cut off.
- Fix: For `not_found`: icon + "This broadcast is no longer available" + one line why + a primary "New broadcast" button; no retry. For other errors: "Couldn't load results" + "Try again" (44 pt button from the phone kit). Pick one noun ("results"). Let the large title wrap to two lines or shorten it to "Results".
- Owner: feature:broadcast-results
- Verify: Screenshot `broadcast-results` (not found): no "Retry" control; a way forward exists. At 23 px root the title is not cut.

### PF-19: PR page: weak loading and error states, and a confusing stat row
- Screen: pr / phone / all
- Severity: P1
- Evidence: `shots/phone-light/pr.png`, `shots/phone-large-text/pr.png`; `web/src/features/prreview/Review.tsx:189-194` ("Loading…", "Couldn't read this PR."), `web/src/features/prreview/ReviewPhone.tsx:254-260` (shown as 13 px grey text, no retry, "This agent is gone." with no action), `web/src/features/prreview/Review.tsx:222-237` (stat list), `web/src/features/prreview/ReviewPhone.tsx:116-118`
- Problem: Loading is the bare word "Loading…" in 13 px text, against the skeleton rule. A failed load is one sentence with no retry. On the loaded page: "#1402" shows in the nav title and again after the PR title; the external-link icon falls alone onto its own line; the three stat tiles look the same but "4 files" and "1 failing" are underlined links and "2 open threads" is not tappable; "Submit review" is the largest control and sits above all content, before the user has read a file ("0 of 4 files reviewed").
- Fix: Use `ContentSkeleton` shaped like the PR head. Error: sentence + "Try again". Drop "#1402" from the body title, keep the link icon inline with the title (`white-space: nowrap` on the last word + icon). Make the three stats one segmented summary or three real buttons without underlines (threads opens Files filtered to threads). Move "Submit review" to a sticky bottom bar.
- Owner: feature:prreview
- Verify: Capture `pr` with the API delayed (the `slow` mode in `capture.mjs` exists only for Home today; add it for this route): a skeleton shows. e2e: every `.prv-stats li` is a button or none is. "Submit review" is in the bottom 25 % of the viewport.

### PF-20: Hand off: the destination picker is a search field that filters a closed native select
- Screen: handoff / phone / all (lower part reviewed from code; the screenshot shows the top)
- Severity: P1
- Evidence: `shots/phone-light/handoff.png`; `web/src/features/handoff/Handoff.tsx:299-327` (search input, then `<select>` with options "name · harness · machine · Original worktree · Limit reached"), `:328-335` ("Load more sessions"), `:336-349` (raw `cwd`, bare paragraphs), `:350-365` ("Send reviewed handoff" disabled with no reason), `:406` (`<p role="alert">{error}</p>`)
- Problem: The one job of this page is "pick who takes over and send". The primary button is at the very bottom, after a long editable text and a second card, and is disabled until a target is chosen, with no hint why. To choose, the user types in "Find a destination" and nothing visible changes, because the results only change the options inside a closed select. Each option is a long dotted string that a 375 px picker cuts. On a 3,000-agent fleet the user must also tap "Load more sessions". The instruction text shows raw ids ("agent:studio/claude:a8da2c36") in the first screen. "Copy instructions" is a full-width button of the same weight as a primary action.
- Fix: Replace search + select with one row "Destination  Choose >" that opens a searchable sheet (reuse `features/launch/Picker.tsx` or the Search list rows: avatar, name, machine, "Original worktree" / "Limit reached" badges). Put "Send handoff" in a sticky bottom bar with the reason when disabled ("Choose a destination"). Collapse the instruction text to 4 lines with "Edit". Make "Copy instructions" a text button.
- Owner: feature:handoff
- Verify: e2e: type in the destination search, expect visible result rows; the Send button is visible without scrolling; a disabled Send shows a reason.

---

## P2

### PF-21: Catch up: four nouns for one object, and the title differs from desktop
- Screen: catch-up / phone
- Severity: P2
- Evidence: `web/src/features/catch-up/Phone.tsx:15` ("Catch up"), `web/src/features/catch-up/CatchUp.tsx:194` (desktop h1 "Inbox"), `:229` ("Unread results"), `:207,220` ("updates"), `:287-290,383` ("turns", "Review turn"), `:405-413` ("conversations")
- Problem: The same items are called results, updates, turns and conversations on one page. The desktop calls the page "Inbox", while on the phone "Inbox" is a different tab.
- Fix: Pick "updates" (or "results") and use it in the heading, empty states, errors and buttons. Align the page name across platforms.
- Owner: feature:catch-up
- Verify: `expectCleanCopy` plus a grep: one noun in `CatchUp.tsx` and `TurnReview.tsx`.

### PF-22: Turn review (state not captured): duplicate back button and actions at the end of a long page
- Screen: catch-up-agent (turn review) / phone
- Severity: P2
- Evidence: `web/src/features/catch-up/TurnReview.tsx:198-201` ("Back to Catch up" `d-btn sm ghost` inside a page whose nav bar already has Back, `web/src/features/catch-up/Phone.tsx:10`), `web/src/features/catch-up/TurnReview.tsx:151-166` ("Open result", "Draft follow-up", "Mark read" after the diff and evidence), `web/src/features/catch-up/TurnReview.tsx:117-126` (px type)
- Problem: Two back controls on one screen. The three actions come after the full diff, so on a long turn the user must scroll to the end to mark it read. They use small desktop buttons.
- Fix: Hide the in-page back button when `showHeader` is false (phone). Put the three actions in a sticky bottom bar with "Draft follow-up" as the primary.
- Owner: feature:catch-up
- Verify: Screenshot of `#/catch-up/<id>?at=<ts>` on phone: one back control; actions visible without scrolling.

### PF-23: Groups list: orphan shortcut tile, custom filter bar, raw checkbox
- Screen: rooms / phone / all
- Severity: P2
- Evidence: `shots/phone-light/rooms.png`, `shots/phone-dark/rooms.png`, `shots/phone-large-text/rooms.png`; `web/src/features/rooms/rooms.css:75-91` (3-column grid), `web/src/features/rooms/RoomWorkspace.tsx:72-79` (the "create" tile is filtered out on phone, one tile is left), `web/src/features/rooms/rooms.css:104-136`, `web/src/features/rooms/RoomWorkspace.tsx:252-260`
- Problem: "Request review" is a lone tile that takes one third of a row and leaves the rest empty; it looks like a card, not a button. The filter is a hand-made segmented control (radius 14/11, a fourth style in the app). In dark mode the selected thumb is darker than the track, the opposite of Usage and PR. At Larger Text it wraps and "Discussions" drops to a second row. "Show archived" is a browser checkbox, where the phone system uses a switch or a filter option. The label "Mentions only" names a notification rule while "Reviews" and "Discussions" name a kind.
- Fix: Move "Request review" into the "+" menu ("New group", "Request review"). Use `PhoneSegmented` for the kind filter (or a filter chip + sheet when labels do not fit) and put "Show archived" inside it. Rename "Mentions only" to the kind name ("Swarms").
- Owner: feature:rooms
- Verify: Screenshot `rooms` in dark: selected segment is lighter than the track; at 23 px root the filter stays on one row.

### PF-24: Group, Room and Board name the same object
- Screen: rooms, room, flightdeck / phone
- Severity: P2
- Evidence: `web/src/features/rooms/RoomsPhone.tsx:104` (title "Groups"), `:57` (subtitle `room:${arg}`), `:42-43,66` ("Restored room:", "Archive room"), `web/src/features/rooms/RoomWorkspace.tsx:751` ("No shared goal set for this board yet."), `:717,1030` ("Room goal", "Room message"), `:114` ("Loading rooms"); `shots/phone-light/room.png` (subtitle "room:swarm-auth-migration")
- Problem: The visible title says Groups, the subtitle and toasts say room, the empty goal says board, VoiceOver hears "Room message". The subtitle shows an internal address under every group title.
- Fix: Use "group" in all visible and accessible strings. Replace the subtitle with useful facts ("4 members · mentions only") and move the address to a "Copy address" menu item.
- Owner: feature:rooms
- Verify: Grep `rooms/*.tsx` for user-visible "room" and "board": none. Screenshot `room`: no "room:" text.

### PF-25: Agent names in monospace in the mention chips
- Screen: room / phone / all
- Severity: P2
- Evidence: `shots/phone-light/room.png` (chips "@all", "@apparish-auth"); `web/src/features/rooms/RoomWorkspace.tsx:657-658` (`font-mono`), `:909` (`#seq` in mono)
- Problem: `web/DESIGN.md:51` keeps monospace for code, paths and commands. Agent names are sans everywhere else on the page (message header, members).
- Fix: Remove `font-mono` from `mentionBtnCls` and the sequence number.
- Owner: feature:rooms
- Verify: Screenshot `room`: chips use the sans face.

### PF-26: Usage: the source line reads as a contradiction, the info button is 18 px, the legend is far away
- Screen: usage / phone / all
- Severity: P2
- Evidence: `shots/phone-light/usage.png` ("$245.62" then "35 sessions · API estimate · Cost unavailable · Local inference"); `web/src/features/usage/UsageView.tsx:135-142`, `:506-515` (button `p-0.5` around a 14 px icon), `web/src/features/usage/UsagePhone.tsx:288-324` (chart, then filters, then limits, then the "By harness" list that explains the line colours)
- Problem: Under a dollar total the line says "Cost unavailable". It is a list of price sources, but it reads as a status. The only help is an "i" icon with an 18 x 18 px target. The chart shows three lines (one clear, two flat on the baseline) with no legend; the colour key is two sections lower.
- Fix: Reword: "35 sessions · some usage has no price" with the whole line as the tap target (44 pt) opening the explanation. Add a compact legend under the chart title.
- Owner: feature:usage
- Verify: Metrics `small` for `usage` is 0. Screenshot shows a legend inside the chart card.

### PF-27: Diagnostics does not scale to a fleet
- Screen: diagnostics / phone / all
- Severity: P2
- Evidence: `shots/phone-light/diagnostics.png`; `web/src/features/diagnostics/PhoneView.tsx:216-228` (summary list, then one full section per machine), `web/src/features/diagnostics/parts.tsx:261-262` (one "Upgrade pulsar on <name>." sentence per machine in the banner)
- Problem: With 4 machines the page works. With 200 machines it is a 200-row summary followed by 200 sections, with no "problems only" filter and no search. The version banner becomes a wall of up to 200 sentences. The row icon is always a grey glyph in a grey circle; only the word on the right has colour, so the problem row does not stand out when scanning the left edge.
- Fix: Sort and group: "Problems (1)", "Notes (1)", "No report (2)", "Healthy (collapsed)". Push a machine page on tap, not an in-page scroll. Banner: "3 machines run an older Pulsar. Show" -> list. Tint the leading glyph with the row's tone.
- Owner: feature:diagnostics
- Verify: Capture with the 200-machine mock: the first problem is visible without scrolling; banner height <= 3 lines.

### PF-28: Files: two exits, a repeated title, an unexplained number
- Screen: file / phone / all
- Severity: P2
- Evidence: `shots/phone-light/file.png`; `web/src/features/files/FilesPhone.tsx:157-166` (title = folder name, `end={<CloseFileViewer/>}`), `:170-176` (breadcrumb repeats it), `web/src/features/files/files.css:3-8` (crumb padding 2 px 4 px; 60 x 21 in the metrics), `web/src/features/files/FilesPhone.tsx:41-46,60-65` (Konsta `small` buttons), `web/src/features/files/files.css:71-76` (phone buttons and the go-to-line input set to 40 px by hand)
- Problem: The nav bar has "< Agents" and "x". Both leave, to different places, and nothing says which. At the root the title "apparish" is followed by the breadcrumb "apparish". The grey "7" at the right of the filter field is a count with no label (the Inbox filter field has the same bare "26", `shots/phone-light/needs.png`, so this is a shared search-field pattern). Breadcrumb segments are 21 px tall touch targets. `.env.local` sits in the list with no "may hold secrets" mark until it is opened.
- Fix: Keep Back only (pop one folder; long-press for the path), or keep "x" as "Done" text. Hide the breadcrumb at the root and show the full path as the nav subtitle. Change "7" to "7 items" under the list, or remove it. Make crumbs 44 pt tall. Add a lock glyph to secret-like files.
- Owner: feature:files
- Verify: Screenshot `file`: one exit control, no duplicate name. Metrics `small` = 0.

### PF-29: Changes uses its own header, surface and row style
- Screen: changes / phone / all
- Severity: P2
- Evidence: `shots/phone-light/changes.png` vs `shots/phone-light/pr.png` and `shots/phone-light/file.png`; `web/src/changes/ChangesPage.tsx:231-240` (`AgentBar` + `IonContent className="p-plain"`), `:66-81` (12.5 px mono summary line), `:184-202` (review buttons `px-3 py-1.5`, about 30 px tall), `:88,154` (`q.errorText` shown as is)
- Problem: Changes, PR and Files are three views of the same agent's work, opened from the same place. PR and Files use the grouped background, a centred title and inset cards. Changes uses a white/plain background, a title left-aligned against the back label, a hairline under the bar, and edge-to-edge rows. Status is the raw git letter (M, A, D, R, ?) in colour. "Mark reviewed" and "Next unreviewed file" on the file page are below 44 pt.
- Fix: Use `PageShell` with `subtitle` (as PR does) and the grouped list surface. Add an accessible name and a legend for status letters, or use words on phone ("Modified"). Use phone-kit buttons for the review actions, in a bottom bar.
- Owner: feature:changes
- Verify: Screenshots `changes` and `pr` side by side: same bar layout and background. Metrics `small` = 0 on the file diff page.

### PF-30: Broadcast results, loaded state (from code): a desktop table with browser checkboxes
- Screen: broadcast-results / phone (state not captured: the mock id returned 404)
- Severity: P2
- Evidence: `web/src/features/broadcast-results/Results.tsx:79-92` ("Recipients · N", `ds-btn` toggle "Replies only", "N loaded · M with replies"), `:96-127` (label rows with native checkboxes), `:129-142` ("Load more recipients"), `:143-160` (footer appears only after a selection)
- Problem: The purpose of the page (read replies, then follow up) has no visible primary action until the user finds and ticks a small checkbox. "N loaded" is implementation language. With 500 recipients the user taps "Load more" many times.
- Fix: Inset grouped rows (avatar, name, machine, delivery word, reply preview). A "Select" mode in the nav bar for multi-select, and a "Follow up with all who replied" primary button. Segmented "All | Replies". Infinite scroll.
- Owner: feature:broadcast-results
- Verify: Capture with a valid broadcast id: a primary action is visible with no selection.

### PF-31: Nav bars and titles are not one system
- Screen: all routes in scope vs `home`, `needs`, `settings`, `agent` / phone
- Severity: P2 (consistency)
- Evidence: large title: `shots/phone-light/catch-up.png`, `rooms.png`, `flightdeck.png`, `usage.png`, `broadcast-results.png`, `handoff.png`; inline centred title: `diagnostics.png`, `new.png`, `hosted.png`, `file.png`; inline title + subtitle: `room.png`, `pr.png`; left-aligned title + subtitle: `changes.png`; back chevron with no label: `shots/phone-light/agent.png`; `web/src/mobile-ui/PageShell.tsx:35` (`large = true` default, each page chooses), `web/src/features/hosted/register.tsx:24`, `web/src/features/launch/DraftPhone.tsx:10`, `web/src/features/diagnostics/PhoneView.tsx:237`
- Problem: Sibling pages opened from the same chip row on Home ("Groups", "Tasks", "Hosted") do not match: two have a large title, one has a small centred title. Usage (large) and Diagnostics (inline) are both report pages. The route `rooms` is titled "Groups" and `flightdeck` is titled "Tasks". Content gutters differ too: 16 px on Catch up and Diagnostics, 12 px (rem) on Groups, Tasks, Hosted and Hand off, so the large title does not line up with the content under it (`shots/phone-light/flightdeck.png`: title at x=49, "Task lists" at x=30).
- Fix: Rule in `PageShell`: top-level destinations (opened from Home) use a large title; pushed detail pages use an inline title with an optional subtitle. One gutter token (`--ds-gutter`, 16 px) for all pages.
- Owner: shell-phone
- Verify: Screenshot grid of all routes: titles of the same level share one style and one left edge.

### PF-32: Section headers come in six styles
- Screen: catch-up, flightdeck, diagnostics, pr, handoff, usage vs home / phone
- Severity: P2
- Evidence: `shots/phone-light/catch-up.png` (18 px bold + green dot + count pill; project row with folder icon), `flightdeck.png` ("Task lists" bold black; "PENDING (1)" caps), `diagnostics.png` ("Machines" grey title-size), `pr.png` ("DESCRIPTION" caps inside the card), `handoff.png` ("Destination" bold inside the card, "FROM" caps), `home.png` ("MACHINES" caps above the card); `web/src/features/catch-up/catch-up.css:33-37`, `web/src/features/rooms/FlightDeckBody.tsx:148`
- Problem: The user cannot learn one pattern for "this is a section". This extends known issue 2 (Home) to the feature pages.
- Fix: One phone section header: the `title` prop of `GroupedList` (`web/src/mobile-ui/GroupedList.tsx:23`, Konsta `BlockTitle`), used above cards on every page; counts as a trailing neutral badge.
- Owner: shell-phone / design-system
- Verify: Grep: feature pages use the shared header; screenshot grid shows one style.

### PF-33: Filters, segmented controls, buttons, toggles and times: two or more looks for the same thing
- Screen: all routes in scope / phone
- Severity: P2
- Evidence:
  - Segmented/filter: Konsta capsule (`usage.png`, `pr.png`, `changes.png`; `web/src/mobile-ui/SegmentedControl.tsx:29-32`); hand-made grid (`rooms.png`; `web/src/features/rooms/rooms.css:104-127`); desktop `d-seg` (`web/src/features/catch-up/CatchUp.tsx:249-264`); `fd-tab` (`web/src/features/rooms/FlightDeckBody.tsx:150-175`); native `<select>` as a filter (`catch-up.png`, `hosted.png`). The Inbox uses a fifth look: a rounded-rectangle control "Requests (26) | Updates" (`shots/phone-light/needs.png`). `web/DESIGN.md:229` asks for radius 9 with a 7 thumb; the shared `PhoneSegmented` is a full capsule.
  - Buttons: `ds-btn` rounded rectangles (`room.png`, `flightdeck.png`), `d-btn` grey (`broadcast-results.png`, `handoff.png` "Copy instructions"), Konsta capsule (`pr.png` "Submit review", `file.png` "Copy path"), `hosted-button` (`hosted.png`), text links (`catch-up.png`). Filled primaries are capsule on PR, rounded rectangle on Tasks, square on New agent.
  - On/off: browser checkbox in `rooms.png` ("Show archived"), `room.png` ("Pin as brief"), `new.png` ("Share session"), broadcast rows; Settings uses an iOS switch for the same kind of choice ("Show inactive subagents", `shots/phone-light/settings.png`; `ToggleRow` in `web/src/mobile-ui/rows.tsx:72`).
  - Relative time: "41m" (`catch-up.png`; `web/src/lib/format.ts:109`), "8 min ago" / "1 h ago" (`rooms.png`; `web/src/lib/format.ts:53`), "22s ago" (`diagnostics.png`), "Nov 19" (`pr.png`).
  - Cards: radius and border differ between Catch up (`d-card`), Groups (`ds-card`), Tasks (`fd-card`, with a blue selected state), Usage/Diagnostics/Files (Konsta inset, large radius), Hand off.
- Problem: Each feature brought its desktop primitives into the phone shell, so the phone app is five small design systems side by side.
- Fix: A short phone kit contract in `web/DESIGN.md`: `PhoneSegmented` for 2-4 choices, filter chip + sheet for more, phone button variants (filled capsule, tinted, plain, destructive) in `mobile-ui`, `ToggleRow` for on/off, one `ago()` format, one card (inset grouped, radius 12). Then migrate the features in this list.
- Owner: design-system + shell-phone
- Verify: Grep: no `d-btn`, `d-seg`, `ds-btn is-sm`, `<select` or `type="checkbox"` inside phone-rendered feature components; screenshot grid.

### PF-34: Pages reuse desktop loading and error blocks: generic skeletons, bare alerts, no retry
- Screen: rooms, room, flightdeck, hosted, changes, handoff / phone (from code)
- Severity: P2
- Evidence: `web/src/features/rooms/RoomsPhone.tsx:80-87` (`ds-alert` with `data.detailError`), `web/src/features/rooms/RoomWorkspace.tsx:119-124`, `:1045-1049` (`sendError`), `web/src/features/rooms/FlightDeckBody.tsx:202-207` ("Could not load tasks. Use Refresh to retry." while the Refresh button is in another row), `web/src/features/handoff/Handoff.tsx:406`, `web/src/changes/ChangesPage.tsx:87-89`, `web/src/components/ui/ContentSkeleton.tsx:7-27` (generic card/row shapes)
- Problem: `web/DESIGN.md:281-282` asks for skeletons shaped like the real row. These pages use one generic skeleton. Errors are one sentence, some with the server's text, and the retry control is somewhere else or missing. None of these pages has pull-to-refresh, although Home does.
- Fix: A shared phone `ErrorState` (icon, sentence, "Try again") and `EmptyState` in `mobile-ui`. Row-shaped skeletons per page. Pull-to-refresh in `PageShell` when a `onRefresh` prop is given.
- Owner: shell-phone + features
- Verify: Capture each route with the API blocked (the `offline` mode in `capture.mjs` exists only for Home today; extend it to these routes): an error block with a retry button is visible in the content area.

---

## Sheets opened from route pages (state not captured, reviewed from code)

### PF-35: Submit review sheet (state not captured): the verdict is a set of 13 px browser radios, and the disabled reason is a hover tooltip
- Screen: pr > "Submit review" sheet / phone
- Severity: P1 (the key decision of the page; the reason for a disabled button cannot be seen on touch)
- Evidence: `web/src/features/prreview/ReviewPhone.tsx:71-92` (sheet), `web/src/features/prreview/Review.tsx:869-905` (`type="radio"`, `text-[13px]`, hint in `text-xs`, own-PR reason in `title`), `:918-923` (`disabled` with `title="Write a summary first."`)
- Problem: Approve / Request changes / Comment are small native radio inputs with fixed 13 px labels, in a full-height sheet. "Submit review" is disabled until a summary exists for the two non-approve verdicts, and the only explanation is a `title` attribute, which a phone never shows. The same is true for "You can't approve or request changes on your own PR."
- Fix: Three large option rows (44 pt+, inset grouped list with a check mark, colour + icon per verdict) from the phone kit. Show the disabled reason as footnote text under the button ("Write a summary to request changes"). Use token type sizes.
- Owner: feature:prreview
- Verify: Capture the sheet (`#/pr/<id>` then tap "Submit review"): option rows are at least 44 px tall; with "Request changes" and an empty summary, a visible reason is on screen.

### PF-36: New group / Request review sheet (state not captured): asks for a slug and packs two settings into one select
- Screen: rooms > "+" sheet and "Request review" sheet / phone
- Severity: P2
- Evidence: `web/src/features/rooms/RoomsPhone.tsx:141-166`, `web/src/features/rooms/RoomModals.tsx:155-171` ("One reviewer" / "Panel" as two `ds-btn`, the selected one filled), `:191-205` ("Slug" field in monospace), `:207-219` (select "Audience and notifications" with options "All members · member discussion" and "Mentions only · visible to nonmembers")
- Problem: The sheet shows an editable "Slug" next to "Title"; a phone user does not need it. One select mixes who is notified and who can see the group, in two dotted option labels. The "One reviewer / Panel" switch is a fifth segmented style, built from two buttons where the filled one looks like the submit action.
- Fix: Hide the slug under "Advanced". Replace the select with two labelled rows ("Notify: all members / mentions only", "Visible to non-members" switch) or two radio rows with one-line explanations. Use `PhoneSegmented` for "One reviewer | Panel".
- Owner: feature:rooms
- Verify: Capture the sheet: no "Slug" field by default; the reviewer choice uses the shared segmented control.

---

## Features with no route (reviewed from code)

These features have no route in the capture set. All findings in this section are from JSX and CSS only (state not captured). Paths are relative to the repository root (`web/src/...`).

### PF-37: "Make sensitive" confirms with window.confirm
- Screen: sharing / agent page More menu → Sharing / phone / both
- Severity: P1
- Evidence: web/src/features/sharing/register.tsx:71-73, web/src/mobile/AgentPage.tsx:152-158
- Problem: The phone More menu calls `sharing.protect`, which opens a browser `window.confirm` for an action that closes the agent and removes its local archive. In an installed PWA this is a plain system box with no red button, and it can be suppressed.
- Fix: In `useSharing.protect`, replace `window.confirm` with `showActions` (lib/actions.ts): header "Make this agent sensitive?", the same body as subHeader, a destructive "Close and reopen as sensitive" button, and Cancel. Keep `window.confirm` off the phone path.
- Owner: feature:sharing
- Verify: e2e on the iPhone profile: tap More → Sharing… → Make sensitive, then assert `[data-testid="actions"]` is visible and no `dialog` event fires.

### PF-38: "Remove folder restriction" confirms with window.confirm
- Screen: launch / New agent → Sensitive / phone / both
- Severity: P1
- Evidence: web/src/features/launch/Sensitive.tsx:176-183
- Problem: The button uses `window.confirm("Allow ordinary sessions in this folder again?")`. This breaks the rule that destructive actions confirm in an iOS action sheet.
- Fix: Use `showActions` with a destructive "Remove restriction" button and Cancel when on the phone.
- Owner: feature:launch
- Verify: e2e: with harness kiro, tap "Remove folder restriction" and assert the actions sheet shows; no browser dialog.

### PF-39: Sensitive screen is unstyled and shows raw ids
- Screen: launch / New agent → Sensitive / phone / both
- Severity: P1
- Evidence: web/src/features/launch/Sensitive.tsx:107-118, :129, :134-150, :169, :190-197, :217, :221, :50-52, :62-65; web/src/features/launch/Draft.tsx:804
- Problem: The screen is bare HTML inside the phone page: an unstyled `h1`, inputs with only `border p-2`, a native checkbox, and a second "Back" chip under the nav bar back button. It shows raw session ids (`s.id.slice(0, 8)`, saved ids as chip labels, `<code>{current.sessionId}</code>`), asks the user to type a "Resume session ID", prints the raw role, and uses the error slot (`role="alert"`) for a success note. All failures give one generic sentence with no Retry, and loading is the bare text "Opening…".
- Fix: Rebuild the phone branch with `GroupedList` + `LinkRow`/`ToggleRow`: a list of open sessions named by harness and start time, a folder row, a switch for the Kiro lock, and a filled "Open sensitive session" button. Render lines with the normal conversation bubbles, show permission cards as needs-you cards, split success notes from errors, add a row skeleton and a Retry row.
- Owner: feature:launch
- Verify: Screenshot of New agent → Sensitive on iPhone (list state, open session state, error state); assert no 8-char id or session id text in the DOM.

### PF-40: "Stop desktop" runs with no confirmation
- Screen: RemoteDesktop / Settings → Machines / phone / both
- Severity: P1
- Evidence: web/src/mobile/RemoteDesktop.tsx:282-289, :225-228
- Problem: The red "Stop desktop" row calls `act(true)` at once. The footer itself says it "disconnects everyone", and the row sits directly above "Check again", so a wrong tap ends a live session.
- Fix: Wrap the tap in `showActions` (header "Stop desktop?", subHeader "This disconnects everyone.", destructive "Stop desktop", Cancel), as `launch()` already does for tailnet access.
- Owner: shell-phone
- Verify: e2e: tap "Stop desktop", assert the actions sheet opens and `/desktop/stop` is not called until the destructive button is tapped.

### PF-41: "Open <Mac>" is a small link inside a note row, and the title is a hostname slug
- Screen: RemoteDesktop / Settings → Machines / phone / both
- Severity: P2
- Evidence: web/src/mobile/RemoteDesktop.tsx:60-64, :237; web/src/mobile-ui/ui.css:670-675
- Problem: The main action for another Mac is a plain `<a>` inside `NoteRow`, so it has note styling (0.8125rem, secondary color) and only the text is tappable. The local row title is `location.hostname.split(".")[0]`, a raw host slug (or the first octet when the app is opened by IP).
- Fix: Render each peer as a `LinkRow` (title = machine name, after = "Open", external icon) so the full 44 pt row is the target. Use the machine name from `hello` for the local row title.
- Owner: shell-phone
- Verify: Screenshot of Settings → Machines with one peer; e2e assert the peer row height ≥ 44 px and the title equals the machine display name.

### PF-42: Queue strip buttons are 32 px and "Cancel" deletes with no confirm
- Screen: queue / composer strip on agent page / phone / both
- Severity: P1
- Evidence: web/src/features/queue/queue.css:100-116, :68-70; web/src/features/queue/Queue.tsx:302-322, :249-253
- Problem: On the phone `.q-btn` is `h-8` (32 px) and `.q-head` is `min-h-10` (40 px), under the 44 pt rule. "Send now", "Edit" and "Cancel" sit 4 px apart, and "Cancel" withdraws the message at once with no confirm or undo. The message body expands only through a one-line `<summary>` (about 18 px tall).
- Fix: In `.m-composer` set `.q-btn` and `.q-head` to `min-height: var(--ds-hit)` with 8 px gaps, as `.q-outbox` already does under `(pointer: coarse)`. On the phone move the three actions into a row tap → `showActions` (Send now / Edit / destructive "Remove from queue" / Cancel), or keep the buttons and confirm withdraw in an action sheet.
- Owner: feature:queue
- Verify: e2e iPhone profile: every button in `[data-testid="queue-strip"]` has a box ≥ 44 px high; tapping the withdraw action shows the actions sheet first.

### PF-43: Queue hides the reason for disabled buttons and held messages in hover titles
- Screen: queue / composer strip / phone / both
- Severity: P1
- Evidence: web/src/features/queue/Queue.tsx:210, :227, :238-246
- Problem: Why "Send now", "Edit" or "Cancel" is disabled (`item.why.*`) is only a `title` on a wrapper span, and the reason a message is "Held" or "Retrying" (`item.detail`) is only a `title` on the chip. A phone has no hover, so the user sees grey buttons and a chip with no explanation.
- Fix: Render `item.detail` as a footnote line under the chips, and show the first `why` text under the action row when a button is disabled.
- Owner: feature:queue
- Verify: Screenshot of a held item with `canPromote: false`; assert the `why` and `detail` text nodes are visible.

### PF-44: Queue shows raw server text for a partial list
- Screen: queue / composer strip / phone / both
- Severity: P2
- Evidence: web/src/features/queue/Queue.tsx:122-129; src/service/queue.ts:126, :134
- Problem: `q.data.partial` is printed as is. The server sends "no pool links here" and "<machine> did not answer: <error.message>", which are lower-case internal phrases with a raw error.
- Fix: Send a code from the server (for example `no_links`, `machine_silent`) and map it in Queue.tsx to sentences such as "Some queued messages on studio could not be loaded."
- Owner: feature:queue
- Verify: Unit test for the mapping; screenshot of the strip with `partial` set.

### PF-45: Queue uses three words for one action
- Screen: queue / composer strip and device outbox / phone / both
- Severity: P2
- Evidence: web/src/features/queue/Queue.tsx:147, :203-204, :287, :317; web/src/features/queue/Outbox.tsx:17, :55
- Problem: The button says "Cancel", the progress says "Cancelling", the toast says "Message withdrawn", and the edit form uses "Don't save" for its own cancel. "Device outbox" (aria-label) and "queued on this device" name the same thing in two ways.
- Fix: Use one verb for withdraw ("Remove" / "Removing" / "Message removed"), and "Cancel" only for leaving the edit form.
- Owner: feature:queue
- Verify: Grep Queue.tsx and Outbox.tsx for the old strings; screenshot of the row.

### PF-46: Limit chip in the agent nav bar is 22 px high and says only "85%"
- Screen: limits / agent page header chip / phone / both
- Severity: P1
- Evidence: web/src/features/limits/LimitChip.tsx:38-48; web/src/features/limits/limits.css:45-57; web/src/features/handoff/LimitNudge.tsx:22-32
- Problem: The class `is-phone` has no CSS rule, so the phone chip keeps the desktop 22 px height and 13 px icon. On the phone its text is only "85%" or "Limit"; the harness, the limit name and the reset time are in `title` only, so the user cannot tell it from context use. When the limit is reached, a second 22 px chip ("Hand off") appears beside it.
- Fix: Add `.limit-chip.is-phone` with `min-height: var(--ds-hit)` (or a `::after` hit area like `.composer-chip`), and give the button an `aria-label` equal to the full text. Show "Weekly 85%" (the limit label) instead of a bare number.
- Owner: feature:limits
- Verify: e2e iPhone profile: `[data-testid="limit-chip"]` hit box ≥ 44 px and accessible name contains the limit label.

### PF-47: Action sheets show the current choice with a "✓" typed into the label
- Screen: limits "Warn at" sheet and Mode sheet / phone / both
- Severity: P2
- Evidence: web/src/features/limits/PhoneSection.tsx:15-18; web/src/features/slash/data.ts:202-206; web/src/mobile-ui/ActionsSheet.tsx:95-105
- Problem: `ActionsSheet` has no selected state, so callers append " ✓" to the button text. VoiceOver reads "check mark", the text is not aligned like a native checkmark, and a custom threshold that is not a preset shows no selection at all. The current mode is also disabled with no visible reason.
- Fix: Add `selected?: boolean` to `ActionsButton` in lib/actions.ts and draw a trailing check icon with `aria-checked`/`aria-current` in ActionsSheet.tsx. Remove the "✓" strings. For a custom threshold, add a selected "Custom (60%, 85%)" row.
- Owner: design-system
- Verify: Screenshot of both sheets; e2e assert the selected button has `aria-current="true"` and no "✓" in its text.

### PF-48: Limits settings rows use Title Case
- Screen: limits / Settings → Usage limits / phone / both
- Severity: P2
- Evidence: web/src/features/limits/PhoneSection.tsx:31, :43, :49; web/src/features/limits/Section.tsx:31, :55, :76
- Problem: The phone rows say "Usage Limit Warnings" and "Warn At", but the desktop says "Usage limit warnings" / "Warn at" and other phone rows are sentence case ("Operator push notifications"). A failed save shows only "Try saving again." and does not say what failed.
- Fix: Use sentence case in PhoneSection.tsx. Change the error to "Couldn't save the usage limit setting. Try again."
- Owner: feature:limits
- Verify: Screenshot of the section; text assertion in e2e.

### PF-49: Git "Confirm push" step uses 34 px buttons and does not say why it paused
- Screen: git / Git sheet progress / phone / both
- Severity: P1
- Evidence: web/src/features/git/Progress.tsx:36-57, :9, :67; web/src/mobile-ui/ui.css:550-554; web/src/features/git/run.ts:216-222
- Problem: On iPhone every later step needs a tap (`needsTap`). The paused pill shows "Step 2 of 3", "Confirm push" and "Stop" as `.m-btn.small`, which is 34 px high, with no text that says a passkey check needs a new tap. The step counter and timer use `font-mono`, which is for code only.
- Fix: On the phone render the paused state as a full block: one line "Tap to continue: the passkey check needs a new tap", a full-size `.m-btn` "Continue with push", and a gray `.m-btn` "Stop". Replace `font-mono` with `tabular-nums`.
- Owner: feature:git
- Verify: e2e WebKit iPhone: run "Commit & push", assert both buttons are ≥ 44 px high and the explanation text is visible.

### PF-50: Disabled Commit, Ask-to-fix and Set-price buttons give their reason only in `title`
- Screen: git Commit form, PR card, usage Model sheet / phone / both
- Severity: P1
- Evidence: web/src/features/git/CommitForm.tsx:401-419, :136-140; web/src/features/git/PrCard.tsx:355-363; web/src/usage/ModelSheet.tsx:183-191
- Problem: "Commit" is disabled until a file and a message exist, "Ask <agent> to fix" is disabled when nothing fails, and "Set price" is disabled for bad numbers. Each reason is only a hover `title`, so on the phone the user sees a dead button. GitPhone's Overview already prints reasons as text (`WHY_CLS`), so this is not consistent.
- Fix: Print the reason as a footnote under the button row when `mobile` (`missing`, "Nothing to fix…", "Enter a number from 0 to 10000 in every field").
- Owner: feature:git
- Verify: Screenshot of the commit form with an empty message; e2e assert "Write a commit message." is visible.

### PF-51: PR card shows "Loading checks…" forever and "No PR for this branch" when the request fails
- Screen: git / Git sheet → Pull request / phone / both
- Severity: P1
- Evidence: web/src/features/git/PrCard.tsx:137-146, :203-206; web/src/features/git/run.ts:33-45
- Problem: (After a failed request this state gives false information, so treat it as the first fix in this group.) `usePrDetails` has `retry: false` and stops polling on error. The card never reads `q.isError`: with a fallback PR, the Checks section stays on the bare text "Loading checks…"; with no fallback it says "No PR for this branch." Both are wrong after a failed request, and there is no Retry.
- Fix: Add an error branch: "Couldn't load checks." plus a "Try again" button that calls `q.refetch()`. Use a row skeleton for the checks while `q.isLoading`.
- Owner: feature:git
- Verify: e2e: mock `/git/pr` with 500, open the PR view, assert the error text and the Retry button; no "Loading checks…" after the response.

### PF-52: Merge options are an unstyled select and tiny checkboxes
- Screen: git / Git sheet → Pull request → Merge… / phone / both
- Severity: P1
- Evidence: web/src/features/git/PrCard.tsx:251-311; web/src/features/git/git.css:164-172
- Problem: On the phone the select gets class `g-input`, but that class is styled only inside `.g-commit.mobile`, so it is a default browser select. "Delete branch after merge" and "Remove linked worktree" are native checkboxes in 12.5 px labels with no minimum height. These options delete things, and they are the hardest targets on the card.
- Fix: On the phone replace the panel with a `GroupedList`: a `PhoneSegmented` for Squash / Merge / Rebase and two `ToggleRow` switches, then the "Confirm merge" button. Or open merge as an action sheet with the three methods.
- Owner: feature:git
- Verify: Screenshot of the merge panel on iPhone; e2e assert each option row is ≥ 44 px high and uses `role="switch"`.

### PF-53: Commit file list uses color-only letters, 40 px rows and has no empty state
- Screen: git / Git sheet → Commit changes / phone / both
- Severity: P2
- Evidence: web/src/features/git/CommitForm.tsx:16-35, :43-48, :309-316, :318-353; web/src/features/git/git.css:161-163, :192-195
- Problem: A file's status is one letter with the word only in `title`. "U" means both untracked (green) and conflicted (red), so only color tells them apart. Rows are `min-h-10` (40 px) with a native checkbox, and the "Edit" / "Draft from changes" links are about 34 px high. If the change list loads empty or is not available, the 30vh box is blank.
- Fix: Use "?" or "N" for untracked and "!" for conflicted, and give the letter an `aria-label` with the word. Set `.g-commit.mobile .g-file-row` and `.g-link` to `min-height: var(--ds-hit)`. Add "No changed files." as the empty row.
- Owner: feature:git
- Verify: Screenshot with untracked + conflicted files; e2e assert row height ≥ 44 px and the empty text.

### PF-54: Mode sheet paints "Turn off YOLO" red and leaves "Turn on YOLO" plain
- Screen: slash / composer Mode chip → action sheet / phone / both
- Severity: P1
- Evidence: web/src/features/slash/data.ts:207-222, :65-69, :187, :152
- Problem: The safe action ("Turn off YOLO") has the destructive role, and the risky one ("Turn on YOLO", tools run without asking) is a normal button with no explanation; the desktop menu at least says "Allow tools to run without asking". The result toast can also show a raw enum (`r.detail ?? r.result`) and the label can be "Unknown".
- Fix: Make "Turn on YOLO" the destructive button with the subHeader "Tools will run without asking you." Make "Turn off YOLO" a normal button. Map `r.result` values to sentences before the toast.
- Owner: feature:slash
- Verify: Screenshot of the sheet in both YOLO states; e2e assert the "Turn on YOLO" button has the danger color class.

### PF-55: Slash menu and command sheet show raw errors and jargon, and "Send as text" is a tiny link
- Screen: slash / composer "/" menu, note line, Skills & Commands sheet / phone / both
- Severity: P1
- Evidence: web/src/features/slash/slash.tsx:102, :201-218, :238; web/src/features/slash/sheet.tsx:57-61, :142, :150, :159-161; web/src/features/slash/slash.css:3-19; web/src/features/composer/composer.css:79-81
- Problem: A catalog failure prints `(e as Error).message` in the menu and the sheet, with no Retry. The note line can read "Can't run commands here: unsupported" and "(Prove Human)". "Send as text" / "Run as command" is a bare 12 px text button (about 16 px tall). Menu rows are `min-h-10` (40 px) on one line, so the description and the "run this in the terminal" reason are cut. Terminal-only rows are a dead end with no way to open the terminal. An empty catalog says "No matching commands." even with no search text.
- Fix: Map errors to "Couldn't load commands." with a "Try again" row. Drop "(Prove Human)" and the raw fallback. Make the note action a 44 px chip. On the phone let menu rows wrap to two lines (name, then description) at `min-height: var(--ds-hit)`. Add an "Open terminal" action on terminal-only rows. Use "No commands for this agent." when the query is empty.
- Owner: feature:slash
- Verify: e2e: mock `/commands` 500 and assert the friendly text + retry; screenshot of the "/" menu at 375 px; hit box of the note action ≥ 44 px.

### PF-56: Picker opens a custom full-screen page with a small Back target and auto-opens the keyboard
- Screen: launch Picker (model chip in composer, New agent pickers) / phone / both
- Severity: P2
- Evidence: web/src/features/launch/Picker.tsx:82-91, :161, :226-248; web/src/features/launch/launch.css:65-77, :138-170; web/src/features/slash/slash.tsx:765-773
- Problem: On the phone the picker is a `div.lp-page` portal, not a sheet: no grabber, no `aria-modal`, and no history entry, so a back swipe acts on the page below. "Back" is a `p-0` button centered in the 44 px header, so its own height is about 22 px. The search field takes focus on open, so the keyboard covers the list each time. Model rows show the raw model id as the second line, and a disabled option's reason is in `title` only.
- Fix: Render the phone branch in `SheetShell` (detents 0.6 / 1, `grabber`, title = label, search in `toolbar`). Do not focus the search field on touch devices. Drop the raw id sub-line when a label exists. Show `o.why` as the sub-line of a disabled option.
- Owner: design-system
- Verify: e2e iPhone: open the model chip, assert `ion-modal.p-sheet` is present, the search input is not focused, and no option text matches a `claude-…` id pattern.

### PF-57: Phone terminal reuses the desktop bar with 28 px buttons and has no connecting state
- Screen: terminal / agent page More → Terminal / phone / both
- Severity: P1
- Evidence: web/src/features/terminal/TerminalDrawer.tsx:541-547, :578-614, :703-730, :754-781; web/src/styles/desktop.css:421-426; web/src/mobile/AgentPage.tsx:453-474
- Problem: "Copy", "Clear", the close X and the error "Retry" / "Switch to Shell" buttons are `d-btn sm` (28 px high; the X is 28 × 28). The key row is `min-h-10` (40 px). After the chunk loads, status "connecting" draws nothing: the screen is blank and all keys are disabled with no reason. The bar title joins the agent name and the full path in 12 px monospace and cuts it.
- Fix: For `mobile`, use a phone bar: title = agent name (sans), path as a second truncated mono line, 44 px icon buttons for Copy / Clear / Close. Set the key row to `min-h-11 min-w-11`. Show "Connecting to terminal…" in the screen area while `status === "connecting"`, and use `.m-btn` for Retry.
- Owner: feature:terminal
- Verify: e2e iPhone: open Terminal, assert all toolbar buttons ≥ 44 px and a visible status text before the first output.

### PF-58: Session usage sheet shows all content at caption size, with a 4-column table and text-only loading
- Screen: usage / agent page More → Session usage / phone / both
- Severity: P1
- Evidence: web/src/usage/SessionUsageSheet.tsx:14-24; web/src/usage/AgentUsage.tsx:30-34, :81, :103-127, :133-156, :171-198
- Problem: The whole sheet body is set to `--ds-text-caption` (12 px at default size) and reuses the desktop popover content: a Model / Responses / Tokens / Estimate table with 3 px cell padding and a 3 px context meter. Loading is the text "Loading session usage…", and the error is "Session usage unavailable." with no Retry. "Cache writes" in the token bar uses the needs-you amber.
- Fix: Build the phone body from `GroupedList` + `ValueRow`: a Context row, a Tokens group (one row per part, value on the right), and a "By model" group with the model name as title, "n responses · tokens" as sub and the estimate in `after`. Use body/footnote tokens, a row skeleton for loading, and a "Try again" row on error. Pick a non-amber color for cache writes.
- Owner: feature:usage
- Verify: Screenshot of the sheet on iPhone at default and largest text size; e2e assert no `<table>` in `[data-testid="session-usage-sheet"]`.

### PF-59: Model price sheets use text-only tap targets, a red border as the only error sign, and raw model ids
- Screen: usage / Usage → model sheet and Model prices sheet / phone / both
- Severity: P2
- Evidence: web/src/usage/ModelSheet.tsx:138, :162-173, :199-205, :339, :350-356, :369-383; web/src/usage/usage.css:139-141
- Problem: "Use default" and "Add" are `p-0` text buttons with no minimum height. A bad price field shows only a red border (color only). The prices list shows raw model ids (`p.model`, `unpriced.join(", ")`, placeholder "model id") while the model sheet uses `modelName()`, and the value "$3 / $15" has no labels. A save error prints `e.message`.
- Fix: Give both text buttons `min-height: var(--ds-hit)` and padding. Add "Enter 0 to 10000" under an invalid field. Show `modelName(p.model)` with "In $3 · Out $15 per million" and let the user pick an unpriced model from a list instead of typing an id.
- Owner: feature:usage
- Verify: Screenshot of Model prices on iPhone; e2e assert hit boxes ≥ 44 px and an error text node for an invalid field.

### PF-60: Issue sheet: fixed small type, no Retry, unexplained "…" and a tiny external link
- Screen: issues / agent page More → Issue #n sheet / phone / both
- Severity: P2
- Evidence: web/src/features/issues/IssueCard.tsx:67, :99-101, :128-140, :166-168, :186, :198, :206-208, :213, :233-240; web/src/features/issues/IssuePhone.tsx:25
- Problem: The card is the desktop card with px sizes (11, 12, 13 and 15 px), so meta text, labels and assignees do not follow the text-size setting. The error state passes the server `d.message` through and has no Retry (the query has `retry: false`). A cut body ends with a bare "…" and no "Read the rest on GitHub". "Open on GitHub" is a 12 px inline link. The sheet title is always "Issue #n" while the card shows `i.key` for Linear/Jira. The loading skeleton is the chat-message shape, not the card shape.
- Fix: In `.i-card.mobile` use the rem tokens (`--ds-text-footnote`, `--ds-text-caption`). Add a "Try again" button that calls `q.refetch()`. Replace "…" with "Continues on <provider>" as a link. Make "Open on <provider>" a full-width gray `.m-btn` next to "Start agent in worktree". Use the same reference in the title as in the card.
- Owner: feature:issues
- Verify: Screenshot at the largest text size; e2e: mock a 500 and assert the Retry button.

### PF-61: Shared sheet parts: no grabber by default, px titles, and disabled items with no reason slot
- Screen: mobile-ui primitives (SheetShell, Menu, rows, ActionsSheet) / phone / both
- Severity: P2
- Evidence: web/src/mobile-ui/SheetShell.tsx:35, :83; web/src/features/issues/IssuePhone.tsx:21-30; web/src/features/git/GitPhone.tsx:269-279; web/src/usage/SessionUsageSheet.tsx:14-21; web/src/mobile-ui/ui.css:411, :431, :639-643; web/src/mobile-ui/Menu.tsx:33, :131; web/src/mobile-ui/ActionsSheet.tsx:99; web/src/mobile/AgentPage.tsx:174-178, :222-226; web/src/features/git/GitPhone.tsx:249-252
- Problem: `SheetShell` sets `handle: isMaterial || grabber` and `grabber` is false by default, so on iOS only the slash sheet has a grabber; the Issue, Git and Session usage sheets have detents but no handle. The sheet title and Back are `font-size: 17px` (px, not rem). `MenuItem`, `LinkRow` and the actions buttons take `disabled` but have no reason text, so "Git", "Find in Messages" and the git nav button go grey with no explanation.
- Fix: Default `grabber` to true when the sheet has more than one detent. Change the two font sizes to `1rem`. Add `why?: string` to `MenuItem`, `LinkRow` and `ActionsButton` and render it as a secondary line.
- Owner: design-system
- Verify: Screenshot of the Git and Issue sheets (grabber visible); e2e assert `ion-modal.p-sheet::part(handle)` exists on iOS; screenshot of More with a disabled "Git" row and its reason.

### PF-62: Amber and raw error.message are used outside their rules across these features
- Screen: queue, limits, git, usage, slash, sharing / phone / both
- Severity: P2
- Evidence: amber: web/src/features/queue/queue.css:45-47; web/src/features/limits/limits.css:14-16, :25-27, :51; web/src/features/git/GitPhone.tsx:83; web/src/features/git/CommitForm.tsx:268-275; web/src/styles/ds.css:381-383. Raw errors: web/src/features/sharing/register.tsx:59; web/src/features/queue/Queue.tsx:178-181; web/src/features/git/run.ts:177-184; web/src/features/git/PrCard.tsx:160-166, :393-396; web/src/features/slash/slash.tsx:745; web/src/features/slash/data.ts:75, :102, :173; web/src/mobile/RemoteDesktop.tsx:206-207; web/src/features/terminal/TerminalDrawer.tsx:411-413
- Problem: "Held" / "Retrying" queue chips, near-limit bars and the limit chip, and the "Default" branch pill (`ds-tone-warn` = `--ds-needs-soft`) are all amber, though amber is only for needs-you. Many toasts show `error.message` or `String(error)` (which prints "Error: …") as the description, and the git toast title is only "Action failed".
- Fix: Add a neutral "caution" tone (gray pill with an icon) to ds.css and move these uses to it; keep amber for needs-you. Add one `friendlyError(e, fallback)` helper that maps known `ApiError.code` values to sentences and never prints the raw message, and name the failed step in the title ("Push failed").
- Owner: design-system
- Verify: Grep for `ds-tone-warn` / `--ds-needs` outside needs-you components; e2e: mock a 500 for share and git push and assert the toast has no "Error:" text.

### PF-63: Resume session bar uses internal wording and prints a raw tmux command
- Screen: launch / archived session banner / phone / both
- Severity: P2
- Evidence: web/src/features/launch/ResumeSession.tsx:47-55, :59-66, :77-82
- Problem: The button label can be "Retry same resume", "Check resume status" or "Dismiss recovery", which do not say what will happen. The error is an inline `span` beside the button with the raw `launch.error`, and an uncertain launch prints `tmux attach -t <session>` with no sentence around it.
- Fix: Use "Try again", "Check if it started" and "Dismiss". Put the error on its own footnote line in the danger text color. Add "To check on the Mac, run:" before the command and a Copy button.
- Owner: feature:launch
- Verify: Screenshot of the archived banner in the failed and uncertain states on iPhone.

### Surfaces reviewed (no-route features)
- queue: `features/queue/Queue.tsx` (`QueueStrip`, composer.top slot) and `Outbox.tsx` are shared with desktop; phone rules are the `.m-composer` and `(pointer: coarse)` blocks in `queue.css`. Outbox also renders in the phone Home header.
- issues: `features/issues/IssuePhone.tsx` is phone-specific (a `SheetShell`); it wraps the shared desktop `IssueCard.tsx`.
- terminal: `features/terminal/TerminalDrawer.tsx` is the desktop component reused full-screen with `mobile` (from `mobile/AgentPage.tsx:453-474`).
- limits: `PhoneSection.tsx` is phone-specific (Settings). `LimitChip.tsx` is shared (its `is-phone` class has no CSS). `Limits.tsx` is shared with phone layout in `usage/usage-phone.css` (no finding). `toast.ts` uses the shared toast (no finding).
- sharing: `register.tsx` slot is desktop-only, but `useSharing` drives the phone More menu (`mobile/AgentPage.tsx:122-158`).
- slash: `sheet.tsx` is phone-specific; `slash.tsx` (`SlashMenu`, note line, mode and model chips) is shared; the phone mode chip opens an action sheet from `data.ts`.
- git: `GitPhone.tsx` is phone-specific; `CommitForm.tsx`, `PrCard.tsx` and `Progress.tsx` are shared with a `mobile` flag.
- RemoteDesktop: `mobile/RemoteDesktop.tsx` is phone-specific (Settings → Machines).
- usage: `ModelSheet.tsx` content is shared, shown in a phone `SheetShell` frame from `UsagePhone.tsx:48`; `SessionUsageSheet.tsx` is a phone wrapper around the shared `AgentUsage.tsx`.
- launch: `Sensitive.tsx` and `ResumeSession.tsx` are shared (no phone layout); `Picker.tsx` is shared with a phone full-screen branch.
- primitives: `SheetShell`, `ActionsSheet`, `Menu`, `rows`, `ui.css` reviewed; `GroupedList` and `SegmentedControl` have no finding.

### Not found / no phone UI
- sharing has no phone component of its own (only the hook used by the More menu).
- terminal has no phone-specific component; the phone uses the desktop drawer.
- limits `toast.ts` has no phone-specific UI.


---

## Pages that are a desktop layout in a phone shell

| Route | Phone component | What it reuses | Result |
| --- | --- | --- | --- |
| catch-up | `web/src/features/catch-up/Phone.tsx` | desktop `Feed` / `TurnReview` (`d-card`, `d-seg`, `d-btn`, px type) | PF-05, PF-07, PF-22 |
| room | `web/src/features/rooms/RoomsPhone.tsx` | desktop `RoomWorkspace` with a `mobile` flag | PF-02, PF-03, PF-11 |
| rooms | `web/src/features/rooms/RoomsPhone.tsx` | desktop `RoomListPane`, `RoomFilterBar`, `RoomActionButtons` | PF-08, PF-23 |
| flightdeck | `web/src/features/rooms/register.tsx` (PageShell + `FlightDeckBody`) | whole desktop body | PF-12, PF-13 |
| hosted | `web/src/features/hosted/register.tsx` (PageShell + `HostedView`) | whole desktop view | PF-17 |
| broadcast-results | `web/src/features/broadcast-results/Phone.tsx` | desktop `Audience` | PF-18, PF-30 |
| handoff | `web/src/features/handoff/HandoffPhone.tsx` | desktop `HandoffReviewView` | PF-20 |
| new | `web/src/features/launch/DraftPhone.tsx` | desktop `Draft` with a `mobile` flag | PF-14, PF-15, PF-16 |
| changes | `web/src/changes/ChangesPage.tsx` | phone page, own header style | PF-04, PF-29 |

Pages that are built for the phone and are in good shape overall: usage (`web/src/features/usage/UsagePhone.tsx`: real skeleton, grouped lists, sheets; only PF-01 and PF-26), diagnostics (`web/src/features/diagnostics/PhoneView.tsx`), file (`web/src/features/files/FilesPhone.tsx`), pr (`web/src/features/prreview/ReviewPhone.tsx`).

## Method notes

- Route pages (PF-01 to PF-36): screenshots in all three phone variants plus the code. The core screens `home`, `agent`, `needs` and `settings` (phone-light) were opened for comparison. Line numbers were opened by this reviewer.
- No-route features (PF-37 to PF-63, 27 findings): code only, by a helper reviewer. This reviewer opened the source for PF-37, 38, 39, 40, 41, 42, 43, 46, 49, 51, 52, 54, 56, 57, 58 and 61 and found the evidence correct. For PF-44, 45, 47, 48, 50, 53, 55, 59, 60, 62 and 63 this reviewer confirmed by search that the quoted strings and classes exist in the cited files, but did not read the full context. All hit-target sizes in that section come from CSS and need a check on a device.
- A script checked every code path and line number in this file against the repository (202 references, 32 screenshots): all files exist and all line numbers are in range.
- Nothing in the repository was changed. The app was not run.

## Screens reviewed

| Route | phone-light | phone-dark | phone-large-text | Notes |
| --- | --- | --- | --- | --- |
| catch-up | ✓ | ✓ | ✓ | 1,300+ items state captured. Empty, error and filter-miss states read from code. |
| catch-up-agent | ✓ | ✓ | ✓ | State not captured: the URL has an agent id but no `at`, so the page shows the same feed (`web/src/features/catch-up/Phone.tsx:8-18`). Turn review read from code (PF-22). |
| rooms | ✓ | ✓ | ✓ | List with data. Empty and error states read from code (PF-08). Create sheet not captured. |
| room | ✓ | ✓ | ✓ | Members list, goal edit, reply state not captured; read from code. |
| flightdeck | ✓ | ✓ | ✓ | New list / Add task forms not captured; read from code. Schedules and Workflows tabs not reviewed (not the default phone view). |
| usage | ✓ | ✓ | ✓ | Top of page only. Lists and sheets read from code (sheets: see the no-route section). |
| diagnostics | ✓ | ✓ | ✓ | 4-machine data, not 200. |
| new | ✓ | ✓ | ✓ | Pickers, Sensitive mode, launch progress and error not captured; read from code. |
| hosted | ✓ | ✓ | ✓ | Shows the failed-load state (mock API 404). Loaded state read from code. |
| broadcast-results | ✓ | ✓ | ✓ | Shows the not-found state (mock id). Loaded state read from code (PF-30). |
| file | ✓ | ✓ | ✓ | Folder list captured. File reader and secret gate read from code. |
| changes | ✓ | ✓ | ✓ | File list captured. File diff page read from code. |
| pr | ✓ | ✓ | ✓ | Summary tab captured. Files, Checks and the review sheet read from code. |
| handoff | ✓ | ✓ | ✓ | Top of page captured. Destination section read from code. |

No "content under the status bar" finding was reported (Safari capture, no inset). The room composer does apply the bottom inset (`web/src/features/rooms/RoomWorkspace.tsx:959`).

## Cross-cutting patterns

1. Desktop components in a phone shell. Nine of fourteen routes wrap the desktop body in `PageShell` (table above). They bring desktop buttons (`d-btn`, `ds-btn is-sm`), desktop filters (`d-seg`, `<select>`), browser checkboxes, hover `title` help and stacked master-detail. This is the root of most findings (PF-02, 03, 07, 11, 12, 13, 17, 18, 20, 23, 30, 33).
2. Mixed px and rem type on the phone. Titles and tokens scale with Dynamic Type; Konsta list rows and feature-local px sizes do not (PF-05). Seen on catch-up, changes, file, diagnostics, pr, usage, broadcast-results.
3. Amber outside "needs you" (PF-10, PF-62): rooms, room, hosted, file, diagnostics, queue chips, limit chip and bars, git "Default" pill, usage "Cache writes" (PF-58).
4. Raw internal data in the UI: `room:slug` subtitle and toasts (PF-09, PF-24), task ids and slugs (PF-12), agent ids in the hand-off text and long dotted option labels (PF-20), git status letters (PF-29, PF-53), "N loaded" (PF-30), session ids in Sensitive (PF-39), host slug as a title (PF-41), raw model ids (PF-56, PF-59), raw `error.message` in toasts and menus (PF-44, PF-55, PF-62), a bare tmux command (PF-63).
5. One-tap irreversible actions with no confirm and no undo: mark all read (PF-06), archive group, clear goal, remove member (PF-09), cancel task (PF-13), stop desktop (PF-40), remove a queued message (PF-42). Two more confirm with the browser `window.confirm` and not an action sheet (PF-37, PF-38). The Mode sheet marks the safe action red and the risky one plain (PF-54).
6. Hit targets below 44 pt written by hand in feature CSS: room (PF-11), files crumbs (PF-28), changes review buttons (PF-29), usage info button (PF-26), broadcast retry button (PF-18), queue strip 32 px (PF-42), limit chip 22 px (PF-46), git paused step 34 px (PF-49), merge options (PF-52), slash note action (PF-55), picker Back (PF-56), terminal bar 28 px (PF-57), price sheet text buttons (PF-59).
7. Error and empty states are one sentence. Retry is missing or far away; zero-data states do not explain the feature or offer the first action (PF-08, 17, 18, 19, 34, 39, 51, 55, 57, 58, 60).
8. The primary action is not in thumb reach: Submit review at the top (PF-19), Send handoff at the end of a long page (PF-20), turn-review actions after the diff (PF-22), New group / New list at the top (PF-08, PF-13). Only New agent and the group composer put the action at the bottom.
9. No single phone kit: four segmented/filter styles, five button families, two time formats, six section-header styles, three bar/title styles (PF-31, 32, 33).
10. Several names for one object: Groups / room / board (PF-24), results / updates / turns (PF-21), results / receipts / recipients (PF-18), Hosted agents / tasks (PF-17), "Tasks" page on the `flightdeck` route.
11. The reason for a disabled control is only in a hover `title`, which a phone never shows: PR review sheet (PF-35), queue (PF-43), commit / ask-to-fix / set-price (PF-50), picker options (PF-56), shared `MenuItem` / `LinkRow` / action buttons with no reason slot (PF-61).
12. Sheets and forms opened from phone pages are the desktop form in a sheet: native selects, radios and checkboxes, typed ids (PF-12, PF-35, PF-36, PF-39, PF-52, PF-58, PF-59).
