import type { ScheduleInfo, ScheduleRunInfo } from "../http/wire.ts";
import { defined, fail, runCliSub, STR, style } from "./shared.ts";

const FLAGS = {
	name: STR,
	kind: STR,
	expr: STR,
	interval: STR,
	target: STR,
	prompt: STR,
};
const USAGE =
	"usage: pulsar schedule list | create --name <n> [--kind cron|heartbeat] [--expr '*/5 * * * *'] [--interval 60] --target <addr> --prompt <p> | pause <id> | resume <id> | trigger <id> | delete <id> | runs <id>";

export const runScheduleCommand = (rest: string[]) =>
	runCliSub(
		rest,
		FLAGS,
		USAGE,
		async ({ client, fmt, values: v, positionals: pos, sub, print }) => {
			if (sub === "list") {
				const r = await client.call<{ items: ScheduleInfo[] }>(
					"schedules.list",
					{},
				);
				return print(r.items, fmt.schedulesText(r.items, style));
			}
			if (sub === "create" || sub === "pause" || sub === "resume") {
				const params =
					sub === "create"
						? {
								name: v.name ?? pos[1] ?? "schedule",
								kind: v.kind === "heartbeat" ? "heartbeat" : "cron",
								...defined({
									expr: v.expr || undefined,
									intervalSec: v.interval ? Number(v.interval) : undefined,
								}),
								target: v.target ?? "",
								prompt: v.prompt ?? "",
							}
						: { id: pos[1] };
				const r = await client.call<{ schedule: ScheduleInfo }>(
					`schedules.${sub}`,
					params,
				);
				return print(r.schedule, fmt.schedulesText([r.schedule], style));
			}
			if (sub === "trigger") {
				const r = await client.call<{ run: ScheduleRunInfo }>(
					"schedules.trigger",
					{ id: pos[1] },
				);
				return print(r.run, fmt.scheduleRunsText(pos[1] ?? "", [r.run], style));
			}
			if (sub === "delete") {
				await client.call("schedules.delete", { id: pos[1] });
				return console.log(`Deleted ${pos[1]}.`);
			}
			if (sub === "runs") {
				const r = await client.call<{ items: ScheduleRunInfo[] }>(
					"schedules.runs",
					{ id: pos[1] },
				);
				return print(
					r.items,
					fmt.scheduleRunsText(pos[1] ?? "", r.items, style),
				);
			}
			fail(`unknown schedule subcommand "${sub}"`);
		},
	);
