# Bug fixes

This plan comes from an adversarial bug audit on 2026-12-22 at commit `491ebea8`. Hunters read the code, skeptics tried to disprove each finding, and referees read the code again and gave the verdict. The audit changed no code.

Result: 45 findings. 35 are confirmed and 10 are conditional (they need the stated condition). 2 are High, 15 are Medium and 28 are Low. No finding is Critical.

Confidence: the skeptics disproved 0 of 45 and the referees rejected 0. That is unusual, so treat each entry as a claim until its regression test fails before the fix. The orchestrator checked 8 entries against the code by hand: BUG-010, 011, 017, 023, 035, 040, 045 and (in part) 038. All 8 hold.

## Status

Implemented on 2026-12-22. All 45 findings are fixed: 43 in this plan's commits and 2 in the performance plan's commits. Each has a regression test unless noted.

- **Fixed with the performance plan:** BUG-017 (commit `08b2067a`) and BUG-038 (commit `68f1ac9e`).
- **BUG-035:** fixed here on the client: the guardrails list has a loading and a failed state with Retry, and no save runs before the list has loaded. It is the same defect as DC-33 in `docs/plans/ui-ux-fixes.md`. The server still replaces the whole list on a save.
- **Decisions taken:** BUG-031 is fixed in the query, which now also matches the word forms as typed; the index is not rebuilt, because a rebuild blocked the daemon for 19 s on a real database. BUG-024 makes the SDK send only the keys that `/send` accepts. BUG-044 makes `PATCH /profiles/:id` merge with the stored profile.
- **Differences from the entries below:** BUG-004 fails the launch after worktree setup and has no plan-time check. BUG-012 marks registry-made user objects instead of a field compare. BUG-036 resets the card with a key; the server does not yet reject unknown `choiceIds`. BUG-041 has no "changed on disk" notice. BUG-034 also sends the tree sort in the live subscription; the mock SSE does not use it.
- **No automated test:** BUG-036, BUG-041 and BUG-045. The e2e assertion added for BUG-040 was not run.

## Rules for the fix work

- Fixes go straight to `main`, one commit per group below.
- Write the regression test first and see it fail. Then fix.
- Tests that start a daemon must set `PULSAR_HTTP_PORT` and stop the daemon after the run.
- Two other plans touch the same code: `docs/plans/performance.md` and `docs/plans/ui-ux-fixes.md`. Entries that overlap are marked. Each defect has one owner.
- Order: Wave 1, then Wave 2, then Wave 3. Inside a wave, the groups are independent.

## Not audited

- `web/src`: 130 files in `features/`, `components/` and `mobile/` (13,400 lines). The largest are `components/TreeDesktop.tsx`, `mobile/SettingsPage.tsx`, `components/desktop/SessionHeader.tsx`, `components/Screens.tsx`, `components/desktop/SessionDesktop.tsx`, `components/DesktopLayout.tsx`, `features/diagnostics/parts.tsx`, `mobile/RemoteDesktop.tsx`, `features/prreview/ReviewDesktop.tsx` and `features/prreview/ReviewPhone.tsx`. These can hold logic bugs.
- `scripts/live/` (14 files), all test code (`test/`, `web/test`, `web/e2e`, `web/mock`), `docs/`, `patches/` and CSS.
- Security. This audit looked for correctness bugs only. Use `/security:security` for a security audit.
- No test or daemon ran. All findings come from reading the code, except BUG-017, which a hunter reproduced.

## Wave 1: data loss, wrong git state, leaked files, stuck jobs

### 1. BUG-017: codexRpc hangs forever when the control socket fails before the WebSocket upgrade

Owned by `docs/plans/performance.md` fix 2. Do not fix it twice.

**BUG-017** (High, confirmed, Error handling) `src/harnesses/codex-rpc.ts:120-125,195-207,298`

- **Trigger:** The Codex control socket path exists but nothing accepts on it (stale socket file after a Codex crash, ECONNREFUSED), or the peer does not answer the upgrade in `connectTimeoutMs`, or it answers with a non-101 status. `codexControlReady()` only does `access(path)`, so callers pass their guard. Reproduced read-only: `codexRpc([["thread/list",{}]],{socket:<stale or missing sock>,timeoutMs:500})` was still pending after 8 s.
- **Impact:** `fail()` sets `onUpgrade = null` and rejects only `pending` entries, but `opened` has no reject path, so `this.ready` stays pending forever and `clearTimeout(timer)` never runs. Each `await client.ready` in `codexRpc` (steer, interrupt, `nativeResume.loaded`, controls `codex`, queue wake) hangs with no timeout, so `timeoutMs` and `.catch()` fallbacks never take effect. `codexHost()` in codex-threads.ts then caches the hung `readHost` promise with `at: Infinity` and returns it on every later call, so Codex scan, liveness, liveStatus and names stay stuck for the daemon lifetime, also after Codex restarts on the same socket path.
- **Referee:** `opened` (120-122) has only a resolve path; `fail()` sets `onUpgrade = null` and rejects only `pending`, which is empty before the upgrade, so `ready` (168-187) and `await client.ready` (298, 302) never settle on ECONNREFUSED, close, non-101 or connect timeout. `codexControlReady()` is only `access(path)`, so a stale socket file passes the guard, and `codexHost()` (codex-threads.ts:69-85) keeps the hung promise with `at: Infinity`; `forgetCodexHost` runs only when the socket path changes. I also found a wider effect than the hunter stated: `Liveness.judge` (service/liveness.ts:43-51) awaits all probes in one `Promise.all` and `reconcileLiveness` (registry.ts:1675-1690) coalesces on `livenessRun`, so one hung Codex probe stops liveness reconciliation for every harness.
- **Fix:** Give `opened` a reject path (store `onUpgradeFail` and call it from `fail()`), so `ready` rejects and `clearTimeout` runs. As defense, make `codexHost()` drop the cache entry when the promise does not settle in a bounded time.
- **Proof:** a regression test in new: test/codex-rpc.test.ts (connect to a Unix socket path with no listener and to a server that closes before 101; expect rejection within timeoutMs)

### 2. BUG-035: Failed or pending guardrails load shows "no rules", and the next add replaces all saved guardrails

Overlaps UI finding DC-33 in `docs/plans/ui-ux-fixes.md`. Fix once. **Operator decision:** client guard only, or also change the server to add/update/delete by id.

**BUG-035** (High, confirmed, Error handling (swallowed error, data loss)) `web/src/settings/IntegrationsSection.tsx:41-47 (writes at 72-82, 382, 399, 481)`

- **Trigger:** Open Settings > Integrations while `GET /settings/guardrails` fails (offline blip, timeout, 5xx) or before it resolves; `.catch(() => {})` leaves `rules` at `[]`. The "Add guardrail" button is gated only by `busy || !rulePat.trim()`, so the operator adds a rule and `saveGuardrails([...rules, next])` PUTs a list that holds only the new rule.
- **Impact:** The server does a full replace (`this.guardrails.saveAll(raw)`, src/service/index.ts:1339-1345), so every existing deny/confirm guardrail is deleted and a success toast is shown. Commands that were blocked or needed confirmation now run unguarded.
- **Referee:** The GET failure is dropped by `.catch(() => {})`, `rules` stays `[]`, the UI shows "No command guardrails configured" (line 356-359), and the add button is gated only by `busy || !rulePat.trim()`. `saveGuardrails([...rules, next])` PUTs one rule, and the server does a full replace: `saveAll` (src/service/guardrails.ts:186-199) calls `replaceCommandRules`, which runs `DELETE FROM command_rules` (src/store.ts:2653-2660). I found no load-state guard, no retry and no server merge; the trigger is a transient GET failure or an add before the GET resolves.
- **Fix:** Track a loaded/failed state for the guardrails request and disable add/toggle/delete (with a retry control) until the list has loaded. A safer server contract is add/update/delete by id, or a replace that carries an expected revision.
- **Proof:** a regression test in web/e2e/hitl-guardrails.both.e2e.ts

### 3. BUG-041 and BUG-043: File editor adopts the new disk hash while editing, so Save overwrites a concurrent change with no conflict; Editing a CRLF file in the web editor rewrites all line endings to LF

One change in `web/src/features/files/FileReader.tsx`.

**BUG-041** (Medium, confirmed, data loss / stale conflict check) `web/src/features/files/FileReader.tsx:77-81`

- **Trigger:** Open a file, start to edit it, then let an agent change the same file on disk. The content query refetches (30 s poll and "git" live events), the effect sets currentHash to the new disk hash while the draft stays, and Save sends expectedHash equal to the current disk hash (line 172).
- **Impact:** The server hash check passes and the agent's change is overwritten silently. The conflict dialog, which exists for this case, never shows.
- **Referee:** The effect sets `currentHash` to the refetched hash with no `editing` guard, while the draft is kept. FilesPage.tsx refetches the content query each 30 s and on each "git" live event for the agent (lines 33-41, 56-68), and FileReader is keyed by agent and path only, so it is not remounted. saveFile then sends `expectedHash: currentHash` (line 172), which equals the disk hash, so the server check at src/service/files.ts:282 passes and the draft replaces the other change.
- **Fix:** Do not update `currentHash` (or `displayText`) while `editing` is true; keep the hash from when the edit started. Optionally show a "changed on disk" notice when a different hash arrives during an edit.
- **Proof:** a regression test in web/e2e/files.both.e2e.ts

**BUG-043** (Low, confirmed, data corruption / line endings) `web/src/features/files/FileReader.tsx:498-500`

- **Trigger:** Open a text file with CRLF line endings, click Edit, type one character and save. A textarea's value normalizes CRLF to LF, so the first onChange replaces the draft with an LF-only string, and the server writes the content as received.
- **Impact:** Each line of the file changes on disk, which gives a whole-file git diff and can break files that need CRLF (for example .bat files).
- **Referee:** The server returns the raw decoded text (src/service/files.ts:244) and writes the body unchanged (`Buffer.from(p.content, "utf8")`, line 284); fileWriteParams does no line-ending work. The draft goes through a controlled `<textarea>`, whose API value normalizes CRLF to LF by the HTML specification, so the first onChange makes the draft LF-only. No client or server code records or restores the original line endings.
- **Fix:** Detect the dominant line ending when the edit starts and convert `\n` back to `\r\n` in saveFile before the request. Compare `dirty` on normalized text.
- **Proof:** a regression test in web/e2e/files.both.e2e.ts

