import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { mkdir, open, writeFile } from "node:fs/promises";
import { basename, delimiter, dirname, join } from "node:path";
import { bundledCliEntry } from "../client.ts";
import { platformCommandAsync } from "../win-command.ts";
import { acpTranscriptPath } from "./acp-transcript.ts";
import { KIMI_SESSION } from "./kimi-state.ts";

/** Only the stock Kimi invocations qualified against the KAP owner can switch.
 * A supplied ACP command or any already-opened session retains its owner. */
export async function newKimiKapOwner(
	command: readonly string[],
	cwd: string,
	env: NodeJS.ProcessEnv,
) {
	const [binary, arg] = command;
	const name = binary
		? basename(binary).replace(/\.(?:exe|cmd|bat)$/i, "")
		: "";
	if (name !== "kimi" || command.length !== 2 || arg !== "acp") return false;
	const run = await platformCommandAsync(binary!, ["--version"], { cwd, env });
	return new Promise<boolean>((resolve) =>
		execFile(
			run.cmd,
			run.args,
			{
				cwd,
				env,
				encoding: "utf8",
				timeout: 3000,
				maxBuffer: 4096,
				windowsHide: true,
				...(run.windowsVerbatimArguments
					? { windowsVerbatimArguments: true }
					: {}),
			},
			(error, stdout) => resolve(!error && stdout.trim() === "2.8.1"),
		),
	);
}

/** Child shells may have a different global Pulsar version. Expose this
 * owner's executable in its private environment without changing any install. */
export async function kimiKapPath(
	directory: string,
	original: string | undefined,
) {
	const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
	const cli = await bundledCliEntry();
	await writeFile(
		join(directory, "pulsar"),
		`#!/bin/sh\nexec ${quote(process.execPath)} ${quote(cli)} "$@"\n`,
		{ flag: "wx", mode: 0o700 },
	);
	if (process.platform === "win32") {
		await writeFile(
			join(directory, "pulsar.cmd"),
			`@echo off\r\n"${process.execPath}" "${cli}" %*\r\n`,
			{ flag: "wx" },
		);
	}
	return original ? `${directory}${delimiter}${original}` : directory;
}

const path = (id: string) => `${acpTranscriptPath("kimi", id)}.kap`;
export async function markKimiKapOwner(id: string) {
	if (!KIMI_SESSION.test(id)) throw new Error("Invalid Kimi session owner");
	await mkdir(dirname(path(id)), { recursive: true, mode: 0o700 });
	await writeFile(path(id), id, { mode: 0o600, flag: "wx" });
}
export async function isKimiKapOwner(id: string) {
	if (!KIMI_SESSION.test(id)) return false;
	const fd = await open(
		path(id),
		constants.O_RDONLY | constants.O_NOFOLLOW,
	).catch((e: NodeJS.ErrnoException) => {
		if (e.code === "ENOENT") return null;
		throw e;
	});
	if (!fd) return false;
	try {
		const stat = await fd.stat();
		if (
			!stat.isFile() ||
			stat.size !== id.length ||
			(await fd.readFile("utf8")) !== id
		)
			throw new Error("Invalid saved Kimi transport owner");
		return true;
	} finally {
		await fd.close();
	}
}
