# Contributing

The daemon connects agents on a machine. The CLI, MCP servers, harness extensions, and app use it to find sessions and deliver messages.

## Setup

```bash
mise install && hk install --mise   # pinned bun, node, hk and typos; git hooks
bun install --frozen-lockfile
bun run build    # build the CLI, extensions, and web app
bun run check    # typecheck (tsrs), lint (Biome), and run the tests
bun run lint:type-aware   # type-aware oxlint, report-only for now
bun run verify   # prove the Screenproof contracts
```

The hk hooks only check. Before a commit they run typos and Biome on the staged files; before a push they run the typecheck and lint.

`bun run test` runs each test file under `test/` and `web/test/` in its own `bun test` process, using half the cores locally. CI splits the files over four jobs. Set `PULSAR_TEST_JOBS` to choose a worker count.

`bun run test:e2e` runs the `e2e` suites (`real-desktop`, `desktop`, and `phone`). Each run starts a mock server or real daemon on its own port and stores failure traces and reports in `.e2e/`. Find server logs in `web/e2e-logs/`.

### CI

`ci.yml` runs on each push and pull request and must finish in less than 60 seconds. It runs on Linux only. It runs typecheck, lint, build, a CLI smoke test, Screenproof contracts, all unit tests, and the browser tests in Chromium. Tests are split over jobs by the times in `.github/test-times.json`. When the jobs get uneven, run `bun scripts/ci-times.ts <run-id>` with the ID of a green run and commit the file. New tests need no entry.

`full.yml` runs each night on `main`: Windows, macOS, Node 22, the iOS and other WebKit browser tests, and the layout checks for sideways scrolling. Start it by hand before a release or after a change that is specific to one of those platforms: `gh workflow run full.yml --ref <branch>`.

Pushing a `v*` tag triggers `publish.yml`. It checks that the tag matches `package.json`, runs typecheck, lint, build, and `scripts/smoke.sh`, publishes to npm via Trusted Publishing (OIDC; or `NPM_TOKEN` if configured as a repository secret), publishes `server.json` to the MCP Registry via GitHub OIDC for stable releases (using Sigstore-verified `mcp-publisher`), and creates the GitHub Release from `CHANGELOG.md`. To publish or re-run an existing tag, run `gh workflow run publish.yml -f tag=vX.Y.Z`.

The source runs directly with Node 22.13+ or Bun (`node src/cli.ts ls`). It uses only erasable TypeScript syntax, so no build step is needed during development.

## Layout

| Area | Where to start |
| --- | --- |
| Agent identity and discovery | `src/identity.ts` asks the harness adapters to identify a session. `src/service/registry.ts` tracks known agents and their presence. |
| Local messages | Follow a request from `src/transport/socket.ts` to `src/service/mailbox.ts`. The router selects a delivery path. `src/store.ts` persists messages and receipts in SQLite. |
| Messages between machines | `src/federation/` discovers peers, tracks their agents, and delivers queued messages. `test/fake-tailnet.ts` connects test daemons. See the [mesh guide](docs/federation.md). |
| CLI and harness integrations | `src/cli.ts` dispatches terminal commands. `src/mcp.ts` and `src/extension.ts` run inside agent sessions. Find each harness’s capabilities in `src/harnesses/`. |
| App | `web/src/` contains the phone and desktop interfaces. `src/transport/http.ts` exposes the HTTP API. `src/service/views.ts` supplies the agent tree, search, and filters. |
| Live conversations | `src/transcripts/` reads harness logs. `src/service/transcripts.ts` connects readers to history and live subscriptions. |
| Installation and diagnostics | `src/setup/` configures harnesses, manages the background service, and implements the mesh and doctor commands. |

## Adding a harness