### 4. BUG-026 and BUG-027: git.merge does a local merge when the PR lookup times out or fails; Local squash merge leaves the worktree on the default branch when the commit fails

One change in `src/git-actions.ts`.

**BUG-026** (Medium, confirmed, Error handling / wrong fallback) `src/git-actions.ts:427-436, 904, 932, 985`

- **Trigger:** Call `git.merge` for a branch with an open PR when `prCache` has no entry for it (after daemon start, or right after `push`/`createPr`, which call `forgetPr`) and `gh pr view` takes more than `PR_WAIT_MS` (3 s). `gitStatus` then returns `pr: null`; the same happens when gh returns an error or is logged out.
- **Impact:** `mergeBranchOrPr` treats "PR unknown" as "no PR" and runs the local path: `git checkout <default>`, `git merge --squash <branch>` and a commit on the local default branch, and with `deleteBranch` it runs `git branch -D`. The PR stays open and the local default branch gets a commit that the remote does not have.
- **Referee:** `mergeBranchOrPr` calls `gitStatus(..., { pr: true })`, which races `lookupPr` against 3 s and gives `pr: null, gh: null` when gh is slow and `prCache` has no entry; gh errors give `pr: null` with `gh` set to the failure. `mergeBranchOrPr` never reads `s.gh` or `s.github`, so "unknown" is handled as "no PR" and the local checkout, merge and optional `branch -D` run. The cache is empty after daemon start and after `push` (`forgetPr` at line 764; `createPr` fills it again at 849), and `gh pr view` can take up to 30 s against the 3 s race.
- **Fix:** In `mergeBranchOrPr`, do the PR lookup without the 3 s race (await `lookupPr` with `fresh = true`), and refuse the merge when the gh state is `error` or the lookup did not finish. Keep the local path for "gh ok, no PR", for `missing` and `logged_out`, and for repos that are not on GitHub.
- **Proof:** a regression test in test/git-actions.test.ts

**BUG-027** (Medium, confirmed, Error handling (missing cleanup)) `src/git-actions.ts:1026-1032 (also 1035)`

- **Trigger:** Call `git.merge` with method `squash` (the default) and no open PR, where `git commit` fails after `git merge --squash` succeeds. Two cases: the branch has no diff against the default branch ("nothing to commit", exit 1), or a pre-commit/commit-msg hook rejects the commit.
- **Impact:** The code calls `fail(cm, ...)` directly, without `git reset --merge` and without `checkout <branch>`, although the merge-failure path two lines above does both through `abortMerge`. The agent's worktree (or the main worktree for a linked one) stays on the default branch, with the squashed changes staged in the hook case, so the agent's next edits and commits go to the default branch.
- **Referee:** After `checkout target` and a successful `merge --squash`, a failed `git commit` goes to `fail(cm, ...)` without `reset --merge` and without `checkout branch`; only `abortMerge` does that cleanup. No guard refuses a branch with no diff against the local default branch (zero commits ahead, or a merged PR that was already pulled), where `merge --squash` exits 0 and `commit` exits 1; commit hooks also run, because no `hooksPath` or `--no-verify` is set. The rebase path at line 1035 has the same gap, and for a linked worktree the main worktree keeps the staged squash.
- **Fix:** Route the commit failure and the `--ff-only` failure through `abortMerge` (`reset --merge`, then `checkout branch` when `localSwitched`). Optionally refuse before the checkout when `git diff --quiet target...branch` shows no changes.
- **Proof:** a regression test in test/git-actions.test.ts

### 5. BUG-007: Commits patch exports a secret file that was added and then removed in unpushed commits

**BUG-007** (Medium, confirmed, Logic errors) `src/service/work-patch.ts:119-140`

- **Trigger:** A branch has two unpushed commits: commit A adds `.env` (or another `looksSecret` path) and commit B deletes it. `git diff --name-only base HEAD` does not list the path because the net diff is empty, so `excluded` stays empty, and `git format-patch base..HEAD` then emits both commits in full.
- **Impact:** The full content of the secret file is written into the commits patch that an inspect of the agent returns to other agents and remote inspectors, and `excluded` reports nothing. The same gap applies to a secret that exists only in intermediate commits of a longer series.
- **Referee:** `excluded` for the commits patch is filled only from the endpoint diff `git diff --name-only -z base HEAD` (119-126), but `format-patch base..HEAD` (127-140) emits each commit, so a `looksSecret` path with no net change is not excluded and its full content is in the patch. No later filter exists: `inspector.ts` returns `commitsPatch` as the `diff` doc (386-399) and writes `commits.patch` (574-579), and `forPeer` (235-262) builds the same parts for a linked peer daemon under `authorize(user, "agents.inspect", agent)` (src/federation/actions.ts:238-245). The skeptic's scratch-repo probe showed the secret text in the output, and commit-then-delete is the usual clean-up sequence after an accidental commit of `.env`.
- **Fix:** Build the exclude set from all paths touched by each commit in the range, for example `git log --format= --name-only -z --no-renames base..HEAD`, and report them in `excluded`.
- **Proof:** a regression test in test/work-patch.test.ts

### 6. BUG-008: Checkpoint restore keeps files added after the checkpoint when git C-quotes their path

**BUG-008** (Medium, confirmed, Data issues) `src/service/checkpoints.ts:360-383`

- **Trigger:** Create a checkpoint, add `nameé.txt` (any non-ASCII file name), then restore that checkpoint (`checkpoints.restore`, or a fork from the checkpoint through `applyCheckpointToWorktree`). `git diff-tree --no-commit-id --name-only --diff-filter=A -r` runs without `-z` and with `GIT_CONFIG_GLOBAL=/dev/null`, so the default `core.quotePath=true` prints a quoted name such as `"name\303\251.txt"` with the quotes and octal escapes (verified in a scratch repository).
- **Impact:** The quoted text is used as a literal path, so `rm(abs, {recursive: true, force: true})` targets a path that does not exist and does nothing. Restore reports success, but the files created after the checkpoint stay, so the worktree does not match the checkpoint. The `.trim()` breaks names with leading or trailing spaces in the same way.
- **Referee:** The local `git()` helper (58-70) runs with `GIT_ENV` only and no `core.quotepath=off` (the override exists only in src/git-write.ts:35 and src/changes/read.ts:27), and the `diff-tree --name-only --diff-filter=A` call has no `-z`. Git thus prints non-ASCII, quote and backslash paths in quoted octal form, `safeDeleteTarget` (41-56) accepts the quoted text as an in-root path, and `rm(..., {force: true})` does nothing on the missing path. The later `read-tree` and `checkout-index -a -f` (385-402) only write target files, so the extra files stay and the restore reports success; `.trim()` also breaks names with leading or trailing spaces.
- **Fix:** Add `-z` to both `diff-tree` calls and split on NUL with no trim. Also pass `-c core.quotepath=off` in the helper as a second guard.
- **Proof:** a regression test in test/checkpoints.test.ts

### 7. BUG-019: Retried federated delivery is answered as duplicate although the first attempt did not reach all targets

**BUG-019** (Medium, confirmed, Error handling / data loss) `src/federation/receive.ts:266-310,317-357`

- **Trigger:** A `deliver` frame for targets [A, B] is stored by `store.addMessage`, then the per-target loop (lines 317-357) does not finish: `await ctx.subagentTarget(id)` or `await router.deliver(...)` rejects for B (Federation.frame turns it into a non-permanent `internal` failure), or the daemon restarts during the awaits. The sending node retries the same message id from its outbox.
- **Impact:** On the retry `isNew` is false, so the receiver returns `{ok:true, duplicate:true}` with only the receipts that exist and never runs the delivery loop or `store.trackSet` again; the sender then calls `outboxDone`. Target B never gets the message and has no receipt on the home node, and the sender keeps a `queued` receipt that nobody updates.
- **Referee:** `store.addMessage` commits at 266 before the per-target loop, and the `!isNew` branch (293-310) returns `ok: true, duplicate: true` with only existing receipts and never runs the loop or `trackSet`. A throw in the loop becomes `RpcError("internal")` in `Federation.frame` (index.ts:2345), which is not in `PERMANENT` (outbox.ts:25-30), so the sender retries, gets `ok`, and calls `outboxDone` (outbox.ts:179-181). `router.deliver` writes the `queued` receipt synchronously in `route` (router.ts:269), so the first plain target is mostly safe, but a later target has no receipt while the earlier target's delivery is awaited, and `route` throws `fail("internal")` on some paths; a daemon stop or update in that window gives the same result.
- **Fix:** On a duplicate, run the delivery loop for each wanted target that has no receipt (and call `trackSet`) before the answer; alternatively catch errors per target in the loop and write a `failed` receipt so the first attempt always completes.
- **Proof:** a regression test in test/federation.test.ts

### 8. BUG-011: Room wait and room read skip unread messages when the backlog is larger than the page limit

**BUG-011** (Medium, confirmed, Logic errors) `src/store.ts:2251-2253`

- **Trigger:** A room has more than 20 messages from other members after the reader's `sinceSeq` or `lastReadSeq`, and the agent calls `wait for=room:<slug>` with `sinceSeq` or `afterNow:false` (src/service/mailbox.ts:735-747, src/service/rooms.ts:170-179). `listRoomMessages` applies `ORDER BY seq DESC LIMIT ?` also when `sinceSeq` is set, so it returns the newest 20 rows and `.find()` returns the 20th-from-last message, not the first unread one.
- **Impact:** The wait returns a later message, and `updateRoomMemberReadSeq(slug, me.id, existing.seq)` moves the read marker past all earlier unread messages. Those messages are never returned by wait and no longer count as unread in the inbox summary; `rooms.get` with `sinceSeq` has the same gap above its limit.
- **Referee:** `listRoomMessages` always uses `ORDER BY seq DESC LIMIT ?`, so with `sinceSeq` it returns the newest `limit` rows; mailbox.ts:737-747 and rooms.ts:170-179 then take the first of those 20 and `updateRoomMemberReadSeq` (`MAX(last_read_seq,?)`, store.ts:2190) moves the marker past every older unread row. The path is reachable by agents through the MCP `wait` tool (`since_seq`, `after_now:false`, src/mcp/agents.ts:282-283) and the room `inbox` read (src/mcp/messaging.ts:486, `rooms.get` marks read to the last returned row). Nothing upstream limits the backlog to 20.
- **Fix:** When `sinceSeq` is set (forward read), use `ORDER BY seq ASC LIMIT ?` without the reverse, or add an explicit `order` option and use ascending order in `wait`, `unreadSince` and `get` with `sinceSeq`. For `unreadSince`, add `from_id<>?` to the query with `LIMIT 1`.
- **Proof:** a regression test in test/rooms.test.ts

