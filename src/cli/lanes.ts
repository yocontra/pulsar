import type { LaneDetail, LaneSummary, LaneTaskInfo } from "../http/wire.ts";
import { defined, fail, runCliSub, STR, style } from "./shared.ts";

const FLAGS = {
	title: STR,
	goal: STR,
	room: STR,
	desc: STR,
	deps: STR,
	files: STR,
	result: STR,
	error: STR,
	lease: STR,
};
const USAGE =
	"usage: pulsar lane list | get <slug> | create <slug> --title <t> [--goal g] [--room r] | add <slug> --title <t> [--deps a,b] [--files x,y] | claim <slug> | done <taskId> [--result r] | fail <taskId> [--error e] | requeue <taskId> | cancel <taskId>";

export const runLaneCommand = (rest: string[]) =>
	runCliSub(
		rest,
		FLAGS,
		USAGE,
		async ({ client, fmt, values: v, positionals: pos, sub, print }) => {
			if (sub === "list") {
				const r = await client.call<{ items: LaneSummary[] }>("lanes.list", {});
				return print(r.items, fmt.lanesText(r.items, style));
			}
			if (sub === "get" || sub === "create" || sub === "add") {
				const split = (s?: string) =>
					s ? s.split(",").filter(Boolean) : undefined;
				const method = sub === "add" ? "lanes.add_tasks" : `lanes.${sub}`;
				const params =
					sub === "get"
						? { slug: pos[1] }
						: sub === "create"
							? {
									slug: pos[1],
									title: v.title ?? pos[1],
									...defined({
										goal: v.goal || undefined,
										roomSlug: v.room || undefined,
									}),
								}
							: {
									slug: pos[1],
									tasks: [
										{
											title: v.title ?? pos.slice(2).join(" "),
											...defined({
												description: v.desc || undefined,
												deps: split(v.deps),
												files: split(v.files),
											}),
										},
									],
								};
				const d = await client.call<LaneDetail>(method, params);
				return print(d, fmt.laneDetailText(d, style));
			}
			if (sub === "claim") {
				const r = await client.call<{ task: LaneTaskInfo | null }>(
					"lanes.claim",
					{
						slug: pos[1],
						...defined({ leaseSec: v.lease ? Number(v.lease) : undefined }),
					},
				);
				return print(
					r.task,
					r.task
						? `Claimed ${r.task.id}: ${r.task.title}`
						: "No ready task to claim.",
				);
			}
			if (
				sub === "done" ||
				sub === "fail" ||
				sub === "requeue" ||
				sub === "cancel"
			) {
				const method = sub === "done" ? "lanes.complete" : `lanes.${sub}`;
				const r = await client.call<{ task: LaneTaskInfo }>(method, {
					taskId: pos[1],
					...defined({
						result: sub === "done" ? v.result || undefined : undefined,
						error: sub === "fail" ? v.error || undefined : undefined,
					}),
				});
				const txt =
					sub === "done"
						? `Done ${r.task.id}: ${r.task.title}`
						: `${r.task.id} -> ${r.task.status}`;
				return print(r.task, txt);
			}
			fail(`unknown lane subcommand "${sub}"`);
		},
	);
