import type { WorkflowInfo, WorkflowRunInfo } from "../http/wire.ts";
import { defined, fail, runCliSub, STR, style } from "./shared.ts";

const USAGE =
	'usage: pulsar workflow list | run <name> [--args \'{"key":"val"}\'] | runs [name]';

export const runWorkflowCommand = (rest: string[]) =>
	runCliSub(
		rest,
		{ args: STR },
		USAGE,
		async ({ client, fmt, values: v, positionals: pos, sub, print }) => {
			if (sub === "list") {
				const [list, runs] = await Promise.all([
					client.call<{ items: WorkflowInfo[] }>("workflows.list", {}),
					client.call<{ items: WorkflowRunInfo[] }>("workflows.runs", {
						limit: 10,
					}),
				]);
				return print(
					{ workflows: list.items, runs: runs.items },
					fmt.workflowsText(list.items, runs.items, style),
				);
			}
			if (sub === "run") {
				const args = v.args
					? (JSON.parse(v.args) as Record<string, unknown>)
					: {};
				const r = await client.call<{ run: WorkflowRunInfo }>("workflows.run", {
					name: pos[1],
					args,
				});
				const txt = `${r.run.name} (${r.run.id}) -> ${r.run.status} (exit ${r.run.exitCode ?? "?"})\n${r.run.stdout}${r.run.stderr}`;
				return print(r.run, txt);
			}
			if (sub === "runs") {
				const r = await client.call<{ items: WorkflowRunInfo[] }>(
					"workflows.runs",
					defined({ name: pos[1] }),
				);
				return print(r.items, fmt.workflowsText([], r.items, style));
			}
			fail(`unknown workflow subcommand "${sub}"`);
		},
	);