## Wave 2: other Medium findings

### 9. BUG-001 and BUG-002: A second attach terminal on one tmux pane stops the output of both terminals; Idle GC does not collect an abandoned attach terminal while the pane prints

One change in `src/service/terminals.ts`.

**BUG-001** (Medium, confirmed, State bugs) `src/service/terminals.ts:372`

- **Trigger:** Open an attach terminal for an agent, then open a second one for the same agent (second tab or device, or a reopen after a tab close that sent no DELETE); `open()` and the `terminal.open` handler (src/service/index.ts:1390) do not reuse a session per pane. `pipePaneStart` runs `tmux pipe-pane -o` (src/tmux.ts:350), which only opens a pipe if none exists and otherwise closes the existing pipe. Also `closeInternal` of any session (lines 420-423) runs an unconditional `pipePaneStop(pane)`, which stops the pipe of another live session on that pane.
- **Impact:** The first viewer stops receiving output and the second viewer gets only the initial snapshot; `pipePaneStart` returns ok, so no error is shown. Both sessions stay `alive` because `flush` only checks `panePid`, so the operator types into a terminal whose screen does not update.
- **Referee:** `open()` (terminals.ts:215-307) makes a new session on each call with no lookup by pane, and `pipePaneStart` runs `pipe-pane -o` (src/tmux.ts:350), which closes an existing pipe and opens none. The web client sends the close only from a React effect cleanup (web/src/features/terminal/TerminalDrawer.tsx:417-430) and has no `pagehide` or `keepalive` path, so one operator triggers this with a page reload while a terminal is open and then a reopen; two tabs are not necessary. `closeInternal` (420-423) also runs `pipePaneStop(pane)` with no owner check, so the idle GC of the orphan session later stops the pipe of a live terminal; the toggle was not run here and rests on `man tmux` ("any existing pipe is closed before shell-command is executed", `-o` opens only if no pipe existed).
- **Fix:** Keep one pipe per pane with a reference count: share the log between sessions on the same pane, start the pipe without `-o` semantics only for the first session, and stop it only when the last session closes. Dispose a session when its last subscriber goes away and does not return in a short grace period.
- **Proof:** a regression test in test/terminals.test.ts

**BUG-002** (Low, confirmed, Resource leaks) `src/service/terminals.ts:169`

- **Trigger:** Open an attach terminal on a working agent, then lose the client without a DELETE (tab killed, phone locked, network drop). The tmux pipe keeps appending to `pty.log`, the 120 ms `flush` timer keeps reading it, and each `appendChunk` sets `lastActivityAt = Date.now()`, so the GC condition at lines 153-157 stays false while the agent prints at least once in 30 minutes.
- **Impact:** The session stays alive for the life of the agent pane, `pty.log` in the temp directory is never truncated and grows with all pane output, and the daemon polls it every 120 ms. Twelve such sessions make `open()` fail with "Maximum concurrent terminals (12) reached" until the panes exit or the daemon restarts.
- **Referee:** `appendChunk` sets `lastActivityAt` on each chunk (167-169), the GC needs `lastActivityAt < cutoff` with a 30-minute TTL (31-32, 153-157), and the SSE cleanup only deletes the subscriber (570-574). The 120 ms `flush` timer runs with no subscriber and nothing truncates `pty.log`, so an abandoned session on a pane that prints stays alive and counts against the limit of 12. A page reload leaves such a session (no close is sent) and the web client has no call that lists terminals to close orphans, but a later open on the same pane stops its pipe through BUG-001, and it is then collected after 30 minutes.
- **Fix:** Track client activity (subscribe, poll, write, resize) apart from output activity and use only client activity for the GC. Cap or rotate `pty.log`.
- **Proof:** a regression test in test/terminals.test.ts

### 10. BUG-004: Worktree launch from a subfolder absent in the base commit starts the agent outside the worktree

**BUG-004** (Medium, conditional, Edge cases) `src/service/launch.ts:798-800`

- **Trigger:** Launch with `workspace: "worktree"` and `cwd` set to a repo subfolder that is not in the `base` commit (untracked or gitignored folder, or a folder that exists only in uncommitted work). `folder(cwd)` passes because the folder exists in the source checkout, but `dir = join(worktree.path, relative(worktree.root, cwd))` names a path that `git worktree add` (line 907) does not create, and no code creates or checks `dir` before `newSession(s.session, s.cwd, ...)` at line 983.
- **Impact:** tmux gets `-c` with a missing directory and starts the shell in its fallback directory (the home directory in a probe on tmux 3.8a), so the harness runs outside the new worktree. `match()` accepts the agent by pid, so the launch reaches `done` and the first prompt goes to an agent in the wrong folder, while `state.cwd` reports a path that does not exist.
- **Condition:** `workspace: "worktree"` with `cwd` in a subfolder that is not in the `base` commit (untracked, ignored, or uncommitted folder), and neither the env-file copy, the checkpoint apply, nor the setup command creates that folder.
- **Referee:** `folder()` checks only the source checkout (886-898), `dir` is `join(worktree.path, relative(worktree.root, cwd))`, and no code between `git worktree add` (907-915) and `newSession(s.session, s.cwd, ...)` (983-985) creates or checks that path. `harnessCommand` builds `exec <bin>` with no `cd` (70-89), and `match()` has no cwd filter on its candidates and accepts `a.pid === shellPid` (1182-1203), and the wait loop (1013-1142) has no cwd comparison, so the launch reaches `done` and sends the first prompt. The tmux fallback to the home directory for a missing `-c` path was not run here; it comes from the hunter's probe only.
- **Fix:** After `setupWorktree`, `stat` the target folder and fail the launch with a clear message (or fall back to `worktree.path`) when it is not a directory. Do the same check at plan time with `git cat-file -e <base>:<relative path>`.
- **Proof:** a regression test in test/launch.test.ts

### 11. BUG-013: protectSession leaves the archived outgoing attachment files of the purged session on disk

**BUG-013** (Medium, confirmed, State bugs) `src/service/protect-session.ts:71-99`

- **Trigger:** The operator sends a message with an image or PDF to a managed ACP session (src/service/router.ts:220 calls `OutgoingPreviews.remember`, which copies the bytes under `<state>/outgoing/<sha256(agentId)>`, src/service/outgoing-previews.ts:23-28,71-78), then protects that session. The purge deletes the `outgoing_previews` and `outgoing_media` rows, but the `rm` list has only paths derived from the ACP transcript path. PDF upload grants are stored with `agent = "preview:<id>"` (src/service/attachments.ts:373), so `DELETE FROM uploaded_images WHERE agent=?` with the bare id also misses them.
- **Impact:** Plain copies of the operator's attachments for a session that was purged as sensitive stay on disk with no rows that point to them, so nothing deletes them later. The purge is incomplete.
- **Referee:** `OutgoingPreviews.remember` writes the attachment bytes under `<state>/outgoing/<sha256(agentId)>/...` (outgoing-previews.ts:23-28, 71-85), and `protectSession` deletes the `outgoing_previews` and `outgoing_media` rows but its `rm` list has only the four paths derived from the ACP transcript path. A search of src found no other code that removes the `outgoing` directory, so the files become orphans. The `uploaded_images` part is minor: rows with `agent="preview:<id>"` are missed by the delete, but they are removed when they expire (store.ts:1739).
- **Fix:** Export the archive path (or add `OutgoingPreviews.forget(agentId)`) and `rm -r` that directory in `protectSession`; also delete `uploaded_images WHERE agent IN (id, 'preview:'||id)`.
- **Proof:** a regression test in test/sensitive.test.ts

### 12. BUG-022: `lane action=run_workflow` uses the 30 s default RPC timeout for a call the daemon holds for up to 120 s

**BUG-022** (Medium, confirmed, API contract violation) `src/mcp/coordination.ts:359-362`

- **Trigger:** An agent calls the `lane` tool with `action=run_workflow` for a workflow script that runs longer than 30 s (for example a release check or a test run). `workflows.run` in the daemon awaits the script to its end (service/workflows.ts DEFAULT_TIMEOUT_MS = 120_000) before it answers.
- **Impact:** `DaemonClient.call` rejects after its default 30_000 ms, so the tool returns "pulsar: Pulsar daemon did not answer workflows.run in 30000 ms" while the script continues and can succeed. The agent sees a failure, gets no run id or output, and a retry starts the same host script a second time. Other blocking tools in the same files pass an explicit timeout (`wait`: `(timeout + 10) * 1000`, `lanes.claim`: `(waitSec + 15) * 1000`).
- **Referee:** The call passes no timeout, `DaemonClient.call` defaults to 30_000 ms (client.ts:183), and the `workflows.run` handler (service/rpc/manage.ts:424-428) awaits `workflows.run`, which resolves only at script end with a 120_000 ms default (workflows.ts:14,123-126). A script longer than 30 s thus makes the tool fail while the script continues. The run is recorded, so `lane action=workflows` shows the result later, but an agent that sees the error will probably retry and start the script again; `pulsar workflows run` (cli/workflows.ts:29) has the same defect.
- **Fix:** Pass an explicit timeout above the daemon limit (for example 130_000 ms, or the workflow timeout + 10 s) in coordination.ts and cli/workflows.ts, and make the timeout message point to `workflows` runs.
- **Proof:** a regression test in test/mcp-tools.test.ts

### 13. BUG-031: FTS5 search finds nothing for words that NFKD folding changes but unicode61 keeps

**Operator decision:** the fix needs one rebuild of the FTS index on the next start.

