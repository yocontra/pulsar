import type * as W from "../../src/http/wire.ts";
import { agents, BLOCKS, FIX, type MockAgent, NOW0 } from "./data.ts";
import { logFor } from "./transcript.ts";

const subs = new Map<string, W.SubagentRow[]>();
const logs = new Map<string, W.TranscriptEvent[]>();
const note = (harness: string, parent: string, child: string, done: boolean) =>
	harness === "opencode" && !done
		? {
				mode: "direct" as const,
				note: "Goes straight into this subagent's own OpenCode session.",
			}
		: {
				mode: "parent" as const,
				note: `${child} cannot receive a direct message now. Send via parent delivers it to ${parent}, with ${child} named in the message.`,
			};

const make = (
	parent: MockAgent,
	key: string,
	o: Partial<W.SubagentRow> & Pick<W.SubagentRow, "name" | "state" | "kind">,
): W.SubagentRow => ({
	id: `${parent.id}/sub:${key}`,
	parentId: parent.id,
	harness: parent.harness,
	color: null,
	agentType: null,
	description: null,
	startedAt: NOW0 - 10 * 60_000,
	updatedAt: NOW0 - 30_000,
	finishedAt: null,
	callId: null,
	parentSubId: null,
	hasTranscript: true,
	messaging: note(parent.harness, parent.name, o.name, o.state === "done"),
	...o,
});

function log(id: string, task: string, reply: string, done: boolean) {
	const t = NOW0 - 9 * 60_000;
	logs.set(id, [
		{ id: `${id}#u`, ts: t, role: "user", kind: "text", text: task },
		{
			id: `${id}#c`,
			ts: t + 2000,
			role: "assistant",
			kind: "tool_call",
			text: "",
			tool: {
				name: "Grep",
				callId: `${id}-grep`,
				input: { pattern: "refresh\\(" },
				summary: "Searched refresh\\(",
				done: true,
			},
		},
		{
			id: `${id}#r`,
			ts: t + 3000,
			role: "tool",
			kind: "tool_result",
			text: "src/auth/session.ts\nsrc/api.ts\nsrc/middleware.ts",
			tool: { name: "Grep", callId: `${id}-grep`, summary: "3 files" },
		},
		...(done
			? [
					{
						id: `${id}#a`,
						ts: t + 5000,
						role: "assistant" as const,
						kind: "text" as const,
						text: reply,
					},
				]
			: []),
	]);
}

const taskCall = (a: MockAgent, back = 0, tool = "Task") =>
	logFor(a)
		.events.filter((e) => e.kind === "tool_call" && e.tool?.name === tool)
		.map((e) => e.tool!.callId)
		.at(-1 - back) ?? null;

