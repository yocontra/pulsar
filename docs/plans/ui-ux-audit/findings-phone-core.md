# Findings: PHONE CORE (phone shell, light / dark / large text)

Scope: 37 routes x `phone-light`, `phone-dark`, `phone-large-text`. Report only. Nothing in the repository was changed.

Paths: code paths are relative to the repository root. Screenshot paths start with `shots/` (temporary capture folder).
Derived files (not evidence, only half-scale contact sheets that I made to view many shots): `pc-sheets/`.

## Read this first: three capture facts that change how to read the shots

1. **Root font size in `phone-light` and `phone-dark` is 13 px, not the 17 px of a real iPhone.** The phone shell sets `font: -apple-system-body` (`web/src/styles/ios.css:164-170`). Playwright WebKit on macOS resolves this to 13 px. The metrics show it: `h2` = 9.945 px (0.765 rem x 13). All rem-based sizes (text, `min-h-9`, `max-w-sm`, rem paddings) are 24% too small in these two variants. Pixel-based parts (tab bar, 44 px minimums) are true. `phone-large-text` forces a 23 px root, which is 1.35x the real default. The real default look is between the two. **Do not report "tiny text" or "narrow control" from the light/dark shots without a check in CSS.** In this file, all hit-target numbers are computed for a 17 px root.
2. **The CSP console error is made by the capture tool, not by the app.** "Refused to apply a stylesheet because its hash, its nonce, or 'unsafe-inline'…" appears on each phone route and on no desktop route (the capture script removes duplicate messages, so the metrics do not give a count). The difference is the browser, not the shell: phone variants use WebKit, desktop variants use Chromium (`capture.mjs:189-194`). Before each screenshot, Playwright adds and removes an inline `<style>body {}</style>` when the page delegate asks for it (`node_modules/playwright-core/lib/coreBundle.js`, function `inPagePrepareForScreenshots`, branch `if (syncAnimations)`). `shouldToggleStyleSheetToSyncAnimations()` returns `true` for `WKPage` (WebKit, line 49660) and `false` for `CRPage` (Chromium, line 39284). The production CSP (`default-src 'self'`, no `style-src`; `web/mock/http.ts:27`) blocks it. The blocked style is empty, so it cannot change what the user sees. The repo already knows this: `web/e2e/fixtures.ts:101-105` ignores this message for screenshot runs. I also searched the app source and the built `dist/web/_app` chunks: the app does not add inline `<style>` on phone pages (Ionic and Sonner styles go through constructable stylesheets, `web/astro.config.mjs`). The one known app-side source of blocked inline styles is the lazy Mermaid / d3 / cytoscape code for diagrams in a conversation (`web/e2e/fixtures.ts:79-112` filters it); it does not load on any route of this scope. No control in the shots is unstyled because of CSP. **No finding.**
3. **Some states were not captured.** All routes of one variant share one browser context, so saved data exists before `offline` and `slow` run.
   - `home-scrolled`: the scroll action failed ("Mouse wheel is not supported in mobile WebKit"). The shot is the top of Home. State not captured.
   - `slow`: the shot is Home with saved data, not a cold first load. State not captured. Reviewed from code (PC-04).
   - `offline`: the shot is the saved-data view (real state). A cold offline start (no saved data) was not captured. From code, it shows a designed failure screen with "Try Again" (`web/src/mobile/StatusScreens.tsx:37-45`, `web/src/mobile/PhoneApp.tsx:82`). That screen is fine.
   - `settings-agent-activity`, `settings-usage-limits`, `settings-diagnostics`, `settings-automations`: the capture used the wrong URL slug. Extension sections have the id `x-<id>` (`web/src/mobile/SettingsPage.tsx:137-180`), so `#/settings/agent-activity` gives the fallback screen. The real sections were not captured. The fallback screen itself is PC-33.
   - `ask`: goes to Home by design (`web/src/lib/hash.ts:105-106`). `notfound`: shows Home; this is real behaviour (PC-05).
   - Fixture text such as `<U+202E>`, `xss<img src=x…>` is test data and the security marker of `visible()`. It is not a defect.
   - Metrics "unlabeled" hits for `ion-button…` elements are false. The metric reads `aria-label` on the host element (`capture.mjs:99-100`), but Ionic moves it to the inner button (noted in `web/DESIGN-REVIEW.md:309-310`). The labels exist in the source: back button (`web/src/mobile-ui/BackButton.tsx:32`), Home header buttons (`web/src/features/launch/register.tsx:24`, `web/src/features/usage/register.tsx:90`). The hit `button.w-8.h-8` on `search-query` is real: see PC-23.

---

## Offline, slow, and wrong links

### PC-01: Saved-data view shows two notices that disagree, and one says the data is "a few seconds old"
- Screen: offline (all tabs) / phone / light, dark, large text
- Severity: P0
- Evidence: shots/phone-light/offline.png, shots/phone-large-text/offline.png; `web/src/components/App.tsx:44-48`; `web/src/mobile/Home.tsx:539-559`; `web/src/mobile/RecentSessions.tsx:167-172`
- Problem: When the phone has a network but cannot reach the daemon (Mac asleep, Tailscale off: the usual case), the user sees a strip "Offline · Showing saved data" and, below it, a card "Reconnecting… What you see may be a few seconds old." The data can be hours old. The "RECENTLY ACTIVE" header keeps its green live dot and the agent avatars keep their live status dots. There is no "last updated" time.
- Fix: Show one notice. In `Home.tsx` `ConnectionBanner`, return `null` when `offlineView()` is true, or make it the only notice with the text "Offline. Last updated <time>." Add the time of the saved data to the strip (`App.tsx:44-48`, data from `web/src/data/saved.ts`). Hide `.p-deck-led` and show statuses in a muted style while `offlineView()` is true.
- Owner: shell-phone
- Verify: e2e: abort `**/api/**` with saved data; assert that exactly one status element contains "Offline", that no element contains "few seconds", and that the notice contains a time.

### PC-02: The offline strip covers the top of the header
- Screen: offline (every page) / phone / light, dark, large text
- Severity: P1
- Evidence: shots/phone-light/offline.png, shots/phone-dark/offline.png, shots/phone-large-text/offline.png; `web/src/styles/app.css:801-826`; `web/src/styles/ios.css:7-9`
- Problem: The 28 px strip sits on top of the Home search field (in dark its text is drawn over "Search"). `app.css:802-805` tries to move the header down with `--sat`, but that rule is inside `@layer components` and `ios.css:7-9` sets `--sat` on `:root` with no layer. Unlayered rules win over layered rules, so the header does not move. (Checked: `@layer components` opens at `app.css:82` and is still open at line 801; `ios.css` is imported with no layer in `web/src/pages/index.astro:4`; the header reads the inset from `--sat` through `web/src/mobile/theme.css:60` and `web/src/mobile-ui/ui.css:179`.) On pushed pages the strip covers the nav bar. This is not a status-bar capture effect: the strip and the header both start at the same inset.
- Fix: Move the `:root:has(#app > .offline-notice)` rule out of the layer (or into `ios.css` after line 9). Also change the strip colour: it uses `--ds-needs-soft` / `--ds-needs-text` (amber), and `web/DESIGN.md:153` keeps amber for needs-you only. Use the neutral secondary surface.
- Owner: shell-phone
- Verify: Screenshot of `offline`: the full search field is visible below the strip. e2e: the top of `.p-home-search` is >= the bottom of `.offline-notice`.