**BUG-031** (Medium, confirmed, Data issue (query and index tokenizers disagree)) `src/search/index.ts:100, 132-144; src/search/text.ts:8-10`

- **Trigger:** On the default `fts5` engine, an indexed message contains "открой файл" and the user searches "файл". `parseQuery` folds the term to "фаил" (NFKD, marks removed), but `search_fts` indexes raw text with `unicode61 remove_diacritics 2`, which keeps "файл"; Korean and Greek with tonos behave the same.
- **Impact:** `FtsEngine.find` returns no rowids, so message search returns no hits for these words although the message is indexed. A fork of this hunter checked an in-memory `node:sqlite` FTS5 table with the same tokenizer: "файл", "검색" and "κείμενο" gave 0 hits and "résumé" gave 1.
- **Referee:** Query terms come from `fold()` (NFKD, marks removed), but `search_fts` indexes raw text with `unicode61 remove_diacritics 2`, and `find()` is the only source of candidate rows on the default engine; `upsert` passes raw `d.text` to `put` (lines 324-326). I ran the same tokenizer and fold in an in-memory `node:sqlite` table: "файл", "открой", "ещё", "검색" and "κείμενο" gave 0 hits and "résumé" gave 1. The memory engine folds both sides, so only fts5 (the default when available) is affected.
- **Fix:** Index the folded text: insert `words(row.text).join(" ")` into `search_fts` (and in `drop` and the rebuild path, for example with a contentless or own-content table), then force one rebuild with `search_fts_stale`.
- **Proof:** a regression test in test/search.test.ts

### 14. BUG-034: Live tree/children updates ignore the server `order` for rows the client already holds

**BUG-034** (Medium, confirmed, Logic error (cache reconciliation)) `web/src/data/patch.ts:28-51`

- **Trigger:** Stream open, a project branch expanded with sessions A (newer lastSeen) above B. B becomes active, so the server (src/transport/events.ts:708-723) emits a `children` event with `full:false`, `order:[B,A]` and `reordered` true. `applyListUpdate` builds `items` from `held.items` in held order and uses `order` only to place ids it does not hold, so the list stays [A,B].
- **Impact:** While a tree/children query is covered by the stream, `useLive`/`observeLive` set `refetchInterval:false` (web/src/data/hooks.ts:68-72), so the sidebar order ("recent" is the only sort, web/src/lib/store.ts:125) is wrong until an unrelated refetch (window focus, reconnect). Pure-reorder events are complete no-ops. New non-leaf nodes are also placed by the server's default "name" order (events.ts:737-741 passes `sort` undefined; the subscription built in web/src/data/topics.ts:30 has no sort) inside a list fetched with `sort=recent`.
- **Referee:** `applyListUpdate` builds `items` from `held.items` in held order and uses `order` only to place ids it does not hold, so a diff that only reorders (src/transport/events.ts:715-723 sends it with empty `items`) changes nothing. No client code sorts tree rows (a quoted-glob grep of web/src finds a sort only in SearchPage), and `useLive` sets `refetchInterval:false` while the key is covered (web/src/data/hooks.ts:68-72). Session leaves sort by `lastSeen` (src/service/views.ts:429, default "recent" at :654), which changes with each activity, so the held order goes stale in normal use.
- **Fix:** When `nextCursor === null`, sort the merged items by `position` from `order`; for paged lists, reorder only the held ids by their relative `order`. Also send the client sort in the tree/children subscription, because the server computes the topic with `sort` undefined (events.ts:737-749) and non-leaf nodes then arrive in "name" order (views.ts:920).
- **Proof:** a regression test in web/test/data.test.ts

### 15. BUG-036: HitlCard keeps picked choices, note and typed secret when its item changes to another HITL request

**BUG-036** (Medium, confirmed, State bug (missing reset)) `web/src/approval/HitlCard.tsx:41-47 (no key at web/src/approval/PromptInline.tsx:106 and web/src/session/SessionView.tsx:84,233)`

- **Trigger:** An agent has two pending HITL requests; the operator picks an option or types a secret on card A, then the attention list returns request B for the same agent (B is posted, or A/B order changes after an answer). `<HitlCard item={item} mobile={mobile} />` has no `key`, so `picked`, `text` and `secretVal` (initialised once from the first `initial`) stay while `req.id` is now B.
- **Impact:** "Send answer" posts request A's `choiceIds` to `/hitl/<B>/respond`; the server does not validate the ids against B's options (src/service/rpc/manage.ts:537-559), so B is resolved with a wrong or unknown selection. A secret typed for A is released under B's secret name, and B's recommended option is never preselected.
- **Referee:** `picked`, `text` and `secretVal` are set once with `useState` and the file has no reset on `initial.id`; neither mount site has a `key`. An agent can hold several pending requests (`createRequest` does not supersede, src/service/hitl.ts:152-185) and the attention item carries only the newest (`ORDER BY created_at DESC`, src/store.ts:2614-2620), so a new request, or the answer to the newest one, swaps `item.hitl` in the mounted card with no unmount (`selectApprovalItem` returns the same agent item). The stale `picked` is then sent to `/hitl/<other id>/respond`, and the server accepts unknown ids (src/service/rpc/manage.ts:552-556); default option ids are `opt_1`, `opt_2` (hitl.ts:62), so a stale pick is often a valid, preselected option of the other request. Agent switch on desktop is safe (`DesktopConversation key={id}`).
- **Fix:** Mount with `key={item.hitl.id}` in PromptInline (or reset `picked`, `text`, `secretVal`, `override` when `initial.id` changes). Also reject `choiceIds` that are not in the request's options in `respondHitlFromApp`.
- **Proof:** a regression test in new: web/test/hitl-card.test.tsx

### 16. BUG-040: Split resizer adds the full drag delta again on pointer release

**BUG-040** (Medium, confirmed, state / wrong value persisted) `web/src/features/splits/SplitWorkspace.tsx:81`

- **Trigger:** Drag a split resizer slowly by some distance (for example 100 px) and release. Each pointermove (lines 119-123) already applies the incremental diff through `requestAnimationFrame(() => onResize(diff, false))`, and setSplitSizes writes the signal even when save is false; on release, finish (line 81) calls onResize with the cumulative d.lastDelta, and resizeLinear adds it to the current sizes again.
- **Impact:** The pane jumps on release to about twice the dragged distance (limited only by the minimum pane size) and that wrong size is persisted. The e2e test only asserts growth of more than 40 px, so it does not catch this.
- **Referee:** Each pointermove (lines 119-123) applies the incremental diff through `onResize(diff, false)`, and setSplitSizes (web/src/lib/splits.ts:293-297) writes the signal even when save is false. On release, finish calls `onResize(d.lastDelta, true)` with the cumulative delta, and resizeLinear/resizeGridRow/resizeGridCol add it to the already-moved `splitSizes.peek()`; no code restores the drag-start sizes. The overshoot is up to 2x (less when `cancelAnimationFrame` drops a pending diff), and the e2e test does not catch it because its assertion is one-sided (`> beforeBox.width + 40`).
- **Fix:** Record the sizes at pointerdown and apply the absolute delta against that snapshot on each move, or accumulate unapplied diffs and make finish apply only the unapplied remainder, then persist. Do not cancel a pending frame without carrying its diff forward.
- **Proof:** a regression test in web/e2e/workspace-splits.desktop.e2e.ts (assert the final width is near the dragged distance, not only greater than 40 px)

## Wave 3: Low findings

### 17. BUG-005 and BUG-006: Workflow timeout does not settle the run when a grandchild holds the stdio pipes; Setup-command and repo-script timeout does not bound the run when a descendant holds the pipes

One shared fix: start the child in its own process group and kill the group.

**BUG-005** (Low, conditional, Error handling) `src/service/workflows.ts:159-204`

- **Trigger:** A workflow script starts a subprocess that inherits stdout or stderr (for example `execSync("cmd")` or `spawn(..., {stdio:"inherit"})`) and that subprocess hangs. At `timeoutMs` only `child.kill("SIGKILL")` runs on the Node process, `finish()` is called only from `close`, and Node emits `close` only after all holders of the stdio pipes exit.
- **Impact:** `workflows.run` does not resolve at the timeout and the `workflow_runs` row stays `running` until the orphan exits. For a workflow schedule, `runSchedule` (src/service/schedules.ts:218-232) clears `inFlight` only after `execute` returns, so each later tick is recorded as "skipped: Previous run still in flight".
- **Condition:** The workflow script starts a subprocess that inherits stdout or stderr (for example `stdio: "inherit"`) and that subprocess is still running at the timeout (default 120 s, maximum 600 s).
- **Referee:** The timer kills only the direct child (159-162) and `finish` runs only from `error` or `close` (195-204), with no process group and no `exit` path. A probe confirmed the delay only for inherited stdio: with `execSync('sleep 4', {stdio:'inherit'})` the `exit` came at 305 ms and `close` at 4046 ms, but with the default `execSync('sleep 4')` the `close` came at 307 ms, so the hunter's plain `execSync("cmd")` trigger is wrong. `runSchedule` clears `inFlight` only after `execute` returns (src/service/schedules.ts:218-232), so the later ticks are recorded as skipped.
- **Fix:** Spawn with `detached: true` and kill the process group (`process.kill(-child.pid, "SIGKILL")`) at the timeout. Also call `finish("timeout")` from `exit` or a short grace timer after the kill and destroy the stdio streams.
- **Proof:** a regression test in test/lanes-schedules.test.ts

**BUG-006** (Low, conditional, Error handling) `src/service/workspace-detect.ts:286-319`

