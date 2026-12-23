# Desktop feature pages: UI/UX findings

Scope: desktop feature pages. Variants `desktop-light`, `desktop-dark` (1440x900) and `desktop-narrow` (1100x720).
Routes: catch-up, catch-up-agent, rooms, room, flightdeck, usage, diagnostics, new, hosted, broadcast-results, file, changes, pr, handoff.
Code-only review (no route, no screenshot): splits, terminal, queue, issues, limits, sharing, git panels, Sensitive launch screen, schedules and workflows tabs.

Screenshot base: `shots/`. Code paths are relative to the repository root.

Counts: P0 = 1, P1 = 24, P2 = 21 (46 findings).

Notes on the captures:
- `hosted` and `broadcast-results` show their error states in all three variants (the mock API returned 404). The populated states are "state not captured" and were reviewed from code.
- `catch-up-agent` shows the same feed as `catch-up` (see DF-06). The "Review turn" page is "state not captured" and was reviewed from code.
- `rooms` and `room` show the same state (the list selects the first group).
- The metrics JSON for these routes reports only sidebar items (20x20 tree chevrons, 10.56 px needs badge). Those belong to the shell reviewer and are not reported here.

---

## A. Layout failures

### DF-01: Changes panel leaves about 200 px for the conversation at 1100 px, and the approval buttons overlap
- Screen: changes / desktop / narrow (light)
- Severity: P0
- Evidence: `shots/desktop-narrow/changes.png`; `web/src/changes/ChangesSplit.tsx:93-103` (`cv-panel flex-none w-[var(--cv-w,560px)] max-w-[60vw]`, conversation column is `flex-1` with no minimum width)
- Problem: At 1100 px the panel keeps 560 px and the conversation gets about 200 px. "Allow for session" and "Deny + note…" print on top of each other, "Allow once · Face ID" touches both edges of its button, the composer controls stack and collide ("Manual" under "⌘↵ Queue message"), and the agent name becomes "apparish-…". The user can approve or deny by mistake.
- Fix: In `ChangesSplit.tsx` give the conversation column a minimum width (about 420 px) and clamp `--cv-w` to `min(560px, 100% - 420px)`. Below that width, show the panel as an overlay drawer over the conversation, not beside it. In the approval card, let the two secondary buttons wrap to one per row when the card is narrower than about 320 px.
- Owner: feature:changes (`web/src/changes`), with design-system for the approval card wrap
- Verify: e2e at 1100x720 on `#/changes/<id>` with a pending approval: the bounding boxes of the three approval buttons do not intersect, and the conversation column is at least 400 px wide.