### PC-03: No pull to refresh on Home or Inbox, and no manual retry in the saved-data view
- Screen: home, needs, offline / phone / all themes
- Severity: P1
- Evidence: `web/DESIGN.md:273-274` ("Pull to refresh: pull the home list down from the top"); `web/DESIGN-REVIEW.md:296-298` (IonRefresher was in the Ionic build); a search of `web/src` for "refresher" and for the word "pull" (any case, minus git text) finds no refresh code; `web/src/styles/ios.css:105` and `:116` set `overscroll-behavior: none`; `web/src/data/bridge.ts:175-243` (only automatic retry: every 10 s, on `online`, on page show)
- Problem: The design contract promises pull to refresh. It is gone. In the saved-data view the user has no control to try again now; they must wait up to 10 s or leave and come back. This is a regression against DESIGN.md and the phone review.
- Fix: Put `IonRefresher` back on the Home list and the Inbox list (`web/src/mobile/Home.tsx` `HomeImpl`, `web/src/mobile/NeedsPage.tsx:215`). On pull, call the same retry that `bridge.ts` uses.
- Owner: shell-phone
- Verify: e2e touch drag from the top of Home: `ion-refresher` becomes active and one `/api/` request is sent.

### PC-04: After the app mounts, a slow first load is an endless skeleton with no message
- Screen: slow (cold first load) / phone / all themes. State not captured; reviewed from code.
- Severity: P1
- Evidence: `web/src/mobile/Home.tsx:626-634` (`SkeletonRows count={9}` while there is no `hello`); `web/public/boot.js:407-412` (the "Slow connection. Still loading." text exists only before mount, after 6 s); `web/src/api/client.ts` (no timeout on `hello`)
- Problem: Before mount there is a good slow message. After mount, if the first API answer is slow, the user sees nine grey rows for an unlimited time. There is no text, no time limit and no retry.
- Fix: In `CompactHomeList`, after about 6 s without `hello`, show the same line as the boot shell ("Slow connection. Still loading.") above the skeleton and a "Try Again" button. Add a timeout to the first `hello` so the failure screen (`StatusScreens.tsx`) can appear.
- Owner: shell-phone
- Verify: e2e: cold context, delay `**/api/**` by 15 s; after 7 s assert the visible text "Still loading" and a retry button.

### PC-05: Unknown and retired links open Agents home with no message (extends known issue 1 to the phone)
- Screen: notfound, ask / phone / all themes
- Severity: P1
- Evidence: shots/phone-light/notfound.png, shots/phone-light/ask.png; `web/src/lib/hash.ts:105-109`; `web/src/mobile/pages.tsx` (`case "page"` without a phone page returns `<Home />`)
- Problem: `#/does-not-exist` and `#/ask` show the normal Home. A person who opens an old link or an old notification gets no sign that the target is gone. This is the phone side of the known desktop problem.
- Fix: Keep the redirect to Home, but show a toast ("That page is not available.") when `parseHash` falls back. For `ask`, redirect to Search with the query if there is one.
- Owner: shell-phone
- Verify: e2e: open `/#/does-not-exist`; assert a toast with "not available" and the URL `#/`.

## Agent page

### PC-06: The command in the approval card is syntax-highlighted
- Screen: agent, agent-needs, approval / phone / light, dark, large text
- Severity: P1
- Evidence: shots/phone-light/agent.png, shots/phone-large-text/agent.png (blue `rm`, brown `-rf`, green `dist`); `web/src/approval/ToolInput.tsx:18-24` and `:75` (`<InlineCode code={command} lang="bash" />`); `web/src/session/highlight.tsx:147-163`; rule: `web/DESIGN.md:130-132` ("Never syntax-highlight approval arguments.")
- Problem: The design contract forbids colour on approval arguments, because colour gives some parts of a command more weight than others at the moment of a security decision. The card colours the Bash command.
- Fix: In `ToolInput.tsx` `Code`, render plain text with the `Marked` / `visible()` markers only (as `PathLine` does at line 32-34). Keep one text colour.
- Owner: feature:approval (`web/src/approval/*`)
- Verify: e2e on `#/approval/<id>`: `.ds-ap-code` has no descendant with a token colour class; all text nodes have the same computed colour except the red markers.

### PC-07: The effect of "Allow for Session" is the smallest and lightest text on the card
- Screen: agent, agent-needs, approval / phone / light, dark
- Severity: P1
- Evidence: shots/phone-light/agent.png, shots/phone-dark/agent-needs.png; `web/src/approval/ApprovalDetails.tsx:106-107`; `web/src/approval/ApprovalCard.tsx:155-159`
- Problem: "Allow for session adds Bash(bun build *)" tells the user that a rule is added for all later commands of that shape. It is footnote size in the tertiary text colour, separated from the button. The same button changes its name and case by harness ("Allow for Session" / "Always allow" / "No Session Rule").
- Fix: Put the rule text directly under the "Allow for Session" button in secondary colour at Subheadline size, or inside the button as a second line. Use one capitalisation style for the three labels.
- Owner: feature:approval
- Verify: Screenshot of `approval`: the rule text is adjacent to the session button; contrast of the rule text >= 4.5:1.

### PC-08: The expiry countdown is an 11 px monospace capsule that does not follow Dynamic Type
- Screen: agent, agent-needs, approval / phone / all themes
- Severity: P2
- Evidence: shots/phone-light/agent.png; `web/src/styles/conversation.css:1452-1459` (`text-[11px]`, `font-family: var(--ds-font-mono)`); rule: `web/DESIGN.md:51` (monospace only for code, paths and commands)
- Problem: "Expires 7:50" is a time, not code. It is set in monospace at a fixed 11 px, so it stays small at larger text sizes. In the `approval` route the header with the countdown also scrolls under the bar (shots/phone-light/approval.png), so the user cannot see the time left while they read the buttons.
- Fix: Use the system font with `font-variant-numeric: tabular-nums` and `font-size: var(--p-foot)`. Show the countdown also in the pinned approval banner or next to the action buttons.
- Owner: design-system
- Verify: Large-text screenshot: the countdown is >= 0.765 rem and visible together with the buttons.

### PC-09: Edge swipe-back is turned off on agent and subagent pages
- Screen: agent, agent-top, agent-needs, approval / phone / all themes
- Severity: P1
- Evidence: `web/src/mobile/stack.tsx:56` (`nav.swipeGesture = page?.view !== "agent" && page?.view !== "subagent";`); no other swipe-back code in `web/src` (search for `swipeGesture`, `swipeBack`); rule: `web/DESIGN.md:275-277`
- Problem: The agent page is the most used pushed page. On it, the only way back is the chevron in the top-left corner, the hardest place to reach with one hand. DESIGN.md promises edge swipe-back on every pushed screen. (Not visible in a screenshot. Check on a device whether the iOS history gesture of an installed PWA covers this.)
- Fix: Enable the gesture on these pages. If the reason was a conflict with code blocks that scroll sideways, start the gesture only at the left screen edge and keep sideways scroll inside the code blocks (`touch-action: pan-x`).
- Owner: shell-phone
- Verify: e2e touch drag from x = 5 on the agent page: the stack pops to the previous page.