- **Trigger:** `runConfiguredSetupCommand` (src/service/launch.ts:933) or `runRepoScript` runs a command whose direct child (`sh -c`, npm, make) has a running descendant at the timeout, for example a setup command that ends in a dev server or watcher. The timer signals only the direct child, the descendant keeps stdout and stderr open, and `close` is the only event that calls `finish`. A probe with the same stdio and kill sequence (`sh -c 'sleep 5; echo x'`, SIGTERM at 200 ms) gave `exit` at 207 ms and `close` at 5019 ms.
- **Impact:** The worktree launch or script RPC stays pending for the full run time of the descendant (without limit for a server), and the descendant is never killed. The result then says "timed out after <timeoutMs>ms" although the call returned much later.
- **Condition:** A descendant of the direct child is still running at the 120 s timeout: a compound `sh -c` command (`a && b`), or a runner that does not pass the signal to its child; a single simple command that the shell `exec`s gets the signal directly.
- **Referee:** `runBoundedCommand` signals only the direct child (286-290), uses piped stdout and stderr with no `detached`, and calls `finish` only from `error` or `close` (315-319). The same root cause was reproduced in the BUG-005 probe (exit at 305 ms, close at 4046 ms when a descendant inherits the pipes), and here every descendant of `sh -c`, `npm run`, `make` or `just` inherits them by default. The callers await it: `setupWorktree` (src/service/launch.ts:933) and `runRepoScript` (src/service/index.ts:1638).
- **Fix:** Spawn with `detached: true` and signal the process group for SIGTERM and SIGKILL. After the SIGKILL, settle from `exit` or a grace timer and destroy the stdio streams.
- **Proof:** a regression test in test/workspace-detect.test.ts

### 18. BUG-023 and BUG-024: SDK `listAgents({ includeGone: true })` in HTTP mode sends `archived=1`, which `/agents` rejects; SDK `send()` in HTTP mode posts typed fields that the strict `/send` schema refuses

One change in `src/sdk.ts`. **Operator decision for BUG-024:** remove the fields from the SDK type, or add them to `SendBody`.

**BUG-023** (Low, confirmed, API contract violation) `src/sdk.ts:269-271`

- **Trigger:** Call `listAgents({ includeGone: true })` on the SDK client in HTTP mode. The SDK builds `/agents?archived=1`, but `Q.agents.archived` in transport/http-schemas.ts:128 is `z.enum(["exclude", "include", "only"])`.
- **Impact:** `parse(Q.agents, ...)` fails and the server answers 400 `bad_request`, so the call always throws `PulsarSdkHttpError`; gone agents cannot be listed through the HTTP SDK. The same option works in socket mode (`list` with `includeGone`).
- **Referee:** The SDK builds `/agents?archived=1`, and `getQ("/agents", Q.agents, ...)` (http.ts:536) parses with `archived: z.enum(["exclude", "include", "only"]).optional()` (http-schemas.ts:128), so the server answers 400 `bad_request` each time. Nothing rewrites the query before the parse, and test/sdk-client.test.ts has no case for this option. The SDK is a published export (`./client` in package.json), so external users can reach it.
- **Fix:** Send `archived: opts?.includeGone ? "include" : undefined`.
- **Proof:** a regression test in test/sdk-client.test.ts

**BUG-024** (Low, confirmed, API contract violation) `src/sdk.ts:287-293`

- **Trigger:** In HTTP mode call `client.send({ to: "operator", body: "pick one", payload: {...} })`, or pass any of `title`, `goal`, `kind`, `members`, `pinned` (all are in `SendMessageInput`). The SDK spreads the whole input into the POST body, but `SendBody` is `strictObj` with only forwardRefs, imageRefs, to, ids, body, priority, expectReply, dryRun, resolveToken, viaParent, clientId.
- **Impact:** The server answers 400 `bad_request` (unrecognized key), so HITL payloads and room options that the SDK type offers cannot be sent over HTTP; the same call works in socket mode.
- **Referee:** `send()` posts `{ ...input, priority, expectReply }`, and `SendMessageInput` (sdk.ts:76-87) offers `payload`, `title`, `goal`, `kind`, `members`, `pinned`; `/send` parses with `SendBody = strictObj({...})` (http-schemas.ts:101-102,201-224, http.ts:563), which has none of these keys, so each such call gets 400 `bad_request`. A plain `{ to, body }` send works. I did not find these six fields in the socket `send` handler either, so "works in socket mode" is not proved; the fields are possibly ignored there, but the HTTP failure is certain.
- **Fix:** Make the SDK HTTP body contain only the keys `SendBody` accepts, and either add the missing fields to `SendBody` and `svc.send` or remove them from `SendMessageInput`.
- **Proof:** a regression test in test/sdk-client.test.ts

### 19. BUG-028 and BUG-029 and BUG-030: `setup --no-approvals` keeps the undo record of the removed hook; Doctor reads the configured-agents list before the Kiro callback adds its label; `setup --uninstall` stops before it removes anything when Claude settings.json is invalid

One change in `src/setup/`.

**BUG-028** (Low, confirmed, Logic error) `src/setup/index.ts:511-514`

- **Trigger:** Run `pulsar setup --no-approvals` on an install where the Claude approvals hook was added earlier. `removed` holds `JSON.stringify(item.undo)` (an `Undo`), but the filter tests `JSON.stringify(old)`, where `old` is `{client, undo}`, so no entry ever matches.
- **Impact:** The undo entry of the removed hook is copied back into `setup.json` on each run, so `pulsar setup --uninstall` still lists and runs "undo the PermissionRequest hook". `recordUndo` in `src/setup/shared.ts` compares `u.undo`, which shows the intended key.
- **Referee:** `removed` holds `JSON.stringify(item.undo)` for bare `Undo` objects (lines 273-277), but the filter tests `JSON.stringify(old)` where `old` is `{ client, undo }`, so no entry can match. `recordUndo` in src/setup/shared.ts:19-20 compares `u.undo`, which shows the intended key. Each old undo entry, including the removed hook, is written back to `setup.json`.
- **Fix:** Change the test to `!removed.has(JSON.stringify(old.undo))`.
- **Proof:** a regression test in test/setup.test.ts

**BUG-029** (Low, confirmed, Race condition (read before await)) `src/setup/doctor.ts:282-303`

- **Trigger:** Run `pulsar doctor` on a machine where Kiro is detected and configured. The Kiro branch awaits `exec("kiro-cli", ["whoami"])` before `configuredLabels.push`, but line 302 reads the array synchronously right after `detected.map(async ...)`.
- **Impact:** Kiro is always absent from the "agents configured: ..." line, and the line is not printed when Kiro is the only configured client. All other clients push before their first await, so only Kiro is affected.
- **Referee:** The `map` callback runs synchronously to its first `await`; for all clients except Kiro the push at line 289 comes before any await, but Kiro awaits `kiro-cli whoami` first. Line 302 reads `configuredLabels` in the same tick, and `found` is awaited only at line 316. Kiro is thus always absent from the line, and the line is not printed when Kiro is the only configured client.
- **Fix:** Await `Promise.all(found)` before the `agents configured` line and build the label list from the results where `configured` is true (this also gives a stable order).
- **Proof:** a regression test in test/diagnostics.test.ts

**BUG-030** (Low, confirmed, Error handling) `src/setup/index.ts:91-93`

- **Trigger:** Run `pulsar setup --uninstall --yes` while `~/.claude/settings.json` has a JSON syntax error: `configureClaudeLimits(true, false)` calls `readJsonc(file, true)`, which throws "Invalid JSON in ...". A throw from `disableDesktop()` has the same effect.
- **Impact:** The two calls are outside any try/catch, so `run()` rejects before the service, the recorded undos, the install root and `setup.json` are removed. Each later step is wrapped to tolerate failure, so the uninstall is blocked by an unrelated file.
- **Referee:** `configureClaudeLimits(true, false)` calls `readJsonc(file, true)` at src/harnesses/claude-limits-setup.ts:55, which throws on a parse error (src/setup-kit/files.ts:110; an absent file is safe), and the call at index.ts:93 is outside any try/catch, while each later step tolerates failure. A throw there rejects `run()` before the service removal, the undo loop and both `rmSync` calls. The `disableDesktop()` half is not proven (`rm` uses `force`), but a throw from `stopDesktop` would have the same effect.
- **Fix:** Wrap each of the two calls in the same try/catch-and-warn pattern as the later steps.
- **Proof:** a regression test in test/setup.test.ts

### 20. BUG-044: Saving a launch profile from Settings clears its model and mode

**Operator decision:** make the PATCH route merge, or send `model` and `mode` from the client.

**BUG-044** (Low, confirmed, data loss / partial update sent to full-replace endpoint) `web/src/features/control/ControlSettings.tsx:225-235`

- **Trigger:** Create a profile with `pulsar profiles save X --model m --mode plan`, then edit a field of that profile in web Settings and save. The edit form has no model or mode field and the request omits them; the server PATCH /profiles/:id does a full replace with `model: body.model ?? null` and `mode: body.mode ?? null`.
- **Impact:** The profile loses its model and mode silently. Later launches from that profile use the provider default model and mode.
- **Referee:** ProfileDraft and fromProfile (lines 43-76) have no model or mode, and the save call omits both. The PATCH handler does a full replace with `model: body.model ?? null` and `mode: body.mode ?? null` (src/transport/routes/agents.ts:221-233), and upsertProfile writes the whole row on conflict (src/store.ts:1987-1991). The hunter's impact is overstated for mode: launch reads only `profile.model` and `profile.effort` (src/service/launch.ts:669-676), so only the model loss changes later launches.
- **Fix:** Make PATCH /profiles/:id merge with the stored profile for absent keys (keep explicit null as a clear). Or carry `model` and `mode` through ProfileDraft and send them back.
- **Proof:** a regression test in new: test/profiles-route.test.ts (PATCH without model/mode keeps the stored values); test/store.test.ts has the upsertProfile cases but no route test was found

### 21. BUG-038: Transcript window keeps a stale start index after the cached transcript shrinks, so the conversation renders empty

Owned by `docs/plans/performance.md` fix 5, which changes the same lines. That fix must also clamp `start` when the transcript shrinks.

**BUG-038** (Low, confirmed, State bug (stale state, missing clamp)) `web/src/session/use-transcript-window.tsx:106-108,217-224`