### DF-02: A group opens with no messages in view at 720 px height, and only two at 900 px
- Screen: rooms, room / desktop / narrow, light, dark
- Severity: P1
- Evidence: `shots/desktop-narrow/room.png`, `shots/desktop-light/room.png`; `web/src/features/rooms/RoomWorkspace.tsx:665` (one scroll region holds the head, the pinned strip and the messages), `:673`, `:817`, `:959` (composer `max-h-[60%]`)
- Problem: The title, goal box, member chips, "Pinned briefs" strip and a tall composer fill the pane. At 1100x720 the message list starts below the fold and nothing shows that it exists. At 1440x900 the user sees two and a half messages. The view also starts at the oldest message (#1), not the latest. `web/DESIGN-REVIEW.md:405` asked for "a direct jump" to the latest message; none is visible on desktop.
- Fix: In `RoomWorkspace.tsx` move the head and the pinned strip out of `.rooms-scroll` and make them compact: one header row (title, kind badge, member avatars with a count, Archive in an overflow menu), goal as one truncated line, pinned briefs collapsed to a "2 pinned" chip by default on panes shorter than 800 px. Scroll the message list to the latest message on open. Make the composer one row high until it has focus.
- Owner: feature:rooms
- Verify: Screenshot at 1100x720: at least four message rows visible and the last message in view. E2e: `.rooms-scroll` scrollTop is at the bottom after load.

### DF-03: PR summary counters collapse into tiny boxes with no padding
- Screen: pr / desktop / light, dark, narrow
- Severity: P1
- Evidence: `shots/desktop-light/pr.png`, `shots/desktop-narrow/pr.png`; `web/src/features/prreview/Review.tsx:221-241` (`prv-stats flex flex-wrap ...`), `web/src/features/prreview/prreview.css:156-188` (`display: grid; grid-template-columns: repeat(3, …)` inside `@layer components`)
- Problem: The CSS wants three equal cards, but the `flex` utility on the same element wins over the component layer. The result is three boxes 48 to 96 px wide with text touching the border. The three items also use three text styles: blue underlined link, bold plain text, red underlined link. It looks broken.
- Fix: Remove `flex flex-wrap gap-x-4 gap-y-1.5` from the `ul` in `Review.tsx:222` so the grid applies, and add `padding: 8px 12px` to `.prv-stats li`. Use one style for all three: number on top, label under it, the whole card clickable when it leads to a tab.
- Owner: feature:prreview
- Verify: Screenshot of `#/pr/<id>`: three equal cards across the 850 px column. E2e: each `.prv-stats li` is wider than 200 px at 1440 px.

### DF-04: New agent page puts the prompt far from the target and the profiles
- Screen: new / desktop / light, dark, narrow
- Severity: P2
- Evidence: `shots/desktop-light/new.png`; `web/src/features/launch/Draft.tsx:817` (`ld-body … justify-center`), `:1102` (composer pinned to the bottom); `web/src/features/launch/DraftDesktop.tsx:7-11`
- Problem: The headline and profile cards sit in the vertical center and the prompt sits at the bottom, with about 270 px of empty space between them. `web/DESIGN-REVIEW.md:400` records the decision "Group the prompt with its options"; the page has drifted back. There are also two `h1` elements ("New agent" in a bar and the headline), and the 56 px bar holds nothing but that title.
- Fix: In `Draft.tsx` stack headline, profiles and composer as one centered group (gap 16 to 24 px). Drop the separate "New agent" bar in `DraftDesktop.tsx`, or make it the only `h1` and turn the headline into a styled sentence.
- Owner: feature:launch
- Verify: Screenshot at 1440x900: the distance from the profile cards to the prompt box is under 32 px. E2e: one `h1` on the page.

---

## B. One system: headers, back, buttons, filters, states

### DF-05: Eleven feature pages use seven different page headers
- Screen: catch-up, rooms, flightdeck, usage, diagnostics, new, hosted, broadcast-results, file, pr, handoff / desktop / all themes
- Severity: P1
- Evidence: screenshots `desktop-light/{catch-up,rooms,flightdeck,usage,diagnostics,new,hosted,broadcast-results,file,pr,handoff}.png` under `shots/`; code: `web/src/features/catch-up/CatchUp.tsx:192-194` (`d-title`, 28 px bold, no bar), `web/src/features/handoff/Handoff.tsx:452` (`d-title`), `web/src/features/rooms/RoomsDesktop.tsx:30-35` and `web/src/features/rooms/FlightDeckBody.tsx:255-259` (white bar, title2 20 px), `web/src/features/usage/UsageView.tsx:204-211` and `web/src/features/diagnostics/DiagnosticsView.tsx:204-207` (`ds-page-head`, headline size, about 15 px), `web/src/features/launch/DraftDesktop.tsx:7-10` (session header, bare `h1`), `web/src/features/hosted/HostedView.tsx:508` (title1 24 px, weight 650, no bar), `web/src/features/broadcast-results/Results.tsx:167` (bare `h1`, no class), `web/src/features/files/FilesPage.tsx:587-596` (no title, breadcrumb only)
- Problem: Title size runs from 15 px to 28 px, some pages have a bar and some do not, content is centered at 900 px, 880 px, 75 rem, 46 rem or full width, and the title sits at four different left edges. Each page looks like a different product. Files has no title at all.
- Fix: Define one desktop page header in the design system (for example `PageHeader`: optional back button, title, optional count or status, actions on the right, optional second row for filters) and one content width rule (reading pages 880 px centered, workspace pages full width). Move all eleven pages to it. Retire `d-page-head`/`d-title` or `ds-page-head`, not both.
- Owner: design-system (component), then each feature
- Verify: Screenshot set: the title baseline, size and left edge are the same on all eleven routes. E2e: every page route has exactly one `h1` inside the shared header.

### DF-06: Back and close affordances differ on every page, and three pages have none
- Screen: pr, file, changes, handoff, broadcast-results, hosted, catch-up (Review turn) / desktop
- Severity: P1
- Evidence: `shots/desktop-light/pr.png` ("← apparish-auth"), `.../desktop-light/file.png` ("X" at the right), `.../desktop-light/handoff.png` (none), `.../desktop-light/broadcast-results.png` (none), `.../desktop-light/hosted.png` (none); `web/src/features/prreview/ReviewDesktop.tsx:201-210`, `web/src/features/files/FilesPage.tsx:199-217`, `web/src/features/catch-up/TurnReview.tsx:198-201` ("Back to Catch up" ghost button above the title), `web/src/features/handoff/Handoff.tsx:230-240` (text link, only when opened from a turn review), `web/src/features/catch-up/CatchUp.tsx:447-456`
- Problem: PR uses a ghost button named after the agent, Review turn uses "Back to Catch up" (the page it returns to is titled "Inbox"), Files and Changes use a close "X" on the right, Hand off shows a link only in one flow, and Broadcast results and Hosted agents have no way back. After a cold link the user has to guess. Also `#/catch-up/<agent>` without an `at` parameter ignores the agent and shows the whole Inbox with no notice (the `catch-up-agent` capture); this is the same silent fallback as known issue 1.
- Fix: One rule: a page opened from an agent shows "← <agent name>" at the left of the shared header; a top-level page shows no back button. Rename "Back to Catch up" to "Back to Inbox". Add the agent back button to Hand off and a "Back to broadcast" link to Broadcast results. For `#/catch-up/<agent>` with no `at`, filter the feed to that agent and show a removable filter chip.
- Owner: design-system (header), feature:catch-up, feature:handoff, feature:broadcast-results, feature:files
- Verify: E2e: cold-open each route and assert a back control with an accessible name that starts with "Back" or names the parent. Screenshot of `#/catch-up/<id>` shows a filter chip with the agent name.

### DF-07: Four button systems and two different primary colors
- Screen: all feature pages / desktop / light, dark
- Severity: P1
- Evidence: `shots/desktop-light/pr.png` (black "Submit review"), `.../desktop-light/rooms.png` (blue "New group"), `.../desktop-light/handoff.png` (44 px high grey and blue buttons), `.../desktop-light/hosted.png` (bold "Refresh"), `.../desktop-dark/pr.png` (white "Submit review"); `web/src/styles/desktop.css:376-427` (`.d-btn.primary` = text color on background), `web/src/styles/ds.css:413-437` (`.ds-btn.is-primary` = `--ds-primary` blue), `web/src/features/hosted/hosted.css:30-47` (`.hosted-button`), `web/src/features/handoff/handoff.css:49-54` (bare `button`, `min-h-11`, `rounded-xl`), `web/src/features/launch/launch.css:35-43` (`.lp-chip`), `web/src/features/catch-up/catch-up.css:45-60` (`.cu-link`)
- Problem: Use by feature: `d-btn` in catch-up, git, prreview, changes, splits, terminal, sharing; `ds-btn` in rooms, flightdeck, files, diagnostics; `hosted-button` in hosted; unclassed buttons in handoff; `lp-chip` for every control in launch. The primary action is black in PR review and Broadcast results, and blue in Groups, Tasks and Hand off. Heights are 26, 28, 32, 38 and 44 px. `Results.tsx:83` and `:132` mix `ds-btn` and `d-btn` in one view.
- Fix: Pick one button primitive (`components/ui/button` or `ds-btn`) with sizes sm 28 px and md 32 px and variants primary, secondary, ghost, danger. Make primary one color. Replace `d-btn`, `hosted-button`, the handoff bare buttons and action uses of `lp-chip` and `cu-link`.
- Owner: design-system
- Verify: Grep: no `hosted-button`, no bare `<button>` without a button class in feature pages. Screenshot set: every primary button has the same fill in light and in dark.

### DF-08: Nine different error presentations, most with no retry
- Screen: catch-up, rooms, flightdeck, usage, hosted, file, changes, pr, handoff, broadcast-results, issues, Sensitive / desktop
- Severity: P1
- Evidence: `shots/desktop-light/hosted.png`, `.../desktop-light/broadcast-results.png`; `web/src/features/catch-up/CatchUp.tsx:202-218` (`ds-banner error` + Retry), `web/src/features/rooms/RoomsDesktop.tsx:81-84` and `web/src/features/rooms/FlightDeckBody.tsx:204-207` (`ds-alert`, no retry, plus a toast at `:126`), `web/src/features/usage/UsageView.tsx:82-94` (red paragraph with a text link), `web/src/features/hosted/HostedView.tsx:374-380` (amber note), `web/src/features/files/FilesPage.tsx:270`, `:384`, `:426` (plain sentence, no retry), `web/src/features/prreview/ReviewDesktop.tsx:217-222` with `web/src/features/prreview/Review.tsx:189-194` (muted sentence, no retry), `web/src/features/handoff/Handoff.tsx:406` and `web/src/features/launch/Sensitive.tsx:118` (bare `<p role="alert">`), `web/src/features/issues/IssueCard.tsx:135-139` (muted sentence), `web/src/features/terminal/TerminalDrawer.tsx:703-730` (red box with Retry: the good one)
- Problem: The same event (a request failed) looks different on every page: red banner, pink box, amber bar, red text, grey text, or a toast. Files, PR review, Issues, Hand off and Groups give no retry control. Flight Deck shows an inline error and a toast for the same failure.
- Fix: One `ErrorState` component for a failed page or pane (icon, one sentence that says what failed, Retry button, optional detail) and one inline `Banner` for partial failures. Use them in every place listed. Never show a toast and an inline message for the same failure.
- Owner: design-system (component), then each feature
- Verify: E2e with the API blocked on each route: an element with `role="alert"` contains a button named "Retry" (or "Try again"), and no toast appears at the same time.

### DF-09: Empty states are five different patterns, several are a bare sentence
- Screen: catch-up, rooms, flightdeck, usage, file, pr, hosted / desktop
- Severity: P2
- Evidence: `web/src/features/catch-up/CatchUp.tsx:428-439` (icon, title, text: the good one), `web/src/features/rooms/LanesTab.tsx:309`, `:356`, `:422` (`fd-card ds-muted` "No task lists yet."), `web/src/features/rooms/SchedulesTab.tsx:192`, `web/src/features/rooms/WorkflowsTab.tsx:45`, `web/src/features/usage/UsageView.tsx:98-105` ("No usage yet."), `web/src/features/files/FilesPage.tsx:292`, `:310`, `web/src/features/prreview/ReviewDesktop.tsx:67-72`, `web/src/features/hosted/HostedView.tsx:458-465` ("No task list available."), `web/src/features/rooms/RoomWorkspace.tsx:125-141`
- Problem: Only the Inbox has a designed empty state. The others are one grey sentence with no next step. "No groups match this filter." also shows when the user has no groups at all, which is wrong for a first-time user. "No task lists yet." does not say what a task list is or offer "New list".
- Fix: One `EmptyState` (icon, title, one line, optional primary action). Give first-use copy to Groups ("No groups yet. Create one to let agents share messages and tasks."), Tasks, Schedules, Workflows, Usage and Hosted, each with its create action. Separate "no data" from "no match" in `RoomListPane`.
- Owner: design-system (component), feature:rooms, feature:hosted, feature:usage, feature:files
- Verify: Screenshots with an empty mock fleet for rooms, flightdeck (all tabs), usage and hosted: each shows a title, a sentence and an action.

### DF-10: Filters, tabs and segmented controls are built six ways
- Screen: catch-up, rooms, flightdeck, usage, changes, pr, broadcast-results / desktop
- Severity: P2
- Evidence: `shots/desktop-light/rooms.png` (pill chips), `.../desktop-light/usage.png` (boxed segments), `.../desktop-light/changes.png` (boxed radio group), `.../desktop-light/pr.png` (underlined tabs with an amber underline); `web/src/features/catch-up/CatchUp.tsx:249-264` (`d-seg`), `web/src/features/rooms/RoomWorkspace.tsx:236-258` (pills plus checkbox), `web/src/features/rooms/FlightDeckBody.tsx:150-175` (`fd-tab`), `web/src/features/usage/UsageView.tsx:263-294` (`Segmented`), `web/src/changes/ChangesPanel.tsx:330` and `web/src/features/prreview/ReviewDesktop.tsx:97-110` (`cv-modes`), `web/src/features/prreview/ReviewDesktop.tsx:257-276` (`prv-tab`), `web/src/features/broadcast-results/Results.tsx:81-88` (toggle button)
- Problem: "Choose one of a few options" has six looks and three ARIA patterns (pressed buttons, radio group, tab list). Users cannot learn one control.
- Fix: Two primitives in the design system: `Tabs` (changes the view below) and `SegmentedControl` (changes a setting or filter). Replace `d-seg`, `cv-modes`, `fd-tab`, `prv-tab`, the Groups pills and the usage `Segmented`.
- Owner: design-system
- Verify: Grep: the old class names are gone. Screenshot set: selected state has one style in light and dark.

### DF-11: Fifteen native `<select>` elements with five stylings
- Screen: catch-up, usage, hosted, handoff, rooms, flightdeck, new, changes / desktop
- Severity: P2
- Evidence: `shots/desktop-light/catch-up.png` ("All projects (76)"), `.../desktop-light/usage.png` (borderless selects in a breadcrumb), `.../desktop-light/hosted.png` (bold "All providers"), `.../desktop-light/handoff.png` (44 px "Choose a session"); `web/src/features/catch-up/CatchUp.tsx:267`, `web/src/features/usage/UsageView.tsx:218`, `:242`, `:272`, `web/src/features/hosted/HostedView.tsx:343`, `web/src/features/hosted/HostedAction.tsx:222`, `web/src/features/hosted/HostedTaskDetail.tsx:91`, `web/src/features/handoff/Handoff.tsx:312`, `web/src/features/rooms/RoomWorkspace.tsx:442`, `web/src/features/rooms/RoomModals.tsx:209`, `:312`, `web/src/features/rooms/SchedulesTab.tsx:128`, `web/src/features/launch/Draft.tsx:1162`, `web/src/features/git/PrCard.tsx:259`, `web/src/changes/ReviewLines.tsx:205`
- Problem: The desktop shell ships a Radix `select` (`components/ui/select`), but feature pages use the browser control with different height, radius, weight and arrow. The menus open as OS menus that ignore the theme. The lists that can be long (76 projects, 200 machines, thousands of sessions) cannot be searched.
- Fix: Use the shared `Select` for short lists and a searchable combobox (the launch `Picker` in `web/src/features/launch/Picker.tsx` already does this) for projects, machines and sessions.
- Owner: design-system, then each feature
- Verify: Grep: no `<select` in `web/src/features` and `web/src/usage` desktop components. Screenshot of each open menu in dark mode.

### DF-12: Amber is used for at least eight things that are not "needs you"
- Screen: rooms, room, usage, hosted, diagnostics, file, pr, broadcast-results / desktop / light, dark
- Severity: P1
- Evidence: `shots/desktop-light/rooms.png` (pinned messages, "Mentions only" badge, "Pinned briefs" label), `.../desktop-light/usage.png` ("mbp-b is asleep" bar), `.../desktop-light/hosted.png` (error bar), `.../desktop-light/diagnostics.png` ("4 Notes", "1 note"), `.../desktop-light/file.png` (folder icons), `.../desktop-light/pr.png` ("2 open", active tab underline); `web/src/features/rooms/rooms.css:54-66`, `web/src/features/rooms/RoomWorkspace.tsx:158`, `:822`, `web/src/features/usage/UsageView.tsx:484`, `web/src/features/hosted/hosted.css:23-25`, `web/src/features/hosted/HostedView.tsx:420`, `web/src/features/diagnostics/diagnostics.css:30`, `:53`, `:129`, `web/src/features/files/files.css:47-49`, `web/src/features/prreview/ReviewDesktop.tsx:127`, `:236`, `web/src/features/broadcast-results/Results.tsx:76`
- Problem: `web/DESIGN.md` says only needs-you is amber. On these pages amber also means pinned, a group type, a sleeping machine, a load error, a diagnostic note, a folder, an open review thread and a quote border. The sidebar's amber count badges lose their meaning when the page beside them is full of amber.
- Fix: Add a neutral "warning/notice" tone to `tokens.css` that is not the needs-you amber (or use `--ds-surface-2` with an icon). Pinned: neutral surface with a pin icon. Folder icons: `--ds-text-2`. Group kind badge: neutral or primary. Errors: danger tone. Keep amber for approvals and questions only.
- Owner: design-system (tokens), feature:rooms, feature:usage, feature:hosted, feature:diagnostics, feature:files, feature:prreview
- Verify: Grep: `--ds-needs*` and `--ds-accent*` appear in feature CSS only for needs-you states. Screenshot of rooms and file in light and dark shows no amber.

### DF-13: Phone-size controls on desktop pages
- Screen: handoff, catch-up, broadcast-results / desktop
- Severity: P2
- Evidence: `shots/desktop-light/handoff.png` (44 px inputs and buttons, 16 px text), `.../desktop-light/catch-up.png`; `web/src/features/handoff/handoff.css:31-54` (`min-h-11`, `text-base`, `rounded-xl` with no platform switch), `web/src/features/catch-up/catch-up.css:19`, `:53` (44 px), `web/src/features/broadcast-results/results.css:15-17`, `web/src/features/broadcast-results/Results.tsx:99`, `:144`
- Problem: `web/DESIGN.md` sets `--ds-hit` to 28 px on desktop and 44 px on phone. Hand off, the Inbox links and Broadcast results use the phone size on desktop, so they look oversized beside Groups, Tasks and Usage, which use 28 to 32 px.
- Fix: Size these controls from `var(--ds-hit)` and the type from the `--ds-text-*` tokens, so they follow the platform switch. Remove the hard 44 px values from the desktop path.
- Owner: feature:handoff, feature:catch-up, feature:broadcast-results
- Verify: E2e on desktop: buttons on `#/handoff` are 28 to 32 px high. On the phone they stay at 44 px or more.

---

## C. Inbox (catch-up)

### DF-14: The Inbox renders all 1,365 unread results in one page with four rows per screen
- Screen: catch-up, catch-up-agent / desktop / light, dark, narrow
- Severity: P1
- Evidence: `shots/desktop-light/catch-up.png`; `web/src/features/catch-up/CatchUp.tsx:303-398` (every group and item is mapped, no limit, no virtual list), `:375-393` (a full-width action bar under each item), `web/src/features/catch-up/catch-up.css:98-102`
- Problem: Each item is about 140 px high (name, text, machine, then a separate row for "Review turn" and "Mark read"). With 1,365 unread results the page is about 190,000 px long and holds about 4,000 buttons. There is no text search, no machine filter and no sort. The only way to find a project is a native select with 76 options. Clearing the list by hand is not practical.
- Fix: Make each result one row of about 64 px: name and time on the first line, one line of text, machine and file count as meta, with "Review turn" and "Mark read" as buttons that appear on hover or focus at the right. Collapse project groups after the first three (show "Show 334 more"). Add the same filter field as the Inbox requests page (the earlier review added one there). Window the list.
- Owner: feature:catch-up
- Verify: Screenshot at 1440x900 shows at least ten results. E2e with the mock fleet: fewer than 300 `li[data-conversation]` in the DOM after load, and typing in the filter reduces the count.

### DF-15: The Inbox is two pages joined by a small text link, and it has four names
- Screen: catch-up / desktop
- Severity: P1
- Evidence: `shots/desktop-light/catch-up.png` ("View requests" under the title); `web/src/features/catch-up/CatchUp.tsx:194-197`, `:207` ("Couldn’t load updates."), `:229` ("Unread results"), `:252` ("Filter turns"), `:287` ("No matching turns"), `web/src/features/catch-up/TurnReview.tsx:200` ("Back to Catch up"), `web/src/features/splits/SplitWorkspace.tsx:45` (pane title "catch up")
- Problem: The sidebar item "Inbox" has two halves: requests that need an answer and results to read. On this page the other half is a 14 px blue link, so users can miss that 27 requests are waiting. The same thing is called Inbox, Catch up, results, turns and updates.
- Fix: Put two tabs under the "Inbox" title, "Requests 27" and "Results 1,365", shared by both pages. Choose one noun (for example "results") and use it in the heading, filter label, empty state, error text and back button.
- Owner: shell-desktop (Inbox frame), feature:catch-up
- Verify: Screenshot of `#/catch-up` and `#/needs` shows the same tab bar with counts. Grep: no "Catch up" or "turns" in user-facing strings of `features/catch-up`.

### DF-16: Each result has three ways to act and the difference is not clear
- Screen: catch-up / desktop
- Severity: P2
- Evidence: `shots/desktop-light/catch-up.png`; `web/src/features/catch-up/CatchUp.tsx:335-341` (row click opens the conversation), `:376-384` ("Review turn" opens a different page), `:385-392` ("Mark read")
- Problem: The row with its chevron opens the agent conversation. "Review turn" opens a review page. Both look like "open this". The user cannot tell which one marks the item read or which one shows the diff.
- Fix: Make the row click do the main thing (open the review, which has "Open result" inside it at `TurnReview.tsx:152`). Keep "Mark read" as the one secondary action. Remove the second open path or label it "Open conversation".
- Owner: feature:catch-up
- Verify: E2e: a result row has one link and one button.

---

## D. Groups and Tasks (rooms, flightdeck)

### DF-17: Groups show internal "room" names and ids to the user
- Screen: rooms, room / desktop
- Severity: P1
- Evidence: `shots/desktop-light/room.png` (`room:swarm-auth-migration` in monospace under the title); `web/src/features/rooms/RoomWorkspace.tsx:684-686`, `:279` (tooltip "Open room:<slug>"), `:350` ("Added member to room:<slug>"), `:590` ("Updated room goal"), `:602-605` ("Archived room:<slug>"), `:1070` ("Send message to room"), `web/src/features/rooms/RoomModals.tsx:79` ("Room slug or title is required."), `:88` ("Created group <slug>"), `:191-200` (a "Slug" field in the create form), `web/src/features/rooms/RoomsDesktop.tsx:80` (loading label "Loading room")
- Problem: The page title says "Groups", but toasts, tooltips, errors and the line under the title say "room" and show the slug. A new user sees two words for one thing and an address they did not ask for.
- Fix: Use "group" in every string. Show the group title in toasts ("Archived Auth Migration Swarm"). Move the address behind a "Copy address" item in an overflow menu. Hide the Slug field under "Advanced" in the create form.
- Owner: feature:rooms
- Verify: `expectCleanCopy` (`web/e2e/copy.ts`) on `#/rooms`, the create dialog and the toasts: no "room:" and no "slug".

### DF-18: Adding a member needs address syntax, and the role list shows raw enum values
- Screen: room (member picker, state not captured) / desktop
- Severity: P1
- Evidence: `web/src/features/rooms/RoomWorkspace.tsx:433-441` (monospace input, placeholder "agent:name or select:project=..."), `:442-454` (`<option>{r}</option>`), `:336` (only eight suggestions), `:397-400` (remove member on one click)
- Problem: To add an agent the user has to type an address such as `agent:name` or a selector expression. The suggestions stop at eight of about 3,000 agents. The role menu shows lowercase enum names. The small "x" on a member chip removes the member at once with no confirmation and no undo.
- Fix: Replace the input with a searchable agent picker (name, harness, machine, project). Keep the selector syntax as an "Advanced" option. Show role labels in sentence case with a one-line description. Give "Removed X" toasts an Undo action.
- Owner: feature:rooms
- Verify: E2e: open "Add member", type part of an agent name, pick a result, and the member chip appears. The role menu options match `/^[A-Z]/`.

### DF-19: Tasks show raw ids, priorities and slugs
- Screen: flightdeck / desktop / light, dark, narrow
- Severity: P1
- Evidence: `shots/desktop-light/flightdeck.png` ("t_docs", "P0", "P10", "Depends on t_verify", "Group · swarm-auth-migration"); `web/src/features/rooms/LanesTab.tsx:442` (`{t.id}`), `:450` (`P{t.priority}`), `:456-460` (`Depends on {d}`), `:326`, `:241` (toast text `"<id> -> <action>"`), `:73` ("Slug" field), `web/src/features/rooms/FlightDeckBody.tsx:148` ("Tasks for <slug>")
- Problem: Task ids sit beside titles, dependencies name ids and not titles, priority is "P0/P10/P20" with no scale (is 0 high or low?), and the action toast reads "t_docs -> complete". The section heading "PENDING (1)" and a "Pending" pill on every card say the same thing twice. "Pending" is plain text while "In progress" and "Done" are colored pills.
- Fix: In `LanesTab.tsx` show the dependency's title ("Blocked by: Run adversarial concurrency check"), map priority to words or order the list by it and drop the pill, remove the id from the row (keep it in a tooltip or copy action), write toasts as "Marked 'Update security runbook' done", and remove the per-card status pill when the list is grouped by status.
- Owner: feature:rooms
- Verify: `expectCleanCopy` on `#/flightdeck`: no `t_` ids and no `P\d+` in visible text.

### DF-20: Tasks page header is empty and its actions are split over two rows
- Screen: flightdeck / desktop / light, dark, narrow
- Severity: P2
- Evidence: `shots/desktop-light/flightdeck.png`, `.../desktop-narrow/flightdeck.png`; `web/src/features/rooms/FlightDeckBody.tsx:146-200`, `:255-260`; `web/src/features/rooms/LanesTab.tsx:246-256`, `:362-389`
- Problem: A 50 px bar holds only "Tasks". Below it "Task lists" sits left with "Refresh" right, and on the next row a description sits left with "New list" right. The page then has two blue primary buttons ("New list", "Add task"). "Open group" is a small pill under the list title and reads as a status badge.
- Fix: Put "Refresh" and "New list" in the page header bar. Make "Add task" the only primary inside the selected list, and "New list" secondary. Render "Open group" as a link with an arrow beside the group name.
- Owner: feature:rooms
- Verify: Screenshot: one row of header actions, one primary button in view.

### DF-21: Deleting a schedule takes one click with no confirmation and no undo
- Screen: flightdeck, Automations tab (state not captured) / desktop
- Severity: P1
- Evidence: `web/src/features/rooms/SchedulesTab.tsx:269-284` (Delete calls the API at once), `:246-260` ("Run now" is the primary button on every card), `:201-205` (`Every ${s.intervalSec}s`, `Cron "<expr>"`, `Target <code>…</code>`), `:171` (target placeholder "agent:name, room:group, workflow:name"), `web/src/features/rooms/WorkflowsTab.tsx:89` (run id in `<code>`)
- Problem: "Delete" sits in the same row as "Pause", "Run now" and "Runs" and removes the schedule on the first click. Intervals print in seconds ("Every 3600s"). The target is free text in address syntax. Every card has a blue primary button, so a list of ten schedules has ten primaries.
- Fix: Confirm delete in a dialog that names the schedule, or delete with an Undo toast. Move Delete to an overflow menu. Format the interval with the DS `duration` helper ("Every hour"). Use the agent/group picker from DF-18 for the target. Make "Run now" a secondary button.
- Owner: feature:rooms
- Verify: E2e: clicking Delete opens a dialog; the schedule is still in the list until the user confirms. `expectCleanCopy`: no `\d+s` interval text.

### DF-22: Role names and mention chips use monospace
- Screen: rooms, room / desktop
- Severity: P2
- Evidence: `shots/desktop-light/room.png` ("Operator", "Coordinator", "Verifier", "Worker", "@all", "@apparish-auth"); `web/src/features/rooms/RoomWorkspace.tsx:390`, `:658`, `:843`, `:909`; also `web/src/features/catch-up/CatchUp.tsx:365` (file count pill)
- Problem: `web/DESIGN.md` allows monospace only for code, paths and commands. Roles, mention shortcuts, message numbers and a "3 files" pill are plain words.
- Fix: Remove `font-mono` in these places. Keep the message number in tabular numerals (`ds-num`).
- Owner: feature:rooms, feature:catch-up
- Verify: Screenshot of a group: only the branch names and commands are monospace.

---

## E. Usage and Diagnostics

### DF-23: "Model prices…" is hidden as the last option of the Machine filter, and filters look like a breadcrumb
- Screen: usage / desktop / light, dark, narrow
- Severity: P1
- Evidence: `shots/desktop-light/usage.png` ("Usage › All machines › All harnesses"); `web/src/features/usage/UsageView.tsx:205-261`, `:224`, `:234` (`<option value={"\0prices"}>Model prices…</option>`)
- Problem: The header reads as a path, so users expect to click "Usage" to go up. In fact the two items are filters. The only way to open the model price editor is to open the Machine filter and pick an option that is not a machine. Codex shows "No price", but nothing near it leads to prices.
- Fix: Show the two filters as labelled controls in a filter row ("Machine: All", "Harness: All"). Add a "Model prices" button to the header actions, and make "No price" a link that opens the price sheet for that harness.
- Owner: feature:usage (`web/src/usage`)
- Verify: E2e: a button named "Model prices" exists in the header; the Machine control lists only machines.

### DF-24: The line under the total mixes three cost labels and reads as "cost unavailable"
- Screen: usage / desktop / light, dark, narrow
- Severity: P1
- Evidence: `shots/desktop-light/usage.png` ("35 sessions · API estimate · Cost unavailable · Local inference"); `web/src/usage/model.ts:47-55` (labels joined with " · ")
- Problem: Under "$245.62" the caption lists every cost source in the data. A reader takes "Cost unavailable" as a statement about the total they are looking at. The meaning is behind a small info icon only.
- Fix: Write a sentence: "35 sessions. Estimated from API prices." and, when it applies, a second line "Not included: Codex (no price set), local models." with a link to prices.
- Owner: feature:usage (`web/src/usage`)
- Verify: Screenshot: the caption is one or two sentences; `expectCleanCopy` finds no " · Cost unavailable · ".

### DF-25: Usage problem and empty states are raw or bare
- Screen: usage / desktop / light, dark
- Severity: P2
- Evidence: `shots/desktop-light/usage.png` ("mbp-b is asleep" in an amber bar with no icon), `.../desktop-dark/usage.png` (the Codex series is a bright white line on the x-axis); `web/src/features/usage/UsageView.tsx:480-494` (prints `m.error` as received), `:82-94`, `:98-105`; breakdown rows print model ids such as "claude-opus-5-5"
- Problem: The bar does not say what the sleeping machine means for the numbers (its usage is not counted; the label exists only in `aria-label="Machines not counted"`). The breakdown shows raw model ids although the DS has `shortModel`. In the chart the unpriced Codex series draws a flat line at zero that looks like a second axis.
- Fix: Banner text: "Not counted: mbp-b (asleep). Totals may be low." with a neutral notice tone and an icon. Use `shortModel` for breakdown labels with the full id in a tooltip. Do not draw series with no cost in the cost chart; list them under the legend as "No price".
- Owner: feature:usage (`web/src/usage`)
- Verify: Screenshot in dark: no white line on the axis; banner names the effect.

### DF-26: Diagnostics has no "Check again" control and no way to show only problems
- Screen: diagnostics / desktop / light, dark, narrow
- Severity: P1
- Evidence: `shots/desktop-light/diagnostics.png` (header holds only "Checked 22s ago"); `web/src/features/diagnostics/DiagnosticsView.tsx:204-218` (no refresh control; every machine becomes a summary row and a full section), `web/src/features/diagnostics/model.ts:35`, `:46` (15 s stale time only)
- Problem: After the user fixes something they cannot run the checks again; they must reload the page or wait. "No report" machines (mbp-b, desk) give no reason and no action in the summary. The mock shows 4 machines, but the fleet has 200: the page would list 200 rows and then 200 sections with no filter for "problems only".
- Fix: Add a "Check again" button beside "Checked 22s ago" and a per-machine retry on "No report" rows with the reason ("asleep", "unreachable", "old version"). Make the four summary numbers filters (click "1 Problems" to show only those machines). Collapse machines with all checks passed into one line.
- Owner: feature:diagnostics
- Verify: E2e: clicking "Check again" triggers a diagnostics request; clicking "Problems" leaves only machines with problems.

### DF-27: Diagnostic lines are raw daemon text
- Screen: diagnostics / desktop / light, dark, narrow
- Severity: P2
- Evidence: `shots/desktop-light/diagnostics.png` ("upgrade pulsar on mbp-a (2.0.3; newest is 2.1.0)", "background service not loaded (~/Library/LaunchAgents/dev.pulsar.daemon.plist)", "mbp-b (macOS): asleep 14m"); `web/src/features/diagnostics/DiagnosticsView.tsx:101-117`, `:123-131`
- Problem: Messages start in lowercase, put file paths in the middle of a sentence in sans-serif, and the version warning appears twice (the fleet banner and again on the machine). Notes also use the needs-you amber (see DF-12).
- Fix: Map known check codes to written sentences in `model.ts` ("The background service is not loaded." with the path in `<code>` and a "Copy fix command" button, which `parts.tsx:139-158` already supports). Show the upgrade notice once, on the machine, and keep the fleet banner as a count ("2 machines run an older Pulsar").
- Owner: feature:diagnostics
- Verify: `expectCleanCopy` on `#/diagnostics`: every check line starts with a capital letter.

---

## F. New agent, Sensitive, Sharing

### DF-28: The Sensitive screen is unstyled and shows approvals without their details
- Screen: new → Sensitive (state not captured) / desktop
- Severity: P1
- Evidence: `web/src/features/launch/Sensitive.tsx:107-272`: bare `h1` (`:109`), inputs with `className="block w-full border p-2"` (`:135`, `:147`), every action is an `lp-chip` (`:110`, `:124`, `:156`, `:201`, `:252`, `:264`), raw ids (`:129` `s.id.slice(0, 8)`, `:169`, `:217` `<code>{current.sessionId}</code>`), "Resume session ID (optional)" free text (`:144-151`), bare error (`:118`), transcript as `<p><strong>Role</strong> text</p>` (`:219-224`), permission cards as a title plus chips (`:226-241`)
- Problem: This screen handles the most private sessions and looks like a debug form: default borders, no layout, chip-size buttons for "Open sensitive session" and "Close session", session ids as labels. A permission request shows only `card.title` and option chips; it does not use `ApprovalDetails`, which `web/DESIGN.md` requires for every approval (tool, exact arguments, where). The user approves with less information than in a normal session.
- Fix: Rebuild with DS fields and buttons: a form card (workspace picker, optional "Resume" list of found sessions by date and first message), one primary "Open sensitive session", the transcript through `Transcript`, and approvals through `ApprovalDetails` with the standard decision buttons. Replace ids with dates and names.
- Owner: feature:launch (with design-system for `ApprovalDetails` reuse)
- Verify: Screenshot of the Sensitive form and of a pending permission in light and dark. E2e: a permission card renders the `ApprovalDetails` component (tool name, arguments and working folder are in the DOM).

### DF-29: Destructive actions use `window.confirm`
- Screen: session header "Make sensitive"; Sensitive "Remove folder restriction" (states not captured) / desktop
- Severity: P1
- Evidence: `web/src/features/sharing/register.tsx:66-75` ("Close this agent and reopen it as Sensitive? Pulsar will remove its local archive. Copies already sent to others cannot be recalled."), `:108-117` (plain small button beside "Share session"), `web/src/features/launch/Sensitive.tsx:176-183`
- Problem: "Make sensitive" closes the agent and deletes its local archive. It is a plain small button in a crowded header, and the only guard is a browser dialog with "OK / Cancel" that is unstyled, shows the site origin, and can be suppressed by the browser. The git feature already confirms inside the app (`web/src/features/git/GitDesktop.tsx:288`, `run.confirm`).
- Fix: Use the app dialog (`components/ui/dialog`) with a title ("Make this session sensitive?"), the three consequences as a list, a danger button "Close and reopen as Sensitive" and Cancel. Move "Make sensitive" into the session overflow menu. Do the same for "Remove folder restriction".
- Owner: feature:sharing, feature:launch
- Verify: Grep: no `window.confirm` in `web/src`. E2e: the action opens a `role="dialog"` with a button in the danger style.

### DF-30: "Share session" is a toggle whose label cannot say how to turn it off
- Screen: session header (state not captured) / desktop
- Severity: P2
- Evidence: `web/src/features/sharing/register.tsx:118-131` (label "Shared" or "Share session", meaning only in `title`), `:57-59` (`toast(String(error))` shows "Error: …"), `:40` (load errors are swallowed and the button does not render)
- Problem: When on, the button reads "Shared" and looks like a status. The effect ("teammates can read, send instructions and approve actions") is only in a hover tooltip, although it gives other people approval rights. A failed change shows the raw error string.
- Fix: Use a popover: "Share session" opens a small panel with the three effects and a switch; when on, the trigger shows a people icon and "Shared". Map errors to sentences ("Couldn't change sharing. Try again.").
- Owner: feature:sharing
- Verify: E2e: clicking the control shows the effects text before anything changes; a failed PUT shows a toast without "Error:".

### DF-31: "Continue in → Existing conversation…" does nothing when the prompt is empty
- Screen: new (control shown only when destinations exist; state not captured) / desktop
- Severity: P1
- Evidence: `web/src/features/launch/Draft.tsx:1159-1193`, `:1170` (`if (!dest || !text?.trim()) return;`)
- Problem: The user picks a conversation from the menu and nothing happens, with no message. The select then still shows the placeholder. The rule (type a message first) is not stated.
- Fix: Disable the control with a visible hint ("Write a message to continue in another conversation") until there is text, or let the choice open that conversation with an empty draft.
- Owner: feature:launch
- Verify: E2e: with an empty prompt the control is disabled and has a described-by hint; with text, choosing an option navigates.

### DF-32: New agent shows raw harness ids, a default `<details>` and jargon
- Screen: new / desktop / light, dark, narrow
- Severity: P2
- Evidence: `shots/desktop-light/new.png` ("claude · New worktree", "codex · New worktree"; send button is a "↵" square while the session composer in `.../desktop-light/changes.png` uses an "↑" button); `web/src/features/launch/Draft.tsx:911-919` (`p.harness`), `:966-1007` ("First-turn settings" with free-text "Model ID"), `:1136-1137` ("…as a patch from inspect_agent"), `:1038-1099` (errors as centered 13 px red text with link buttons), `:727-733` (native checkbox inside a chip for "Share session")
- Problem: Profile cards say "claude" and "codex" where the rest of the app says "Claude Code" and "Codex". "First-turn settings" is a browser-default disclosure with text inputs. "Sensitive" and "Share session" are chips with no explanation of what they change. The two composers use different send icons.
- Fix: Use `harnessName()` in the profile subtitle. Replace the `<details>` with a "Model" chip in the composer bar that opens the same picker as the session composer. Give "Sensitive" and "Share session" a tooltip or a one-line helper. Use the same send button as the session composer.
- Owner: feature:launch
- Verify: `expectCleanCopy` on `#/new`: no lowercase "claude ·" or "codex ·". Screenshot: both composers have the same send button.

---

## G. Hand off, Broadcast results, Hosted agents

### DF-33: Choosing a hand-off destination takes three controls, and the disabled Send button gives no reason
- Screen: handoff / desktop / light, dark, narrow
- Severity: P1
- Evidence: `shots/desktop-light/handoff.png`; `web/src/features/handoff/Handoff.tsx:299-335` (search input, then a native select, then "Load more sessions"), `:351-365` (primary disabled without a target), `:336-349`, `:406`
- Problem: With about 3,000 agents the user types in "Search sessions", then opens a separate select to see whether anything matched, and may need "Load more sessions" to page the select. The results never appear near the search field. "Send reviewed handoff" is disabled and pale with no hint that a destination is missing. "Choose a new agent" beside it is the more common path but looks secondary and unrelated to "Destination".
- Fix: One combobox: type to search, results listed under the field with name, harness, machine and tags ("Original worktree", "Limit reached"), infinite scroll inside the list. Add "New agent…" as the first item. Under the disabled button show "Choose a destination to send".
- Owner: feature:handoff
- Verify: E2e: typing in the destination field shows a result list; with no destination, the page shows the helper text; picking a result enables Send.

### DF-34: Hand off header and copy details
- Screen: handoff / desktop / light, dark, narrow
- Severity: P2
- Evidence: `shots/desktop-light/handoff.png` ("FROM" and the name far apart, "claude · studio"); `web/src/features/handoff/Handoff.tsx:242-251`, `:246` (`source.harness` raw, while `:321` uses `harnessName`), `:254`, `:286-296`, `:376`, `:388` ("Unlock draft after checking destination"), `:400` ("Retry same send")
- Problem: The source card shows the raw harness id. "FROM" sits in a wide grid cell away from the name. Status and error messages are plain paragraphs. Recovery buttons use internal words ("Retry same send", "Unlock draft…", "receipt"). The instruction text the user must review is full of ids and tool names (`agent:studio/claude:a8da2c36`, `inspect_agent`, `view "brief"`), with no plain summary of what will be sent.
- Fix: Header as one row: avatar, name, "Claude Code on studio", link. Use `harnessName`. Rename actions to "Send again" and "Edit and resend". Above the textarea add one summary line ("The next agent gets a link to this conversation, its changes and this note") and fold the tool instructions into a collapsed "Technical instructions" part.
- Owner: feature:handoff
- Verify: `expectCleanCopy` on `#/handoff`: no "claude ·" and no raw agent id outside the collapsed part.

### DF-35: "This broadcast is unavailable" is a dead end
- Screen: broadcast-results / desktop / light, dark, narrow
- Severity: P1
- Evidence: `shots/desktop-light/broadcast-results.png`; `web/src/features/broadcast-results/Results.tsx:48-63`, `:167`
- Problem: For a broadcast that no longer exists the page shows one sentence and a button "Retry loading receipts". Retry cannot help when the answer is "not found". There is no reason (expired? wrong link?), no link to recent broadcasts or to the composer, and "receipts" is an internal word. The title is an unstyled `h1`.
- Fix: For `not_found`: an empty state "This broadcast is no longer available" with one line on why (for example results are kept for N days) and actions "New broadcast" and "Back to Agents". Keep "Try again" only for network and server errors.
- Owner: feature:broadcast-results
- Verify: E2e: open `#/broadcast-results/unknown`: no "Retry" button; a link to the broadcast composer exists.

### DF-36: Broadcast results list has no select-all, no status filter and no summary
- Screen: broadcast-results (populated state not captured) / desktop
- Severity: P1
- Evidence: `web/src/features/broadcast-results/Results.tsx:79-92` ("Recipients · N", "N loaded · M with replies"), `:96-127` (one native checkbox per row), `:129-142` ("Load more recipients"), `:143-159`
- Problem: A broadcast to "all" reaches about 3,000 agents. The page loads them in pages, shows only how many are loaded, and offers one filter ("Replies only"). The user cannot see how many failed or are unread, cannot filter to "failed" or "no reply", and has to tick boxes one at a time to write a follow-up. The header does not show when the broadcast was sent.
- Fix: Add a summary row of counts by state (Delivered, Read, Replied, Failed, Unknown) that works as filters, a "Select all shown" checkbox in the list header, the sent time under the quoted message, and a status pill built from the DS `StatusBadge`.
- Owner: feature:broadcast-results
- Verify: Screenshot of a 500-recipient mock: counts by state in view. E2e: "Select all shown" selects every visible row and the footer reads "Write follow-up to N".

### DF-37: Hosted agents error says what to do but not what happened, and the page is otherwise empty
- Screen: hosted / desktop / light, dark, narrow
- Severity: P1
- Evidence: `shots/desktop-light/hosted.png`, `.../desktop-dark/hosted.png`; `web/src/features/hosted/HostedView.tsx:374-380`, `web/src/features/hosted/HostedAction.tsx:23-35`, `web/src/features/hosted/hosted.css:23-25`
- Problem: After a failed load the page shows "Refresh to load hosted agents again." in an amber bar with `role="status"`. It does not say that loading failed, the Refresh button is in another corner, and amber means "needs you" elsewhere. The rest of the page is blank: no explanation of what hosted agents are.
- Fix: Use the shared `ErrorState` (DF-08): "Couldn't load hosted agents." with a Retry button in the message, `role="alert"`, danger tone. When there is no saved report, add one line on what the page shows (cloud tasks from Codex, Copilot and others).
- Owner: feature:hosted
- Verify: Screenshot with the hosted endpoint blocked: the message names the failure and has a Retry button inside it.

### DF-38: Hosted agents uses its own vocabulary and shows raw ids
- Screen: hosted (populated state not captured) / desktop
- Severity: P2
- Evidence: `shots/desktop-light/hosted.png` (title "Hosted agents", field "Search tasks"); `web/src/features/hosted/HostedView.tsx:173-175` ("Task ID" row), `:330-342` (rem-based spacing and its own search field), `web/src/features/hosted/HostedAction.tsx:245` ("Environment ID" free text), `:181` and `web/src/features/hosted/HostedReceipts.tsx:66-69`, `:92`, `:129` ("receipt" wording, raw `e.message`), `web/src/features/hosted/HostedTaskDetail.tsx:136` (provider output in a bare `<pre>`)
- Problem: The page is called "Hosted agents" but everything in it is a "task". The user must paste a Codex "Environment ID" from memory. Errors can be raw exception text. "Check request receipt" and "No receipt on the original machine" expose the delivery mechanism. Spacing is in rem with values off the 4 pt grid (0.45rem, 0.65rem), so the page density differs from its neighbors.
- Fix: Name the page "Hosted tasks" or call the items agents, not both. Offer known environments in a picker when the provider can list them. Replace "receipt" with "status" ("Check status", "Status unknown"). Use `CodeBlock` for provider output. Move spacing to `--ds-space-*`.
- Owner: feature:hosted
- Verify: `expectCleanCopy` on `#/hosted` with mock data: no "receipt", no raw task id in rows.

---

## H. Files, Changes, PR review

### DF-39: Files shows the same folder twice and no page identity
- Screen: file / desktop / light, dark, narrow
- Severity: P2
- Evidence: `shots/desktop-light/file.png`; `web/src/features/files/FilesPage.tsx:587-627`, `:296-336`, `:329-333`
- Problem: At the project root the left tree and the right list show the same seven names. The right list has only a name per row (no size, no modified time, no change mark), so it adds nothing to the tree, and each row is 41 px high in a mostly empty pane. The header is a 13 px grey "apparish" with no title, no agent name and no machine, so a cold link does not say whose files these are. The "7" at the right of the filter has no label. A truncated folder says "Showing the first N entries." with no way to see the rest. `web/DESIGN-REVIEW.md:403` notes the duplication; the filter field was added but the duplicate list remains.
- Fix: Make the right pane useful for folders: a table with Name, Size, Modified and a git status mark, or show the folder's README. Put "Files · apparish-auth on studio" in the shared header with the breadcrumb under it. Label the count ("7 items"). Add "Show more" for truncated folders.
- Owner: feature:files
- Verify: Screenshot of `#/file/<id>`: header names the agent; rows show at least one more column than the tree.

### DF-40: Git status in Changes is a single colored letter, and large counts are unformatted
- Screen: changes / desktop / light, dark
- Severity: P2
- Evidence: `shots/desktop-light/changes.png` ("M", "A", "D", "R", "?", "7 files +18233 −17912", "Branch vs base 1"); `web/src/changes/FileList.tsx:4-14`, `:25-45`
- Problem: Status is one letter with color and a hover title. `web/DESIGN.md` asks for shape plus word for status. "+18233 −17912" has no thousands separators here or in the session header. The "1" after "Branch vs base" has no label.
- Fix: Keep the letter but give each status its own icon shape (plus, minus, arrow, dot) or show the word on the selected row. Format counts with the DS `num` helper. Label the count ("1 commit").
- Owner: feature:changes (`web/src/changes`)
- Verify: Screenshot: counts read "+18,233 −17,912".

### DF-41: PR review loading, error and "no PR" are one grey sentence
- Screen: pr (states not captured) / desktop
- Severity: P1
- Evidence: `web/src/features/prreview/ReviewDesktop.tsx:211-224`, `web/src/features/prreview/Review.tsx:189-194` (`"Loading…"`, "Couldn't read this PR.", "No PR for this branch.")
- Problem: While the review loads the page is a back button and the text "Loading…", against the DS rule that skeletons match the real layout. A failed request shows "Couldn't read this PR." in the same muted style with `role="status"` and no retry. "This agent is gone." has no next step.
- Fix: Show a skeleton with the header, tabs and two cards. Use the shared `ErrorState` with Retry. For "no PR", offer "Create PR" (the git feature has the flow) or "Back to <agent>".
- Owner: feature:prreview
- Verify: Screenshot with the review endpoint delayed 3 s (skeleton) and blocked (error with Retry).

### DF-42: PR header details
- Screen: pr / desktop / light, dark, narrow
- Severity: P2
- Evidence: `shots/desktop-light/pr.png` (the external-link icon sits alone on a second line under the title; the tab label reads "Files 4 2 open"); `web/src/features/prreview/Review.tsx:161-169`, `web/src/features/prreview/ReviewDesktop.tsx:229-247`, `:281` (Summary and Checks are capped at 860 px and left-aligned while Files is full width)
- Problem: The link icon wraps to its own line. Two numbers in a row in the Files tab ("4 2 open") are hard to read. Summary content hugs the left edge with about 280 px empty on the right at 1440 px, and Files then jumps to full width.
- Fix: Keep the icon inline with `whitespace-nowrap` on the last word plus icon. Write the tab as "Files 4 · 2 open threads" with the count in a `CountBadge`. Center the Summary column or use the same left edge and width rule as other reading pages (DF-05).
- Owner: feature:prreview
- Verify: Screenshot at 1440 and 1100 px: icon on the title line.

---

## I. Session-attached features without a route (code review)

### DF-43: Split pane titles come from route slugs and raw ids
- Screen: split workspace (state not captured) / desktop
- Severity: P2
- Evidence: `web/src/features/splits/SplitWorkspace.tsx:35-47` (`r.name.replace(/-/g, " ")` gives "catch up", "flightdeck", "broadcast results"; `?? r.id` shows a raw agent id; `r.id` for nodes), `:183-193` (a grey 7 px dot before the title with no meaning)
- Problem: A pane that shows the Inbox is titled "catch up", Tasks is "flightdeck", and an agent that is not loaded yet shows its id. These do not match the page titles ("Inbox", "Tasks", "Hosted agents"). The dot looks like a status dot but never changes.
- Fix: Let each page register its title (the registry already has labels for navigation) and use it here. For agents show the name or "Loading…" in a skeleton, never the id. Replace the dot with the agent's `StatusDot` or remove it.
- Owner: feature:splits (with shell-desktop for the registry title)
- Verify: E2e: open Inbox and Tasks in split panes; the pane titles are "Inbox" and "Tasks".

### DF-44: Issue chip always looks "open", and long issue text ends in a bare "…"
- Screen: session header issue popover (state not captured) / desktop
- Severity: P2
- Evidence: `web/src/features/issues/IssueDesktop.tsx:19-26` (always `CircleDotIcon` in success green), `web/src/features/issues/IssueCard.tsx:206-208` (`<p>…</p>`), `:135-139` (error or reason as a muted sentence, no retry)
- Problem: The chip in the header shows a green open-issue icon even when the issue is closed. A truncated body ends with "…" and no "Read more on GitHub". A failed load has no retry.
- Fix: Drive the chip icon and color from the issue state once known (neutral until loaded). Replace "…" with "Continue reading on GitHub ↗". Add Retry.
- Owner: feature:issues
- Verify: E2e with a closed issue: the chip icon is the closed icon. `expectCleanCopy` finds no lone "…".

### DF-45: Queue and limits: reasons live only in tooltips, and some errors are raw
- Screen: composer queue strip, Settings → Usage limits (states not captured) / desktop
- Severity: P2
- Evidence: `web/src/features/queue/Queue.tsx:210` (`title={enabled ? undefined : why}` on a disabled action), `:178-181` (`errorText(e, String(e))`), `:147` ("Message withdrawn" with no undo), `:172` ("Accepted by the Codex queue"); `web/src/features/limits/Section.tsx:79-93` (thresholds as a free-text list in a hand-styled input with legacy `--d-*` tokens; the disabled reason is only a `title`), `:31` ("Try saving again.")
- Problem: Why a queued message cannot be sent now, and why the "Warn at" field is disabled, is visible only on hover and not at all by keyboard or touch. Withdrawing a queued message is instant with no undo. "Warn at" expects the user to type "50, 80, 95" in the right format.
- Fix: Show the reason as helper text under the disabled control. Give "Message withdrawn" an Undo action. Replace the free-text thresholds with removable chips plus an "Add" field, using `ds-input`.
- Owner: feature:queue, feature:limits
- Verify: E2e: a disabled queue action has `aria-describedby` that points to visible text. The thresholds control rejects non-numbers as the user types.

### DF-46: Terminal and git panels: small consistency gaps
- Screen: terminal drawer, git header popovers (states not captured) / desktop
- Severity: P2
- Evidence: `web/src/features/terminal/TerminalDrawer.tsx:553-559` ("Exited 1" pill with the meaning in `title` only), `:703-730` (good error box, but built by hand and not shared); `web/src/features/git/PrCard.tsx:205` ("Loading checks…" as text), `:259` (native select); `web/src/features/git/CommitForm.tsx:45` (`title={f.status}` prints the raw status value)
- Problem: These panels are in better shape than the pages, but they still carry one-off pieces: a text loader in the PR card where the rest of the app uses skeletons, a raw git status value in a tooltip, and an exit code with no words ("Exited with an error (code 1)").
- Fix: Use `ContentSkeleton` for checks, the `STATUS_LABEL` map that `web/src/changes/FileList.tsx:8` uses for the tooltip, and "Exited (code 1)" with a danger `StatusBadge`. Move the terminal error box into the shared `ErrorState` (DF-08).
- Owner: feature:terminal, feature:git
- Verify: Screenshot of the PR card while checks load shows skeleton rows.

---

## Screens reviewed

| Route | desktop-light | desktop-dark | desktop-narrow |
| --- | --- | --- | --- |
| catch-up | ✓ | ✓ | ✓ |
| catch-up-agent | ✓ (shows the full feed, see DF-06; "Review turn" state not captured, reviewed from code) | ✓ (same) | ✓ (same) |
| rooms | ✓ | ✓ | ✓ |
| room | ✓ | ✓ | ✓ (no messages in view, DF-02) |
| flightdeck | ✓ (Tasks tab; Schedules and Workflows tabs: state not captured, reviewed from code) | ✓ | ✓ |
| usage | ✓ | ✓ | ✓ |
| diagnostics | ✓ | ✓ | ✓ |
| new | ✓ (Sensitive screen and launch-error states not captured, reviewed from code) | ✓ | ✓ |
| hosted | ✓ error state only (populated state not captured, reviewed from code) | ✓ error state only | ✓ error state only |
| broadcast-results | ✓ not-found state only (populated state not captured, reviewed from code) | ✓ not-found only | ✓ not-found only |
| file | ✓ (folder view; file view not captured, reviewed from code) | ✓ | ✓ |
| changes | ✓ | ✓ | ✓ (layout failure, DF-01) |
| pr | ✓ (Summary tab; Files and Checks tabs not captured, reviewed from code) | ✓ | ✓ |
| handoff | ✓ | ✓ | ✓ |

Code-only (no route): splits ✓, terminal ✓, queue ✓, issues ✓, limits ✓, sharing ✓, git header panels ✓ (light pass), launch/Sensitive ✓, rooms Schedules and Workflows tabs ✓, rooms modals ✓ (field list only).

Dark mode: no contrast or surface defects found on these routes beyond the ones listed (white Codex line in the usage chart, DF-25; white "Submit review" primary, DF-07).

## Zero data, 500 items, failed request (per page)

| Page | One job | Primary action clear? | Zero data | 500+ items | Failed request |
| --- | --- | --- | --- | --- | --- |
| Inbox results (catch-up) | Read what agents finished | No: three actions per row (DF-16) | Good ("All caught up") | Bad: all rows rendered, 4 per screen (DF-14) | Good: banner with Retry |
| Groups (rooms) | Talk to several agents | Partly: Send is clear, but messages are off-screen (DF-02) | Wrong copy for first use (DF-09) | No search in the group list; 8 member suggestions (DF-18) | Pink box, no retry (DF-08) |
| Tasks (flightdeck) | Track task lists | Two primaries (DF-20) | One grey sentence (DF-09) | All lists and tasks rendered, no filter | Inline error plus toast (DF-08) |
| Usage | See cost and limits | Read-only; price editor hidden (DF-23) | "No usage yet." (DF-09) | Breakdown lists every model | Red text with link (DF-08) |
| Diagnostics | Find broken machines | No re-check action (DF-26) | n/a | 200 rows plus 200 sections, no filter (DF-26) | Per-machine "Couldn't check" text |
| New agent | Start an agent | Yes (prompt), but far from the target (DF-04) | Pickers have empty text | Pickers are searchable (good) | Red text with link actions (DF-32) |
| Hosted agents | Watch cloud tasks | Unclear | "No task list available." (DF-09) | Paged per source (good) | Amber instruction, no reason (DF-37) |
| Broadcast results | See who answered | Appears only after selecting rows | n/a | Paged; no select-all, no status filter (DF-36) | Dead end on not-found (DF-35) |
| Files | Read a file | n/a | "This folder is empty." | Truncated with no "more" (DF-39) | Sentence, no retry (DF-08) |
| Changes | Review a diff | n/a | Good (names the branch) | File list scrolls; fine | Message with Retry (good) |
| PR review | Review and submit | Yes ("Submit review") | "No files changed." | "Showing the first N files." | Grey sentence, no retry (DF-41) |
| Hand off | Move work to another agent | Disabled with no reason (DF-33) | n/a | Native select with paging (DF-33) | Bare red paragraph (DF-08) |

## Cross-cutting patterns

1. No shared page frame: seven header treatments, five content widths, five back/close patterns (DF-05, DF-06).
2. Parallel primitives: `d-btn` vs `ds-btn` vs feature-local buttons; `ds-banner` vs `ds-alert`/`ds-warn`; `d-page-head` vs `ds-page-head`; six segmented/tab controls; fifteen native selects (DF-07, DF-08, DF-10, DF-11). The split follows who wrote the feature, not what the control does.
3. Raw internal data in the UI: slugs (`room:…`), task ids (`t_docs`), agent ids, session ids, harness ids (`claude`), priorities (`P10`), seconds (`3600s`), address syntax (`agent:name`), daemon text, exception strings (DF-17, DF-18, DF-19, DF-21, DF-27, DF-28, DF-30, DF-32, DF-34, DF-38, DF-43).
4. Internal vocabulary: room vs group, catch-up vs Inbox vs results vs turns, receipt, lane, flightdeck, "same send" (DF-15, DF-17, DF-34, DF-35, DF-38, DF-43).
5. Amber used for non-needs-you states on eight screens (DF-12).
6. Error and empty states are mostly one sentence with no action; only Inbox, Changes and Terminal have a designed state (DF-08, DF-09, DF-35, DF-37, DF-41).
7. Nothing scales to the fleet: no list windowing, search or status filters on Inbox results, Diagnostics, Broadcast results, group members and hand-off destinations (DF-14, DF-18, DF-26, DF-33, DF-36).
8. Destructive or high-impact actions with weak guards: `window.confirm` (2 places), one-click schedule delete, one-click member removal, instant queue withdraw (DF-18, DF-21, DF-29, DF-45).
9. Reasons hidden in `title` tooltips: disabled buttons, sharing effects, status letters, exit codes (DF-30, DF-33, DF-40, DF-45, DF-46).
10. Phone sizing and layout rules leak into desktop pages (44 px controls), and two layouts break at 1100 px (DF-01, DF-02, DF-13).
