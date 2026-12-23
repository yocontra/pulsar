# CI in less than 60 seconds

Status: done. Audit of 2026-12-22, run 51238278827.

## Audit

| Job | Time | Cause |
| --- | --- | --- |
| e2e (ios) | 1068 s | 1007 s of tests with one worker; macOS runners also queued for 7 to 20 minutes or were cancelled |
| e2e (chromium) | 560 s | 1018 s of tests with two workers |
| check (windows) | 269 to 332 s | tests 188 to 231 s, `bun install` 43 s |
| check (macos) | 209 s | tests 145 s |
| check (ubuntu) | 141 to 169 s | tests 109 to 129 s with two workers |
| e2e (real-daemon) | 84 s | tests 42 s, system packages for WebKit 20 s |

Causes inside the browser tests:

- Playwright recorded a trace of each test, which cost about a third of the time.
- The mock server indexed the messages of 3043 agents at each start (0.8 s of CPU).
- One mock server served many tests, so a test could fail because of an earlier one.
- The blocks gallery test clicked 100 blocks one at a time (40 s).

## Changes

1. `ci.yml` runs on Linux only, in 20 jobs: static checks, four unit jobs, the real daemon, and 14 browser jobs on ARM runners, which all have the same speed.
2. `scripts/shard.ts` splits tests by measured time. Each browser worker gets its own balanced list.
3. Tests run without a trace. Failed tests run again with a trace for the artifact; the job still fails.
4. Each browser test gets a clean mock server. The mock builds its search index at the first search.
5. The blocks and update tests are split into independent tests. Tests that acted before the page was ready now wait for it: slash, small phone, limits, service worker, git and subagents.
6. The browser download runs next to the web build, without a cache.
7. A newer push cancels the older run of the same branch.

8. Test builds compress with fast Brotli. The static job makes the real build and checks its size.

## Result

A run takes about 58 to 60 seconds when it is alone. The account runs 20 jobs at once and `ci.yml` uses all 20, so a run that overlaps another one waits for runners and takes 90 to 140 seconds.

## Moved to `full.yml` (nightly and by hand)

Windows, macOS, Node 22, iOS and the other WebKit tests, and the sideways scroll checks in Chromium (`overflow.both.e2e.ts`). A break that shows only there is found the next morning, not at the push.