### PC-10: Tool rows: the icon tile grows over the label at larger text sizes
- Screen: agent-top / phone / large text (at the default size the tile only goes 1.75 px into the 7 px gap; no overlap)
- Severity: P1
- Evidence: shots/phone-large-text/agent-top.png (the tile covers the start of "Read", "Edited", "test/auth.test.ts"); `web/src/styles/conversation.css:1208-1210` (`grid-template-columns: 28px …`) and `:1252-1253` (`.ds-tool-icon { w-7 h-7 }` = 1.75 rem)
- Problem: The icon column is 28 px but the icon is 1.75 rem: 29.75 px at the default root and 40 px at the large-text root. The tile grows over the verb and the path.
- Fix: Set the first column to `1.75rem` (or `auto`) in `conversation.css:1210`.
- Owner: design-system
- Verify: e2e at root 23 px: the right edge of `.ds-tool-icon` is <= the left edge of `.ds-tool-verb`.

### PC-11: The composer always shows three option chips with no labels; at large text they read "Man…", "fable…"
- Screen: agent, agent-top, agent-needs, approval / phone / all themes
- Severity: P2
- Evidence: shots/phone-light/agent.png, shots/phone-large-text/agent.png; `web/src/features/slash/slash.tsx:552`, `web/src/mobile/ComposerPlus.tsx:53`, `web/src/components/composer/PriorityPicker.tsx:52`; `web/src/mobile/agent.css:187-199`
- Problem: "Manual", "fable-5.2", "Next turn" sit above the message field all the time and take about 40 pt of height on a small screen. A new user cannot tell that they mean permission mode, model and delivery time. At large text two of the three are cut.
- Fix: Move the three options into the "+" menu (ComposerPlus) and show a chip only when a value is not the default. If they stay, let the row scroll sideways and do not truncate the text.
- Owner: feature:composer (`web/src/components/Composer.tsx`, `web/src/mobile/ComposerPlus.tsx`)
- Verify: Large-text screenshot of `agent`: no chip text ends with "…". Default-state screenshot: the composer is one row high.

### PC-12: The slash menu covers the approval actions, and its rows cut the descriptions to one or two letters
- Screen: agent-composer-typed / phone / light, dark, large text
- Severity: P2
- Evidence: shots/phone-light/agent-composer-typed.png, shots/phone-large-text/agent-composer-typed.png ("/auto-mode-setup T..", "/btw <question> A…", the tag is pushed off the edge on "/autocompact"); `web/src/features/composer/composer.css:48-63` and `:79-81`; `web/src/features/slash/slash.tsx:56` and `:258-275`
- Problem: Each row puts the name, the arguments, the description and a "Built-in" tag on one line. On a phone the description is not readable, and "Built-in" repeats on almost every row. The menu (up to 20 rem high) lies over the pending approval and its buttons.
- Fix: On phone use two-line rows: name and arguments on line 1, description on line 2 (2 lines maximum). Show the source tag only when it is not "Built-in". Limit the menu height so that a pending approval's buttons stay visible, or open it as a sheet (`web/src/features/slash/sheet.tsx` exists).
- Owner: feature:slash
- Verify: Large-text screenshot: each description shows at least 20 characters; no tag is clipped.

### PC-13: The changed-files badge in the agent header is amber
- Screen: agent, agent-top, agent-needs, approval / phone / all themes
- Severity: P2
- Evidence: shots/phone-light/agent.png (amber "7" on the changes button, next to the amber "Needs approval"); `web/src/changes/ChangesButton.tsx:18` (`bg-(--ds-needs-badge)`); rule: `web/DESIGN.md:153`
- Problem: Amber means "needs you". A count of changed files is not a request. In the header it competes with the real "Needs approval" status two centimetres away.
- Fix: Use a neutral badge (`--ds-surface-3` with `--ds-text-2`) for the file count.
- Owner: feature:changes
- Verify: Screenshot of `agent`: the only amber items in the header are the status triangle and its text.

### PC-14: The "agent not found" page is a dead end
- Screen: agent-missing / phone / all themes
- Severity: P1
- Evidence: shots/phone-light/agent-missing.png, shots/phone-large-text/agent-missing.png; `web/src/session/TranscriptMissing.tsx:23-36`; `web/src/mobile/AgentPage.tsx:381` (title fallback "Agent") and `:294` (disabled "More")
- Problem: The page shows the title "Agent", a disabled "…" button, and a red banner "No agent nope-does-not-exist Retry". The text is the raw API message with the raw id. "Retry" cannot help when the agent does not exist, and it is a small inline text link. There is no explanation (ended? archived? other machine?) and no next step. A user gets here from an old notification.
- Fix: For a "not found" error, show the phone empty state (`p-empty`: icon, "This agent is not available", one line of cause, buttons "Search conversations" and "Back to Agents"). Show "Retry" only for network errors. Hide the "More" button when there is no agent.
- Owner: design-system (`web/src/session/TranscriptMissing.tsx`) with shell-phone (`AgentPage.tsx`)
- Verify: Screenshot of `agent-missing`: no raw id in the main text, and one filled button that leaves the page.

### PC-15: The disabled send button in dark mode is a navy square on a near-black field (extends known issue 4)
- Screen: agent, agent-needs / phone / dark
- Severity: P2
- Evidence: shots/phone-dark/agent.png, shots/phone-dark/agent-needs.png; `web/src/styles/ios.css:454-481`; `web/src/mobile/agent.css:179-186`
- Problem: Known issue 4 is the square shape. In addition, in dark mode the disabled state has low contrast and still looks like a solid block, and "+" and the microphone have no shape, so the three controls in one row follow three different styles.
- Fix: When you fix the shape (circle, 32 pt visible, 44 pt hit), make the disabled state a neutral fill (`--ds-control`) with a muted arrow in both themes.
- Owner: shell-phone
- Verify: Dark screenshot of `agent` with an empty field: the send control is a neutral circle.

### PC-16: Relative times have two formats, and clock times have a leading zero
- Screen: search-query, needs, search, agent-top / phone / all themes
- Severity: P2
- Evidence: shots/phone-light/search-query.png ("7 h ago", "4 h ago"), shots/phone-light/needs.png ("1m", "4m"), shots/phone-large-text/agent-top.png ("05:44 AM"); `web/src/lib/format.ts:53-60` (`ago`), `:109-117` (`age`), `:129-134` (`clock`, `hour: "2-digit"`); `web/src/features/search/results.tsx:278`
- Problem: The same kind of value is "4m" in the Inbox and "4 h ago" in Search. Message times show "05:44 AM"; iOS shows "5:44 AM".
- Fix: Use `age()` in list rows on the phone (search hits included). In `clock()` use `hour: "numeric"`.
- Owner: design-system (`web/src/lib/format.ts`)
- Verify: Unit test for `clock()`; screenshot of `search-query` shows "7h".

