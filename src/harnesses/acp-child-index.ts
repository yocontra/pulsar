import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import type { Agent } from "../types.ts";
import {
	acpChildrenIndexPath,
	acpTranscript,
	acpTranscriptPath,
} from "./acp-transcript.ts";
import { MAX_CHILDREN } from "./shared.ts";
import type { FoundSubagent, HarnessDriver } from "./types.ts";

export { MAX_CHILDREN };
export const hash = (value: string) =>
	createHash("sha256").update(value).digest("hex");
export const validId = (id: string) =>
	id.length > 0 && id.length <= 512 && !/\p{Cc}/u.test(id);
export const indexFile = (harness: string, rootId: string) =>
	acpChildrenIndexPath(acpTranscriptPath(harness, rootId));
export const logFile = (harness: string, rootId: string, key: string) =>
	`${acpTranscriptPath(harness, rootId)}.${key}.jsonl`;
export type Metadata = Omit<FoundSubagent, "file" | "direct"> & {
	cwd: string | null;
};

export async function readAcpChildren(
	harness: string,
	session: string,
): Promise<Metadata[]> {
	const file = indexFile(harness, session);
	const size = await stat(file)
		.then(({ size }) => size)
		.catch(() => 0);
	if (!size || size > 2 * 1024 * 1024) return [];
	try {
		const rows: unknown = JSON.parse(await readFile(file, "utf8"));
		if (!Array.isArray(rows)) return [];
		return rows
			.slice(0, MAX_CHILDREN)
			.filter(
				(row): row is Metadata =>
					row &&
					typeof row.sessionId === "string" &&
					validId(row.sessionId) &&
					row.sessionId !== session &&
					hash(row.sessionId) === row.key,
			);
	} catch {
		return [];
	}
}

export const managedAcpSubagentDriver: Pick<
	HarnessDriver,
	"label" | "subagents" | "transcript"
> = {
	label: "ACP",
	subagents: {
		async stamp(agent: Agent) {
			if (!agent.sessionId) return null;
			const info = await stat(indexFile(agent.harness, agent.sessionId)).catch(
				() => null,
			);
			return info?.isFile() ? String(info.mtimeMs) : null;
		},
		async list(agent: Agent): Promise<FoundSubagent[]> {
			if (!agent.sessionId) return [];
			const rows = await readAcpChildren(agent.harness, agent.sessionId);
			const byKey = new Map(rows.map((row) => [row.key, row]));
			return rows.map((row) => {
				let cwd = row.cwd;
				let parentKey = row.parentKey;
				for (
					let depth = 0;
					!cwd && parentKey && depth < MAX_CHILDREN;
					depth++
				) {
					const parent = byKey.get(parentKey);
					cwd = parent?.cwd ?? null;
					parentKey = parent?.parentKey ?? null;
				}
				return {
					...row,
					cwd,
					file: logFile(agent.harness, agent.sessionId!, row.key),
				};
			});
		},
		async transcript(_agent, sub) {
			if (!sub.file) return null;
			return {
				source: { kind: "file", path: sub.file },
				parse: acpTranscript.parse,
			};
		},
	},
};

/** Add children omitted from ACP announcements, keeping the advertised identity and controls. */
export async function listAcpAndNativeChildren(
	agent: Agent,
	listNative: (agent: Agent) => Promise<FoundSubagent[]>,
) {
	const [announced, native] = await Promise.all([
		managedAcpSubagentDriver.subagents!.list(agent),
		listNative(agent).catch(() => []),
	]);
	const keys = new Map(announced.map((child) => [child.sessionId, child.key]));
	return [
		...announced,
		...native
			.filter((child) => !keys.has(child.sessionId ?? child.key))
			.map((child) => {
				const parentKey = child.parentKey && keys.get(child.parentKey);
				return parentKey ? { ...child, parentKey } : child;
			}),
	];
}
