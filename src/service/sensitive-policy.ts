import { createHash } from "node:crypto";
import { access, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { stateDir } from "../paths.ts";
import { refuse } from "../rpc.ts";

function marker(kind: string, value: string) {
	return join(
		stateDir(),
		"protected",
		`${kind}-${createHash("sha256").update(value).digest("hex")}`,
	);
}
export async function protect(kind: "session" | "project", value: string) {
	const file = marker(kind, kind === "project" ? await realpath(value) : value);
	await mkdir(dirname(file), { recursive: true, mode: 0o700 });
	await writeFile(file, "1", { mode: 0o600 });
}
export async function unlockProject(cwd: string) {
	await rm(marker("project", await realpath(cwd)), { force: true });
}
export async function protectedId(harness: string, id: string) {
	return await exists(marker("session", JSON.stringify([harness, id])));
}
export async function protectedProject(cwd: string) {
	if (!(await exists(join(stateDir(), "protected")))) return false;
	let root = await realpath(cwd).catch(() => cwd);
	for (;;) {
		if (await exists(marker("project", root))) return true;
		if (root === dirname(root)) return false;
		root = dirname(root);
	}
}
export async function checkLaunchPolicy(
	harness: string,
	cwd: string,
	id?: string,
	sensitive = false,
) {
	if (sensitive && id && !(await protectedId(harness, id)))
		refuse(
			"forbidden",
			"Make this session sensitive before resuming it in Sensitive mode.",
		);
	if (!sensitive && id && (await protectedId(harness, id)))
		refuse(
			"forbidden",
			"This session is sensitive. Resume it in Sensitive mode.",
		);
	if ((await protectedProject(cwd)) && (!sensitive || harness !== "kiro"))
		refuse(
			"forbidden",
			"This folder is restricted. Start a sensitive Kiro session here.",
		);
}

async function exists(path: string) {
	try {
		await access(path);
		return true;
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw e;
	}
}
