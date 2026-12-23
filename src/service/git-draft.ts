import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { harnessPath, which } from "../setup-kit/files.ts";

// Only allow fixed, non-interactive commands. Never pass a diff in argv or run in the repository.
const commands = [
	{
		id: "claude",
		label: "Claude Code",
		args: [
			"-p",
			"--output-format",
			"text",
			"--no-session-persistence",
			"--strict-mcp-config",
			"--disable-slash-commands",
			"--settings",
			'{"disableAllHooks":true}',
			"--tools",
			"",
		],
	},
	{
		id: "codex",
		label: "Codex",
		args: [
			"exec",
			"--ignore-user-config",
			"--disable",
			"shell_tool",
			"--disable",
			"unified_exec",
			"-c",
			'web_search="disabled"',
			"--ephemeral",
			"--skip-git-repo-check",
			"--sandbox",
			"read-only",
			"--color",
			"never",
			"-",
		],
	},
	{
		id: "pi",
		label: "Pi",
		args: [
			"-p",
			"--no-session",
			"--no-tools",
			"--no-extensions",
			"--no-mcp",
			"--no-skills",
		],
	},
	{
		id: "omp",
		label: "Oh My Pi",
		args: ["-p", "--no-session", "--no-tools", "--no-extensions"],
	},
];
function executable(id: string) {
	const path = which(id, harnessPath());
	return path && !/\.(cmd|bat)$/i.test(path) ? path : null;
}
export function draftHarnesses() {
	return commands.flatMap(({ id, label }) => {
		return executable(id) ? [{ id, label }] : [];
	});
}
const active = new Set<string>();
export async function runDraft(id: string, prompt: string) {
	const command = commands.find((c) => c.id === id);
	const path = command && executable(command.id);
	if (!command || !path || active.has(id)) return "";
	active.add(id);
	const dir = await mkdtemp(join(tmpdir(), "pulsar-draft-")).catch(() => null);
	try {
		if (!dir) return "";
		const env = { ...process.env, PATH: harnessPath(), NO_COLOR: "1" };
		for (const key of Object.keys(env))
			if (
				/^(PULSAR_|CODEX_THREAD_ID$|CODEX_SESSION_ID$|CLAUDECODE$|CLAUDE_CODE_SESSION_ID$|GIT_)/.test(
					key,
				)
			)
				Reflect.deleteProperty(env, key);
		return await new Promise<string>((resolve) => {
			const child = execFile(
				path,
				command.args,
				{
					cwd: dir,
					env,
					timeout: 45000,
					killSignal: "SIGKILL",
					maxBuffer: 512 * 1024,
					windowsHide: true,
				},
				(error, stdout) => resolve(error ? "" : stdout.trim()),
			);
			child.stdin?.on("error", () => {}).end(prompt);
		});
	} finally {
		active.delete(id);
		if (dir) await rm(dir, { recursive: true, force: true });
	}
}