- **Trigger:** A session holds more than 300 cached events and the user has scrolled up (`atEnd.current` false, `start` stays at the old `len-300`, for example 100). The stream drops while the agent writes a full page of new events; the refetch takes the replace branch of `applyTranscriptPage` (web/src/data/patch.ts:242-253: no shared ids and all held events older), which swaps the cache for the newest page only (at most 60 events).
- **Impact:** `begin` stays at the old index and is never clamped to the new length, so `events.slice(begin, begin + WINDOW)` is empty and the transcript shows no messages. The only reset (`[events.length]` effect) is skipped because `atEnd.current` is false, so it stays empty until some later render happens after the ref flips.
- **Referee:** With `atEnd.current` false, `begin = start` and nothing clamps `start` to `events.length`; the `[events.length]` effect only resets when `atEnd.current` is true. The replace branch of `applyTranscriptPage` (web/src/data/patch.ts:242-253) swaps the cache for one page plus local events, and the refetch path calls it with `older=false` (web/src/data/queries.ts:245). The view is empty only when the stale `start` is at or above the new length, so the session must hold about 300 events plus one page, the user must be scrolled up, and the refetch page must share no id with the cache.
- **Fix:** Clamp at use: `begin = min(start, max(0, events.length - WINDOW))`, and reset `start` (and `atEnd`) when `events.length` falls below `start`.
- **Proof:** a regression test in new: web/test/transcript-window.test.tsx

### 22. BUG-003: PTY fallback shell is marked exited when python3 is missing

**BUG-003** (Low, conditional, Error handling) `src/service/pty.ts:261-291`

- **Trigger:** Open a workspace shell terminal (src/service/terminals.ts:301) on a non-Windows host where none of the python3 candidate paths exist and `python3` is not on PATH; `findPython3` then returns the bare name "python3" (line 144), never null. `spawn` fails with ENOENT, and Node emits `error` and then `close` with code -2 on the same child.
- **Impact:** `onPreSpawnError` settles the promise with `spawnRawChild(opts)`, then the `close` handler of the dead python child calls `opts.onExit(-2)`, which is `markExit(s, -2)`. The session gets `alive=false`, so writes fail with "already exited" while the fallback shell process still runs unused; the fallback path never works.
- **Condition:** A non-Windows host with no python3 at /opt/homebrew/bin, /usr/local/bin or /usr/bin and none on PATH (minimal Linux hosts and containers); macOS has /usr/bin/python3.
- **Referee:** `findPython3` always returns a string (line 144), so the `if (!python)` guard at 199 is dead code. A probe of a missing binary with the same 4-pipe stdio gave `error ENOENT` then `close -2` on Node v24.24.0 and on Bun 1.4.4, so `onPreSpawnError` settles with `spawnRawChild(opts)` and the `close` handler of the dead child then calls `opts.onExit(-2)`. That is `markExit(s, -2)` (terminals.ts:445), so `write` fails with "already exited" (499) while the fallback shell runs.
- **Fix:** When the python spawn fails before `spawn`, remove or disable the `close`/data listeners of that child before the switch to `spawnRawChild`. Return null from `findPython3` when no candidate is found on PATH.
- **Proof:** a regression test in new: test/pty.test.ts

### 23. BUG-009: rooms.create on an existing room resets title and kind (and cannot clear the goal)

**BUG-009** (Low, confirmed, Logic errors) `src/service/rooms.ts:276-284`

- **Trigger:** Create a room with `rooms.create {slug:"x", title:"My Swarm", kind:"swarm"}`, then call `rooms.create {slug:"x", members:[...]}` (src/service/rpc/manage.ts:158 or POST /rooms, src/transport/routes/collab.ts:100) without title and kind and without `createOnly`. `createOrUpdate` passes `defaultTitle(slug)` and `"room"` to `store.upsertRoom`, whose ON CONFLICT clause (src/store.ts:2112) keeps the old value only for an empty title or a NULL kind.
- **Impact:** The stored title becomes the slug default and a swarm or committee room becomes kind "room"; new members get role "member" and the caller's role is recomputed as non-swarm. `goal` is passed as null on the same path and is kept, which shows that the reset is not intended.
- **Referee:** `createOrUpdate` always sends a non-empty title (`defaultTitle(slug)`) and a non-null kind (`"room"`), so the keep branches of the ON CONFLICT clause at src/store.ts:2112 cannot run and an update without title/kind overwrites both. No caller in the repository omits them (web RoomWorkspace.tsx:583 and RoomModals.tsx resend both; `postCommitteeBrief` sets both), so only `rooms.create` RPC, POST /rooms, or `sdk.createRoom` callers that omit the optional fields trigger it. The same upsert has a web-reachable adjacent defect that I verified in code: `saveGoal(null)` ("Cleared room goal") sends `goal: null`, and `goal=COALESCE(excluded.goal,rooms.goal)` keeps the old goal.
- **Fix:** When the room exists, use the patch path that `post()` already uses (`store.updateRoom` with only the defined fields, rooms.ts:421-434), and compute the member role from the stored kind. Treat an explicit `goal: null` as "clear" and an absent goal as "keep".
- **Proof:** a regression test in test/rooms.test.ts

### 24. BUG-010: Message history search mishandles a backslash in the query

**BUG-010** (Low, confirmed, Data issues) `src/store.ts:1659`

- **Trigger:** `history` with `query: "C:\temp"` (src/service/mailbox.ts:677 passes the raw query to `store.search`). Only `%` and `_` are escaped, but the statement uses `ESCAPE '\'`, so SQLite reads `\t` as a literal `t`.
- **Impact:** The search matches "C:tempx" and does not match a message that contains "C:\temp"; a query that ends with `\` turns the trailing `%` wildcard into a literal and returns nothing. Checked with node:sqlite in memory: the query `C:\temp` returned only the row `see C:tempx`.
- **Referee:** The LIKE pattern escapes only `%` and `_`, but the statement declares `ESCAPE '\'`, and src/service/mailbox.ts:677 passes the raw query. I ran the same pattern in an in-memory node:sqlite database: query `C:\temp` returned only `see C:tempx` and not the row with `C:\temp`, and a query that ends with `\` returned no rows. No upstream code strips or escapes the backslash.
- **Fix:** Escape the backslash too: `query.replace(/[\\%_]/g, "\\$&")`.
- **Proof:** a regression test in test/store.test.ts

### 25. BUG-012: Verified operator message loses its human framing when the same login makes another request during delivery

**BUG-012** (Low, confirmed, Race conditions) `src/service/registry.ts:2042-2082`

- **Trigger:** `registry.user()` stores a new Agent object on every call (src/service/app.ts:427 on each send or dry run, src/service/index.ts:1691 on each room read or post, src/service/rpc/manage.ts:512), and `userFraming` compares object identity. A verified human sends a message with an attachment: `Router.deliver` awaits `previews.remember` (file I/O, src/service/router.ts:220) before `route()`, and a second request from the same login in that window replaces the map entry. The same window exists for subagent targets (`await resolveSubagent`, router.ts:211) and before `deliverRemote` (src/service/util.ts:77-80 awaits all local handoffs first).
- **Impact:** `noteMessageFraming` does not record the verification and `messageFraming` returns null, so `Router.frame` formats the push as `[pulsar] agent:user (user): ... — agent` and not as `[human operator - name]`; later redeliveries say "not verified as your operator". For remote targets `fromUser` is false, so the peer does not get the user sender frame.
- **Referee:** `setUser` stores a new Agent object on every `registry.user()` call (app.ts:427, index.ts:1691 for each human room call, rpc/manage.ts:512) and `userFraming` compares object identity, while `Router.deliver` awaits `resolveSubagent` (router.ts:211) and `previews.remember` (file I/O, router.ts:220) before `route()` calls `noteMessageFraming` (router.ts:247); `sendOnce` also awaits `subagentTargets` after it gets the sender. If the entry is replaced in that window, the id is never added to `verifiedMessages`, the first push is framed as `{kind:"agent"}` (router.ts:480-488), later redeliveries through `senderOf` get "unverified", and `deliverRemote` gets `fromUser=false`. The `handoff` call itself runs in a microtask, so sends with no attachment, no subagent target and no remote target have no window.
- **Fix:** Record the framing synchronously when the message is created (call `noteMessageFraming` in `sendOnce` before the first await, or carry a `verified` flag on the message/sender snapshot), and make `userFraming` compare stable fields (id plus `meta.verified`) and not object identity. Compute `fromUser` for `deliverRemote` before the local awaits.
- **Proof:** a regression test in test/app.test.ts

### 26. BUG-014: Saved-session search never matches text after JS lowercasing of non-ASCII capitals

**BUG-014** (Low, confirmed, Data issues) `src/service/session-history.ts:184-188`

- **Trigger:** A saved session whose name, project, or `acpTitle` has a non-ASCII uppercase letter, for example "Überblick". The query term is lowercased with JS `toLowerCase()` ("überblick"), but the row text is lowercased with SQLite `lower()`, which folds only ASCII in node:sqlite, so `instr(...)` returns 0. Checked in node:sqlite: `select instr(lower('Überblick'),'überblick')` returns 0.
- **Impact:** The session is excluded from the result for every spelling of the query that includes that letter, so the user cannot find or resume the saved session by its name. ASCII names are not affected.
- **Referee:** The terms are lowercased with JS `toLowerCase()` and the row text with SQLite `lower()`, which folds ASCII only in node:sqlite; no custom function is registered. I ran it in memory: `instr(lower('Überblick'),'überblick')` and `instr(lower('Привет'),'привет')` both return 0. So a term that covers a non-ASCII capital letter in the stored name, project or title can never match, in any spelling of the query.
- **Fix:** Register a deterministic `lower`-like function that uses JS `toLowerCase()` on the connection (`db.function`), or select the candidate rows and filter in JS with the same normalization on both sides.
- **Proof:** a regression test in new: test/session-history-search.test.ts

### 27. BUG-015: Frontmatter parser drops `key: value` lines in CRLF files

**BUG-015** (Low, confirmed, Data issues) `src/harnesses/catalog-files.ts:13-16`

