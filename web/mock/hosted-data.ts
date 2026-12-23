import type { HostedReport } from "../../src/hosted/wire.ts";

const MIN = 60_000;

/** Hosted (cloud) tasks for the UI audit: every provider state and a long
 * title. Served only with the "hosted" feature (PULSAR_MOCK_FEATURES). */
export function hostedReport(now = Date.now()): HostedReport {
	const src = (
		machineId: string,
		state: "reachable" | "offline" = "reachable",
	) => ({
		machineId,
		state,
	});
	return {
		machines: [
			{ machineId: "studio", name: "studio", state: "reachable" },
			{ machineId: "mbp-a", name: "mbp-a", state: "reachable" },
			{ machineId: "mbp-b", name: "mbp-b", state: "offline" },
		],
		providers: [
			{
				machineId: "studio",
				provider: "copilot",
				state: "ready",
				observedAt: now - 2 * MIN,
				detail: null,
			},
			{
				machineId: "mbp-a",
				provider: "copilot",
				state: "ready",
				observedAt: now - 3 * MIN,
				detail: null,
			},
			{
				machineId: "studio",
				provider: "codex",
				state: "stale",
				observedAt: now - 95 * MIN,
				detail: "read-failed",
			},
			{
				machineId: "studio",
				provider: "cursor",
				state: "ready",
				observedAt: now - 2 * MIN,
				detail: null,
				nextCursor: "page-2",
			},
			{
				machineId: "mbp-a",
				provider: "cursor",
				state: "unavailable",
				observedAt: null,
				detail: "not-configured",
			},
		],
		tasks: [
			{
				provider: "copilot",
				id: "task-auth-1",
				title: "Rotate the refresh token on every use",
				status: "In progress",
				context: "apparish/apparish",
				url: "https://github.com/apparish/apparish/pull/412/agent-sessions/task-auth-1",
				updatedAt: now - 4 * MIN,
				sources: [src("studio"), src("mbp-a"), src("mbp-b", "offline")],
			},
			{
				provider: "copilot",
				id: "task-docs-2",
				title:
					"Update the onboarding guide for the new passkey flow and remove the screenshots of the old sign-in page that no longer exists",
				status: "Queued",
				context: "apparish/documentation-and-marketing-site",
				url: "https://github.com/apparish/documentation-and-marketing-site/pull/1187/agent-sessions/task-docs-2",
				updatedAt: now - 38 * MIN,
				sources: [src("studio")],
			},
			{
				provider: "cursor",
				id: "bc-1f2e3d4c",
				title: "Fix the flaky billing webhook test",
				status: "RUNNING",
				context: "apparish/billing",
				url: null,
				updatedAt: now - 11 * MIN,
				sources: [src("studio")],
			},
			{
				provider: "cursor",
				id: "bc-5a6b7c8d",
				title: "Add an index for the invoices list",
				status: "FINISHED",
				canFollowUp: true,
				context: "apparish/billing",
				url: null,
				updatedAt: now - 26 * 60 * MIN,
				sources: [src("studio")],
			},
			{
				provider: "codex",
				id: "task_e_68f1c2",
				title: "Investigate the slow cold start of the iOS app",
				status: "Needs review",
				context: "apparish/mobile",
				url: "https://chatgpt.com/codex/tasks/task_e_68f1c2",
				updatedAt: now - 3 * 60 * MIN,
				sources: [{ machineId: "studio", state: "stale" }],
			},
		],
	};
}
