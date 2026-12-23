# Performance fixes

## Status (2026-12-22)

Implemented, except fix 9.

- **Fix 9 is dropped.** In a test with Claude Code 2.1.356, an async Stop hook never reported before `claude -p` exited (0 of 5 runs). A synchronous one always did (5 of 5).
- **Fix 1:** a test launchd job ran at priority 31 with `ProcessType` and 20 without. The Windows setting is not tested on Windows.
- **Fix 3:** a repeat pass over 60 omp processes took 0.14 s. The first pass, one process at a time, took 5.0 s.
- **Fix 8:** the reduction depends on the session. It is about 40 times at 4 updates per second, but about 2.3 times for the audit's sample session, so the target of 10 times is not always met.
- **Fix 12:** with a full scrollback, main-thread time fell from 32 to 9 ms per frame.
- **Still open:** the one-day measurement on the real service, and the items in "Open measurements".

**The plan as written.** Audit of v2.7.3 (`491ebea8`) on 2026-12-22, before the fixes. The status is above.

Five read-only audits covered background jobs, the data layer, hook and MCP processes, HTTP and federation, and the web client. Two more passes tried to disprove those 19 findings. All survived, but most fixes changed. The fixes below are the corrected ones. Fixes 1, 4 and 20 came from the lead audit and did not get that second check. There was no full referee pass; the lead read the code for fixes 2, 3, 5, 6, 7, 10 and 14 again.

Load decides what counts: an item is here only if the measured load reaches it. **Static** means that the code proves the problem. **Runtime** means that a measurement must confirm the size of the gain.

## Measured load

The audited machine had 54 to 73 live agents, 11 GB of Claude and Codex transcripts, 5.8 GB of Antigravity databases, a 178 MB `pulsar.db`, and a host load average near 100. From 2026-12-21 to 2026-12-22, `daemon.log` recorded:

| Signal | Value |
|---|---|
| Event-loop blocks over 200 ms with little CPU use ("starved") | 8,547 (log limited to one line per 10 s) |
| Blocks caused by CPU work ("busy") | 70, maximum 631 ms |
| GC pauses in the log | about 15,000, median 137 ms |
| `interactions:antigravity` blocks before its first await | 15,363 |

The daemon does not use much CPU. It waits to run, and one hang stops some of its jobs. The number of blocks follows the host load: about 100 per 10 minutes at the peak, and almost none in quiet hours.

## Wave 1: daemon stalls and hangs

Do these first, then measure again. They change the value of all later work.

### 1. Stop the OS from throttling the daemon (high, runtime)

`src/setup/service.ts:192` writes a LaunchAgent with no `ProcessType`. By default, macOS limits the CPU and I/O of such a job. The live daemon runs at priority 20; usual user processes run at 31. The same probe, run at both levels at the same time:

| | Priority 31 | Priority 20 |
|---|---|---|
| Timer lag p99 | 5 ms | 64 ms |
| Synchronous file and allocation work p99 | 13 ms | 61 ms |

This was one 40 s run, and its longest block was 116 ms. The live log shows blocks of 482 ms at the median. Throttling is thus a confirmed cause of delay, but it is not proven to explain all of it. Host overload is the other likely part.

- **Fix:** add `<key>ProcessType</key><string>Interactive</string>` to `launchdPlist`. Hooks and the UI wait for the daemon, so this is the correct class.
- **Windows:** `taskXml` (`service.ts:290`) sets no `<Priority>`, so Task Scheduler uses 7, below normal. Set a normal-class value (4 to 6). This is from the platform default and is not measured. systemd needs no change.
- **Upgrade:** existing installs get the change the next time that `installService` runs. It reloads a changed plist, and on Windows it always creates the task again from the XML. `restartOutdatedDaemon` (`src/setup/index.ts:590`) calls it when the build changed.
- **Risk:** the daemon competes equally with user apps. Fixes 2 to 4 reduce its work.
- **Proof:** `ps -o pri` shows about 31, and "starved" and `gc:` lines per hour decrease at a similar host load. If they do not, find the wait before more work on stalls.

### 2. Settle Codex connections that fail before the upgrade (high, static)

In `src/harnesses/codex-rpc.ts:120`, `opened` has no reject path. If the socket fails, closes, or times out before the HTTP 101 reply, `fail()` clears `onUpgrade` and `ready` waits forever. `codexHost()` caches that promise with no expiry. Reproduced with fake servers.

In the live daemon, `scan:codex`, `status:codex` and `names:codex` were stuck in "running" with no new runs. The link from that state to this promise is inferred. The periodic liveness check can also stop for all harnesses; `settleDead` still finds some dead processes.

- **Fix:** keep the reject function and call it in `fail()`. Do not add a "job runs too long" warning at 10 minutes, because healthy jobs can run for 23 minutes.
- **Proof:** unit tests for a silent server, an early close, a missing socket, and an HTTP 400 reply. Run counts for the three jobs increase in `pulsar status --json`.
- **Owner:** this plan. It also closes BUG-017 in [bugs.md](bugs.md).

### 3. Batch `lsof` for omp and pi agents (high, static)

