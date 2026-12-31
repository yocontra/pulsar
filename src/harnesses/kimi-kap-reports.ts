import { lstat, realpath } from "node:fs/promises";
import { join } from "node:path";
import type { KimiKapClient } from "./kimi-kap-client.ts";
import {
	KIMI_CHILD,
	KIMI_SESSION,
	kimiUsageDir,
	readKimiAgents,
} from "./kimi-state.ts";

type Client = Pick<KimiKapClient, "request">;
const PAGE_SIZE = 12;
const MAX_PAGES = 8;
const MAX_TASKS = 100;
const WORKSPACE =
	/^(?:wd_[a-z0-9._-]+_[0-9a-f]{12}|wm_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/;
const USAGE = [
	"input_other",
	"input_cache_read",
	"input_cache_creation",
	"output",
] as const;
type UsageKey = (typeof USAGE)[number];
type Turn = {
	ordinal?: number;
	kind?: string;
	status?: string;
	outcome?: string;
	continuation?: string;
	usage?: Partial<Record<UsageKey, unknown>>;
};
type Page = { turns?: Turn[]; has_more?: boolean };

export function sessionPath(id: string) {
	if (!KIMI_SESSION.test(id)) throw new Error("Invalid Kimi session ID");
	return `/api/v1/sessions/${id}`;
}

function turnPath(id: string, agent: string) {
	if (agent !== "main" && !KIMI_CHILD.test(agent))
		throw new Error("Invalid Kimi agent ID");
	return `${sessionPath(id)}/agents/${agent}/turns`;
}

async function roster(client: Client, rootId: string) {
	const session = await client.request<{ id?: string; workspace_id?: string }>(
		"GET",
		sessionPath(rootId),
	);
	if (
		session.id !== rootId ||
		!session.workspace_id ||
		!WORKSPACE.test(session.workspace_id)
	)
		throw new Error("Kimi did not confirm the exact local session");
	const workspace = join(kimiUsageDir(), session.workspace_id);
	const directory = join(workspace, rootId);
	try {
		const [root, info, actual] = await Promise.all([
			realpath(kimiUsageDir()),
			lstat(directory),
			realpath(directory),
		]);
		if (
			!info.isDirectory() ||
			actual !== join(root, session.workspace_id, rootId)
		)
			throw new Error("Kimi task roster is outside the session folder");
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT")
			return new Map<string, { parentAgentId: string; profileName?: string }>();
		throw error;
	}
	return readKimiAgents(directory, rootId);
}

function counter(value: unknown) {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
		? value
		: null;
}

export async function kimiKapUsage(
	client: Client,
	rootId: string,
	agent: string,
) {
	const path = turnPath(rootId, agent);
	if (agent !== "main" && !(await roster(client, rootId)).has(agent))
		throw new Error("Kimi did not verify this child for the session");
	const totals = {
		input_other: 0,
		input_cache_read: 0,
		input_cache_creation: 0,
		output: 0,
	};
	let counted = 0;
	let reviewed = 0;
	let partial = false;
	let before: number | null = null;
	const seen = new Set<number>();
	for (let page = 0; page < MAX_PAGES; page++) {
		const result = await client.request<Page>(
			"GET",
			`${path}?page_size=${PAGE_SIZE}${before === null ? "" : `&before_ordinal=${before}`}`,
		);
		if (!Array.isArray(result.turns) || typeof result.has_more !== "boolean")
			throw new Error("Kimi did not return a valid usage page");
		let earliest = Number.POSITIVE_INFINITY;
		for (const turn of result.turns) {
			const ordinal = counter(turn?.ordinal);
			if (
				ordinal === null ||
				(before !== null && ordinal >= before) ||
				seen.has(ordinal)
			)
				continue;
			earliest = Math.min(earliest, ordinal);
			seen.add(ordinal);
			if (turn.kind !== "agent" || turn.status !== "ended") continue;
			reviewed++;
			const usage = turn.usage;
			const input = counter(usage?.input_other);
			const output = counter(usage?.output);
			const reads = counter(usage?.input_cache_read ?? 0);
			const writes = counter(usage?.input_cache_creation ?? 0);
			if (
				input === null ||
				output === null ||
				reads === null ||
				writes === null
			)
				continue;
			totals.input_other += input;
			totals.output += output;
			totals.input_cache_read += reads;
			totals.input_cache_creation += writes;
			counted++;
		}
		partial = result.has_more;
		if (!partial || !Number.isFinite(earliest)) break;
		before = earliest;
	}
	if (!counted) return `No token totals reported for ${agent}.`;
	return [
		`Usage for ${agent} · ${counted} of ${reviewed} settled turns with reported tokens${partial ? " (recent history only)" : ""}`,
		`Uncached input: ${totals.input_other}`,
		`Cache reads: ${totals.input_cache_read}`,
		`Cache writes: ${totals.input_cache_creation}`,
		`Output: ${totals.output}`,
	].join("\n");
}

export async function kimiKapTasks(
	client: Client,
	rootId: string,
	agent: string,
) {
	turnPath(rootId, agent);
	const agents = await roster(client, rootId);
	if (agent !== "main" && !agents.has(agent))
		throw new Error("Kimi did not verify this child for the session");
	const children = [...agents].filter(
		([, child]) => child.parentAgentId === agent,
	);
	if (!children.length) return `No saved child tasks for ${agent}.`;
	const rows: string[] = [`Saved child tasks for ${agent}`];
	for (const [id, row] of children.slice(0, MAX_TASKS)) {
		const page = await client
			.request<Page>("GET", `${turnPath(rootId, id)}?page_size=1`)
			.catch(() => null);
		const latest = page?.turns?.[0];
		const status =
			latest?.kind !== "agent"
				? "Unknown"
				: latest.status === "running"
					? "Running"
					: latest.outcome === "completed"
						? "Completed"
						: latest.outcome === "interrupted"
							? "Interrupted"
							: latest.outcome === "failed"
								? "Failed"
								: "Unknown";
		const name = row.profileName?.replace(/[\p{Cc}\p{Cf}]/gu, " ").trim();
		rows.push(`${id}${name && name !== id ? ` (${name})` : ""} — ${status}`);
	}
	if (children.length > MAX_TASKS)
		rows.push(`Showing ${MAX_TASKS} of ${children.length} children.`);
	return rows.join("\n");
}