## Inbox

### PC-17: Request rows have no quick actions; 26 requests need 26 open-decide-back trips
- Screen: needs / phone / all themes
- Severity: P1
- Evidence: shots/phone-light/needs.png; `web/src/mobile/NeedsPage.tsx:183-205` (rows are plain buttons, `onClick: () => openNeeds(item)`); `web/src/mobile/NeedsPage.tsx:88-101` (same shield icon on every permission row)
- Problem: The Inbox is the place where the user clears requests. Each row only opens the agent page. There are no swipe actions (Home tree rows have them), no long-press menu, and no way to answer several equal requests together. Every row has the same amber shield, so the eye has no anchor; the harness avatar that every other list uses is missing.
- Fix: Wrap rows in `IonItemSliding` as Home does (`web/src/mobile/Home.tsx:115-134`, long-press at `:152`): trailing "Deny", leading "Allow once" (with the same Face ID step as the card). Add a long-press menu with the same actions. Replace the shield with the agent avatar plus a small shield badge. Keep the full swipe disabled for Allow.
- Owner: shell-phone
- Verify: e2e: swipe a request row left; a "Deny" action is visible. Screenshot: rows show different avatars.

### PC-18: At larger text the request rows are not distinguishable
- Screen: needs / phone / large text
- Severity: P1
- Evidence: shots/phone-large-text/needs.png (two rows both read "… Bash … rm -rf dist && b…", titles "opencode@…" and "claude@ap…"); shots/metrics-desktop-narrow_phone-large-text.json (route `needs`: clipped `span.p-title "opencode@basalt-6"`, `"claude@apparish"`); `web/src/mobile/NeedsPage.tsx:45` (one line, 160 characters, then CSS ellipsis)
- Problem: The title shares its line with the time and the chevron, and the command has one line. At large text the user sees about nine characters of the agent name and fourteen of the command. The part that tells requests apart (the end of the name, the rest of the command) is cut. At the default size the command is also one line, so `rm -rf dist && bun build …` hides its tail.
- Fix: Let the title wrap to two lines and move the time under it at accessibility sizes. Give the command two lines (`line-clamp: 2`) at all sizes.
- Owner: shell-phone
- Verify: Large-text screenshot of `needs`: the full agent name is visible and the command shows two lines.

### PC-19: The Updates section is the desktop Catch-up feed inside the phone tab: a second design system in one screen
- Screen: needs-updates / phone / all themes
- Severity: P1
- Evidence: shots/phone-light/needs-updates.png, shots/phone-large-text/needs-updates.png; `web/src/components/InboxSections.tsx:51-54`; `web/src/features/catch-up/CatchUp.tsx:225-243` and `:267` (native `<select>`)
- Problem: Requests uses inset grouped rows with 16 pt margins. Updates uses square-cornered cards, a different inset, a native select with a small radius ("All projects (77)"), a text link "Mark all read", and a full-width "Review turn | Mark read" button pair under every item. The two sections of one tab look like two apps. The button pair doubles the height of each item.
- Fix: `web/DESIGN-REVIEW.md:413-417` says to keep the Catch-up layout, so keep the structure (project groups, item, two actions) and change only the parts: when `mobile` is true use `GroupedList` per project and `ListItem` rows with the phone inset and 12 px radius; move "Mark read" to a swipe action (tap = review); replace the native select with the phone menu (`web/src/mobile-ui/Menu.tsx`). That review was made before Catch up moved into the Inbox tab next to Requests; the mismatch is new.
- Owner: feature:catch-up
- Verify: Screenshot of `needs-updates`: card radius, inset and row style match `needs`; no per-row button pair.

### PC-20: "Mark all read" clears 1,444 items with one tap, no confirmation and no undo
- Screen: needs-updates / phone / all themes
- Severity: P1
- Evidence: shots/phone-light/needs-updates.png; `web/src/features/catch-up/CatchUp.tsx:99-110` (`markBatch` sends one request per item immediately) and `:234-243`, `:321`
- Problem: "Mark all read" and "Mark project read" are small text links near the top-right edge, where a thumb scrolls. One touch marks all 1,444 results read. There is no undo in this view (`CatchUp.tsx` has no undo code).
- Fix: For more than about 20 items, ask in an action sheet ("Mark 1,444 results read?"). After the action, show a toast with "Undo" for some seconds.
- Owner: feature:catch-up
- Verify: e2e: tap "Mark all read" with >20 items; an action sheet opens and no request is sent before the confirm.

### PC-21: The Requests/Updates switch is a custom control: 38 pt high, and in dark mode the selected part is darker than the track
- Screen: needs, needs-updates, needs-filter-empty / phone / dark (contrast), all themes (size)
- Severity: P2
- Evidence: shots/phone-dark/needs.png, shots/phone-dark/needs-filter-empty.png; `web/src/components/InboxSections.tsx:29-41` (`min-h-9` = 38 px at a 17 px root; `aria-pressed:bg-[var(--ds-surface)]` on a `--ds-surface-2` track); earlier decision: `web/DESIGN-REVIEW.md:350-351`
- Problem: The phone has a segmented control component (`web/src/mobile-ui/SegmentedControl.tsx`), but the Inbox builds its own from two buttons. In dark mode the selected segment is darker than the track, which reverses the iOS convention and repeats a defect that the phone review fixed before. The count is in brackets inside the label ("Requests (26)") while the tab bar already shows 26.
- Fix: Use `ui/SegmentedControl.tsx` when `mobile` is true. Put it in the header (`TabShell below=`) so it stays in view while the list scrolls.
- Owner: feature:inbox (`web/src/components/InboxSections.tsx`)
- Verify: Dark screenshot of `needs`: the selected segment is lighter than the track. e2e: the segment height is >= 44 px or its hit area is.

### PC-22: The Inbox filter, its empty result and its load error are bare
- Screen: needs, needs-filter-empty / phone / all themes
- Severity: P2
- Evidence: shots/phone-light/needs-filter-empty.png; `web/src/components/ListFilter.tsx:24-38` (no clear button; third search-field style after Home and Search); `web/src/mobile/NeedsPage.tsx:173` ("No matching requests") and `:136-138` ("Couldn’t load requests." with no retry)
- Problem: The filter field does not look like the Home search field and has no clear button. With no match, the page shows one small centred line directly under the field and "0 of 26". When the load fails, the page shows one sentence and no way to try again.
- Fix: Use `web/src/mobile/SearchField.tsx` for the filter (it has a clear button). For no match, use the `p-empty` block with a "Clear filter" button. For the error, add a "Try Again" button (and pull to refresh, PC-03).
- Owner: shell-phone
- Verify: Screenshot of `needs-filter-empty`: a clear control is in the field and an empty-state block with a button is in the list area.

## Search

