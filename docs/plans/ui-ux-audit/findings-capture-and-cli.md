# Findings from the capture run and the CLI pass

Same format as the other findings files. The CLI commands ran from `dist/cli.js` (2.7.3) with output piped, not in a terminal.

### X-01: Desktop cold links to Settings, Search and unknown routes show Agents home
- Screen: `#/settings`, `#/settings/<section>`, `#/search`, `#/ask`, any unknown route / desktop
- Severity: P1
- Evidence: `web/src/components/DesktopLayout.tsx:111-116` (a page with no desktop component, and the default case, both return `<Home />`); `web/src/features/search/register.tsx:87` (phone only). A probe that waited 7 s on each link found no dialog and the "Agents" heading. The gear button opens Settings with an empty hash.
- Problem: A link to a setting, or a refresh while Settings is open, lands on Agents with no message. A mistyped or retired link looks like a working page.
- Fix: Open the Settings layer from the `settings` route and write the section to the hash. Open the palette for `search` and `ask`. Add a "Page not found" view for the default case.
- Owner: shell-desktop
- Verify: e2e cold-loads each route in `web/src/lib/hash.ts` on desktop and asserts the heading or the open dialog.

### X-02: Phone home action chips are cut at the right edge
- Screen: home / phone
- Severity: P2
- Evidence: `shots/phone-light/home.png` ("Message ager" is cut; "RECENTLY ACTIVE" has a dot outside the margin, "MACHINES" starts at a different inset)
- Problem: The fourth chip looks broken, and nothing shows that the row scrolls. The two section headers do not align.
- Fix: Fade the right edge of the chip row, or wrap to two rows. Use one `SectionHeader` part with one inset (workstream 3).
- Owner: shell-phone
- Verify: screenshot at 375 px; both headers share one left edge.

### X-03: Inbox rows show different facts on desktop and phone
- Screen: needs / desktop and phone
- Severity: P1
- Evidence: `shots/desktop-light/needs.png` (12 rows titled "Wants to run Bash/Write/Edit", each with a "Review permission" button, no command); `shots/phone-light/needs.png` (agent name, tool, command or path)
- Problem: On desktop the user cannot tell requests apart without opening each one. The repeated button adds weight and no information.
- Fix: Use the phone's content on both: agent, tool, command or path, age. Make the row the control and remove the button.
- Owner: shell-desktop (`web/src/components/desktop/NeedsRow.tsx`)
- Verify: e2e compares the text of the first row on both shells.

### X-04: Phone send button is a hard-edged square
- Screen: agent / phone
- Severity: P2
- Evidence: `shots/phone-light/agent.png`
- Problem: Every other control in the composer is round. The square reads as a rendering fault.
- Fix: Give the send button the composer's radius (`web/src/mobile/agent.css`). See PC-15 for its dark disabled color.
- Owner: shell-phone
- Verify: screenshot in both themes.

### X-05: Desktop session header holds about 12 small controls
- Screen: agent / desktop
- Severity: P1
- Evidence: `shots/desktop-light/agent.png` ("7", "#1378", "+18233 -17912", "#1402", share, menu, search, "Context · 90K", "$1.32 · API estimate", split, terminal, more, plus a floating "Hand off")
- Problem: Nothing leads. Several controls are an icon or a number with no name. DC-01 is what happens to this row at 1100 px.
- Fix: See workstream 4: keep name, status and Stop; move the counters and cost into one "Details" popover.
- Owner: shell-desktop (`web/src/components/desktop/SessionHeader.tsx`)
- Verify: every header button has an accessible name; Stop and status are visible at 1100 px.

### X-06: Phone Settings has no title and two header styles
- Screen: settings / phone
- Severity: P2
- Evidence: `shots/phone-light/settings.png` ("Appearance" is small and bold; "Preferences" and "Access" are large and grey)
- Problem: The tab opens with no page title, and the headers look like two different apps.
- Fix: Add a large title. Use one `SectionHeader` part.
- Owner: shell-phone (`web/src/mobile/SettingsPage.tsx`, `web/src/mobile/settings.css`)
- Verify: screenshot; one header style on the page.

