import { parseArgs } from "node:util";
import { fail, loadFormat, operatorClient, style } from "./shared.ts";

export async function runScheduleCommand(rest: string[]) {
	const { values, positionals } = parseArgs({
		args: rest,
		options: {
			name: { type: "string" },
			kind: { type: "string" },
			expr: { type: "string" },
			interval: { type: "string" },
			target: { type: "string" },
			prompt: { type: "string" },
			json: { type: "boolean" },
			help: { type: "boolean", short: "h" },
		},
		allowPositionals: true,
	});
	const sub = positionals[0] ?? "list";
	if (values.help) {
		console.log(
			"usage: pulsar schedule list | create --name <n> [--kind cron|heartbeat] [--expr '*/5 * * * *'] [--interval 60] --target <addr> --prompt <p> | pause <id> | resume <id> | trigger <id> | delete <id> | runs <id>",
		);
		return;
	}
	const client = await operatorClient();
	const fmt = await loadFormat();
	try {
		if (sub === "list") {
			const r = await client.call<{
				items: import("../http/wire.ts").ScheduleInfo[];
			}>("schedules.list", {});
			console.log(
				values.json
					? JSON.stringify(r.items, null, 2)
					: fmt.schedulesText(r.items, style),
			);
		} else if (sub === "create") {
			const r = await client.call<{
				schedule: import("../http/wire.ts").ScheduleInfo;
			}>("schedules.create", {
				name: values.name ?? positionals[1] ?? "schedule",
				kind: values.kind === "heartbeat" ? "heartbeat" : "cron",
				...(values.expr ? { expr: values.expr } : {}),
				...(values.interval ? { intervalSec: Number(values.interval) } : {}),
				target: values.target ?? "",
				prompt: values.prompt ?? "",
			});
			console.log(
				values.json
					? JSON.stringify(r.schedule, null, 2)
					: fmt.schedulesText([r.schedule], style),
			);
		} else if (sub === "pause" || sub === "resume") {
			const r = await client.call<{
				schedule: import("../http/wire.ts").ScheduleInfo;
			}>(sub === "pause" ? "schedules.pause" : "schedules.resume", {
				id: positionals[1],
			});
			console.log(
				values.json
					? JSON.stringify(r.schedule, null, 2)
					: fmt.schedulesText([r.schedule], style),
			);
		} else if (sub === "trigger") {
			const r = await client.call<{
				run: import("../http/wire.ts").ScheduleRunInfo;
			}>("schedules.trigger", { id: positionals[1] });
			console.log(
				values.json
					? JSON.stringify(r.run, null, 2)
					: fmt.scheduleRunsText(positionals[1] ?? "", [r.run], style),
			);
		} else if (sub === "delete") {
			await client.call("schedules.delete", { id: positionals[1] });
			console.log(`Deleted ${positionals[1]}.`);
		} else if (sub === "runs") {
			const r = await client.call<{
				items: import("../http/wire.ts").ScheduleRunInfo[];
			}>("schedules.runs", { id: positionals[1] });
			console.log(
				values.json
					? JSON.stringify(r.items, null, 2)
					: fmt.scheduleRunsText(positionals[1] ?? "", r.items, style),
			);
		} else {
			fail(`unknown schedule subcommand "${sub}"`);
		}
	} finally {
		client.close();
	}
}
