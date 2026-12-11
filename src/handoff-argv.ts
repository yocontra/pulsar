export const HANDOFF_ARGV: Record<string, (prompt: string) => string[]> = {
	claude: (p) => ["claude", p],
	codex: (p) => ["codex", p],
	opencode: (p) => ["opencode", "--prompt", p],
	pi: (p) => ["pi", p],
	omp: (p) => ["omp", p],
	cursor: (p) => ["cursor-agent", p],
	copilot: (p) => ["copilot", "-i", p],
	antigravity: (p) => ["agy", "-i", p],
};

export const HANDOFF_ALIASES: Record<string, keyof typeof HANDOFF_ARGV> = {
	agy: "antigravity",
};

export function handoffArgv(to: string, prompt: string): string[] | null {
	const key = Object.hasOwn(HANDOFF_ALIASES, to) ? HANDOFF_ALIASES[to]! : to;
	return Object.hasOwn(HANDOFF_ARGV, key) ? HANDOFF_ARGV[key]!(prompt) : null;
}