### CLI-01: `pulsar <command> --help` fails
- Screen: CLI
- Severity: P1
- Evidence: `pulsar send --help` prints `pulsar: Unknown option '--help'. To specify a positional argument starting with a '-', place it at the end of the command after '--', as in '-- "--help"` and exits 1. Cause: `src/cli/shared.ts:16` calls `parseArgs` with `strict` and no `help` option.
- Problem: The most common way to learn a command fails with a parser message.
- Fix: In `cliParse`, accept `--help` and `-h` for every command and print that command's usage with exit code 0.
- Owner: cli
- Verify: a test runs each command with `--help` and expects exit 0 and the command name in the output.

### CLI-02: Top-level help is a wall
- Screen: CLI
- Severity: P1
- Evidence: `pulsar --help` (`src/cli.ts:39`, `HELP`): about 60 lines, no groups, lines up to 180 characters, three different description columns. `pulsar` with no arguments prints the same text.
- Problem: A new user cannot find the three commands that matter. Long lines wrap in an 80-column terminal and break the columns.
- Fix: Group by intent (Start, Message, Inspect, Coordinate, Mesh, Admin). One line per command, at most 80 columns. Flags move to the command's own help. The no-argument run prints the short default sequence and "pulsar --help for all commands".
- Owner: cli
- Verify: a test asserts that no help line is longer than 80 characters.

### CLI-03: Sub-command usage is one long line
- Screen: CLI
- Severity: P2
- Evidence: `pulsar lane --help` and `pulsar inspect` each print one usage line of about 250 characters.
- Problem: The verbs are hard to pick out.
- Fix: One verb per line with a short description.
- Owner: cli
- Verify: the same 80-column test as CLI-02.

### CLI-04: `pulsar ls` has no header or count
- Screen: CLI
- Severity: P2
- Evidence: `pulsar ls`: rows about 170 characters wide with fixed padding, no column names, no total.
- Problem: Rows wrap in a normal terminal, and the user cannot see how many agents there are or what each column means.
- Fix: Print a header and a count. Fit columns to `process.stdout.columns`; drop the model column first, then truncate the name.
- Owner: cli
- Verify: a test at 80 columns expects no line over 80 characters.

### CLI-05: `pulsar fleet` prints raw account ids
- Screen: CLI
- Severity: P2
- Evidence: `pulsar fleet`: each limit row holds a UUID (`claude (384082fe-…) Weekly: 46% used`); two `antigravity` rows read "Weekly: 26% used" and "Weekly: 100% reached" with nothing to tell them apart; summaries end mid-word with no ellipsis.
- Problem: The UUID is noise, and the pairs of rows look like a contradiction.
- Fix: Show the account label or omit the id. Name the model or plan that each limit belongs to. End a cut summary with "…".
- Owner: cli
- Verify: a snapshot test of the fleet view with two limits for one harness.

### CLI-06: `pulsar doctor` has no summary
- Screen: CLI
- Severity: P2
- Evidence: `pulsar doctor`: no final "N passed, N warnings" line; an event-loop line over 220 characters with internal job names and an ISO time; five lines of the form "built-in commands were checked against <version> and may differ: update pulsar", one per harness.
- Problem: The user must read every line to learn if anything is wrong. The five notes ask the user to update when Pulsar is already current.
- Fix: End with a summary line. Merge the version notes into one line. Show local time. Put event-loop detail behind `-v`.
- Owner: cli (`src/setup/doctor.ts`)
- Verify: a snapshot test of doctor output with a healthy fixture.

### CLI-07: `pulsar setup --dry-run` lists one line per hook
- Screen: CLI
- Severity: P2
- Evidence: `pulsar setup --dry-run --yes`: a summary table, then about 25 action lines (nine for Claude Code hooks, five for Antigravity hooks).
- Problem: The list repeats the table and hides the two or three lines that the user should read.
- Fix: One line per harness with a hook count. Full detail behind `-v`.
- Owner: cli (`src/setup/ui.ts`)
- Verify: a snapshot test of the dry-run output.
