import { gitInfoAsync } from "./git.ts";
import { acpRegistration } from "./harnesses/acp-identity.ts";
import {
	extensionHostFor,
	findHarnessAncestor,
	harnessIds,
	identFor,
	identForProcess,
} from "./harnesses/ident.ts";
import { autoTags, envTags } from "./tags.ts";
import type { Harness, Registration } from "./types.ts";

/** PULSAR_HARNESS when it names a known harness; anything else falls back to detection. */
function forcedHarness(): Harness | undefined {
	const value = process.env.PULSAR_HARNESS;
	if (!value) return undefined;
	const known = harnessIds();
	if (known.includes(value)) return value;
	// stderr only: stdout carries the MCP protocol.
	console.error(
		`pulsar: ignoring unknown PULSAR_HARNESS "${value}" (expected one of ${known.join(", ")})`,
	);
	return undefined;
}

/**
 * Works out who this MCP server (or extension) is serving: the harness, its
 * session id and folder. Runs once at start.
 */
export async function detectRegistration(
	role: Registration["role"],
): Promise<Registration> {
	const managed = await acpRegistration(role);
	if (managed) return managed;
	const cwd = process.cwd();
	const earlyGit = gitInfoAsync(cwd, { lane: "user" });
	const forced = forcedHarness();
	const argv = process.argv.join(" ");
	const ancestor =
		role === "extension"
			? {
					harness:
						forced ??
						identForProcess(argv)?.id ??
						extensionHostFor(argv)?.id ??
						"unknown",
					pid: process.pid,
				}
			: await findHarnessAncestor(process.pid);
	const harness: Harness =
		forced ?? ancestor?.harness ?? (role === "cli" ? "cli" : "unknown");
	const pid = ancestor?.pid ?? null;
	const meta: Record<string, string> = {};
	if (ancestor && "host" in ancestor && typeof ancestor.host === "string")
		meta.host = ancestor.host;
	let sessionId: string | null = process.env.PULSAR_SESSION_ID ?? null;
	let name: string | undefined;
	let sessionCwd: string | null = cwd;

	const found = await identFor(harness)?.identify?.({
		pid,
		cwd,
		sessionId,
		env: process.env,
	});
	if (found?.sessionId !== undefined) sessionId = found.sessionId;
	if (found?.cwd !== undefined) sessionCwd = found.cwd;
	Object.assign(meta, found?.meta);
	if (process.env.PULSAR_NAME) name = process.env.PULSAR_NAME;

	const git =
		sessionCwd === cwd
			? await earlyGit
			: await gitInfoAsync(sessionCwd, { lane: "user" });
	return {
		harness,
		sessionId,
		pid,
		cwd: sessionCwd,
		project: git.project,
		branch: git.branch,
		tags: [...autoTags(harness, git), ...envTags()],
		...(name ? { name } : {}),
		meta,
		role,
	};
}