- **Trigger:** A SKILL.md or command .md saved with CRLF line endings, for example `---\r\nname: deploy\r\ndescription: Ship it\r\nuser-invocable: false\r\n---\r\n`. The text is split on "\n" only, each line keeps a trailing "\r", and `(.*)$` cannot match because `.` does not match "\r" and `$` (no `m` flag) only matches at the end of the string.
- **Impact:** `frontmatter()` returns `{}` for such files (verified in node: the regex returns null for `"user-invocable: false\r"`). `skillFile()` then lists a skill that the author marked `user-invocable: false`, ignores `disable-model-invocation`, uses the folder name in place of `name`, and shows an empty description and no argument hint; `commandsIn()` loses `description` and `argument-hint` the same way.
- **Referee:** The text is split on "\n" only and `readText` does not normalize line endings, so each line keeps "\r"; `/^([A-Za-z][\w-]*):\s*(.*)$/` has no `m` flag and `.` does not match "\r", and I confirmed in node that it returns null for `"user-invocable: false\r"`. `skillFile` then lists skills marked `user-invocable: false`, does not record `disable-model-invocation`, uses the folder name and gives an empty description and no argument hint. A key with an empty value still matches, so the result is not always `{}`.
- **Fix:** Split with `/\r?\n/` (or strip a trailing "\r" from each line) in `frontmatter()`.
- **Proof:** a regression test in test/controls.test.ts

### 28. BUG-016: Issue details never fall back to the GitHub issue when the branch name looks like a tracker key

**BUG-016** (Low, confirmed, Logic errors) `src/service/issues.ts:165-173`

- **Trigger:** An agent on branch `fix/CVE-2024-1234` (also `chore/ES2022-1-target`, `release/V2-1`) with tag `issue:42` or an auto-detected GitHub issue, and no Linear or Jira configured. `externalKeyFromBranch` returns `CVE-2024` (verified in node), and `readForgeIssue(cwd, {key})` in src/service/forges.ts:591-603 always returns a result for a key, at minimum the `no_github` error.
- **Impact:** `if (ext)` is always true, so the GitHub read below it (`readIssue(agent.cwd, cur.n)`) cannot run for these agents. `details()` returns provider `linear`, `number: null`, `source: "branch"` and "Configure Linear or Jira in Settings to view CVE-2024." in place of GitHub issue 42, even when the operator set the tag. An agent with no issue on such a branch gets the same error and not `no_issue`.
- **Referee:** For a key, `readForgeIssue` (forges.ts:591-603) always returns a result, at minimum the `no_github` "Configure Linear or Jira" error, so `if (ext)` at issues.ts:167 is always true and the GitHub read at line 178 is dead code when `extKey` is set. `externalKeyFromBranch("fix/CVE-2024-1234")` returns `CVE-2024` (run in node; CVE is not in `TRACKER_KEY_STOPWORDS`), and a numeric tag `issue:42` does not match `keyTag`, so the branch guess wins over the operator's explicit tag. A `not_found` result from a configured tracker also blocks the fallback.
- **Fix:** Return from the key branch only when `ext.issue` is set, or when there is no `cur` to fall back to; let `not_found` and the "configure" error fall through to the GitHub read. Give an explicit numeric `issue:<n>` tag priority over a key guessed from the branch.
- **Proof:** a regression test in test/issues.test.ts

### 29. BUG-018: Builtin command rows with "|" in args are cut and lose the dialog/terminalOnly flag

**BUG-018** (Low, confirmed, Data issues) `src/harnesses/builtins.ts:21`

- **Trigger:** Any table row whose args field contains "|", for example `tui|Select the terminal renderer|<classic|fullscreen>|d` (claude), `rc|Configure remote control|[on|off]|d` (codex), `copy|Copy a response|[n|btw]|t`, `remote-control`, `title`, `voice` (antigravity), `login|...|[provider|redirect URL]|d` (omp). `builtinsFor("antigravity", null)` returns `copy` with `args: "[n"` and no `terminalOnly`; 26 rows across claude, codex, omp and antigravity are affected.
- **Impact:** The catalog (service/catalog.ts:247-255) publishes truncated argument hints such as "<classic" and "[on", and the affected entries lose `dialog` or `terminalOnly`. For Antigravity without a pane, `runAntigravityCommand` (service/antigravity-controls.ts:98) no longer refuses /copy, /remote-control, /title and /voice as terminal-only, and the web slash UI (web/src/lib/slash.ts:75,92) classifies these commands incorrectly.
- **Referee:** `row.split("|")` with a 4-item destructure has no escape, so `copy|Copy a response|[n|btw]|t` gives `args: "[n"` and `flag: "btw]"`. I count 22 rows with "|" in args (not 26); 7 lose a flag (claude `tui`, codex `rc`, omp `login` lose `dialog`; antigravity `copy`, `remote-control`, `title`, `voice` lose `terminalOnly`), and the other 15 only show a truncated hint. For Antigravity without a pane, `runAntigravityCommand` (antigravity-controls.ts:98) no longer gives the "Run /x in the Antigravity terminal" refusal, and `needsTerminal`/`runsInOneTap` (web/src/lib/slash.ts) classify these entries incorrectly.
- **Fix:** Parse the row as name = first field, description = second, flag = last field only if it is exactly `d` or `t`, and args = the remaining fields joined with "|".
- **Proof:** a regression test in new: test/builtins.test.ts (assert `copy` for antigravity has `args: "[n|btw]"` and `terminalOnly`, and claude `tui` has `dialog`)

### 30. BUG-020: Outbox batch has no byte cap and can exceed the receiver's 8 MB limit

**BUG-020** (Low, conditional, Edge cases / large input) `src/federation/outbox.ts:123-173`

- **Trigger:** A peer is away while its outbox collects messages whose JSON frames total more than MAX_BATCH_BYTES in the oldest 100 rows. `LIMITS.maxBody` counts UTF-16 units (64*1024), so 100 full-size ASCII bodies fit (6.4 MB) but about 42 full-size CJK bodies (3 bytes per char) or 65 emoji-heavy bodies do not.
- **Impact:** The receiver answers 413 (`readCapped(req, MAX_BATCH_BYTES)` in federation/index.ts:1946), `ctx.post` throws, every entry gets `retry` and `ctx.failed(peer)` runs; three such flushes mark a healthy peer `daemon-down`. `outboxDue` returns the same oldest 100 rows each time, so no message to that peer is delivered until the rows expire after 24 h as "stayed offline; not delivered".
- **Condition:** One peer's oldest 100 outbox rows serialize to more than 8 MB (for example 42+ maximum-size CJK bodies queued while the peer was away).
- **Referee:** The defect is real: `outboxDue(..., 100)` and `ctx.post` (`JSON.stringify({ frames })`, index.ts:1218-1220) have no byte limit and the receiver answers 413 (index.ts:1946-1947), which throws and calls `ctx.failed(peer)`. The "retried forever / blocked 24 h" impact is false: `outboxRetry` gives each row its own jittered `next_attempt_at` (0.8-1.2 x min(1000*2^attempts, 60 s)) and `outboxDue` filters on it, so with a 1 s tick the rows spread into smaller batches after about 3-4 failures. Three failures reach `missed: 3` and mark the peer `daemon-down` for a short time (stream abort, team agents cleared) until the next `heard()`, whose `outboxWake` makes all rows due again but keeps `attempts`, so the next failure spreads them more widely.
- **Fix:** Build the batch with a running byte count of the serialized frames and stop before MAX_BATCH_BYTES (keep a margin); do not call `ctx.failed(peer)` on a 413.
- **Proof:** a regression test in test/federation-units.test.ts

### 31. BUG-021: Static server sends compressed bytes without Content-Encoding when the variant does not fit the cache budget

**BUG-021** (Low, conditional, Logic error) `src/transport/static.ts:249-265`

- **Trigger:** A file is cached with one variant (for example gzip, or identity), `staticCacheBytes` is within one variant size of STATIC_CACHE_MAX_BYTES (32 MB; large `.map` files or several retained builds fill it), and a request negotiates a different compressed encoding (for example br). `loadVariant` returns the br bytes but the size check skips `cached.variants.set`.
- **Impact:** `cached.variants.get(key) === variant` is false, so `respondStatic` gets `enc = null` and returns the br/gzip bytes with no `Content-Encoding` header (and an ETag ending in `-br`). The browser receives garbage for the asset, and for `/_app/` files the response is `immutable` for one year. The test was meant only for the stale-variant fallback to identity.
- **Condition:** The static cache is within one variant size of 32 MB (a changed root/`previous` list in one daemon process, or a build of more than about 32 MB over all variants), and a request negotiates an encoding that is not yet cached for an already cached file.
- **Referee:** The logic error is certain: when `staticCacheBytes + variant.body.byteLength > STATIC_CACHE_MAX_BYTES`, the variant is not stored, `cached.variants.get(key) === variant` is false, and `respondStatic` sends the br/gzip body with `enc = null` and an ETag that ends in `-br`. Reachability is low: the current dist/web is 9.7 MB identity + 2.0 MB br + 2.4 MB gzip (about 14 MB for every variant), below the 32 MB budget, and `cacheSet` evicts to stay under the budget, so one build with one cache key set cannot fill it. The cache must first be filled by entries under other keys (the key contains `base` and the `previous` roots list) or by a much larger build.
- **Fix:** Track the encoding that was really loaded (for example `let served = enc` and set it to `null` only in the stale-variant fallback branch) and pass that to `respondStatic` instead of the `variants.get(key) === variant` test.
- **Proof:** a regression test in test/static.test.ts

### 32. BUG-025: Codex limits backfill loops forever on a line of 256 KB or more

**BUG-025** (Low, conditional, Logic error (infinite loop)) `src/usage/scan.ts:350-368`

- **Trigger:** First usage scan with `usage.limitsBackfilled` not set, and a Codex rollout file changed in the last 8 days with a saved offset > 0. The 256 KB window that ends at the saved offset (or at a later step-back point) has no `rate_limits` line and its only newline is its last byte, because the line before it is >= 262144 bytes (base64 image, large tool output). Then `cut === buf.length`, so `to = from + cut` gives the same `to`.
- **Impact:** `backfillLimits` never returns, so the scan promise stays pending and usage and limit data stop updating while the daemon reads and allocates 256 KB in a loop. `BACKFILL_KEY` is written only after the loop, so the hang returns after each daemon restart. A fork of this hunter reproduced the stuck `to` value on a temp file with a 300 KB last line.
- **Condition:** The store has saved Codex offsets but no `usage.limitsBackfilled` key, which git history limits to installs that upgrade from a build between cf3ae812 (2026-11-19, offsets first saved) and 8bde9b83 (2026-11-21, backfill added); and a Codex file changed in the last 8 days has a line >= 256 KB with no `rate_limits` line between it and the saved offset.
- **Referee:** Saved offsets sit one byte after a newline, so the last byte of each window is a newline; when the line before `to` is >= 262144 bytes, `cut === buf.length`, no line is parsed, `seen` stays 0 and `to = from + cut` does not change. For codex the cap is 8 MiB, so the `from <= end - cap` exit does not apply, and `scan()` keeps the same pending `running` promise, so all later scans wait on it. `known` is read before the scan (line 269), so a new install sets `BACKFILL_KEY` without work.
- **Fix:** Stop or step back when the window gives no progress: if `cut === buf.length` (or `from + cut >= to`), set `to = from` and continue, so the loop always moves toward `end - cap`. Also wrap the per-file work so one bad file cannot block `metaSet(BACKFILL_KEY)`.
- **Proof:** a regression test in test/usage.test.ts