### PC-23: On the search results page the "Messages" header is hidden behind the results card
- Screen: search-query / phone / light, dark, large text
- Severity: P1
- Evidence: shots/phone-light/search-query.png, shots/phone-large-text/search-query.png (only a sliver of the first letter shows at the left edge of the card); `web/src/features/search/SearchPage.tsx:102` (`<GroupedList title="Messages">`); `web/src/features/search/search.css:93-95` and `:149-151` (title margins are set only for the "Recent conversations" list)
- Problem: The section title is drawn under the top-left corner of the card. It looks like a rendering fault. Also, the clear button of this page's search field has no accessible name: the page uses Konsta's `Searchbar` (`web/src/features/search/SearchPage.tsx:70-78`), whose clear `<button>` has no `aria-label` (`node_modules/konsta/react/components/Searchbar.js:140-146`), while Home uses `web/src/mobile/SearchField.tsx:86-94` with "Clear search".
- Fix: Give all block titles on `.p-search-page` the margin rule of `search.css:149-151` (remove the `:has(.msr-recent)` condition); the exact cause of the overlap is not confirmed, so check the computed margins of `.k-block-title` and `.k-list` there. Use `SearchField.tsx` on the Search page so both search fields are the same component and the clear button has a name.
- Owner: feature:search
- Verify: Screenshot of `search-query`: "Messages" is fully readable above the card. e2e: the title's bottom is <= the list's top; `getByRole('button', { name: 'Clear search' })` exists.

### PC-24: Home search puts a long machine-list error above the results
- Screen: tree-filter, tree-filter-empty / phone / all themes
- Severity: P1
- Evidence: shots/phone-light/tree-filter.png, shots/phone-large-text/tree-filter.png, shots/phone-large-text/tree-filter-empty.png; `web/src/features/search/results.tsx:183-188` (`Could not search ${missing.join(", ")}`); `web/src/features/search/HomeResults.tsx:43-56`
- Problem: When some machines do not answer, the first thing under the search field is a card "In messages" with a sentence that lists every machine name ("mbp-b, dev-vm-02, build-03, …", 12 names, six lines at large text) and a small "Retry". The tree matches that the user wants are pushed down. With no match, the page shows this error and then "No machines, projects or agents match": two negative messages. The header "In messages" is a bold title while "MACHINES" below is small caps.
- Fix: Shorten the message to "12 machines did not answer." with "Retry" and a "Details" disclosure. Put the "In messages" group after the tree results. Use the same header style as "MACHINES".
- Owner: feature:search
- Verify: Screenshot of `tree-filter`: tree results come first; the partial-result note is one line.

## Home

### PC-25: At larger text, names in the recent cards and in recent conversations are cut to the same prefix
- Screen: home, search, ids / phone / large text
- Severity: P2
- Evidence: shots/phone-large-text/home.png (two cards both read "claude@appa…"), shots/phone-large-text/search.png (status "Idle" / "W…" clipped at the card edge), shots/phone-large-text/ids.png ("openco…", "apparis…", "claude…"); metrics file shots/metrics-desktop-narrow_phone-large-text.json (route `home`: clipped `span.p-active-name "claude@apparish"`, `"claude@apparish-ios"`); `web/src/mobile/home.css:95-108` and `:170-176`
- Problem: Agent names start with the same harness prefix ("claude@…"). When the name is cut at the end, different agents look the same. In Search and in the multi-agent page the status word shares the line with the name and takes the room.
- Fix: At accessibility sizes let the name wrap to two lines, and move the status under the name. In the recent cards, cut in the middle or show the part after "@" first.
- Owner: shell-phone
- Verify: Large-text screenshot of `home`: the two card names are different strings.

## Settings

### PC-26: Voice, Agent Control and Integrations use three other visual systems inside Settings
- Screen: settings-voice, settings-control, settings-integrations / phone / all themes
- Severity: P1
- Evidence: shots/phone-light/settings-voice.png, shots/phone-light/settings-control.png, shots/phone-light/settings-integrations.png; `web/src/mobile/SettingsPage.tsx:356-361` (feature components in a `p-3` div); `web/src/features/voice/voice.css:82-90` (own 50 x 31 px switch, while the Settings root uses `ToggleRow` from `web/src/mobile-ui/rows.tsx:72`); `web/src/settings/IntegrationsSection.tsx:163` (native select), `:237-238` and `:273-274` (default `<details>` triangles for Linear and Jira)
- Problem: Push, Devices, Browsers and Machines are iOS inset grouped lists. Voice is a single card with its own switch and a capsule button. Agent Control is the desktop panel with bordered cards and radio dots. Integrations has bordered cards, a native select about 28 pt high and browser-default disclosure triangles. The user sees four styles of card, three styles of header and two switches in one section of the app (this extends known issue 6).
- Fix: Voice: keep the structure that `web/DESIGN-REVIEW.md:411` chose (grouped switch, segmented speed, preview action) and change only the parts: render it with `GroupedList` / `ToggleRow` / `ValueRow` from `web/src/mobile/ui/` so the card, the switch and the inset match the other pages. Control: one radio group list with a footer text per option. Integrations: rows with a status value and a pushed detail page per provider; no native select or `<details>`.
- Owner: feature:voice, feature:control, feature:integrations (one owner each; shell-phone supplies the row parts)
- Verify: Screenshots of the three pages: same inset, radius, header style and switch as `settings-push`.

### PC-27: A guardrail rule is deleted with one tap; "Delete" looks the same as "Disable"
- Screen: settings-integrations / phone / all themes
- Severity: P1
- Evidence: shots/phone-light/settings-integrations.png; `web/src/settings/IntegrationsSection.tsx:380-406` (`Delete` calls `saveGuardrails(rules.filter(…))` directly; both buttons use the same `btnCls`)
- Problem: Guardrail rules such as "rm -rf / · deny" are safety rules. "Disable" and "Delete" are two equal tinted buttons side by side. "Delete" removes the rule immediately. Other destructive actions in Settings (Remove device, Sign Out) ask in an action sheet (`web/src/mobile/SettingsPage.tsx:59-73`).
- Fix: Make "Delete" a destructive (red) action and ask in the same action sheet. Better: move Delete to a swipe action or the rule's detail page, and keep only a switch for enable/disable on the row.
- Owner: feature:integrations
- Verify: e2e: tap "Delete" on a rule; an action sheet opens; the rule is still in the list until the confirm.

### PC-28: Agent Control: each option repeats its own name, the page names an internal tool, and "Save policy" is disabled with no reason
- Screen: settings-control / phone / all themes
- Severity: P2
- Evidence: shots/phone-large-text/settings-control.png; `web/src/features/control/ControlSettings.tsx:27-39` ("Confirm" / "Confirm — ask you in Inbox…", "Deny" / "Deny — block…"), `:277-281` (`manage_agent` in code style), `:329-333`
- Problem: The text under "Confirm" starts with "Confirm —" again. The intro says agents act "via manage_agent", which is an internal tool name. The disabled "Save policy" button gives no hint that the user must change the selection first. A phone settings page normally saves a radio choice at once.
- Fix: Descriptions: "Ask you in the Inbox before an agent controls another agent." and "Block all agent-to-agent control." Remove the tool name or move it to a footer. On phone, save on selection and show a toast (the toast exists at line 201).
- Owner: feature:control
- Verify: Screenshot: no option text starts with its own title; no "Save policy" button on phone.

