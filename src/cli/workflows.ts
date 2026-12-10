import { parseArgs } from "node:util";
import { fail, loadFormat, operatorClient, style } from "./shared.ts";

export async function runWorkflowCommand(rest: string[]) {
	const { values, positionals } = parseArgs({
		args: rest,
		options: {
			args: { type: "string" },
			json: { type: "boolean" },
			help: { type: "boolean", short: "h" },
		},
		allowPositionals: true,
	});
	const sub = positionals[0] ?? "list";
	if (values.help) {
		console.log(
			'usage: pulsar workflow list | run <name> [--args \'{"key":"val"}\'] | runs [name]',
		);
		return;
	}
	const client = await operatorClient();
	const fmt = await loadFormat();
	try {
		if (sub === "list") {
			const [list, runs] = await Promise.all([
				client.call<{ items: import("../http/wire.ts").WorkflowInfo[] }>(
					"workflows.list",
					{},
				),
				client.call<{ items: import("../http/wire.ts").WorkflowRunInfo[] }>(
					"workflows.runs",
					{ limit: 10 },
				),
			]);
			console.log(
				values.json
					? JSON.stringify({ workflows: list.items, runs: runs.items }, null, 2)
					: fmt.workflowsText(list.items, runs.items, style),
			);
		} else if (sub === "run") {
			const parsedArgs = values.args
				? (JSON.parse(values.args) as Record<string, unknown>)
				: {};
			const r = await client.call<{
				run: import("../http/wire.ts").WorkflowRunInfo;
			}>("workflows.run", {
				name: positionals[1],
				args: parsedArgs,
			});
			console.log(
				values.json
					? JSON.stringify(r.run, null, 2)
					: `${r.run.name} (${r.run.id}) -> ${r.run.status} (exit ${r.run.exitCode ?? "?"})\n${r.run.stdout}${r.run.stderr}`,
			);
		} else if (sub === "runs") {
			const r = await client.call<{
				items: import("../http/wire.ts").WorkflowRunInfo[];
			}>("workflows.runs", {
				...(positionals[1] ? { name: positionals[1] } : {}),
			});
			console.log(
				values.json
					? JSON.stringify(r.items, null, 2)
					: fmt.workflowsText([], r.items, style),
			);
		} else {
			fail(`unknown workflow subcommand "${sub}"`);
		}
	} finally {
		client.close();
	}
}