`src/harnesses/pi-sessions.ts:29` starts one `lsof` per agent, from up to six jobs. With 41 omp agents without a session ID, the audit counted 131 processes in 50 s, about 0.19 of a core. That is more CPU than the daemon itself used. `refresh:transcript-times` ran each 12.4 s, not each 5 s. On this machine, 40 of the 41 agents run in deleted folders, so other installs can have a smaller gain.

- **Fix:** read all necessary PIDs in one `lsof -Fpn -p a,b,c` and give the result to the current pass. One call for 58 PIDs took 93 ms; one PID took 70 ms.
- **Keep:** the 5 s cache limit and the direct fresh read in `activeOmpKey`. Do not store results from a read that timed out or was cut. Each of these prevents a match to the wrong transcript.
- **Proof:** at most one `lsof` per pass, and transcript-times runs near its 5 s interval.

### 4. Do not open unchanged Antigravity databases (medium, runtime)

`antigravityPendingPermission` (`src/harnesses/antigravity-dialog.ts:127`) opens and queries one database per live session every 1.5 s. The work is small: about 4 ms for five databases at normal priority and 7 ms at low priority, and the logged blocks also used 7 ms of CPU on average. But it is synchronous and frequent, so it is where most scheduling delays appear in the log. This fix removes work and log noise. It does not remove the cause of the delays.

- **Fix:** use async `stat` on the `.db` and `-wal` files. If size and mtime are unchanged, use the previous row result. Always check the terminal screen again when a permission is pending.
- **Proof:** idle sessions cause no database opens. A new prompt still appears within one poll. A test covers a WAL-only write and a checkpoint.

**Then measure for one day.** Run the daemon with `PULSAR_LAG_PROFILE=1` to find the code behind the remaining CPU stalls (70 in two days). Change `--max-semi-space-size=2` (`src/lazy.ts:21`) only if GC pauses stay high. In a synthetic test, 8 MB reduced total GC time by about one third but not the longest pause. A larger value also costs memory, so check it with `bun run mem` and `bun run test:mem`.

## Wave 2: what the operator can feel

### 5. Keep the first message mounted in long transcripts (high, static)

In `web/src/session/use-transcript-window.tsx:217`, the 300-event window moves by one for each new event. The first message then gets a new React key and mounts again. In replays of 12 real transcripts, 79 to 100% of new events caused this. Open tool cards close and images load again.

- **Fix:** move in steps of 50 with one span of 350 in both states: `begin = floor(max(0, n - 300) / 50) * 50`, `slice(begin, begin + 350)`, `behind = begin + 350 < n`. Use the same start at lines 79, 92, 107 and 274, and the same span in the `show` limit near line 125. A shorter span after scroll-up would hide the newest events.
- **Proof:** a unit replay, plus a browser test in which an open tool card stays open when an event arrives.
- **Also required (BUG-038):** when the cached transcript shrinks and `events.length < start`, clamp `start` and reset `atEnd`. Otherwise the conversation renders empty. Add a test that shrinks the transcript after a scroll-up.
- **Owner:** this plan. It also closes BUG-038 in [bugs.md](bugs.md).

### 6. Stop open sessions from taking the live stream from each other (medium, static)

`web/src/data/topics.ts:42` covers one session. With two sessions open, each 2 s poll moves the stream, and both sessions reload and subscribe again.

- **Fix:** withhold the stream ID only when a session is already mounted and is not the current one. Always send it for an opening prefetch. Reload a mounted session once when it becomes covered, because the daemon sends no snapshot on subscribe.
- **Later, separate work:** a `sessions[]` subscription. It changes the wire format and needs a capability check for older daemons.
- **Proof:** with two panes open, the current session does no polls and no repeated subscriptions, and no event is lost on tap-to-open.

### 7. Stop catch-up rescans of finished conversations (high while the feed is open, static)

`src/service/catch-up.ts:236` makes every covered conversation due again each 60 s. The audit found 399 of them. A pass cost 1.8 to 2.5 s of CPU and about 180 row writes. This is probably too low, because the probe did not include subagent lookup.

- **Fix:** stop rescans only after a completed scan made while the agent was already gone; otherwise the last turn can be lost. For files, scan again when the revision from `source(id, true)` changes. For poll sources, scan again at a long interval, for example 30 minutes. Keep "more" and barrier candidates due, and keep the first scan in each process.
- **Proof:** a second pass over unchanged conversations reads no pages. Tests cover a last turn that arrives as the agent exits, and a resumed session.

### 8. Write saved transcripts less often (medium, static)

`web/src/data/saved.ts:203` writes the full transcript to IndexedDB for each live update, up to 4 times per second. This writes about 350 to 430 times more data than the new events contain.

- **Fix:** for transcripts, use a throttle with a maximum wait of 5 to 10 s, and save immediately on `pagehide` and when the page becomes hidden. Do not use a debounce, because a busy session would never save. Keep the current size calculation, because storage limits depend on it.
- **Proof:** more than 10 times fewer bytes in a 10-minute session. Offline reopen and "Load earlier" still work.

### 9. Make Stop hooks asynchronous (medium, needs a runtime check)