### PC-29: Settings → Machines: the Remote desktop card looks broken
- Screen: settings-machines / phone / all themes
- Severity: P1
- Evidence: shots/phone-light/settings-machines.png, shots/phone-large-text/settings-machines.png; `web/src/mobile/RemoteDesktop.tsx:237` (`title={location.hostname.split(".")[0]}`), `:92` ("Needs attention"), `:289-292` (`<LinkRow title="Check again" chevron={false}>`)
- Problem: The first row has the title "127" (the first part of the host name; any IP address, for example a Tailscale 100.x address, gives a number) and the status "Needs attention" in grey. Below it, "Check again" is a row in body text colour with no chevron, so it looks like plain text and not like a button. The instruction "Mac unreachable. Check Tailscale and wake the Mac." is also plain text.
- Fix: Use the machine name from `hello` for the title (fall back to the full host). Show the status with the amber or red status shape and word. Render "Check again" in the link colour (as iOS does for action rows) or as a button in the footer.
- Owner: shell-phone
- Verify: Screenshot of `settings-machines`: the title is a machine name; "Check again" is in the tint colour.

### PC-30: The machines list has 200 rows with no filter, and status is text only
- Screen: settings-machines / phone / all themes
- Severity: P2
- Evidence: shots/phone-light/settings-machines.png; `web/src/mobile/SettingsPage.tsx:329-350` (`after={n.link === "local" ? "This Machine" : (word ?? "Connected")}` at line 344)
- Problem: With a large fleet the list is one long group. "Connected" repeats on every row, so a machine that is not connected does not stand out. DESIGN.md asks for a shape and a word for status.
- Fix: Add the phone search field above the list when there are more than about 15 machines. Sort machines with a problem first and show a status dot/triangle before the word. Show nothing for the normal "Connected" state.
- Owner: shell-phone
- Verify: Screenshot with one unreachable machine: it is at the top with a status shape.

### PC-31: Settings sub-pages repeat the nav title as a section header, show empty states as rows, and use internal words
- Screen: settings-push, settings-keys, settings-sessions, settings-machines / phone / all themes
- Severity: P2
- Evidence: shots/phone-light/settings-push.png, shots/phone-light/settings-keys.png, shots/phone-light/settings-sessions.png; `web/src/mobile/SettingsPage.tsx:202`, `:222`, `:276`, `:329` (group title equals page title), `:211` ("Operator push notifications"), `:238-241`, `:288` ("None" as a row)
- Problem: "Notifications" appears in the nav bar and again 40 pt lower as the group header (same for "Proven Devices", "Signed-In Browsers", "Machines"). The only control on the push page is a disabled switch named "Operator push notifications"; "Operator" is an internal role word. Empty lists are shown as a normal row with an icon and "None", which looks tappable.
- Fix: Remove the group title when it equals the page title. Name the switch "Allow Notifications". When it cannot be turned on, replace the switch with a row "Add to Home Screen first" plus the existing footer. Show empty states as footer text, not as rows.
- Owner: shell-phone
- Verify: Screenshot of `settings-push`: the word "Notifications" appears one time above the switch.

### PC-32: Capitalisation is mixed inside the same lists
- Screen: settings, settings-machines, agent (approval buttons) / phone / all themes
- Severity: P2
- Evidence: shots/phone-light/settings.png ("Prove Human / Not Proven", "Proven Devices", "Signed-In Browsers" next to "Agent activity", "Show inactive subagents"); `web/src/mobile/SettingsPage.tsx:344` ("This Machine" next to "Connected"); `web/src/approval/ApprovalCard.tsx:146-158` ("Allow Once", "Allow for Session", "Always allow")
- Problem: Title Case and sentence case alternate row by row. It makes the Settings list look assembled from parts.
- Fix: Choose one rule and apply it: Title Case for row titles and buttons (iOS convention), sentence case for values, footers and descriptions. Extension section titles (`x-*`) need the same rule.
- Owner: shell-phone (extension titles: each feature)
- Verify: Screenshot of `settings`: all row titles follow one rule.

### PC-33: An unknown settings section shows only "This setting is unavailable."
- Screen: settings-agent-activity, settings-usage-limits, settings-diagnostics, settings-automations (as captured) / phone / all themes
- Severity: P2
- Evidence: shots/phone-light/settings-agent-activity.png, shots/phone-dark/settings-usage-limits.png; `web/src/mobile/SettingsPage.tsx:194` and `:365`
- Problem: The four shots are a capture miss (wrong slug), but they show the real fallback: back button "Settings", title "Settings", one bare sentence. A person with an old or shared link (`#/settings/usage-limits` is the natural guess, the real id is `x-usage-limits`) gets a blank page.
- Fix: Accept the id without the `x-` prefix in `SettingsPage`. For a truly unknown section, go to the Settings root and show a toast. Re-capture the four sections with `#/settings/x-<id>`.
- Owner: shell-phone
- Verify: e2e: `#/settings/usage-limits` shows the Usage limits section.

## Broadcast, multi-agent page, scope sheets

### PC-34: The Broadcast sheet shows the raw selector on the phone again (regression)
- Screen: broadcast, broadcast-all / phone / all themes
- Severity: P1
- Evidence: shots/phone-light/broadcast.png (`project=apparish` + "Edit selector"), shots/phone-light/broadcast-all.png (`*` + "Edit selector"); `web/src/builder/Builder.tsx:590-599` (not behind `mobile`); earlier decision: `web/DESIGN-REVIEW.md:378-379` ("Broadcast on the phone keeps to filters and chips: the raw selector field is desktop-only.")
- Problem: Under the readable sentence "Send to all agents in apparish" the sheet prints the selector syntax in monospace, and for everyone it prints a lone "*". The "Edit selector" link is about 24 pt high. The phone review removed this before.
- Fix: Do not render the `CLS.sel` block when `mobile` is true (or put it behind an "Advanced" row at the end of the sheet).
- Owner: feature:broadcast (`web/src/builder/Builder.tsx`)
- Verify: Screenshot of `broadcast`: no monospace selector text. e2e: no `code[title="The exact selector"]` on phone.

### PC-35: At larger text the Broadcast sheet hides who will get the message
- Screen: broadcast, broadcast-all / phone / large text
- Severity: P1
- Evidence: shots/phone-large-text/broadcast.png, shots/phone-large-text/broadcast-all.png ("742 agents on 141 machines" is cut in half by the message area; the breakdown and machine cards are not visible)
- Problem: The pinned bottom part (message field, three-way switch, hint, checkbox, "Send to 3,042") takes more than half of the sheet. The recipient summary and the delivery breakdown sit in a scroll area about 130 pt high and are cut. The user sees "Send to 3,042" but not the breakdown that explains it.
- Fix: Keep the composer layout (`web/DESIGN-REVIEW.md:413-417` asks for that) at normal sizes. At accessibility sizes and on short screens let the whole sheet scroll and pin only the Send button, or collapse the delivery options into one row that opens a menu.
- Owner: feature:broadcast
- Verify: Large-text screenshot of `broadcast-all`: the full line "3,042 agents on 200 machines" and the breakdown are visible without a scroll.

