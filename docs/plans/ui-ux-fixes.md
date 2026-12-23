# Fix underdesigned UI and poor UX

Audit date: 2026-12-22, at `491ebea8` (2.7.3). This plan covers all 203 raw findings, which are about 185 separate defects (see [Totals](#totals)). It follows the direction in [consolidation.md](consolidation.md) (Agents and Inbox) and the rules in [web/DESIGN.md](../../web/DESIGN.md).

## Status (2026-12-22)

Implemented and on main, in two passes. The record of what changed is in [web/DESIGN-REVIEW.md](../../web/DESIGN-REVIEW.md) ("UI and UX audit, December 2026") and in the changelog.

- **Checks:** typecheck, lint, unit tests, the build with its size budgets, the mock browser suite (desktop, iOS and Android projects) and the real-daemon browser suite pass.
- **Sideways scroll:** `web/e2e/overflow.both.e2e.ts` opens 40 states on each platform, also at Larger Text, and fails if a page or sheet is wider than the screen. `bun run shots:audit` takes the audit screenshots again and lists each element that is too wide; the last run lists none in all six variants.
- **Size budgets:** the first-download budgets went up by 3 KB (phone) and 4 KB (desktop), and the package budget by 0.2 MB, for the shared parts.
- **Not done:**
  - Approval, question and composer-confirm forms keep their own button class; only the main color is shared (DF-07, part).
  - Usage limit fields have no preset chips (DF-45, part).
  - "Message removed" has no Undo: the daemon cannot restore a queued message.
  - A refusal from an agent on another machine shows the general text, not the daemon's sentence.
  - The texts of `pulsar doctor` are not reworded.
  - Workstream 9 got the minimal fixes only, as planned.
- **Not verified on a device:** swipe-back (PC-09) and the phone pages run in the iOS and Android browser projects only.

## How the audit was done

- The built app ran against the mock fleet (200 machines, about 3,000 agents). A script opened 57 routes and states as cold deep links and took a screenshot of each in six variants: desktop light, dark and 1100×720; phone light, dark and Larger Text. That is 324 screenshots.
- Four reviewers each took one surface (desktop core, desktop features, phone core, phone features). They read the light screenshots in scope at full size and the component source. They read many dark, narrow and Larger Text screenshots as half-size contact sheets, and did not open some (the findings files list which). Surfaces with no route (Settings on desktop, queue, terminal, git sheets, sharing, limits) were reviewed from code only.
- The CLI got a lighter pass: help, errors, `ls`, `fleet`, `doctor`, `status`, and `setup --dry-run`.
- Full findings with evidence, fix and verification for each ID are in [ui-ux-audit/](ui-ux-audit/). The [appendix](#appendix-every-finding) maps each ID to a workstream.

Limits of the evidence:

- The phone light and dark screenshots rendered at a 13 px root font. A real iPhone uses 17 px, so real crowding is worse than the screenshots show. The Larger Text variant (23 px) is correct.
- `hosted` and `broadcast-results` were captured only in their error state. `home-scrolled`, `slow` (phone), `agent-menu`, and four phone settings sections were not captured as intended. Those states were reviewed from code.
- I checked all six P0 findings and X-01 myself, in the screenshot or in code. The other findings have one reviewer each and no second review. Confirm each one when you start its fix.
- PF-37 to PF-63 are from code only. For 11 of them the reviewer confirmed only that the quoted strings exist.
- Evidence paths that start with `shots/` in the findings files point to the temporary screenshot folder. Run the capture again to get them back.
- The screenshots are in a temporary folder and are not kept. Step 1 of the rollout makes the capture repeatable.

## Totals

| Severity | Count | Meaning |
| --- | --- | --- |
| P0 | 6 | Blocks a task or misleads the user |
| P1 | 104 | Clear friction or a visibly unfinished surface |
| P2 | 93 | Polish |

The count is raw. The same defect is sometimes reported once per platform: DC-24, PC-20 and PF-06 (mark all read); DF-29, PF-37 and PF-38 (`window.confirm`); DF-28 and PF-39 (Sensitive screen); DF-12 and PF-10 (amber); DC-17 and PC-02 (offline strip); X-01 and PC-05 (unknown routes); X-05 and DC-01 (session header). One fix closes each set.

## The six P0 findings

| ID | Problem | Fix |
| --- | --- | --- |
| DC-33 | Settings → Integrations ignores a failed load of command guardrails (`web/src/settings/IntegrationsSection.tsx:47`) and shows "none configured". "Add guardrail" then saves only the new rule (line 78) and can remove the existing safety rules. This is a data-loss bug. It is the same defect as BUG-035 in [bugs.md](bugs.md); fix it once, there. | Hold `rules` as `null` until loaded. Show a skeleton, then an error row with "Try again". Disable Add until the list is loaded. |
| DF-01 | At 1100 px the Changes panel keeps 560 px and leaves about 200 px for the conversation (`web/src/changes/ChangesSplit.tsx:93-103`). "Allow for session" and "Deny + note…" print on top of each other. | Give the conversation a minimum width of about 420 px. Below that, show Changes as an overlay drawer. Let the approval buttons wrap. |
| DC-01 | At 1100 px the session header drops the status pill and pushes Stop, Terminal and More off screen. Issue, PR and cost numbers keep their space. | Rank the header items. Status and Stop never collapse. Counters and cost move into an overflow menu first. |
| PF-01 | The phone Usage chart puts "$25.00" on the $0 baseline, and the other Y-axis labels do not match the grid lines. The user reads wrong money values. | Compute label positions from the same scale as the grid lines. Add a unit test for the tick positions. |
| PF-02 | At Larger Text the goal banner on the phone group page fills the message area. No message is visible. | Collapse the goal to one line with "Show more". Cap the banner height. |
| PC-01 | With the daemon unreachable, phone Home shows "Offline · Showing saved data" and also "Reconnecting… What you see may be a few seconds old." The data can be hours old. | Show one notice with the time of the last update ("Saved 2 h ago"). Remove the "few seconds" text for saved data. |

## Root causes

Most of the 203 findings come from seven causes. Fix the cause, and the findings in its group close together.

1. **Feature pages do not use the design system.** The reviewers counted seven page headers, four button systems with two primary colors, six segmented controls, fifteen native selects in five styles, six section-header styles and nine error styles.
2. **The phone shell wraps desktop components.** Nine of the 14 phone feature routes render the desktop component in the phone shell. Results: sub-44 pt targets, px type that ignores Dynamic Type, desktop tables on a phone.
3. **No shared pattern for loading, empty, error and offline.** Many screens show a bare sentence, a raw `error.message`, or an empty state when the load failed. Most have no retry.
4. **Destructive actions have weak guards.** Some use `window.confirm`. Some act on one tap (delete a schedule, delete a guardrail, stop a desktop, mark 1,300 items read).
5. **Internal words and raw data reach the user.** Room, lane, board, slug, selector syntax, raw ids, enum values, daemon text and ISO times.
6. **The design rules are not enforced.** Amber marks eight things that are not "needs you". Monospace marks names and timers. Approval commands are syntax-highlighted, which `web/DESIGN.md:130-132` forbids.
7. **Desktop routing has gaps.** Settings has no URL, and unknown or phone-only routes show Agents home with no message.

## Workstreams

Each workstream lists its finding IDs in the appendix. "Owner" follows the ownership rule in `web/DESIGN.md`: shells and features do not edit tokens, `ds.css`, `conversation.css`, `components/ui/*` or `session/*`.

### 0. Safety and wrong information (19 findings; do first)

- Fix the six P0 findings above.
- Add one confirm pattern to the design system: a dialog on desktop and an action sheet on phone, with the object named in the title and a red confirm button. For bulk or low-risk actions, use an undo toast.
- Replace every `window.confirm` (`features/sharing/register.tsx:71`, `features/launch/Sensitive.tsx:178`) with that pattern.
- Add a confirm to: delete schedule, delete guardrail, stop desktop, cancel queued message, archive or delete group, and the Settings one-click actions.
- "Mark all read" on 1,300+ items gets a confirm with the count, one batch request, and an undo.
- In the mode sheet, "Turn on YOLO" is the dangerous choice. Paint that one red, not "Turn off YOLO".
- Verify: one e2e per action asserts that a single click or tap changes nothing.

### 1. Routing and wayfinding (17 findings)

- Give desktop Settings a URL (`#/settings/<section>`) and open the layer from the route. Open the palette for `#/search` and `#/ask`.
- Add a "Page not found" view with a link to Agents on both shells. Unknown routes must not show Agents home.
- A missing agent or a missing broadcast shows a "not found" state with a way back, not an endless loading header or a retry that cannot work.
- Select and reveal the open agent in the sidebar tree.
- A click on a machine or project name expands it. "Message everyone" moves to a row action.
- Set `document.title` from the route.
- Use one back and close affordance on every feature page.
- Turn edge swipe-back on again for phone agent pages (`web/src/mobile/stack.tsx:56`), after a check on a device.
- Verify: e2e cold-loads every route in `web/src/lib/hash.ts` on both shells and asserts the heading.

### 2. Loading, empty, error and offline states (28 findings)

- Add four design-system parts: `LoadingRows` (skeleton from the real row), `EmptyState` (icon, one sentence, one action), `ErrorState` (what failed, plain words, "Try again") and `ConnectionNotice` (one strip, last-updated time, retry).
- A failed load never renders the empty state. Keep "not loaded", "failed" and "empty" as three values in each data hook.
- Map `ApiError` to user text in one function. Do not print `error.message` or `String(e)` in the UI.
- A disabled control shows its reason as visible text, not only in a `title` tooltip.
- Phone: add pull to refresh on Home and Inbox. A slow first load shows a message and a retry after about 8 s.
- Move the offline strip out of the header's space on both shells (phone cause: `app.css:801-805` loses to `ios.css:7-9`).
- Verify: for each data screen, e2e with the API blocked and with the API slow asserts the error part and a working retry.

### 3. One design system (37 findings; owner: design-system)

- Build and adopt shared parts: `PageHeader`, `Button` (one primary color), `SegmentedControl`, `Select`, `SectionHeader`, `Sheet` (grabber, rem titles, reason slot for disabled items), `Picker`.
- Phone Dynamic Type: convert px sizes on phone surfaces to rem tokens. Hit targets use `--ds-hit` (44 pt).
- Enforce the color and type rules: amber only for "needs you", monospace only for code, paths and commands.
- One time format: relative times from `ago()` and `since()`, and a date with every clock time older than one day.
- Sentence case for all labels.
- Add checks so the rules hold: a lint rule or test that fails on native `<select>`, `window.confirm`, `text-[Npx]` on phone surfaces, and amber tokens outside the needs-you parts. Extend `web/e2e/ui-audit.ts` with a hit-target check.
- Verify: the screenshot run shows one header, one button set and one segmented control on every page, in both themes and at Larger Text.

### 4. Session screen and approvals (17 findings)

- Desktop header: keep name, status and Stop. Group issue, PR, diff counts, context and cost into one "Details" popover. Give every icon button a name and a tooltip. Move "Hand off" into the header menu.
- Approval card: do not syntax-highlight the command. State the effect of "Allow for session" above the buttons, at body size. Name the verification step by device: "Touch ID" or "passkey" on desktop, "Face ID" on iPhone.
- Composer: label the mode, model and delivery controls. Use one delivery control with one default. Round the phone send button, and fix its disabled color in dark mode.
- The slash menu must not cover the approval actions.
- Verify: screenshots at 1100 px and at Larger Text; e2e asserts that Stop and the status pill are visible at 1100 px.

### 5. Agents and Inbox (20 findings)

- Inbox rows show the same facts on both platforms: agent, tool, the command or path, age. Remove the repeated "Review permission" button; the row is the control.
- Phone Inbox: add swipe actions (Allow once, Deny) and a distinct icon per request type.
- Updates: page the list, use one noun for the item, and build one phone layout instead of the desktop feed.
- Agents page: add a primary action (New agent) and a one-line fleet state (working, idle, needs you, offline). Show the welcome card above the list for a new user.
- Palette, Prove dialog and shortcuts dialog: apply the polish items listed in the appendix.
- Verify: an e2e compares the text of the first Inbox row on desktop and phone.

### 6. Settings (8 findings)

- Group by user intent as consolidation.md says: Preferences, Machines, Access, Integrations, Automations.
- Build every section from one component set. Replace browser-default controls in Notifications.
- Phone: add the page title, use one section-header style, add a filter to the 200-row machines list, and repair the Remote desktop card.
- Replace internal words and raw values in Settings copy.

### 7. Words and raw data (14 findings)

- Write one glossary and apply it: Group (not room, board or committee), Tasks (not lane), Message agents (not broadcast).
- Do not show ids, slugs, enum values or selector syntax. Do not ask the user to type them: use pickers for members, roles and task links.
- The phone Broadcast sheet shows the raw selector again. This is a regression against design review pass 4. Hide it.
- Rewrite daemon text in Diagnostics as plain sentences.

### 8. Feature pages that stay (30 findings)

- **New agent:** put the prompt next to the target and profiles. Label Start. Do not start an agent with an empty message. Make Sensitive a clear mode switch that keeps the draft. Style the Sensitive screen and show approval details there.
- **Hand off:** one destination picker. Show why Send is disabled.
- **PR review:** real loading, error and "no PR" states. Fix the counter boxes. Make the verdict a segmented control.
- **Usage:** move "Model prices" out of the Machine filter. Rewrite the cost-source line. Session usage sheet at body size.
- **Diagnostics:** add "Check again" and a "Problems only" filter.
- **Git, terminal, files, changes, sharing, broadcast results:** apply the items in the appendix. Phone git and terminal bars need 44 pt targets.

### 9. Screens that consolidation.md retires (6 findings)

Rooms index, the group workspace, Flight Deck and the Tasks page are replaced in consolidation steps 2 and 4. Do not polish them. Fix only what blocks use now: PF-02 (in workstream 0), DF-02 (no messages in view when a group opens) and the destructive actions. Fold the other items into the new group and task views as acceptance criteria.

### 10. CLI (7 findings)

- Every command accepts `--help` and `-h` and prints its own usage. Today `pulsar send --help` fails with a raw `parseArgs` error.
- Group top-level help by intent (Start, Message, Inspect, Coordinate, Mesh, Admin), at most 80 columns. Show the default sequence from consolidation.md first. A no-argument run prints a short form.
- Wrap sub-command usage. `ls` gets a header, a count and width-aware columns.
- `fleet`: show the account label, not a UUID. `doctor`: end with a summary line, use local times, and merge the per-harness version notes into one line.
- `setup --dry-run`: one line per harness with a count of hooks; details behind `-v`.

## Rollout

The bug plan ([bugs.md](bugs.md)) changes logic in `FileReader.tsx`, `HitlCard`/`PromptInline`, `SplitWorkspace.tsx`, `ControlSettings.tsx` and `SchedulesTab.tsx`. Land those fixes before UI work on the same files, or do both in one change.

1. **Make the audit repeatable.** Move [the capture script into `web/e2e` as a Playwright shots config (`bun run shots:audit`). Set the phone root to 17 px and use the real settings section ids (`x-<id>`). Add mock data for `hosted` and `broadcast-results`.
2. **Workstream 0.** Small, independent changes. Ship them first.
3. **Workstreams 1 and 2.** They add the routing and state parts that later work uses.
4. **Workstream 3.** Build the shared parts, then adopt them page by page. Run workstream 10 in parallel; it touches only `src/cli.ts` and `src/setup`.
5. **Workstreams 4, 5 and 6.** The screens people use most, on the new parts.
6. **Workstreams 7 and 8.** Apply the glossary and finish the feature pages.
7. **Workstream 9** closes with the consolidation rollout.

## Acceptance

- Each finding closes when its "Verify" step in the findings file passes.
- The screenshot run (step 1) is clean in all six variants: no overlapping controls, no clipped primary action, no hit target under 44 pt on phone, no text under 11 px.
- `expectCleanCopy` (`web/e2e/copy.ts`) passes on every route, with the glossary words added to its deny list.
- The new lint checks from workstream 3 pass with zero exceptions.
- Add a pass to `web/DESIGN-REVIEW.md` for each workstream, as earlier passes did.

## Appendix: every finding

IDs: DC = desktop core, DF = desktop features, PC = phone core, PF = phone features, X = found during capture, CLI = command line. Details for each ID are in the matching file in [ui-ux-audit/](ui-ux-audit/); X and CLI are in `findings-capture-and-cli.md`.

| ID | Sev | Finding | Owner | Workstream |
| --- | --- | --- | --- | --- |
| CLI-01 | P1 | `pulsar <command> --help` fails with a raw Node parseArgs error | cli | 10 CLI |
| CLI-02 | P1 | Top-level help is about 60 ungrouped lines, up to 180 characters wide; no-argument run prints the same wall | cli | 10 CLI |
| CLI-03 | P2 | Sub-command usage is one 250-character line (`pulsar lane --help`, `pulsar inspect`) | cli | 10 CLI |
| CLI-04 | P2 | `pulsar ls` has no header or count and uses fixed columns about 170 characters wide | cli | 10 CLI |
| CLI-05 | P2 | `pulsar fleet` prints a raw account UUID on each limit row, duplicate-looking rows and summaries cut mid-word | cli | 10 CLI |
| CLI-06 | P2 | `pulsar doctor` has no summary line, prints ISO times and internal job names, and repeats one version note per harness | cli | 10 CLI |
| CLI-07 | P2 | `pulsar setup --dry-run` lists one line per hook (about 25 lines) with no grouping | cli | 10 CLI |
| DC-01 | P0 | At 1100 px the session header drops the status and cuts off the last actions | shell-desktop | 0 Safety |
| DC-02 | P1 | The main approve button says "Face ID" on a desktop browser | feature:approval | 4 Session |
| DC-03 | P1 | The approval card explains "Allow for session" after the button, and two labels are unclear | feature:approval | 4 Session |
| DC-04 | P2 | Approval timers are ambiguous and in monospace; the command block is narrower than the buttons | design-system | 3 Design system |
| DC-05 | P1 | The sidebar does not show where you are when an agent is open | shell-desktop | 1 Wayfinding |
| DC-06 | P1 | Composer controls have no labels, and the delivery choice is built two ways with two defaults | shell-desktop | 4 Session |
| DC-07 | P2 | The slash menu hides the approval card, and every row has the same "Built-in" tag | feature:slash | 4 Session |
| DC-08 | P1 | A missing agent shows a loading header forever, a raw error and a useless Retry | shell-desktop and design-sys | 1 Wayfinding |
| DC-09 | P2 | The transcript runs under the composer label and the jump pill covers text | shell-desktop and design-sys | 4 Session |
| DC-10 | P2 | Small unfinished surfaces on the session screen | shell-desktop | 4 Session |
| DC-11 | P2 | One terminal, two names and two shortcuts | shell-desktop | 4 Session |
| DC-12 | P1 | The Agents page has no primary action, and the welcome card is below 20 rows | shell-desktop | 5 Agents and Inbox |
| DC-13 | P1 | The Agents page does not show the state of the fleet | shell-desktop | 5 Agents and Inbox |
| DC-14 | P1 | The tree filter hides its matches inside collapsed machines and gives a bare empty state | shell-desktop | 1 Wayfinding |
| DC-15 | P1 | A click on a machine or project name opens a "Message everyone" composer | shell-desktop | 1 Wayfinding |
| DC-16 | P2 | Tree row actions exist only behind a right click, and two items use internal words | shell-desktop | 1 Wayfinding |
| DC-17 | P1 | The offline strip covers the top of the app, and offline gives three messages and no retry | shell-desktop | 2 States |
| DC-18 | P1 | During a slow connection the app looks live, and the Inbox badge can be missing | shell-desktop | 2 States |
| DC-19 | P2 | Monospace and amber are used outside their rules (regression against the design review) | shell-desktop | 3 Design system |
| DC-20 | P2 | The two main pages use different columns, and the Updates feed is indented again | shell-desktop | 5 Agents and Inbox |
| DC-21 | P2 | The browser tab title is always "Pulsar" | shell-desktop | 1 Wayfinding |
| DC-22 | P1 | The Inbox load error is a bare sentence with no retry | shell-desktop | 2 States |
| DC-23 | P2 | The request filter shows a double focus ring, has no clear control and cannot find a command | shell-desktop | 5 Agents and Inbox |
| DC-24 | P1 | The Updates tab uses a browser select, marks 1,443 items read with one click, and names its items three w | feature:catch-up and shell-d | 0 Safety |
| DC-25 | P2 | One state has four names, and the Inbox row holds a fake button | shell-desktop, design-system | 5 Agents and Inbox |
| DC-26 | P2 | The Inbox tabs are a hand-built segmented control, and their selected state is weak in dark | design-system | 3 Design system |
| DC-27 | P1 | When some machines cannot be searched, the palette hides "No matches" and lists every failed machine | shell-desktop | 2 States |
| DC-28 | P2 | The palette needs a second click for saved messages, and "Recent" rows show different facts | shell-desktop | 5 Agents and Inbox |
| DC-29 | P2 | The Prove dialog does not match the other dialogs, and its title is weaker than its body | shell-desktop | 5 Agents and Inbox |
| DC-30 | P2 | The shortcuts dialog gives every row a "Remap" button and is cut off at 720 px height | shell-desktop | 5 Agents and Inbox |
| DC-31 | P1 | The machine and project page shows raw filter text and jargon, and its agent list is a dead end | shell-desktop | 1 Wayfinding |
| DC-32 | P2 | Broadcast shows a raw selector, an unexplained legend and a card that is not a control | feature:broadcast | 7 Words and raw data |
| DC-33 | P0 | Command guardrails show "none configured" while loading or after a failed load, and "Add" can then replac | shell-desktop | 0 Safety |
| DC-34 | P1 | A failed load of browsers or passkeys shows "None yet." | shell-desktop | 2 States |
| DC-35 | P1 | Destructive actions in Settings act on one click, and the one two-step button never resets | design-system | 0 Safety |
| DC-36 | P1 | Settings errors are bare, one points to the wrong cause, and one option looks selected before data loads | feature:notify, feature:cont | 2 States |
| DC-37 | P1 | The Settings dialog cuts off its nav with no scroll cue, wastes the top of the pane, and groups do not ma | shell-desktop | 6 Settings |
| DC-38 | P1 | Settings sections are built from three component sets, and Notifications uses browser-default controls | design-system | 3 Design system |
| DC-39 | P1 | A passkey's "last used" shows a time with no date | shell-desktop | 3 Design system |
| DC-40 | P2 | Settings copy uses internal words and raw values | shell-desktop | 6 Settings |
| DC-41 | P2 | Some Settings items only leave Settings, one embeds a full page, and loading states are placeholders | shell-desktop, feature:rooms | 6 Settings |
| DF-01 | P0 | Changes panel leaves about 200 px for the conversation at 1100 px, and the approval buttons overlap | feature:changes | 0 Safety |
| DF-02 | P1 | A group opens with no messages in view at 720 px height, and only two at 900 px | feature:rooms | 9 Retiring screens |
| DF-03 | P1 | PR summary counters collapse into tiny boxes with no padding | feature:prreview | 8 Feature pages |
| DF-04 | P2 | New agent page puts the prompt far from the target and the profiles | feature:launch | 8 Feature pages |
| DF-05 | P1 | Eleven feature pages use seven different page headers | design-system | 3 Design system |
| DF-06 | P1 | Back and close affordances differ on every page, and three pages have none | design-system | 1 Wayfinding |
| DF-07 | P1 | Four button systems and two different primary colors | design-system | 3 Design system |
| DF-08 | P1 | Nine different error presentations, most with no retry | design-system | 2 States |
| DF-09 | P2 | Empty states are five different patterns, several are a bare sentence | design-system | 2 States |
| DF-10 | P2 | Filters, tabs and segmented controls are built six ways | design-system | 3 Design system |
| DF-11 | P2 | Fifteen native `<select>` elements with five stylings | design-system, then each fea | 3 Design system |
| DF-12 | P1 | Amber is used for at least eight things that are not "needs you" | design-system | 3 Design system |
| DF-13 | P2 | Phone-size controls on desktop pages | feature:handoff, feature:cat | 3 Design system |
| DF-14 | P1 | The Inbox renders all 1,365 unread results in one page with four rows per screen | feature:catch-up | 5 Agents and Inbox |
| DF-15 | P1 | The Inbox is two pages joined by a small text link, and it has four names | shell-desktop | 1 Wayfinding |
| DF-16 | P2 | Each result has three ways to act and the difference is not clear | feature:catch-up | 5 Agents and Inbox |
| DF-17 | P1 | Groups show internal "room" names and ids to the user | feature:rooms | 7 Words and raw data |
| DF-18 | P1 | Adding a member needs address syntax, and the role list shows raw enum values | feature:rooms | 7 Words and raw data |
| DF-19 | P1 | Tasks show raw ids, priorities and slugs | feature:rooms | 7 Words and raw data |
| DF-20 | P2 | Tasks page header is empty and its actions are split over two rows | feature:rooms | 9 Retiring screens |
| DF-21 | P1 | Deleting a schedule takes one click with no confirmation and no undo | feature:rooms | 0 Safety |
| DF-22 | P2 | Role names and mention chips use monospace | feature:rooms, feature:catch | 3 Design system |
| DF-23 | P1 | "Model prices…" is hidden as the last option of the Machine filter, and filters look like a breadcrumb | feature:usage | 8 Feature pages |
| DF-24 | P1 | The line under the total mixes three cost labels and reads as "cost unavailable" | feature:usage | 8 Feature pages |
| DF-25 | P2 | Usage problem and empty states are raw or bare | feature:usage | 2 States |
| DF-26 | P1 | Diagnostics has no "Check again" control and no way to show only problems | feature:diagnostics | 8 Feature pages |
| DF-27 | P2 | Diagnostic lines are raw daemon text | feature:diagnostics | 7 Words and raw data |
| DF-28 | P1 | The Sensitive screen is unstyled and shows approvals without their details | feature:launch | 8 Feature pages |
| DF-29 | P1 | Destructive actions use `window.confirm` | feature:sharing, feature:lau | 0 Safety |
| DF-30 | P2 | "Share session" is a toggle whose label cannot say how to turn it off | feature:sharing | 8 Feature pages |
| DF-31 | P1 | "Continue in → Existing conversation…" does nothing when the prompt is empty | feature:launch | 8 Feature pages |
| DF-32 | P2 | New agent shows raw harness ids, a default `<details>` and jargon | feature:launch | 7 Words and raw data |
| DF-33 | P1 | Choosing a hand-off destination takes three controls, and the disabled Send button gives no reason | feature:handoff | 8 Feature pages |
| DF-34 | P2 | Hand off header and copy details | feature:handoff | 8 Feature pages |
| DF-35 | P1 | "This broadcast is unavailable" is a dead end | feature:broadcast-results | 1 Wayfinding |
| DF-36 | P1 | Broadcast results list has no select-all, no status filter and no summary | feature:broadcast-results | 8 Feature pages |
| DF-37 | P1 | Hosted agents error says what to do but not what happened, and the page is otherwise empty | feature:hosted | 2 States |
| DF-38 | P2 | Hosted agents uses its own vocabulary and shows raw ids | feature:hosted | 7 Words and raw data |
| DF-39 | P2 | Files shows the same folder twice and no page identity | feature:files | 8 Feature pages |
| DF-40 | P2 | Git status in Changes is a single colored letter, and large counts are unformatted | feature:changes | 4 Session |
| DF-41 | P1 | PR review loading, error and "no PR" are one grey sentence | feature:prreview | 2 States |
| DF-42 | P2 | PR header details | feature:prreview | 8 Feature pages |
| DF-43 | P2 | Split pane titles come from route slugs and raw ids | feature:splits | 1 Wayfinding |
| DF-44 | P2 | Issue chip always looks "open", and long issue text ends in a bare "…" | feature:issues | 4 Session |
| DF-45 | P2 | Queue and limits: reasons live only in tooltips, and some errors are raw | feature:queue, feature:limit | 2 States |
| DF-46 | P2 | Terminal and git panels: small consistency gaps | feature:terminal, feature:gi | 8 Feature pages |
| PC-01 | P0 | Saved-data view shows two notices that disagree, and one says the data is "a few seconds old" | shell-phone | 0 Safety |
| PC-02 | P1 | The offline strip covers the top of the header | shell-phone | 2 States |
| PC-03 | P1 | No pull to refresh on Home or Inbox, and no manual retry in the saved-data view | shell-phone | 2 States |
| PC-04 | P1 | After the app mounts, a slow first load is an endless skeleton with no message | shell-phone | 2 States |
| PC-05 | P1 | Unknown and retired links open Agents home with no message (extends known issue 1 to the phone) | shell-phone | 1 Wayfinding |
| PC-06 | P1 | The command in the approval card is syntax-highlighted | feature:approval | 4 Session |
| PC-07 | P1 | The effect of "Allow for Session" is the smallest and lightest text on the card | feature:approval | 4 Session |
| PC-08 | P2 | The expiry countdown is an 11 px monospace capsule that does not follow Dynamic Type | design-system | 3 Design system |
| PC-09 | P1 | Edge swipe-back is turned off on agent and subagent pages | shell-phone | 1 Wayfinding |
| PC-10 | P1 | Tool rows: the icon tile grows over the label at larger text sizes | design-system | 3 Design system |
| PC-11 | P2 | The composer always shows three option chips with no labels; at large text they read "Man…", "fable…" | feature:composer | 4 Session |
| PC-12 | P2 | The slash menu covers the approval actions, and its rows cut the descriptions to one or two letters | feature:slash | 4 Session |
| PC-13 | P2 | The changed-files badge in the agent header is amber | feature:changes | 3 Design system |
| PC-14 | P1 | The "agent not found" page is a dead end | design-system | 1 Wayfinding |
| PC-15 | P2 | The disabled send button in dark mode is a navy square on a near-black field (extends known issue 4) | shell-phone | 4 Session |
| PC-16 | P2 | Relative times have two formats, and clock times have a leading zero | design-system | 3 Design system |
| PC-17 | P1 | Request rows have no quick actions; 26 requests need 26 open-decide-back trips | shell-phone | 5 Agents and Inbox |
| PC-18 | P1 | At larger text the request rows are not distinguishable | shell-phone | 5 Agents and Inbox |
| PC-19 | P1 | The Updates section is the desktop Catch-up feed inside the phone tab: a second design system in one scre | feature:catch-up | 5 Agents and Inbox |
| PC-20 | P1 | "Mark all read" clears 1,444 items with one tap, no confirmation and no undo | feature:catch-up | 0 Safety |
| PC-21 | P2 | The Requests/Updates switch is a custom control: 38 pt high, and in dark mode the selected part is darker | feature:inbox | 3 Design system |
| PC-22 | P2 | The Inbox filter, its empty result and its load error are bare | shell-phone | 2 States |
| PC-23 | P1 | On the search results page the "Messages" header is hidden behind the results card | feature:search | 5 Agents and Inbox |
| PC-24 | P1 | Home search puts a long machine-list error above the results | feature:search | 2 States |
| PC-25 | P2 | At larger text, names in the recent cards and in recent conversations are cut to the same prefix | shell-phone | 5 Agents and Inbox |
| PC-26 | P1 | Voice, Agent Control and Integrations use three other visual systems inside Settings | feature:voice, feature:contr | 3 Design system |
| PC-27 | P1 | A guardrail rule is deleted with one tap; "Delete" looks the same as "Disable" | feature:integrations | 0 Safety |
| PC-28 | P2 | Agent Control: each option repeats its own name, the page names an internal tool, and "Save policy" is di | feature:control | 6 Settings |
| PC-29 | P1 | Settings → Machines: the Remote desktop card looks broken | shell-phone | 6 Settings |
| PC-30 | P2 | The machines list has 200 rows with no filter, and status is text only | shell-phone | 6 Settings |
| PC-31 | P2 | Settings sub-pages repeat the nav title as a section header, show empty states as rows, and use internal | shell-phone | 6 Settings |
| PC-32 | P2 | Capitalisation is mixed inside the same lists | shell-phone | 3 Design system |
| PC-33 | P2 | An unknown settings section shows only "This setting is unavailable." | shell-phone | 1 Wayfinding |
| PC-34 | P1 | The Broadcast sheet shows the raw selector on the phone again (regression) | feature:broadcast | 7 Words and raw data |
| PC-35 | P1 | At larger text the Broadcast sheet hides who will get the message | feature:broadcast | 8 Feature pages |
| PC-36 | P2 | The Broadcast sheet uses desktop and browser-default controls and status jargon | feature:broadcast | 7 Words and raw data |
| PC-37 | P2 | The multi-agent page has a second composer style and a small "Start group" button | shell-phone | 5 Agents and Inbox |
| PC-38 | P2 | Scope sheets show the raw selector, use another segmented style, and have no edge in dark mode | feature:scope | 3 Design system |
| PC-39 | P2 | Controls below the 44 pt target (computed for a 17 px root) | design-system for the shared | 3 Design system |
| PC-40 | P2 | Larger Text: switches change shape, single-row groups become capsules, nav titles lose their position | shell-phone | 3 Design system |
| PF-01 | P0 | Usage chart: Y-axis labels do not line up with the grid, values read wrong | feature:usage | 0 Safety |
| PF-02 | P0 | Group conversation is unreadable at Larger Text: the goal banner fills the message area | feature:rooms | 0 Safety |
| PF-03 | P1 | Group conversation page is the desktop workspace squeezed into a phone | feature:rooms | 9 Retiring screens |
| PF-04 | P1 | Changes, dark mode: the selected segment label is dark text on a dark thumb | shell-phone | 3 Design system |
| PF-05 | P1 | Dynamic Type is half applied: many rows are in px and do not grow | design-system | 3 Design system |
| PF-06 | P1 | Catch up: "Mark all read" clears 1,300+ results with one tap, no confirm, no undo | feature:catch-up | 0 Safety |
| PF-07 | P1 | Catch up is the desktop feed in a phone shell: double-height rows, no paging | feature:catch-up | 5 Agents and Inbox |
| PF-08 | P1 | Groups list: zero groups shows "No groups match this filter." and no way to create one | feature:rooms | 2 States |
| PF-09 | P1 | Group page: one-tap destructive actions, and the Archive button is a folder icon | feature:rooms | 0 Safety |
| PF-10 | P1 | Amber is used for many things that are not "needs you" | design-system | 3 Design system |
| PF-11 | P1 | Group pages have hard-coded hit targets below 44 pt | feature:rooms | 3 Design system |
| PF-12 | P1 | Tasks page: raw ids and slugs everywhere, and the forms ask the user to type them | feature:rooms | 7 Words and raw data |
| PF-13 | P1 | Tasks page is a desktop master-detail stacked in one column | feature:rooms | 9 Retiring screens |
| PF-14 | P1 | New agent: the Start action is an unlabeled arrow that also starts an agent with no message | feature:launch | 8 Feature pages |
| PF-15 | P1 | New agent: "Sensitive" looks like an option but switches mode and throws away the draft | feature:launch | 8 Feature pages |
| PF-16 | P1 | New agent: type scale and layout break; at Larger Text the target card is hidden | feature:launch | 8 Feature pages |
| PF-17 | P1 | Hosted agents: the failed-load state does not say that anything failed | feature:hosted | 2 States |
| PF-18 | P1 | Broadcast results: "unavailable" is a dead end with a retry that cannot work | feature:broadcast-results | 1 Wayfinding |
| PF-19 | P1 | PR page: weak loading and error states, and a confusing stat row | feature:prreview | 2 States |
| PF-20 | P1 | Hand off: the destination picker is a search field that filters a closed native select | feature:handoff | 8 Feature pages |
| PF-21 | P2 | Catch up: four nouns for one object, and the title differs from desktop | feature:catch-up | 5 Agents and Inbox |
| PF-22 | P2 | Turn review (state not captured): duplicate back button and actions at the end of a long page | feature:catch-up | 5 Agents and Inbox |
| PF-23 | P2 | Groups list: orphan shortcut tile, custom filter bar, raw checkbox | feature:rooms | 9 Retiring screens |
| PF-24 | P2 | Group, Room and Board name the same object | feature:rooms | 7 Words and raw data |
| PF-25 | P2 | Agent names in monospace in the mention chips | feature:rooms | 3 Design system |
| PF-26 | P2 | Usage: the source line reads as a contradiction, the info button is 18 px, the legend is far away | feature:usage | 8 Feature pages |
| PF-27 | P2 | Diagnostics does not scale to a fleet | feature:diagnostics | 8 Feature pages |
| PF-28 | P2 | Files: two exits, a repeated title, an unexplained number | feature:files | 8 Feature pages |
| PF-29 | P2 | Changes uses its own header, surface and row style | feature:changes | 8 Feature pages |
| PF-30 | P2 | Broadcast results, loaded state (from code): a desktop table with browser checkboxes | feature:broadcast-results | 8 Feature pages |
| PF-31 | P2 | Nav bars and titles are not one system | shell-phone | 3 Design system |
| PF-32 | P2 | Section headers come in six styles | shell-phone / design-system | 3 Design system |
| PF-33 | P2 | Filters, segmented controls, buttons, toggles and times: two or more looks for the same thing | design-system + shell-phone | 3 Design system |
| PF-34 | P2 | Pages reuse desktop loading and error blocks: generic skeletons, bare alerts, no retry | shell-phone + features | 2 States |
| PF-35 | P1 | Submit review sheet (state not captured): the verdict is a set of 13 px browser radios, and the disabled | feature:prreview | 8 Feature pages |
| PF-36 | P2 | New group / Request review sheet (state not captured): asks for a slug and packs two settings into one se | feature:rooms | 9 Retiring screens |
| PF-37 | P1 | "Make sensitive" confirms with window.confirm | feature:sharing | 0 Safety |
| PF-38 | P1 | "Remove folder restriction" confirms with window.confirm | feature:launch | 0 Safety |
| PF-39 | P1 | Sensitive screen is unstyled and shows raw ids | feature:launch | 8 Feature pages |
| PF-40 | P1 | "Stop desktop" runs with no confirmation | shell-phone | 0 Safety |
| PF-41 | P2 | "Open <Mac>" is a small link inside a note row, and the title is a hostname slug | shell-phone | 6 Settings |
| PF-42 | P1 | Queue strip buttons are 32 px and "Cancel" deletes with no confirm | feature:queue | 0 Safety |
| PF-43 | P1 | Queue hides the reason for disabled buttons and held messages in hover titles | feature:queue | 2 States |
| PF-44 | P2 | Queue shows raw server text for a partial list | feature:queue | 2 States |
| PF-45 | P2 | Queue uses three words for one action | feature:queue | 7 Words and raw data |
| PF-46 | P1 | Limit chip in the agent nav bar is 22 px high and says only "85%" | feature:limits | 4 Session |
| PF-47 | P2 | Action sheets show the current choice with a "✓" typed into the label | design-system | 3 Design system |
| PF-48 | P2 | Limits settings rows use Title Case | feature:limits | 3 Design system |
| PF-49 | P1 | Git "Confirm push" step uses 34 px buttons and does not say why it paused | feature:git | 8 Feature pages |
| PF-50 | P1 | Disabled Commit, Ask-to-fix and Set-price buttons give their reason only in `title` | feature:git | 2 States |
| PF-51 | P1 | PR card shows "Loading checks…" forever and "No PR for this branch" when the request fails | feature:git | 2 States |
| PF-52 | P1 | Merge options are an unstyled select and tiny checkboxes | feature:git | 3 Design system |
| PF-53 | P2 | Commit file list uses color-only letters, 40 px rows and has no empty state | feature:git | 8 Feature pages |
| PF-54 | P1 | Mode sheet paints "Turn off YOLO" red and leaves "Turn on YOLO" plain | feature:slash | 0 Safety |
| PF-55 | P1 | Slash menu and command sheet show raw errors and jargon, and "Send as text" is a tiny link | feature:slash | 2 States |
| PF-56 | P2 | Picker opens a custom full-screen page with a small Back target and auto-opens the keyboard | design-system | 3 Design system |
| PF-57 | P1 | Phone terminal reuses the desktop bar with 28 px buttons and has no connecting state | feature:terminal | 8 Feature pages |
| PF-58 | P1 | Session usage sheet shows all content at caption size, with a 4-column table and text-only loading | feature:usage | 8 Feature pages |
| PF-59 | P2 | Model price sheets use text-only tap targets, a red border as the only error sign, and raw model ids | feature:usage | 7 Words and raw data |
| PF-60 | P2 | Issue sheet: fixed small type, no Retry, unexplained "…" and a tiny external link | feature:issues | 2 States |
| PF-61 | P2 | Shared sheet parts: no grabber by default, px titles, and disabled items with no reason slot | design-system | 3 Design system |
| PF-62 | P2 | Amber and raw error.message are used outside their rules across these features | design-system | 2 States |
| PF-63 | P2 | Resume session bar uses internal wording and prints a raw tmux command | feature:launch | 7 Words and raw data |
| X-01 | P1 | Desktop cold links to #/settings, #/search, #/ask and unknown routes show Agents home; Settings has no URL | shell-desktop | 1 Wayfinding |
| X-02 | P2 | Phone home: "Message agents" chip is cut at the right edge with no scroll cue; section headers differ | shell-phone | 3 Design system |
| X-03 | P1 | Inbox rows differ by platform: desktop omits the command and repeats "Review permission" | shell-desktop | 5 Agents and Inbox |
| X-04 | P2 | Phone composer: the send button is a hard-edged square | shell-phone | 4 Session |
| X-05 | P1 | Desktop session header holds about 12 small controls, several icon-only or number-only | shell-desktop | 4 Session |
| X-06 | P2 | Phone Settings has no title and two section header styles | shell-phone | 3 Design system |