1. For an ACP executable, add its ID, installed binary, fixed arguments and protocol source to `src/harness-catalog/acp-catalog.ts`. Pulsar derives managed launch choices, identity and display names from that entry. Regenerate the provider table with `bun scripts/acp-guide.ts` and test the installed executable.
2. For an attached MCP client, add a manifest in `src/harness-catalog/catalog.ts`. A standard JSON stdio config uses the shared setup, detection and uninstall code. A native driver can also supply live discovery, delivery, controls or transcript reading through `HarnessDriver`. Keep native process and session identification in a lightweight identity module. The client process must not load the daemon implementation.
3. Add the provider’s SVG symbol to `web/public/harness-marks.svg` using its catalog ID, or supply its mark in its web harness adapter. Run `bun run check`. `test/harnesses.test.ts` checks every driver against the contract.
4. Describe any setup requirements or limits that affect users in [Harness controls](docs/adapters.md) or [ACP providers](docs/acp.md). Record the versions, test environment, and results in the pull request. Use the changelog for release history.

## Adding an app feature

Put registrations in `web/src/features/<name>/register.tsx`. The app loads this file at startup. Keep metadata here and load components with `lazy()` to stay within the first-load budget. [Registration API](web/src/lib/registry.tsx) · [Bundle checks](web/scripts/check-dist.ts)

| To add | Use |
| --- | --- |
| A header or composer action | `registerSlot` with `sidebar.header`, `session.header`, `composer.left`, or `composer.right`. Use `only: "phone"` or `only: "desktop"` for a layout-specific action. |
| A settings section | `registerSettingsSection` with the desktop or phone body. On desktop, use the supplied `close` before navigating. On the phone, return items for the inset list. |
| A command or search group in Cmd-K | `registerCommand` for an action, or `registerPaletteProvider` for results that change as the operator types. |
| A page | `registerPage` with its name and supported layouts. Navigate with `{ view: "page", name }`. |
| Feedback after an action | `toast` for a message or `undoToast` for an action the operator can reverse. [Toast API](web/src/lib/toast.ts) |

## Working with an agent’s machine

- **Actions that change a machine.** Register the handler with `service.acting.register` and call it through `service.acting.run`. For remote actions, the home machine verifies a passkey assertion for the operation, target, and parameters. The web client's `api.acting` handles the challenge. [Acting operations](src/service/acting.ts)
- **Git.** Use `runGit` or `runGh` for noninteractive commands in the agent's worktree. Use `mode: "read"` for reads while an agent is working. [Git runner](src/git-write.ts)
- **tmux.** Resolve a session's pane with `paneOf(agent)` from [`src/harnesses/pane.ts`](src/harnesses/pane.ts). Use `sendKeys`, `capture`, and `panePid` to interact with that pane. [tmux integration](src/tmux.ts)
- **Session status.** Subscribe to `agent:status` on `service.events` to observe transitions, including idle after the settle time. [Service events](src/service/events.ts)

## Checking memory use

Each agent session has its own MCP server, and pi and omp load the extension in their own processes. The import-graph test keeps full drivers, setup code, and other heavy modules out of these startup paths. [Import-graph checks](test/import-graph.test.ts)

After a build, run `bun run mem` to see process and heap sizes. Run `bun run test:mem` for the MCP, daemon, transcript, and federation soak tests.

## Rules

- Apply bug fixes and improvements across all harnesses. Put shared behavior in the service or UI, and keep native protocol differences in the adapters. Test each affected route, including what the operator sees when a harness lacks a capability.

- Tests for every behavior change (`test/`). Delivery and setup changes need an end-to-end check against the real harness. Say in the PR which version you tested.
- Prove pure decision logic with `//@` contracts and list the file in `screenproof-files.txt`. Run `bun run verify` to check the full manifest and find uncovered annotations in `src` and `web/src`. Each listed file needs a proof receipt for CI to pass. See the [Screenproof contracts guide](https://github.com/ontospace/screenproof/blob/main/docs/contracts.md).
- Never touch a user's real agent configs in tests. `test/setup.test.ts` shows how to use a fake `HOME`.
- Do not make Pulsar claim things on a harness's behalf, such as a permission mode, that it cannot verify.