### PC-36: The Broadcast sheet uses desktop and browser-default controls and status jargon
- Screen: broadcast, broadcast-all / phone / all themes
- Severity: P2
- Evidence: shots/phone-light/broadcast.png, shots/phone-dark/broadcast-all.png; `web/src/builder/Builder.tsx:684-686` (plain `<textarea>` with the resize handle), `:714-721` (`className={mobile ? undefined : "d-check"}`: a 13 px native checkbox on phone), `:114-116` ("Held", "Refuse", "Queued")
- Problem: The message field shows the browser resize handle. "Expect replies" is a tiny native checkbox, not a switch. The delivery switch is a third segmented style (after Inbox and Voice) and its default is "Don't wake". The breakdown "2,734 to inbox · 86 held · 23 refuse · 199 queued" uses four colour squares and words that are not explained. In `broadcast-all` there is a large empty band between the machine cards and the message field.
- Fix: Keep the layout; change only the parts. `resize: none` and the composer field style for the textarea. Use the phone toggle row for "Expect replies". Use `ui/SegmentedControl.tsx`. Add a one-line legend or make each count a row with a plain description ("86 held: agent is paused"). Let the machine area fill the free height.
- Owner: feature:broadcast
- Verify: Screenshot of `broadcast-all`: no resize handle, a switch for "Expect replies", no empty band.

### PC-37: The multi-agent page has a second composer style and a small "Start group" button
- Screen: ids / phone / all themes
- Severity: P2
- Evidence: shots/phone-light/ids.png, shots/phone-dark/ids.png; `web/src/mobile/IdsPage.tsx:32-33`; `web/src/mobile/home.css:313-317`; metrics file shots/metrics-desktop-light_desktop-dark_phone-light_phone-dark.json (route `ids`: `button.ds-btn.is-sm "Start group"` 72 x 17 px at a 13 px root, about 22 px high at 17 px)
- Problem: The agent page has a floating rounded dock. This page has a grey square-cornered bar with round grey "+" and microphone buttons and a rounded send button: the same component in a different skin. "Start group" in the nav bar is a small white pill, below the 44 pt target. The header "Separate messages" does not say that one message goes to each of the three agents.
- Fix: Reuse the dock style of `web/src/mobile/agent.css:128-138` for `.p-ids-dock`. Make "Start group" a normal nav-bar text button (44 pt hit). Change the header to "Each agent gets its own copy".
- Owner: shell-phone
- Verify: Screenshot of `ids`: the composer matches the agent page; e2e: the "Start group" hit box is >= 44 x 44.

### PC-38: Scope sheets show the raw selector, use another segmented style, and have no edge in dark mode
- Screen: node-machine, node-project / phone / all themes
- Severity: P2
- Evidence: shots/phone-light/node-project.png, shots/phone-dark/node-machine.png, shots/phone-large-text/node-project.png; `web/src/components/ScopeView.tsx:430-439` (`selector-line`), `:407` (`seg d-seg scope-toggle`), `:161` (`link name` buttons)
- Problem: Under the title "Everyone on studio" the sheet prints `machine=studio project=apparish` in monospace. The "On studio | On all 141 machines" switch uses the desktop `d-seg` style. "Overlapping edits" is a full-bleed row while the agent list is an inset card. In dark mode the sheet has almost the same colour as the dimmed page behind it, so its top edge is hard to see. At large text the title is cut ("Everyone in appari…").
- Fix: Hide the selector line when `mobile` is true. Use `ui/SegmentedControl.tsx`. Put "Overlapping edits" in an inset group. Give the sheet an elevated surface in dark mode (one step lighter than the page, as iOS sheets have). Let the title wrap to two lines.
- Owner: feature:scope (`web/src/components/ScopeView.tsx`) with shell-phone (`web/src/mobile-ui/SheetShell.tsx` surface)
- Verify: Dark screenshot of `node-machine`: the sheet is lighter than the page behind it; no monospace selector.

## Cross-screen

### PC-39: Controls below the 44 pt target (computed for a 17 px root)
- Screen: needs, tree-filter, agent-missing, broadcast, settings-integrations, settings-voice, ids, home / phone / all themes
- Severity: P2
- Evidence: metrics file shots/metrics-desktop-light_desktop-dark_phone-light_phone-dark.json (`small` lists; values there are at a 13 px root); `web/src/components/InboxSections.tsx:40` (`min-h-9` = 38 px); `web/src/session/TranscriptMissing.tsx:33` and `web/src/features/search/results.tsx:170-188` (inline "Retry" text links, about 20 px high); `web/src/builder/Builder.tsx:592-595` ("Edit selector", `py-0.5`), `:714-717` (native checkbox); `web/src/settings/IntegrationsSection.tsx:163`, `:238` (select about 28 px, `<summary>` about 21 px); `web/src/features/voice/voice.tsx:335` (`h-8` select = 34 px); Home scope chips "Groups / Tasks / Hosted / Message agents" (about 30 px high; this extends known issue 2)
- Problem: Several real controls are 20 to 38 pt high with no enlarged hit area. `web/DESIGN.md:54` sets 44 px for phone. The composer chips and the sheet close button are correct examples: they add an invisible hit area (`web/src/mobile/agent.css:195-199`, `web/src/styles/app.css:711-716`).
- Fix: Add the same `::after { inset: -N px }` hit area or `min-height: var(--ds-hit)` to each control in the list. For inline "Retry" links, use a row button.
- Owner: design-system for the shared rule; each feature for its control
- Verify: e2e on phone at a 17 px root: every visible `button, a, select, input, summary` has a hit box >= 44 px in both axes (the existing metrics script can do this, but only after the root size is fixed, see the first note).

