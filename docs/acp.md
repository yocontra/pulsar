# Agent Client Protocol sessions

A managed session lets Pulsar send prompts, show the transcript, and relay supported controls through the provider's Agent Client Protocol (ACP) connection. Install the provider's CLI or adapter on the machine that will run the session. Put its executable on that machine's PATH and configure its sign-in or model endpoint before opening the session.

## Start and resume

Run these commands from the project directory.

```sh
pulsar acp --list
pulsar acp <provider>
pulsar acp <provider> --model <id> --effort <level>
pulsar acp <provider> --resume <session-id>
```

`--list` shows the provider IDs and the executables Pulsar can find. Model and effort flags apply to new sessions. The provider must advertise the requested options. In the app, **New agent** can set these options before the first prompt and keeps your draft if the selection fails.

The app prefers a managed launch when the provider's ACP executable and `pulsar` are available on the launch machine. Native launch is available where the harness has a direct integration. If managed sign-in fails, the app offers a native alternative only where it can verify one. OMP opens natively by default for direct subagent messaging. Run `pulsar acp omp` for managed OMP.

For Antigravity, install Antigravity CLI 1.5.0 or later. Sign in on the session machine, then launch from the project. [Antigravity ACP](https://antigravity.google/docs/cli/acp/)

```sh
agy acp --login
cd /path/to/project
pulsar acp antigravity
```

Open a saved session with **Resume session** or `--resume <session-id>` from the original project. The provider must advertise persistent resume or load. Pulsar checks the requested ID against the provider response. If Pulsar has no saved transcript and the provider can replay history, Pulsar imports that history. The archive marks replay as partial if an entry exceeds its size limit or the import reaches 16 MiB. Native terminal conversations use their own harness's resume route. [Saved conversations](adapters.md#session-links-and-saved-conversations)

<a name="idle-wake-qualification"></a>

## Messages and controls

An open, idle managed session can start a prompt on its existing ID. **Next turn** waits for the current prompt to finish. **Don't wake** leaves the message in the inbox. **Send now** can join an active turn when the adapter reports steering support. Pulsar uses a regular prompt after the current turn if the provider returns unconsumed input. Provider support for idle prompts, steering, and reopening are separate capabilities. [Delivery](delivery.md) · [ACP steering](https://github.com/agentclientprotocol/codex-acp/blob/main/docs/steering.md)

| Provider | Active-turn behavior |
| --- | --- |
| Claude Agent ACP 0.110.0+, Codex ACP 2.12.0+, and OMP 19.1.1+ | Use the steering capability reported by the adapter. |
| OpenCode 2.3.0+ | Steers the exact session if advertised. If OpenCode accepted input as the turn ended, it holds that input for the next prompt. [OpenCode ACP steering](https://github.com/anomalyco/opencode/pull/54394) |
| Goose 1.61.1 | Uses the provider's active run ID. An explicit idle or stale response allows a regular prompt. [Goose steering request](https://github.com/aaif-goose/goose/blob/v1.61.1/crates/goose-acp-types/src/custom_requests.rs#L220-L241) |
| Antigravity 1.5.18+ | An urgent prompt can join the active turn or start the next one if the original turn just ended. Normal prompts wait for both requests to finish. [Antigravity ACP steering](https://antigravity.google/docs/ide/extensions/acp/) |
| pi-acp 0.0.35 with pi 1.5.0 | The Pulsar extension must be loaded for the same native session. Urgent text can join the turn. Messages with images use the regular queue. [Pi extension API](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/extensions.md#pisendmessagemessage-options) |
| Qwen 0.29.1 and Dirac 0.6.3 | Qwen can steer text and supported images. Dirac can steer eligible text. Pulsar uses the provider's journal to confirm delivery. |
| Mistral Vibe 3.1.5 | The Python `vibe-acp` adapter can send text and supported images to the exact active turn. Other Vibe installations use the regular queue. [Vibe session API](https://github.com/mistralai/mistral-vibe/blob/v3.1.5/vibe/app_server/session.py) |
| Kimi Code 2.8.1 using KAP | Urgent input can enter the active turn or Kimi's immediate continuation. Legacy Kimi ACP uses the regular queue. [Kimi ACP steering issue](https://github.com/MoonshotAI/kimi-code/issues/2370) |

Use the mode picker or type `/` in the composer for commands and skills. The provider supplies the available controls. Managed Codex separates its permission settings from collaboration mode. Use `/collaboration` for Default or Plan when Codex advertises it. [Codex permission profiles](https://github.com/agentclientprotocol/codex-acp/blob/main/docs/permission-profiles.md) · [Codex collaboration settings](https://github.com/agentclientprotocol/codex-acp/blob/v2.12.1/src/CollaborationModeConfig.ts)

Managed Antigravity also lists skills installed on the session machine. When a skill has no matching slash command, Pulsar asks Antigravity to read and apply it. [Antigravity skill locations](https://antigravity.google/docs/skills)

**Needs You** shows provider permissions and supported question forms. An answer goes to the requesting session. **Stop** cancels the current prompt and closes its unanswered questions. Managed Antigravity can emit a late reply, tool result, or question. Mistral Vibe can emit scheduled prompts after the session goes idle. These events stay in the same conversation. [ACP form reference](https://github.com/pingdotgg/t3code/blob/37d3d199/packages/provider-acp/src/server/elicitationForm.ts) · [Antigravity protocol reference](https://github.com/pingdotgg/t3code/blob/37d3d199/apps/server/src/provider/acp/AntigravityProtocol.ts)

The session header shows context and cost when the provider reports them. **Usage** groups supported model records by their response times. ACP token totals without a model or sufficient pricing data remain unattributed or unpriced. A provider's session cost is an estimate from that provider.

## Child sessions and attachments

Open a reported child to see its separate transcript, status, and supported prompts or controls. Direct wake needs a connection that accepts input for that exact child. **Send via parent** gives the parent the verified child address and records delivery to the parent. [ACP subagents](https://agentclientprotocol.com/protocol/v1/subagents)

| Provider | Child delivery |
| --- | --- |
| OpenCode, Goose, and Kilo | An attached child or verified delegate can accept direct input. OpenCode needs its child-update and resume capabilities. Kilo needs its session-scoped plugin, which pure mode disables. A child command menu needs that child's own command catalog. [OpenCode ACP commands](https://opencode.ai/docs/cli/acp/#commands) · [Kilo plugin hooks](https://kilo.ai/docs/automate/extending/plugins) |
| Antigravity, Claude, and Codex ACP | **Send via parent** asks the provider to reach its verified child. **Attach via parent** forwards a file path. Claude and Antigravity children with their own Pulsar tool identity can read their own inbox. Codex ACP can cancel an active child but rejects direct child prompts. [Codex ACP child sessions](https://github.com/agentclientprotocol/codex-acp/blob/main/docs/subagent-sessions.md) |
| Qwen and Mistral Vibe | Parent routing uses Qwen's exact task ID or Vibe's reserved child path. These routes do not accept a direct ACP prompt for the child. Vibe has no individual child Stop in Pulsar. [Qwen hooks](https://qwenlm.github.io/qwen-code-docs/en/users/features/hooks/) |
| Kimi KAP | Direct send and Stop address the selected child. Legacy Kimi ACP instead uses **Send via parent** for finished children. Its shared connection cannot establish a child's identity for direct input, mode changes, Stop, or child tool requests. |

New sessions started through the standard Kimi Code 2.8.1 CLI use a private Kimi Agent Protocol (KAP) server. The command remains `pulsar acp kimi`. An existing session resumes through the protocol that opened it. Kimi KAP sends attached images to the selected agent's vision model. A PDF goes to the agent as a file path. The agent can extract text with `pdftotext` when available, subject to the session's tool permissions.

Image, document, and tool-result previews depend on the bytes the provider returns or retains in its supported native archive. Pulsar can display an embedded PDF. A file-read confirmation alone does not supply a preview.

## Provider commands

The catalog lists the executable Pulsar starts. **Native** means the provider ships its own ACP interface. **Adapter** means a separate program provides it. A catalog entry does not imply support for every control.

<!-- acp-catalog:start -->
| Provider ID | Local command | Integration | Reference |
| --- | --- | --- | --- |
| `codewhale` | `codewhale serve --acp` | native | [CodeWhale](https://github.com/codewhale-hq/CodeWhale/blob/v0.10.4/docs/MCP.md) |
| `antigravity` | `agy acp` | native | [Google Antigravity](https://antigravity.google/docs/cli/acp/) |
| `cursor` | `cursor-agent acp` | native | [Cursor](https://cursor.com/docs/cli/acp) |
| `copilot` | `copilot --acp --stdio` | native | [GitHub Copilot](https://docs.github.com/en/copilot/reference/copilot-cli-reference/acp-server) |
| `omp` | `omp acp` | native | [Oh My Pi](https://github.com/can1357/oh-my-pi/tree/main/packages/coding-agent/src/modes/acp) |
| `opencode` | `opencode acp` | native | [OpenCode](https://opencode.ai/docs/cli/acp/) |
| `autohand` | `autohand --acp` | native | [Autohand Code](https://docs.autohand.ai/integrations/acp-mode) |
| `fx` | `fx acp` | native | [fx](https://fx.sh/docs/using-fx/acp) |
| `hermes` | `hermes acp` | native | [Hermes Agent](https://hermes-agent.nousresearch.com/docs/user-guide/features/acp) |
| `gjc` | `gjc acp` | native | [Gajae Code](https://github.com/Yeachan-Heo/gajae-code/blob/main/docs/acp-local-development.md) |
| `kiro` | `kiro-cli acp --agent-engine=v3` | native | [Kiro CLI](https://kiro.dev/docs/cli/acp/) |
| `cline` | `cline --acp` | native | [Cline](https://github.com/agentclientprotocol/registry/tree/main/cline) |
| `goose` | `goose acp` | native | [goose](https://github.com/agentclientprotocol/registry/tree/main/goose) |
| `auggie` | `auggie --acp` | native | [Auggie CLI](https://github.com/agentclientprotocol/registry/tree/main/auggie) |
| `droid` | `droid exec --output-format acp-daemon` | native | [Factory Droid](https://github.com/agentclientprotocol/registry/tree/main/factory-droid) |
| `grok` | `grok agent stdio` | native | [Grok Build](https://docs.x.ai/build/cli/reference) |
| `kilo` | `kilo acp` | native | [Kilo](https://github.com/agentclientprotocol/registry/tree/main/kilo) |
| `kimi` | `kimi acp` | native | [Kimi Code](https://moonshotai.github.io/kimi-code/en/reference/kimi-acp) |
| `mistral-vibe` | `vibe-acp` | native | [Mistral Vibe](https://github.com/mistralai/mistral-vibe) |
| `qwen` | `qwen --acp --experimental-skills` | native | [Qwen Code](https://github.com/agentclientprotocol/registry/tree/main/qwen-code) |
| `codebuddy` | `codebuddy --acp` | native | [Tencent CodeBuddy](https://github.com/agentclientprotocol/registry/tree/main/codebuddy-code) |
| `qoder` | `qodercli --acp` | native | [Qoder CLI](https://github.com/agentclientprotocol/registry/tree/main/qoder) |
| `claude` | `claude-agent-acp` | adapter | [Claude Code](https://github.com/agentclientprotocol/claude-agent-acp) |
| `codex` | `codex-acp` | adapter | [Codex](https://github.com/agentclientprotocol/codex-acp) |
| `pi` | `pi-acp` | adapter | [pi](https://github.com/svkozak/pi-acp) |
| `amp` | `amp-acp` | adapter | [Amp](https://github.com/tao12345666333/amp-acp) |
| `bob` | `bob acp` | native | [IBM Bob](https://github.com/agentclientprotocol/registry/tree/main/bob) |
| `corust-agent` | `corust-agent-acp` | native | [Corust Agent](https://github.com/agentclientprotocol/registry/tree/main/corust-agent) |
| `deepagents` | `deepagents-acp` | adapter | [DeepAgents](https://github.com/agentclientprotocol/registry/tree/main/deepagents) |
| `deepagents-code` | `dcode --acp` | native | [Deep Agents Code](https://github.com/langchain-ai/deepagents/tree/main/libs/code) |
| `dimcode` | `dimcode acp` | native | [DimCode](https://github.com/agentclientprotocol/registry/tree/main/dimcode) |
| `dirac` | `dirac --acp` | native | [Dirac](https://github.com/agentclientprotocol/registry/tree/main/dirac) |
| `fast-agent` | `fast-agent-acp -x` | native | [fast-agent](https://github.com/agentclientprotocol/registry/tree/main/fast-agent) |
| `glm-acp-agent` | `glm-acp-agent` | native | [GLM Agent](https://github.com/agentclientprotocol/registry/tree/main/glm-acp-agent) |
| `kimchi` | `kimchi --mode acp` | native | [Kimchi](https://github.com/agentclientprotocol/registry/tree/main/kimchi) |
| `sigit` | `sigit` | native | [siGit Code](https://github.com/agentclientprotocol/registry/tree/main/sigit) |
| `stakpak` | `stakpak acp` | native | [Stakpak](https://github.com/agentclientprotocol/registry/tree/main/stakpak) |
| `poolside` | `pool acp` | native | [Poolside](https://github.com/poolsideai/pool) |
| `cortex-code` | `cortex acp serve` | native | [Snowflake Cortex Code](https://docs.snowflake.com/en/user-guide/cortex-code/cortex-code-acp) |
| `minimax-code` | `code-acp acp` | adapter | [MiniMax Code](https://www.npmjs.com/package/@minimax-ai/code-acp) |
| `crow-cli` | `crow-cli acp` | native | [Crow CLI](https://github.com/crow-cli/crow-cli) |
| `muse-code` | `muse acp` | native | [Muse Code](https://github.com/agentclientprotocol/registry/tree/main/muse-code) |
| `gemini` | `gemini --acp` | native | [Gemini CLI](https://geminicli.com/docs/cli/acp) |
<!-- acp-catalog:end -->

The Cursor CLI installer provides the `cursor-agent` alias. Kiro uses CLI V3. Sign in with `kiro-cli login`, verify with `kiro-cli whoami`, then run `pulsar acp kiro`. See [sensitive sessions](sensitive.md). For Claude or Codex, install `@agentclientprotocol/claude-agent-acp` or `@agentclientprotocol/codex-acp`. The Codex adapter includes a compatible Codex CLI. For pi or Amp, install the community adapter and put the provider CLI on PATH.

<a name="provider-verification"></a>

## Check a provider

From the checkout, use `bun scripts/live/acp-smoke.ts <provider> --session-only` to check startup. Omit `--session-only` to send a normal message to the idle session and check its reply. The script uses a disposable workspace and Pulsar daemon with the provider credentials or model configuration available to your terminal.

If a provider cannot open, check the executable, its sign-in or model configuration, and the workspace. If Codex ACP cannot synchronize managed preferences, use the native Codex app-server integration on that machine. Copilot CLI supports a local OpenAI-compatible endpoint through its ACP server. [Copilot ACP](https://docs.github.com/en/copilot/reference/copilot-cli-reference/acp-server)

Provider setup depends on the installed CLI. See [Copilot sign-in](https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/authenticate-copilot-cli), [Kiro installation](https://kiro.dev/docs/getting-started/installation/), and [Cline ACP](https://github.com/cline/cline/blob/main/docs/usage/acp.mdx).

For a custom model endpoint, use the provider's configuration guide. [Crow](https://github.com/crow-cli/crow-cli#configuration) · [Dirac](https://github.com/dirac-run/dirac/blob/master/cli/README.md) · [Factory](https://docs.factory.com/model-independence/byok) · [fx](https://fx.sh/docs/configure-fx/custom-model-connections) · [Gajae Code](https://github.com/Yeachan-Heo/gajae-code/blob/main/docs/models.md) · [Grok](https://docs.x.ai/build/settings) · [Kilo](https://kilo.ai/docs/ai-providers/openai-compatible) · [Kimi](https://moonshotai.github.io/kimi-code/en/configuration/providers.html) · [Vibe](https://docs.mistral.ai/vibe/code/cli/offline-models)

DeepAgents ACP keeps the checked conversations in process memory, so you can read the saved Pulsar transcript after exit but cannot reopen those sessions. Deep Agents Code is a separate provider with its own session store. Its CLI reads Pulsar's temporary MCP configuration along with its usual settings. [Deep Agents Code ACP](https://github.com/langchain-ai/deepagents/blob/main/libs/acp/README.md)

<a name="other-providers-in-the-paseo-catalog"></a>

For other providers, see the [ACP Registry](https://agentclientprotocol.com/get-started/registry).
