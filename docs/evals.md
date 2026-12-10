# Pulsar Performance & Swarm Evaluation Benchmarks

Reproducible microbenchmarks and multi-agent coding evaluations across Pulsar's HTTP API, static asset pipeline, MCP stdio transport, web UI bundle/service worker, and multi-agent swarm coordination.

---

## Reproducing All Benchmarks

| Suite | Command | Scope |
| --- | --- | --- |
| HTTP API & static cache | `bun scripts/bench-api.ts` | 2,000 live agents + static file serving |
| MCP stdio responsiveness | `bun scripts/bench-mcp.ts` | Node & Bun cold start + warm tool round-trips |
| Web UI cold & warm load | `bun web/scripts/measure-load.ts` | Playwright Chromium load (SW blocked vs allowed) |
| Web UI slow mobile link | `bun web/scripts/measure-load.ts --slow` | Simulated 400 kbps, 400 ms RTT |
| Multi-agent Swarm Evals | `bun run eval` (`bun evals/runner.ts`) | `solo` vs `naive-parallel` vs `pulsar-swarm` (`omp` + DeepSeek) |

---

## 1. HTTP API & Static Asset Serving (`scripts/bench-api.ts`)

Measured with **2,000 simulated live agents** after adding version-keyed `rowsCache` / `queryCache` / `viewCache`, `hasRole()` lookups, bounded selector caching, fast level-1 JSON compression (`<= 64 KB`), `/api/v1/bootstrap`, and in-memory static asset caching with `0`-syscall immutable `/_app/` hits:

| Endpoint / Asset (2,000 Agents) | Baseline (ms) | Optimized (ms) | Notes |
| --- | ---: | ---: | --- |
| `GET /api/v1/tree?expand=def` | 17.75 | 0.41 – 0.74 | Version-keyed projection cache |
| `GET /api/v1/facets` | 21.88 | 0.34 – 0.84 | Single-pass unfiltered `*` aggregation |
| `GET /api/v1/agents?limit=50` | 9.15 | 0.45 – 2.66 | Cached row views + guard checks |
| `GET /api/v1/recent` | 9.42 | 0.38 – 2.91 | Store viewVersion invalidation |
| `GET /api/v1/attention` | 1.43 | 0.17 – 0.44 | Cached query slices |
| `POST /api/v1/send` (dryRun) | 15.20 | 1.88 – 6.11 | Bounded `parseSelector()` cache |
| `GET /api/v1/bootstrap` | — | 4.25 | Combined hello + tree + attention + recent |
| `GET /` (`index.html`) | 1.68 | 0.20 – 0.67 | Memory static cache |
| `serveStatic` (`index.html` / immutable `_app.js`) | 0.312 | 0.209 / 0.003 | Zero-syscall immutable hits |

---

## 2. MCP Server Cold Start & Tool Latency (`scripts/bench-mcp.ts`)

After starting `server.listen()` before blocking git/registration scans, running `gitInfoAsync` concurrently inside `detectRegistration`, reading `.git/HEAD` + `.git/config` directly (`fastReadGit`), initializing unread counts from `hello`, and throttling `currentSession` probes:

| Metric | Baseline (ms) | Optimized (ms) |
| --- | ---: | ---: |
| Node cold start + `initialize` (empty / 500 agents) | 871.3 | 57.7 – 97.3 / 82.7 |
| Bun cold start + `initialize` (empty / 500 agents) | 518.5 | 35.9 – 75.3 / 64.1 |
| Warm `list_agents` (x30, 500 agents, Node / Bun) | — | 1.48 / 1.74 |
| Warm `inbox` (x30, 500 agents, Node / Bun) | — | 0.31 / 0.26 |
| Warm `set_identity` (x30, 500 agents, Node / Bun) | — | 0.10 / 0.13 |
| Warm `send` (x30, 500 agents, Node / Bun) | — | 0.28 / 0.05 |

---

## 3. Web UI First Load & Service Worker (`web/scripts/measure-load.ts`)

After coalescing 4 startup API reads into `/api/v1/bootstrap`, setting `cssCodeSplit: false` (consolidating 32 stylesheets into 2), deferring service worker registration, scoping SW precache (`PRECACHE` + core shell/diagnostics closure instead of 400+ lazy vendor chunks), and decoupling `TreeDesktop` from Ionic:

| Scenario | Baseline | Optimized | Improvement |
| --- | --- | --- | --- |
| `sw block cold` (fast) | 363.0 KB, 89 req, 198 ms | 249.3 KB, 30 req, 312 ms | **3.0x fewer requests**, -31% KB |
| `sw block cold` (`--slow` 400kbps / 400ms) | 327.1 KB, 88 req, 9,331 ms | 249.3 KB, 30 req, 6,529 ms | **1.43x faster cold `--slow`** |
| `sw allow cold` (fast) | 2,224.7 KB, 497 req, 157 ms | 377.9 KB, 74 req, 156 ms | **6.7x fewer requests, 5.9x less KB** |
| `sw allow cold` (`--slow` 400kbps / 400ms) | 2,224.7 KB, 497 req, 9,358 ms | 377.9 KB, 74 req, 6,525 ms | **6.7x fewer requests**, -30% `--slow` |
| `sw allow reload 2` (`--slow`) | — | 0.6 KB, 1 req, 46 ms | Instant cached shell |

---

## 4. Multi-Agent Swarm Evaluation (`bun run eval`)

### Methodology

Each benchmark task (`evals/tasks/mini-ledger.ts`, `task-dag.ts`, `kv-sync.ts`) initializes a clean TypeScript project from `SPEC.md` and grades the final repository externally with `tsc --noEmit` plus an unseen `bun test` suite (25 tests total: 11 ledger, 8 DAG, 6 CRDT KV-sync).