### 33. BUG-032: Interrupted Node download leaves a partial private Node that later install runs use again

**BUG-032** (Low, conditional, Error handling (no atomic extract)) `install.sh:41-47`

- **Trigger:** The connection drops or the user presses Ctrl-C during `curl ... | tar -xz -C "$DATA"` after tar has written `bin/node` but before `lib/node_modules/npm` is complete. This assumes `bin/` comes before `lib/` in the Node tarball; that order was not checked against a real archive.
- **Impact:** The script exits under `pipefail`, but the half-extracted `node-v...` directory stays. On each re-run `[ ! -x "$dir/bin/node" ]` is false, so the download is skipped and `exec npx` fails until the user deletes the directory, which contradicts the script's "never half an install" comment.
- **Condition:** The machine has no system Node >= 22.13, the download or extract is interrupted, and the partial tree has a `bin/node` with the execute bit.
- **Referee:** tar extracts directly into the final directory with no temp directory, trap or check, and the only guard on later runs is `[ ! -x "$dir/bin/node" ]`; `node_ok` is not applied to the private Node. If an executable `bin/node` exists after an interrupt (truncated or complete with `lib/` absent), each later run skips the download and fails at `npx`. I did not verify the tarball entry order or that tar sets the mode bits before the file is complete.
- **Fix:** Extract into a `mktemp -d` directory below `$DATA` and `mv` it to `$dir` only after tar succeeds; additionally test the private Node with `node_ok "$dir/bin/node"` and `[ -x "$dir/bin/npx" ]` and extract again when the test fails.
- **Proof:** a regression test in new: test/install-sh.test.ts

### 34. BUG-033: Shell result summary takes an exit code from any text in the output

**BUG-033** (Low, confirmed, Logic error) `src/transcripts/summary.ts:185-208`

- **Trigger:** A shell tool call (`bash`, `shell`, `exec_command`, `local_shell`) succeeds with `isError === false`, and its output contains "exit code N" anywhere, for example `cat notes.md` where one line says "the job failed with exit code 137".
- **Impact:** The tool card summary becomes "Ran `cat notes.md` · exit 137" for a command that succeeded. `toolDetail` in the same file applies the same regex only to the first and last output lines, so the summary contradicts the detail.
- **Referee:** `exitCode` runs an unanchored regex on the full `readableToolText(output)` (caller at line 388), and its result has priority over `isError === false`. A successful `cat` or `grep` whose output contains "exit code 137" thus gets the summary "· exit 137". `toolDetail` in the same file applies the regex only to the first and last rows, which shows the intended scope.
- **Fix:** In `summarizeResult`, apply `exitCode` to the first and last lines only (share the edge helper with `toolDetail`), and ignore a non-zero text match when `isError === false`.
- **Proof:** a regression test in test/transcripts.test.ts

### 35. BUG-037: Selector round trip turns `q=a|b` (OR) into `~a ~b` (AND) in the broadcast builder

**BUG-037** (Low, confirmed, Data issue (lossy conversion)) `web/src/lib/selector.ts:40-43,57`

- **Trigger:** Open the broadcast builder with selector `q=claude|codex` (route, deep link, or typed in "Edit selector"). `parse` spreads the `|` alternatives into separate `text` entries and `serialize` writes each as its own `~term`, and the builder sends `to: serialize(query)`.
- **Impact:** The server treats `q=claude|codex` as one term with alternatives (`termMatches` splits on `|`, src/selector.ts:82-88) but `~claude ~codex` as two terms that must all match (`selector.terms.every`, src/selector.ts:133). The count, preview and the sent broadcast cover only agents that match every word, not any word.
- **Referee:** `parse` splits the value on `|` and pushes each alternative as its own `text` entry; `serialize` writes each as `~term`. The server keeps `~a|b` as one `q` term with alternatives (`textTerm`, src/selector.ts:20-24; `termMatches` :82-88) but requires every separate term to match (`selector.terms.every`, :133). Builder.tsx:242 and :388 send `serialize(query)`, including when the operator types `q=a|b` in "Edit selector"; the web test at web/test/unit.test.ts:26-34 does not cover this form.
- **Fix:** For `q`/`text`, push the unsplit value (`a|b`) as one text entry so that `serialize` writes `~a|b`, which the server reads as alternatives.
- **Proof:** a regression test in web/test/unit.test.ts

### 36. BUG-039: Mermaid stylesheet cap removes the styles of diagrams that are still mounted

**BUG-039** (Low, conditional, Resource lifecycle bug (FIFO eviction without liveness check)) `web/src/session/streamdown.tsx:248-249,301-309`

- **Trigger:** More than 40 mermaid render calls happen while an earlier diagram is still on screen: 41+ diagrams in the window, or fewer diagrams plus re-renders (streamdown calls `render` with a new `mermaid-<hash>-<Date.now()>-<random>` id on each render, including fullscreen and download). `cspSafeSvg` creates one adopted sheet per call and removes the oldest sheets from `document.adoptedStyleSheets` when the list passes 40.
- **Impact:** `cspSafeSvg` strips every `<style>` and inline `style` from the SVG and keeps them only in that sheet. The oldest mounted diagrams keep their SVG in the DOM but lose all rules, so they render unstyled (default black fills, wrong layout text) until they are remounted.
- **Condition:** More than 40 successful mermaid renders happen while an older diagram stays mounted: one long diagram that streams with more than 40 parseable intermediate states, or more than 40 diagrams in the 300-event window.
- **Referee:** Each `render` call makes one adopted sheet, `cspSafeSvg` moves all `<style>` rules and inline styles into it, and the oldest sheets are removed past 40 with no check that their SVG is still in the DOM. streamdown calls `render` with a new `mermaid-<hash>-<Date.now()>-<random>` id each time `chart` changes (effect deps `[chart, config, retry, shouldRender, plugin]` in node_modules/streamdown/dist/chunk-7TTQLYRW.js) and for fullscreen, so one streamed diagram can add many sheets while earlier diagrams stay mounted. I did not confirm how many partial sources render successfully during a stream (a failed `m.render` adds no sheet), so the 41st-sheet threshold is unproven for common sessions.
- **Fix:** Before a sheet is dropped, keep it if `document.getElementById(id)` (or `[data-pulsar-style^="<id>-"]`) is still connected; drop only sheets with no live SVG. A `WeakRef`/`MutationObserver` cleanup keyed by diagram id is an alternative to the fixed cap.
- **Proof:** a regression test in web/test/unit.test.ts

### 37. BUG-042: Auto-speak reads an old reply aloud when the transcript loads after mount or the window moves

**BUG-042** (Low, conditional, effect ordering / stale initial state) `web/src/features/voice/voice.tsx:202-219`

- **Trigger:** Enable auto-speak and open a session whose transcript is not in the query cache. VoiceReplyControls mounts with empty events, so this effect stores seenId = undefined for this agent; when the transcript loads, the next effect (lines 212-219) sees `seenId.current !== latest.id` and calls `speechPlayer.speak(latest.text)` for the old last assistant reply.
- **Impact:** The browser reads a historic reply aloud on each cold open of a session. The same occurs when the 300-event transcript window moves (for example a Find jump), because the last assistant message of the window changes.
- **Condition:** `autoSpeak` is enabled (default false, speech.ts:14) and speech is supported; and the transcript is not in the query cache when VoiceReplyControls mounts (the lazy voice chunk is already loaded), or the transcript has more than 300 events and the operator moves the window away from the end. The browser must also permit speech without a new user gesture.
- **Referee:** The first effect stores `seenId` only once per agent, at mount; SessionView.tsx:244-259 mounts the Composer header when the agent row exists, with no wait for the transcript, so `windowed` can be empty (`events: q.data?.events ?? EMPTY_EVENTS`, web/src/data/hooks.ts:231) and `seenId` stays null. When events arrive, the second effect sees a new id and calls `speechPlayer.speak(latest.text)` for the historic reply. I also verified the window claim: `windowed` is `events.slice(begin, begin + 300)` (use-transcript-window.tsx:217-223), so a jump to an earlier window changes the last assistant id and speaks an old message.
- **Fix:** Do not set the baseline until the transcript has loaded (pass a loaded flag, or treat the first non-null `latest` for an agent as seen). Speak only when the new latest event is at the end of the full event list and newer than the baseline, not when the window moves.
- **Proof:** a regression test in web/test/voice.test.ts

### 38. BUG-045: A failed, cancelled or busy schedule create clears the Name field

**BUG-045** (Low, confirmed, state / form data loss) `web/src/features/rooms/SchedulesTab.tsx:74-75`

- **Trigger:** Fill in the New schedule form and submit it when the request fails (network or server error) or the passkey prompt is cancelled. actSchedule returns undefined, but setName("") runs before the `if (!created) return` check.
- **Impact:** The form stays open with the other fields intact but the name is gone, so a retry fails the required-field check until the operator types the name again.
- **Referee:** `setName("")` runs before `if (!created) return`. useFlightDeckAction (FlightDeckBody.tsx:33, 40-43) returns undefined on an error, on ProveCancelled and when `busy` is true, so the name is cleared in all three cases while the form and the other fields stay. Line 57 then makes the next submit a silent no-op until the name is typed again.
- **Fix:** Move `setName("")` below the `if (!created) return` check, with the other resets.
- **Proof:** a regression test in web/e2e/rooms-flightdeck.both.e2e.ts (failed create keeps the name)
