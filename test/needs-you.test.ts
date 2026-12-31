import { afterEach, expect, test } from "bun:test";
import { clearAskedIfDone } from "../src/service/rpc/manage.ts";
import { until } from "./helpers.ts";
import { createServiceRig } from "./http-harness.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanups.splice(0)) fn();
});

test("the needs-you reason returns to the request that is still open", async () => {
	const rig = createServiceRig({
		service: { approvals: { answerable: () => true, timeoutMs: 5000 } },
	});
	cleanups.push(rig.close);
	const { service } = rig;
	const { caller, agent } = rig.attachExtension({
		sessionId: "needs",
		harness: "claude",
	});
	const question = () =>
		service.mailbox.send(agent, {
			to: "operator",
			body: "Which storage?",
			priority: "normal",
			replyTo: null,
			expectReply: true,
			payload: {
				kind: "choices",
				title: "Storage",
				options: [{ id: "wal", label: "WAL" }],
			} as never,
		});
	const approval = (promptId: string) => {
		const gone = new AbortController();
		const done = service.approvals.request(
			{ ...caller, closed: gone.signal },
			{
				sessionId: agent.sessionId!,
				promptId,
				tool: "Bash",
				input: { command: `echo ${promptId}` },
				suggestions: [],
				cwd: agent.cwd,
				transcriptPath: null,
			},
		);
		return { close: () => gone.abort(), done };
	};
	const reason = () => service.registry.needsYou(agent.id)?.reason ?? null;

	await question();
	const first = approval("one");
	await until(() => reason() === "approval");
	first.close();
	await first.done;
	expect(service.registry.needsYou(agent.id)).toMatchObject({
		reason: "asked",
		detail: "Storage",
	});

	const second = approval("two");
	await until(() => reason() === "approval");
	await question();
	expect(reason()).toBe("asked");
	for (const r of service.hitl.list({ status: "pending" }))
		service.hitl.resolve(r.id, "dismissed", null);
	clearAskedIfDone(service, agent.id);
	expect(reason()).toBe("approval");
	second.close();
	await second.done;
	expect(reason()).toBeNull();
});
