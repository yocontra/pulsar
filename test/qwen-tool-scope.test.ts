import { expect, test } from "bun:test";
import { mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { DaemonClient } from "../src/client.ts";
import { AcpChildren } from "../src/harnesses/acp-children.ts";
import { acpToolProof } from "../src/harnesses/acp-tool-scope.ts";
import { acpTranscriptPath } from "../src/harnesses/acp-transcript.ts";
import { QwenToolScopes } from "../src/harnesses/qwen-tool-scope.ts";
import { PROTOCOL_VERSION } from "../src/types.ts";
import {
	agentClient,
	registration,
	rejectionOf,
	startDaemon,
} from "./helpers.ts";

test("Qwen hook binds invocation to actor, input, root, parent chain, and task stop", async () => {
	const h = await startDaemon();
	const scope = new QwenToolScopes(h.home, "transport");
	try {
		const env: NodeJS.ProcessEnv = {
			QWEN_CODE_SYSTEM_DEFAULTS_PATH: "/private/operator-defaults.json",
		};
		const root = "session-one";
		expect(
			await scope.start({ QWEN_CODE_SYSTEM_SETTINGS_PATH: "admin-policy" }),
		).toBe(false);
		expect(await scope.start(env)).toBe(true);
		expect(env.QWEN_CODE_SYSTEM_DEFAULTS_PATH).toBe(
			"/private/operator-defaults.json",
		);
		const cfg = JSON.parse(
			await readFile(env.QWEN_CODE_SYSTEM_SETTINGS_PATH!, "utf8"),
		).hooks.PreToolUse[0].hooks[0];
		const children = new AcpChildren("qwen", root, () => {});
		await mkdir(dirname(acpTranscriptPath("qwen", root)), { recursive: true });
		await scope.bind(root, children);
		expect(await readFile(env.QWEN_CODE_SYSTEM_SETTINGS_PATH!, "utf8")).toBe(
			"{}",
		);

		const hook = async (
			event: string,
			data: Record<string, unknown>,
			auth = true,
		) => {
			const res = await fetch(cfg.url, {
				method: "POST",
				headers: auth ? cfg.headers : {},
				body: JSON.stringify({
					session_id: root,
					hook_event_name: event,
					...data,
				}),
			});
			return res.ok ? res.json() : res.status;
		};
		const birth = async (call: string, parent?: string, background = false) => {
			await hook("PreToolUse", {
				agent_id: parent,
				tool_name: "agent",
				tool_call_id: call,
				tool_input: {
					description: "Twin",
					prompt: `Own ${call}`,
					run_in_background: background,
				},
			});
			await hook("SubagentStart", {
				agent_type: "task",
				agent_id: `task-${call}`,
			});
		};
		const child = "task-a";
		const nested = "task-n";
		const target = "task-b";
		await birth("a");
		await birth("b", undefined, true);
		await birth("n", child);
		expect(children.ownedBy(nested, child)).toBe(true);

		const args = { to: "peer", body: "exact body" };
		const issue = async (actor?: string, session_id = root) =>
			(
				(await hook("PreToolUse", {
					session_id,
					agent_id: actor,
					tool_name: "mcp__pulsar__send",
					tool_input: args,
				})) as {
					hookSpecificOutput?: { updatedInput?: { _pulsarQwen?: string } };
				}
			).hookSpecificOutput?.updatedInput?._pulsarQwen;

		expect(await hook("PreToolUse", {}, false)).toBe(403);
		expect(await issue("task-unseen")).toBeUndefined();
		expect(await issue(root)).toBeUndefined();
		expect(await issue(undefined, "other")).toBeUndefined();
		for (const actor of [undefined, child, target, nested]) {
			const id = await issue(actor);
			const proof = acpToolProof("transport", id, "send", args);
			expect(
				await scope.consume(
					id,
					acpToolProof("transport", id, "send", { ...args, body: "changed" }),
					"send",
				),
			).toBeUndefined();
			expect(await scope.consume(id, proof, "send")).toBe(actor ?? root);
			expect(await scope.consume(id, proof, "send")).toBeUndefined();
		}

		const task = {
			kind: "agent",
			id: target,
			status: "running",
			isBackgrounded: true,
			toolUseId: "b",
		};
		const cmds: Record<string, string>[] = [];
		let status: unknown = { sessionId: root, tasks: [task] };
		let ack: unknown = { cancelled: true, status: "running" };
		const req = async (m: string, p: Record<string, string>) => {
			if (m === "qwen/status/session/tasks") return status;
			expect(m).toBe("qwen/control/session/task/cancel");
			cmds.push(p);
			return ack;
		};
		expect(await scope.stop(root, req)).toBe("not-running");
		expect(await scope.stop(child, req)).toBe("not-running");
		for (const tasks of [
			[{ ...task, id: child }],
			[task, task],
			[{ ...task, toolUseId: "a" }],
			[{ ...task, kind: "shell" }],
			[{ ...task, isBackgrounded: false }],
		]) {
			status = { sessionId: root, tasks };
			expect(await scope.stop(target, req)).toBe("not-running");
		}
		status = { sessionId: "another", tasks: [task] };
		expect(await scope.stop(target, req)).toBe("unsupported");
		expect(cmds).toBeEmpty();
		status = { sessionId: root, tasks: [task] };
		expect(await scope.stop(target, req)).toBe("pending");
		ack = { cancelled: true, status: "cancelled" };
		expect(await scope.stop(target, req)).toBe("interrupted");
		expect(cmds).toEqual(
			Array(2).fill({ sessionId: root, taskKind: "agent", taskId: target }),
		);

		const prior = await issue(nested);
		await birth("a", target);
		expect(
			await scope.consume(
				prior,
				acpToolProof("transport", prior, "send", args),
				"send",
			),
		).toBeUndefined();
		expect(await issue(child)).toBeUndefined();
		expect(await issue(nested)).toBeUndefined();
		expect(await issue(target)).toBeString();
		await children.flush();
	} finally {
		scope.close();
		await h.daemon.stop();
		h.cleanup();
	}
});

test("previous Qwen workers and borrowed CLI roots cannot perform unscoped operations", async () => {
	const h = await startDaemon();
	const clients: DaemonClient[] = [];
	try {
		const reg = registration({
			harness: "qwen",
			sessionId: "old-qwen",
			meta: { acp: "1" },
			pid: process.pid,
		});
		clients.push((await agentClient(reg)).client);
		const oldMcp = new DaemonClient();
		clients.push(oldMcp);
		await oldMcp.connect(false);
		expect(
			(
				await rejectionOf(
					oldMcp.call("hello", {
						protocol: PROTOCOL_VERSION,
						registration: { ...reg, role: "mcp" },
					}),
				)
			).message,
		).toContain("scoped");
		const oldCli = await agentClient({ ...reg, role: "cli" });
		clients.push(oldCli.client);
		for (const m of ["inbox", "whoami", "set_identity", "send"])
			expect((await rejectionOf(oldCli.client.call(m, {}))).message).toContain(
				"verify",
			);
	} finally {
		for (const c of clients) c.close();
		await h.daemon.stop();
		h.cleanup();
	}
});