### PC-40: Larger Text: switches change shape, single-row groups become capsules, nav titles lose their position
- Screen: settings, settings-push, settings-keys, settings-voice / phone / large text
- Severity: P2
- Evidence: shots/phone-large-text/settings.png (switch about 92 x 40 pt with an oval knob; "Prove Human" group is a full capsule), shots/phone-large-text/settings-push.png (title "Notifications" sits directly after the back label "Settings", like a breadcrumb), shots/phone-large-text/settings-voice.png (this page's switch stays 50 x 31 and its title is centred); `web/src/features/voice/voice.css:82-90`
- Problem: iOS does not scale switches or corner radii with Dynamic Type. Here the switch of `ToggleRow` (`web/src/mobile-ui/rows.tsx:72`, used at `web/src/mobile/SettingsPage.tsx:407`) and the group radius grow with the root size, so a one-row group becomes a pill and the switch becomes a wide oval. The Voice page uses a second switch that does not grow, so two pages of Settings disagree. Nav titles are left-aligned next to the back label on most sub-pages and centred on Voice.
- Fix: Set the switch size and the grouped-list radius in px (51 x 31, 12 px per `web/DESIGN.md`). Use one switch component. At accessibility sizes show the back button as a chevron only and centre the title.
- Owner: shell-phone (I did not find the rule that sets the radius and the switch size; look in the Konsta theme, `web/src/mobile-ui/konsta.css`, and the list/toggle classes)
- Verify: Large-text screenshot of `settings`: the switch is 51 x 31 and the group radius is 12 px.

---

## Screens reviewed

Legend: ✓ = I opened the shot. "(sheet)" = I viewed it in a half-scale contact sheet that I made from the original file. All 37 large-text files were present at the end of the review.

| Route | phone-light | phone-dark | phone-large-text | Note |
| --- | --- | --- | --- | --- |
| home | ✓ | ✓ | ✓ | |
| home-scrolled | ✓ | ✓ (sheet) | ✓ (sheet) | state not captured (scroll failed; shows the top of Home) |
| tree-filter | ✓ | ✓ | ✓ (sheet) | |
| tree-filter-empty | ✓ | ✓ (sheet) | ✓ (sheet) | |
| needs | ✓ | ✓ | ✓ | |
| needs-updates | ✓ | ✓ | ✓ (sheet) | |
| needs-filter-empty | ✓ | ✓ (sheet) | ✓ (sheet) | |
| search | ✓ | ✓ (sheet) | ✓ (sheet) | |
| search-query | ✓ | ✓ | ✓ (sheet) | |
| settings | ✓ | ✓ | ✓ | |
| settings-push | ✓ | ✓ (sheet) | ✓ (sheet) | |
| settings-keys | ✓ | ✓ (sheet) | ✓ (sheet) | |
| settings-sessions | ✓ | ✓ (sheet) | ✓ (sheet) | |
| settings-machines | ✓ | ✓ | ✓ (sheet) | |
| settings-voice | ✓ | ✓ | ✓ (sheet) | |
| settings-control | ✓ | ✓ | ✓ (sheet) | |
| settings-integrations | ✓ | ✓ | ✓ (sheet) | |
| settings-agent-activity | ✓ | ✓ (sheet) | ✓ (sheet) | state not captured (wrong slug; shows the fallback, PC-33) |
| settings-usage-limits | ✓ | ✓ (sheet) | ✓ (sheet) | state not captured (wrong slug) |
| settings-diagnostics | ✓ | ✓ (sheet) | ✓ (sheet) | state not captured (wrong slug) |
| settings-automations | ✓ | ✓ (sheet) | ✓ (sheet) | state not captured (wrong slug) |
| agent | ✓ | ✓ | ✓ | |
| agent-top | ✓ | ✓ | ✓ | |
| agent-composer-typed | ✓ | ✓ | ✓ | keyboard not shown (headless); keyboard overlap not judged |
| agent-needs | ✓ | ✓ (sheet) | ✓ (sheet) | |
| approval | ✓ | ✓ (sheet) | ✓ (sheet) | |
| agent-missing | ✓ | ✓ | ✓ (sheet) | |
| broadcast | ✓ | ✓ | ✓ (sheet) | |
| broadcast-all | ✓ | ✓ (sheet) | ✓ (sheet) | |
| ids | ✓ | ✓ | ✓ (sheet) | |
| node-machine | ✓ | ✓ (sheet) | ✓ (sheet) | |
| node-project | ✓ | ✓ | ✓ (sheet) | |
| ask | ✓ | ✓ (sheet) | ✓ (sheet) | redirect to Home by design (`web/src/lib/hash.ts:105-106`); no Ask screen exists |
| prove | ✓ | ✓ (sheet) | ✓ (sheet) | |
| offline | ✓ | ✓ | ✓ (sheet) | saved-data view captured; cold offline start not captured (reviewed from code, fine) |
| slow | ✓ | ✓ (sheet) | ✓ (sheet) | state not captured (not a cold load); reviewed from code (PC-04) |
| notfound | ✓ | ✓ (sheet) | ✓ (sheet) | shows Home; real behaviour (PC-05) |

Not judged from shots: status-bar inset (mobile Safari viewport; code uses `env(safe-area-inset-top)` through `--sat`, `web/src/styles/ios.css:7-9`), keyboard behaviour (no keyboard in headless WebKit; the code tracks the visual viewport, `web/src/mobile/theme.css` `html[data-vv]` and `web/src/mobile/agent.css:147-151`), swipe and long-press gestures.

## Cross-cutting patterns

1. **Feature panels are placed in the phone shell with their desktop or own styles.** Inbox → Updates (PC-19), Voice / Agent Control / Integrations (PC-26), Broadcast (PC-34, PC-36), scope sheets (PC-38), Home "In messages" (PC-24). Result: four card styles, three segmented controls (Inbox custom buttons, Voice, `d-seg`), two switches, three search-field styles (Home, Search page, Inbox filter). The phone has shared parts for all of these in `web/src/mobile/ui/`. A rule "a feature that renders with `mobile` must use `mobile-ui` parts" would remove most of these findings.
2. **Section headers have at least five styles** (extends known issues 2 and 6): small caps with a dot ("RECENTLY ACTIVE"), small caps ("MACHINES"), grey sentence case ("Permissions", "Preferences", "Remote desktop"), bold title ("In messages", "Appearance", "Unread results"), panel title ("Agent control policy", "Code hosting"). The phone review had made Settings and Inbox headers "iOS footnote-caps group headers outside inset lists" (`web/DESIGN-REVIEW.md:313-315`); the grey sentence-case "Permissions" and Settings headers are a regression against that. Tab roots (Agents, Inbox, Settings) have no visible title at all: `TabShell` hides the `h1` (`web/src/mobile-ui/PageShell.tsx:127`, `web/src/mobile-ui/ui.css:183-190`), while pushed pages and Search have one.
3. **Internal syntax and words reach the phone user.** Raw selectors (`project=apparish`, `machine=studio`, `*`), `manage_agent`, "Operator push notifications", "held / refuse / queued", raw agent ids in errors ("No agent nope-does-not-exist"), "Built-in" on every command, "127" as a machine title (PC-14, PC-28, PC-29, PC-31, PC-34, PC-36, PC-38).
4. **Larger Text is handled by truncation.** Names that share a prefix are cut at the end (PC-18, PC-25), chips are cut (PC-11), descriptions are cut to one letter (PC-12), a px column meets a rem icon (PC-10), a pinned footer takes the sheet (PC-35), switches and radii scale (PC-40). Rule to adopt: at accessibility sizes wrap to two lines and stack trailing items under the title; size hit areas and radii in px, text in rem.
5. **Failure states are a sentence, sometimes with a tiny "Retry".** Inbox load error (PC-22), agent not found (PC-14), partial search (PC-24), unknown settings section (PC-33), unknown route (PC-05), saved-data view (PC-01 to PC-03), slow load (PC-04). The designed failure and first-run screens in `web/src/mobile/StatusScreens.tsx` show the right pattern (icon, title, cause, one filled button); the in-app states do not use it.
6. **Bulk and destructive actions outside the shell's own pages skip the confirm step.** Mark all read (PC-20), delete guardrail (PC-27). The shell's own destructive actions use an action sheet (`web/src/mobile/SettingsPage.tsx:59-73`). Broadcast is correct: it has a preflight confirm (`web/src/builder/Builder.tsx:386-401`).
7. **Amber is used for things that are not "needs you".** Offline strip (PC-02), changed-files badge (PC-13). Rule: `web/DESIGN.md:153`.
8. **Capture set-up issues that affect all phone reviewers** (not product defects): 13 px root in light/dark, shared browser context for offline/slow, wrong settings slugs, failed scroll, CSP message from the screenshot helper. See the notes at the top.
