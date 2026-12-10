import { parseArgs } from "node:util";
import { fail, loadFormat, operatorClient, style } from "./shared.ts";

export async function runLaneCommand(rest: string[]) {
	const { values, positionals } = parseArgs({
		args: rest,
		options: {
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
		},
		allowPositionals: true,
	});
	const sub = positionals[0] ?? "list";
	if (values.help) {
		console.log(
			"usage: pulsar lane list | get <slug> | create <slug> --title <t> [--goal g] [--room r] | add <slug> --title <t> [--deps a,b] [--files x,y] | claim <slug> | done <taskId> [--result r] | fail <taskId> [--error e] | requeue <taskId> | cancel <taskId>",
		);
		return;
	}
	const client = await operatorClient();
	const fmt = await loadFormat();
	try {
		if (sub === "list") {
			const r = await client.call<{
				items: import("../http/wire.ts").LaneSummary[];
			}>("lanes.list", {});
			console.log(
				values.json
					? JSON.stringify(r.items, null, 2)
					: fmt.lanesText(r.items, style),
			);
		} else if (sub === "get") {
			const d = await client.call<import("../http/wire.ts").LaneDetail>(
				"lanes.get",
				{ slug: positionals[1] },
			);
			console.log(
				values.json ? JSON.stringify(d, null, 2) : fmt.laneDetailText(d, style),
			);
		} else if (sub === "create") {
			const d = await client.call<import("../http/wire.ts").LaneDetail>(
				"lanes.create",
				{
					slug: positionals[1],
					title: values.title ?? positionals[1],
					...(values.goal ? { goal: values.goal } : {}),
					...(values.room ? { roomSlug: values.room } : {}),
				},
			);
			console.log(
				values.json ? JSON.stringify(d, null, 2) : fmt.laneDetailText(d, style),
			);
		} else if (sub === "add") {
			const d = await client.call<import("../http/wire.ts").LaneDetail>(
				"lanes.add_tasks",
				{
					slug: positionals[1],
					tasks: [
						{
							title: values.title ?? positionals.slice(2).join(" "),
							...(values.desc ? { description: values.desc } : {}),
							...(values.deps
								? { deps: values.deps.split(",").filter(Boolean) }
								: {}),
							...(values.files
								? { files: values.files.split(",").filter(Boolean) }
								: {}),
						},
					],
				},
			);
			console.log(
				values.json ? JSON.stringify(d, null, 2) : fmt.laneDetailText(d, style),
			);
		} else if (sub === "claim") {
			const r = await client.call<{
				task: import("../http/wire.ts").LaneTaskInfo | null;
			}>("lanes.claim", {
				slug: positionals[1],
				...(values.lease ? { leaseSec: Number(values.lease) } : {}),
			});
			console.log(
				values.json
					? JSON.stringify(r.task, null, 2)
					: r.task
						? `Claimed ${r.task.id}: ${r.task.title}`
						: "No ready task to claim.",
			);
		} else if (sub === "done") {
			const r = await client.call<{
				task: import("../http/wire.ts").LaneTaskInfo;
			}>("lanes.complete", {
				taskId: positionals[1],
				...(values.result ? { result: values.result } : {}),
			});
			console.log(
				values.json
					? JSON.stringify(r.task, null, 2)
					: `Done ${r.task.id}: ${r.task.title}`,
			);
		} else if (sub === "fail") {
			const r = await client.call<{
				task: import("../http/wire.ts").LaneTaskInfo;
			}>("lanes.fail", {
				taskId: positionals[1],
				...(values.error ? { error: values.error } : {}),
			});
			console.log(
				values.json
					? JSON.stringify(r.task, null, 2)
					: `${r.task.id} -> ${r.task.status}`,
			);
		} else if (sub === "requeue" || sub === "cancel") {
			const r = await client.call<{
				task: import("../http/wire.ts").LaneTaskInfo;
			}>(sub === "requeue" ? "lanes.requeue" : "lanes.cancel", {
				taskId: positionals[1],
			});
			console.log(
				values.json
					? JSON.stringify(r.task, null, 2)
					: `${r.task.id} -> ${r.task.status}`,
			);
		} else {
			fail(`unknown lane subcommand "${sub}"`);
		}
	} finally {
		client.close();
	}
}
