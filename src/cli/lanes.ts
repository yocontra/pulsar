import {
	cliParse,
	defined,
	fail,
	loadFormat,
	style,
	withOperatorClient,
} from "./shared.ts";

export async function runLaneCommand(rest: string[]) {
	const { values, positionals } = cliParse(rest, {
		title: { type: "string" },
		goal: { type: "string" },
		room: { type: "string" },
		desc: { type: "string" },
		deps: { type: "string" },
		files: { type: "string" },
		result: { type: "string" },
		error: { type: "string" },
		lease: { type: "string" },
		json: { type: "boolean" },
		help: { type: "boolean", short: "h" },
	});
	const sub = positionals[0] ?? "list";
	if (values.help) {
		console.log(
			"usage: pulsar lane list | get <slug> | create <slug> --title <t> [--goal g] [--room r] | add <slug> --title <t> [--deps a,b] [--files x,y] | claim <slug> | done <taskId> [--result r] | fail <taskId> [--error e] | requeue <taskId> | cancel <taskId>",
		);
		return;
	}
	await withOperatorClient(async (client) => {
		const fmt = await loadFormat();
		const print = (raw: unknown, formatted: string) =>
			console.log(values.json ? JSON.stringify(raw, null, 2) : formatted);
		if (sub === "list") {
			const r = await client.call<{
				items: import("../http/wire.ts").LaneSummary[];
			}>("lanes.list", {});
			print(r.items, fmt.lanesText(r.items, style));
		} else if (sub === "get") {
			const d = await client.call<import("../http/wire.ts").LaneDetail>(
				"lanes.get",
				{ slug: positionals[1] },
			);
			print(d, fmt.laneDetailText(d, style));
		} else if (sub === "create") {
			const d = await client.call<import("../http/wire.ts").LaneDetail>(
				"lanes.create",
				{
					slug: positionals[1],
					title: values.title ?? positionals[1],
					...defined({
						goal: values.goal || undefined,
						roomSlug: values.room || undefined,
					}),
				},
			);
			print(d, fmt.laneDetailText(d, style));
		} else if (sub === "add") {
			const split = (s?: string) =>
				s ? s.split(",").filter(Boolean) : undefined;
			const d = await client.call<import("../http/wire.ts").LaneDetail>(
				"lanes.add_tasks",
				{
					slug: positionals[1],
					tasks: [
						{
							title: values.title ?? positionals.slice(2).join(" "),
							...defined({
								description: values.desc || undefined,
								deps: split(values.deps),
								files: split(values.files),
							}),
						},
					],
				},
			);
			print(d, fmt.laneDetailText(d, style));
		} else if (sub === "claim") {
			const r = await client.call<{
				task: import("../http/wire.ts").LaneTaskInfo | null;
			}>("lanes.claim", {
				slug: positionals[1],
				...defined({
					leaseSec: values.lease ? Number(values.lease) : undefined,
				}),
			});
			print(
				r.task,
				r.task
					? `Claimed ${r.task.id}: ${r.task.title}`
					: "No ready task to claim.",
			);
		} else if (
			sub === "done" ||
			sub === "fail" ||
			sub === "requeue" ||
			sub === "cancel"
		) {
			const method = sub === "done" ? "lanes.complete" : `lanes.${sub}`;
			const r = await client.call<{
				task: import("../http/wire.ts").LaneTaskInfo;
			}>(method, {
				taskId: positionals[1],
				...defined({
					result: sub === "done" ? values.result || undefined : undefined,
					error: sub === "fail" ? values.error || undefined : undefined,
				}),
			});
			print(
				r.task,
				sub === "done"
					? `Done ${r.task.id}: ${r.task.title}`
					: `${r.task.id} -> ${r.task.status}`,
			);
		} else {
			fail(`unknown lane subcommand "${sub}"`);
		}
	});
}
