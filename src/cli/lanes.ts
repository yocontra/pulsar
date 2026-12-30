import type { LaneDetail, LaneSummary, LaneTaskInfo } from "../http/wire.ts";
import { defined, failUsage, runCliSub, STR, style } from "./shared.ts";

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
	epoch: STR,
	token: STR,
};
export const runLaneCommand = (rest: string[]) => {
	if (rest[0] === "run") {
		return import("./lane.ts").then(async ({ runLaneRun }) => {
			process.exitCode = await runLaneRun(rest.slice(1));
		});
	}
	return runCliSub(
		rest,
		FLAGS,
		"lane",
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
						epoch: v.epoch ? Number(v.epoch) : undefined,
						token: v.token || undefined,
					}),
				});
				const txt =
					sub === "done"
						? `Done ${r.task.id}: ${r.task.title}`
						: `${r.task.id} -> ${r.task.status}`;
				return print(r.task, txt);
			}
			failUsage("lane", `unknown lane command "${sub}"`);
		},
	);
};