The Stop hook takes 1.25 s at the median (833 runs). Claude waits for it, but it returns no output.

- **First:** confirm that an async hook keeps Claude as its parent process, and that `claude -p` does not stop it before it reports. If one of these is false, do not make this change.
- **Fix:** set `async: true` for Stop and StopFailure only (`src/harnesses/claude.ts:406`). SubagentStop must stay synchronous, because a late one can block a tool call from a resumed subagent. The other hooks return decisions.
- **Measure after fix 1,** which should already decrease this time.

### 10. Skip `ps` when a tool boundary cannot change the result (low to medium, static)

`src/service/registry.ts:2462` runs `ps` before and after each root tool call, about 3,300 times per day. For an active turn the result is always `false`.

- **Fix:** return before `nativeBirth` when the turn is active and the permission mode is unchanged. Keep the check for prompt start, Stop, a changed mode, and pending or stopped turns.
- **Proof:** 20 boundaries on an active turn start no `ps`, and `test/claude-turn-stops.test.ts` passes.

## Wave 3: smaller fixes

All are static, except 12, which needs a browser trace.

| # | Severity | Problem | Fix |
|---|---|---|---|
| 11 | Low to medium | `src/service/message-search.ts:390`: 87% of indexed documents belong to departed agents, and search removes them after its 300-row limit, so live results are lost | Filter by live agent before the limit. Do not delete old documents yet: that removes older messages of resumed sessions from search |
| 12 | Low to medium | `web/src/features/terminal/TerminalDrawer.tsx:485`: each output frame rebuilds up to 2,000 lines | Give rows stable keys and memoize them. Do not add `content-visibility`, because it can move the scroll position. Get a browser trace first |
| 13 | Low after 5 | `web/src/session/streamdown.tsx:400`: images download again on each mount | Use an in-memory cache with a byte limit, cleared by `forget()`. Keep `no-store`, so that images do not stay on disk after access ends |
| 14 | Low | `src/federation/index.ts:1673`: builds the full fleet every 500 ms with no peer connected | Skip the build, but still call `registry.live(true)` to find dead agents. Do this after fix 2. Test a reconnect with an old `since` |
| 15 | Low | `src/service/registry.ts:1486`: `refresh:prs` reads transcripts before it knows that a repository exists | Check the repository first |
| 16 | Low | `src/transcripts/tailer.ts:785`: reads each window twice | Keep one buffer and read only the new part. This saves I/O (about 3.5 times), not CPU |
| 17 | Low | `src/search/index.ts:331`: rewrites 100 to 150 unchanged documents when a transcript grows | Keep the old cursor for file sources only |
| 18 | Low | `src/usage/scan.ts:791`: prune scans 464,000 rows each minute and usually deletes nothing | Run it once per hour |
| 19 | Low | `src/usage/scan.ts:646`: reads a full Antigravity session after each change | Cache parsed rows. Drop the cache when the row count falls, and parse again from the first changed row, plus the last rows |
| 20 | Low | `src/log.ts`: `daemon.log` has no size limit (19 MB in five weeks) | Rotate at a fixed size and keep one old file |

## Not planned

- **Two processes for each PostToolUse.** True, but it costs about 4 CPU-minutes per day, adds no latency, and a merge complicates setup and uninstall.
- **One approvals query per agent in the feed tick.** After fix 14 it runs only with a connected peer. If it becomes visible, use one grouped query with an index on `decided_at`.
- **The names in most "busy" stall lines.** The Codex jobs appear there because they are stuck (fix 2), not because they use CPU.

- **Old log noise.** The 32,000 "started the background service instead" lines came from a closed respawn loop. The "fetch failed" lines for an unreachable peer are correct: retries back off to 30 minutes.
- **MCP process memory.** 20 processes use about 712 MB, but an idle Node process uses about the same amount. Only fewer processes would help, which is a design change.
- **Hook start time.** The hook loads about 105 KB, and a compile cache gave no gain. HTTP hooks would remove the process, but they need a new way to prove identity.
- **Web startup.** The entry is 105 KB gzip and has a budget check. The large chunks load only on demand. The service worker stores 1.1 MB gzip.
- **Live updates and SQLite settings.** Updates are shared, compared, and combined at 500 ms. The pragmas are reasonable.
- **Single long runs of `sweep` (37 s) and `prune` (9 s).** Not explained. Check them again after fix 1.

## Order and acceptance

1. Make each fix a separate commit with its own test. Fix 1 ships first and alone, so that its effect can be measured.
2. Fix 2 comes before 14. Fix 5 comes before 13.
3. Before and after each wave, record over a similar load: starved, busy, and `gc:` lines per hour; `job … blocked` lines per hour by job; daemon CPU time per hour; Stop hook median; `bun run mem`.
4. Finish with `bun run check`, `bun run test:mem`, `bun run test:e2e`, and an upgrade test of the service file on macOS and Windows.

## Open measurements

- Fix 7 with subagent lookup included.
- Browser or phone traces for fixes 5, 8 and 12. The audit measured script time only, without layout or paint.
- The daemon after fix 1 on the real service. The audit compared the two priority levels with a probe and did not change the service.
