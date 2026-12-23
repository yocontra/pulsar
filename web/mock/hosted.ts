import type { Hono } from "hono";
import type { HostedPage, HostedTaskDetail } from "../../src/hosted/wire.ts";
import { hostedReport } from "./hosted-data.ts";
import { has, notFound } from "./http.ts";

const MIN = 60_000;

export function mountHostedRoutes(app: Hono) {
	if (!has("hosted")) return;
	app.get("/hosted", (c) => c.json(hostedReport()));
	app.get("/hosted/:provider/older", (c) =>
		c.json({
			state: "ready",
			tasks: [
				{
					id: "bc-9e8d7c6b",
					title: "Remove the unused feature flags",
					status: "FINISHED",
					canFollowUp: true,
					context: "apparish/apparish",
					url: null,
					updatedAt: Date.now() - 3 * 24 * 60 * MIN,
				},
			],
		} satisfies HostedPage),
	);
	app.get("/hosted/:provider/tasks/:id", (c) => {
		const { provider, id } = c.req.param();
		const task = hostedReport().tasks.find(
			(t) => t.provider === provider && t.id === id,
		);
		if (!task) throw notFound(`no hosted task ${id}`);
		const machineId = c.req.query("machine") ?? task.sources[0]!.machineId;
		const { sources: _sources, provider: _provider, ...rest } = task;
		return c.json(
			(task.sources.find((s) => s.machineId === machineId)?.state === "offline"
				? {
						state: "unavailable",
						provider: task.provider,
						id,
						machineId,
						reason: "source-unreachable",
					}
				: {
						state: "ready",
						provider: task.provider,
						id,
						machineId,
						detail:
							task.provider === "cursor"
								? { kind: "task", task: rest }
								: {
										kind: "text",
										text: `${task.title}\n\nStatus: ${task.status}\nRepository: ${task.context}\n\nThe agent changed 4 files and opened a draft pull request.`,
									},
					}) satisfies HostedTaskDetail,
		);
	});
}
