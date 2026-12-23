import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Action } from "../setup-kit/actions.ts";
import { editJson, getPath, readJsonc, tilde } from "../setup-kit/files.ts";
import { shimPath } from "../setup-kit/shim.ts";
import { configDir } from "./claude-ident.ts";

export function claudeLimitsCommand(bin = shimPath()): string {
	const quoted = `'${bin.replaceAll("'", "'\\''")}'`;
	return `${quoted} hook claude-limits`;
}

export function isOurClaudeStatusLine(status: unknown): boolean {
	const type = getPath(status, ["type"]);
	const command = getPath(status, ["command"]);
	return (
		(type === undefined || type === "command") &&
		typeof command === "string" &&
		command.trimEnd().endsWith(" hook claude-limits")
	);
}

export function claudeLimitsAction(
	file = join(configDir(), "settings.json"),
	bin = shimPath(),
): Action | null {
	const path = ["statusLine"];
	const status = getPath(readJsonc(file, true), path);
	if (status !== undefined && !isOurClaudeStatusLine(status)) return null;
	const value = { type: "command", command: claudeLimitsCommand(bin) };
	return {
		client: "claude",
		kind: "setting",
		describe: `set statusLine in ${tilde(file)} for usage limits`,
		apply: () => editJson(file, path, value),
		check: () => {
			const current = getPath(readJsonc(file, true), path);
			return (
				getPath(current, ["type"]) === value.type &&
				getPath(current, ["command"]) === value.command
			);
		},
		undo: { type: "json", file, path },
	};
}

export function configureClaudeLimits(
	remove: boolean,
	dry: boolean,
	file = join(configDir(), "settings.json"),
	bin = shimPath(),
) {
	const path = ["statusLine"];
	const status = getPath(readJsonc(file, true), path);
	const command = claudeLimitsCommand(bin);
	const ours = isOurClaudeStatusLine(status);
	const current =
		getPath(status, ["type"]) === "command" &&
		getPath(status, ["command"]) === command;
	if (remove) {
		if (ours && !dry) editJson(file, path, undefined);
		return 0;
	}
	if (current) return 0;
	if (status !== undefined && !ours) {
		console.error(
			"Claude Code already has a status line. Pipe a copy of its JSON to pulsar hook claude-limits.",
		);
		return 1;
	}
	if (!dry && !existsSync(bin)) {
		console.error("Run pulsar setup first to install the Pulsar command.");
		return 1;
	}
	if (!dry) editJson(file, path, { type: "command", command });
	console.log(
		dry
			? "Would add a Claude Code status line for usage limits."
			: "Restart Claude Code and send a prompt to update the limits.",
	);
	return 0;
}
