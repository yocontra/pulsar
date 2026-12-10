import {
	cliParse,
	defined,
	fail,
	loadFormat,
	style,
	withOperatorClient,
} from "./shared.ts";

export async function runScheduleCommand(rest: string[]) {
	const { values, positionals } = cliParse(rest, {
		name: { type: "string" },
		kind: { type: "string" },
		expr: { type: "string" },
		interval: { type: "string" },
		target: { type: "string" },
		prompt: { type: "string" },
		json: { type: "boolean" },
		help: { type: "boolean", short: "h" },
	});
	const sub = positionals[0] ?? "list";
	if (values.help) {
		console.log(
			"usage: pulsar schedule list | create --name <n> [--kind cron|heartbeat] [--expr '*/5 * * * *'] [--interval 60] --target <addr> --prompt <p> | pause <id> | resume <id> | trigger <id> | delete <id> | runs <id>",
		);
		return;
	}
	await withOperatorClient(async (client) => {
		const fmt = await loadFormat();
		const print = (raw: unknown, formatted: string) =>
			console.log(values.json ? JSON.stringify(raw, null, 2) : formatted);
		if (sub === "list") {
			const r = await client.call<{
				items: import("../http/wire.ts").ScheduleInfo[];
			}>("schedules.list", {});
			print(r.items, fmt.schedulesText(r.items, style));
		} else if (sub === "create") {
			const r = await client.call<{
				schedule: import("../http/wire.ts").ScheduleInfo;
			}>("schedules.create", {
				name: values.name ?? positionals[1] ?? "schedule",
				kind: values.kind === "heartbeat" ? "heartbeat" : "cron",
				...defined({
					expr: values.expr || undefined,
					intervalSec: values.interval ? Number(values.interval) : undefined,
				}),
				target: values.target ?? "",
				prompt: values.prompt ?? "",
			});
			print(r.schedule, fmt.schedulesText([r.schedule], style));
		} else if (sub === "pause" || sub === "resume") {
			const r = await client.call<{
				schedule: import("../http/wire.ts").ScheduleInfo;
			}>(`schedules.${sub}`, { id: positionals[1] });
			print(r.schedule, fmt.schedulesText([r.schedule], style));
		} else if (sub === "trigger") {
			const r = await client.call<{
				run: import("../http/wire.ts").ScheduleRunInfo;
			}>("schedules.trigger", { id: positionals[1] });
			print(r.run, fmt.scheduleRunsText(positionals[1] ?? "", [r.run], style));
		} else if (sub === "delete") {
			await client.call("schedules.delete", { id: positionals[1] });
			console.log(`Deleted ${positionals[1]}.`);
		} else if (sub === "runs") {
			const r = await client.call<{
				items: import("../http/wire.ts").ScheduleRunInfo[];
			}>("schedules.runs", { id: positionals[1] });
			print(
				r.items,
				fmt.scheduleRunsText(positionals[1] ?? "", r.items, style),
			);
		} else {
			fail(`unknown schedule subcommand "${sub}"`);
		}
	});
}
