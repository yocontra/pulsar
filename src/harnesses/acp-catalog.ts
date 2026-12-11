// ACP commands run as locally installed executables on the daemon's PATH.
export interface AcpProvider {
	id: string;
	label: string;
	binary: string;
	args: readonly string[];
	env?: Readonly<Record<string, string>>;
	distribution: "native" | "adapter";
	source: string;
}

const R = "https://github.com/agentclientprotocol/registry/tree/main/";
const G = "https://github.com/";

const entry = <
	const Id extends string,
	const Dist extends AcpProvider["distribution"],
>(
	distribution: Dist,
	id: Id,
	label: string,
	binary: string,
	args: readonly string[],
	source: string,
	env?: Readonly<Record<string, string>>,
) => ({
	id,
	label,
	binary,
	args,
	...(env ? { env } : {}),
	distribution,
	source,
});

const n = <const Id extends string>(
	id: Id,
	label: string,
	binary: string,
	args: readonly string[],
	source: string,
	env?: Readonly<Record<string, string>>,
) => entry("native", id, label, binary, args, source, env);

const a = <const Id extends string>(
	id: Id,
	label: string,
	binary: string,
	args: readonly string[],
	source: string,
) => entry("adapter", id, label, binary, args, source);

export const ACP_PROVIDERS = [
	n(
		"codewhale",
		"CodeWhale",
		"codewhale",
		["serve", "--acp"],
		`${G}codewhale-hq/CodeWhale/blob/v0.10.4/docs/MCP.md`,
	),
	n(
		"antigravity",
		"Google Antigravity",
		"agy",
		["acp"],
		"https://antigravity.google/docs/cli/acp/",
	),
	n(
		"cursor",
		"Cursor",
		"cursor-agent",
		["acp"],
		"https://cursor.com/docs/cli/acp",
	),
	n(
		"copilot",
		"GitHub Copilot",
		"copilot",
		["--acp", "--stdio"],
		"https://docs.github.com/en/copilot/reference/copilot-cli-reference/acp-server",
	),
	n(
		"omp",
		"Oh My Pi",
		"omp",
		["acp"],
		`${G}can1357/oh-my-pi/tree/main/packages/coding-agent/src/modes/acp`,
	),
	n(
		"opencode",
		"OpenCode",
		"opencode",
		["acp"],
		"https://opencode.ai/docs/cli/acp/",
	),
	n(
		"autohand",
		"Autohand Code",
		"autohand",
		["--acp"],
		"https://docs.autohand.ai/integrations/acp-mode",
	),
	n("fx", "fx", "fx", ["acp"], "https://fx.sh/docs/using-fx/acp"),
	n(
		"hermes",
		"Hermes Agent",
		"hermes",
		["acp"],
		"https://hermes-agent.nousresearch.com/docs/user-guide/features/acp",
	),
	n(
		"gjc",
		"Gajae Code",
		"gjc",
		["acp"],
		`${G}Yeachan-Heo/gajae-code/blob/main/docs/acp-local-development.md`,
		{ GJC_ACP_PERMISSION_MODE: "prompt" },
	),
	n("kiro", "Kiro CLI", "kiro-cli", ["acp"], "https://kiro.dev/docs/cli/acp/"),
	n("cline", "Cline", "cline", ["--acp"], `${R}cline`),
	n("goose", "goose", "goose", ["acp"], `${R}goose`),
	n("auggie", "Auggie CLI", "auggie", ["--acp"], `${R}auggie`),
	n(
		"droid",
		"Factory Droid",
		"droid",
		["exec", "--output-format", "acp-daemon"],
		`${R}factory-droid`,
	),
	n(
		"grok",
		"Grok Build",
		"grok",
		["agent", "stdio"],
		"https://docs.x.ai/build/cli/reference",
	),
	n("kilo", "Kilo", "kilo", ["acp"], `${R}kilo`),
	n(
		"kimi",
		"Kimi Code",
		"kimi",
		["acp"],
		"https://moonshotai.github.io/kimi-code/en/reference/kimi-acp",
	),
	n(
		"mistral-vibe",
		"Mistral Vibe",
		"vibe-acp",
		[],
		`${G}mistralai/mistral-vibe`,
	),
	n(
		"qwen",
		"Qwen Code",
		"qwen",
		["--acp", "--experimental-skills"],
		`${R}qwen-code`,
	),
	n(
		"codebuddy",
		"Tencent CodeBuddy",
		"codebuddy",
		["--acp"],
		`${R}codebuddy-code`,
	),
	n("qoder", "Qoder CLI", "qodercli", ["--acp"], `${R}qoder`),
	a(
		"claude",
		"Claude Code",
		"claude-agent-acp",
		[],
		`${G}agentclientprotocol/claude-agent-acp`,
	),
	a("codex", "Codex", "codex-acp", [], `${G}agentclientprotocol/codex-acp`),
	a("pi", "pi", "pi-acp", [], `${G}svkozak/pi-acp`),
	a("amp", "Amp", "amp-acp", [], `${G}tao12345666333/amp-acp`),
	n("bob", "IBM Bob", "bob", ["acp"], `${R}bob`),
	n("corust-agent", "Corust Agent", "corust-agent-acp", [], `${R}corust-agent`),
	a("deepagents", "DeepAgents", "deepagents-acp", [], `${R}deepagents`),
	n(
		"deepagents-code",
		"Deep Agents Code",
		"dcode",
		["--acp"],
		`${G}langchain-ai/deepagents/tree/main/libs/code`,
	),
	n("dimcode", "DimCode", "dimcode", ["acp"], `${R}dimcode`),
	n("dirac", "Dirac", "dirac", ["--acp"], `${R}dirac`),
	n("fast-agent", "fast-agent", "fast-agent-acp", ["-x"], `${R}fast-agent`),
	n("glm-acp-agent", "GLM Agent", "glm-acp-agent", [], `${R}glm-acp-agent`),
	n("kimchi", "Kimchi", "kimchi", ["--mode", "acp"], `${R}kimchi`),
	n("sigit", "siGit Code", "sigit", [], `${R}sigit`),
	n("stakpak", "Stakpak", "stakpak", ["acp"], `${R}stakpak`),
	n("poolside", "Poolside", "pool", ["acp"], `${G}poolsideai/pool`),
	n(
		"cortex-code",
		"Snowflake Cortex Code",
		"cortex",
		["acp", "serve"],
		"https://docs.snowflake.com/en/user-guide/cortex-code/cortex-code-acp",
	),
	a(
		"minimax-code",
		"MiniMax Code",
		"code-acp",
		["acp"],
		"https://www.npmjs.com/package/@minimax-ai/code-acp",
	),
	n("crow-cli", "Crow CLI", "crow-cli", ["acp"], `${G}crow-cli/crow-cli`),
	n("muse-code", "Muse Code", "muse", ["acp"], `${R}muse-code`, {
		MUSE_EXPERIMENTAL_ACP: "on",
	}),
] as const satisfies readonly AcpProvider[];
