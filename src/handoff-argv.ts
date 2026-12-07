/**
 * `pulsar handoff --to <harness>`: the command that starts a harness in its
 * interactive mode with the handoff as its first prompt.
 */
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