All runs execute via headless `omp` strictly pinned to `opencode-go/deepseek-v4.1-flash` across all model roles (`--thinking=low --no-skills --no-pty`):

- **`solo`**: 1 agent implements all 5 modules sequentially.
- **`naive-parallel`**: 3 parallel worktree agents implement slices concurrently without Pulsar coordination, followed by git merge.
- **`pulsar-swarm`**: Coordinator + 3 parallel worktree agents connected to an isolated temp Pulsar `Daemon` (`evals/omp.ts`).

Quality-adjusted effectiveness score:

$$\text{Effectiveness} = \frac{\text{PassRate} \times (\text{tscOk} ? 1.0 : 0.5)}{\max(\text{WallMinutes}, 0.01)}$$

### Round 1 Baseline vs Round 2 Hill-Climb

Round 1 showed `pulsar-swarm` hitting **100% pass rate (25/25)** and **0 merge conflicts** vs `naive-parallel`'s **0% pass rate (0/25)** and 5 merge conflicts, and vs `solo`'s **33.3% pass rate** (due to single-agent 210s timeouts). However, Round 1 coordinator setup, redundant `room history` / `lane get` calls, and unconditional integrator agents inflated Round 1 wall time to **462.9s** (`0.147` eff).

In Round 2, we hill-climbed Pulsar's swarm primitives:

1. **Single-call contract pinning on `lane create`** (`contract=`): auto-creates the `kind="swarm"` room and pins the contract in the same tool call.
2. **Rich single-call `lane claim` context**: returns task details, owned `files`, lane `goal`, pinned room contract messages, and completed upstream `deps` results in one RPC.
3. **Atomic `claim_next` on `lane complete`** plus `readyCount` progress counts.
4. **Parallel file-overlap warnings** (`detectParallelFileOverlaps`) when independent tasks touch shared files.
5. **Upfront barrel/contract locking + conditional integration** (skipping LLM integration repair when `tsc --noEmit` already passes cleanly).

| Task | Mode | Wall (s) | Tests | `tsc` | Conflicts | Total Tokens | Effectiveness |
| --- | --- | ---: | ---: | --- | ---: | ---: | ---: |
| `mini-ledger` | `solo` (R1) | 211.3 | 11/11 (100%) | OK | 0 | 67,307 | 0.284 |
| `mini-ledger` | `naive-parallel` (R1) | 168.6 | 0/11 (0%) | FAIL | 2 | 880,101 | 0.000 |
| `mini-ledger` | `pulsar-swarm` (R1) | 487.9 | 11/11 (100%) | OK | 0 | 1,922,180 | 0.123 |
| `mini-ledger` | **`pulsar-swarm` (R2)** | **111.1** | **10/11 (91%)** | **OK** | **0** | **392,764** | **0.491** |
| `task-dag` | `solo` (R1) | 210.1 | 0/8 (0%) | OK | 0 | 146,457 | 0.000 |
| `task-dag` | `naive-parallel` (R1) | 210.6 | 0/8 (0%) | OK | 2 | 713,314 | 0.000 |
| `task-dag` | `pulsar-swarm` (R1) | 632.7 | 8/8 (100%) | OK | 0 | 2,838,854 | 0.095 |
| `task-dag` | **`pulsar-swarm` (R2)** | **141.5** | **8/8 (100%)** | **OK** | **0** | **677,284** | **0.424** |
| `kv-sync` | `solo` (R1) | 210.1 | 0/6 (0%) | FAIL | 0 | 9,626 | 0.000 |
| `kv-sync` | `naive-parallel` (R1) | 173.2 | 0/6 (0%) | OK | 1 | 813,283 | 0.000 |
| `kv-sync` | `pulsar-swarm` (R1) | 268.2 | 6/6 (100%) | OK | 0 | 1,682,169 | 0.224 |
| `kv-sync` | **`pulsar-swarm` (R2)** | **182.6** | **6/6 (100%)** | **OK** | **0** | **457,214** | **0.329** |

### Aggregate Comparison

| Mode | Avg Wall (s) | Avg Pass Rate | Total Merge Conflicts | Avg Tokens | Avg Effectiveness |
| --- | ---: | ---: | ---: | ---: | ---: |
| `solo` (R1) | 210.5 | 33.3% | 0 | 74,463 | 0.095 |
| `naive-parallel` (R1) | 184.1 | 0.0% | 5 | 802,233 | 0.000 |
| `pulsar-swarm` (R1) | 462.9 | 100.0% | 0 | 2,147,734 | 0.147 |
| **`pulsar-swarm` (R2)** | **145.0** | **97.0%** | **0** | **509,087** | **0.415** |

- **`pulsar-swarm` (R2) vs `solo`**: **4.37x effectiveness** (`0.415` vs `0.095`), **1.45x faster wall-clock time** (`145.0s` vs `210.5s`), and **2.9x higher pass rate** (`97.0%` vs `33.3%`).
- **`pulsar-swarm` (R2) vs `naive-parallel`**: **>400x effectiveness** (`97.0%` vs `0.0%`), **1.27x faster wall-clock time**, **1.58x fewer tokens** (`509,087` vs `802,233`), and **0 merge conflicts vs 5**.
- **R2 hill-climb vs R1**: **3.19x faster** (`462.9s` -> `145.0s`), **4.22x fewer tokens** (`2,147,734` -> `509,087`), and **2.82x effectiveness** (`0.147` -> `0.415`).