let seeded = false;
function ensure() {
	if (seeded) return;
	seeded = true;
	const auth = FIX.auth;
	const authSpecs = JSON.parse(
		`[["a1explore",{"name":"Find other refresh callers","canReadChanges":true,"kind":"task","agentType":"Explore","state":"running","start":-90000,"upd":-5000},"List every caller of refresh().","",0],["a2fix",{"name":"Write the regression test","kind":"task","agentType":"general-purpose","state":"done","start":-1200000,"upd":-720000,"fin":-720000},"Write a regression test for the refresh race.","Added \`session.test.ts\`: two concurrent refreshes now share one request. See the [session interface](./src/auth/session.ts).",1],["a3nested",{"name":"Check the test runner flags","kind":"task","agentType":"Explore","state":"done","start":-1080000,"upd":-900000,"fin":-900000,"parentSubId":"${auth.id}/sub:a2fix"},"Which flags does the test runner take?","\`--rerun-each\` and \`--timeout\`."],["a4mate",{"name":"reviewer","kind":"teammate","agentType":"general-purpose","description":"Review the refresh fix","state":"idle","start":-2400000,"upd":-360000},"Review the refresh fix.","Waiting for the next task."]]`,
	) as [string, Record<string, unknown>, string, string, number?][];
	subs.set(
		auth.id,
		authSpecs.map(([k, o, task, reply, back]) => {
			const { start, upd, fin, ...rest } = o as Record<string, unknown>;
			const row = make(auth, k, {
				...(rest as Pick<W.SubagentRow, "name" | "state" | "kind">),
				startedAt: NOW0 + (start as number),
				updatedAt: NOW0 + (upd as number),
				...(fin !== undefined ? { finishedAt: NOW0 + (fin as number) } : {}),
				...(back !== undefined ? { callId: taskCall(auth, back) } : {}),
			});
			log(row.id, task, reply, !!reply);
			return row;
		}),
	);
	const named: (Pick<W.SubagentRow, "name" | "kind" | "color"> &
		Partial<Pick<W.SubagentRow, "agentType" | "callId">>)[] = [
		{ name: "parser", kind: "teammate", color: "blue" },
		{ name: "docs", kind: "teammate", color: "green" },
		{ name: "tester", kind: "teammate", color: "red" },
		{ name: "planner", kind: "teammate", color: "purple" },
		{ name: "reviewer", kind: "teammate", color: null },
		{
			name: "Find other refresh callers",
			kind: "task",
			color: null,
			agentType: "Explore",
			callId: taskCall(BLOCKS, 0, "Agent"),
		},
	];
	subs.set(
		BLOCKS.id,
		Array.from({ length: 30 }, (_, i) =>
			make(BLOCKS, `amate${i}`, {
				name: `stopped-mate-${i + 1}`,
				kind: "teammate",
				agentType: "general-purpose",
				state: "done",
				startedAt: NOW0 - (22 - i * 0.5) * 3_600_000,
				updatedAt: NOW0 - (20 - i * 0.5) * 3_600_000,
				finishedAt: NOW0 - (20 - i * 0.5) * 3_600_000,
				...named[29 - i],
			}),
		),
	);
	const oc = agents.find(
		(a) =>
			a.harness === "opencode" &&
			a.machine === "studio" &&
			a.status !== "offline",
	);
	if (oc) {
		const kid = Object.assign(
			make(oc, "ses_mockkid", {
				name: "explore the repo",
				kind: "session",
				agentType: "explore",
				state: "running",
				canSteer: true,
				hasTranscript: true,
			}),
			{ canCommands: true, canReadChanges: true, cwd: "/work/child-checkout" },
		);
		subs.set(oc.id, [kid]);
		log(kid.id, "Explore the repository.", "Found the entry point.", true);
	}
}

export function subagentCounts(agentId: string): W.SubagentCounts | undefined {
	ensure();
	const list = subs.get(agentId);
	return list?.length
		? {
				total: list.length,
				running: list.filter((s) => s.state === "running").length,
				done: list.filter((s) => s.state === "done").length,
			}
		: undefined;
}
export function subagentList(agentId: string): W.SubagentList | null {
	ensure();
	const items = subs.get(agentId);
	return items
		? {
				agentId,
				items,
				total: items.length,
				running: items.filter((s) => s.state === "running").length,
			}
		: null;
}
export function subagentById(id: string): W.SubagentRow | undefined {
	ensure();
	const at = id.lastIndexOf("/sub:");
	return at > 0
		? subs.get(id.slice(0, at))?.find((s) => s.id === id)
		: undefined;
}
export function subagentTranscript(id: string) {
	ensure();
	const sub = subagentById(id);
	if (!sub) return null;
	return sub.hasTranscript
		? { events: logs.get(id) ?? [], cursor: null, available: true }
		: {
				events: [],
				cursor: null,
				available: false,
				missing: "unsupported" as const,
			};
}
export const forParentBody = (sub: W.SubagentRow, body: string) =>
	`For your subagent "${sub.name}" (${sub.id.slice(sub.id.lastIndexOf("/sub:") + 5)}): ${body}`;
