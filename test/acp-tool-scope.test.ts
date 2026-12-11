import { expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import type { DaemonClient } from "../src/client.ts";
import { AcpChildren } from "../src/harnesses/acp-children.ts";
import {
	AcpToolScopes,
	acpToolProof,
	antigravityToolClaim,
} from "../src/harnesses/acp-tool-scope.ts";
import { acpTranscriptPath } from "../src/harnesses/acp-transcript.ts";
import type { Message } from "../src/types.ts";
import {
	agentClient,
	registration,
	rejectionOf,
	startDaemon,
	until,
} from "./helpers.ts";

test("AcpToolScopes & antigravityToolClaim enforce single-use session/root/op/secret binding", () => {
	const key = "private",
		scopes = new AcpToolScopes(key),
		args = { body: "hello", to: "sibling" },
		obs = (
			s: string,
			id: string,
			status: "in_progress" | "completed" = "in_progress",
		) =>
			scopes.observe(
				s,
				status === "completed"
					? { sessionUpdate: "tool_call_update", toolCallId: id, status }
					: {
							sessionUpdate: "tool_call",
							toolCallId: id,
							title: "send",
							name: "mcp__pulsar__send",
							status,
							rawInput: args,
						},
			);
	obs("child", "tool-a");
	obs("root", "tool-b");
	obs("sibling", "tool-c");
	obs("child", "tool-b");
	obs("sibling", "tool-c", "completed");
	const signed = acpToolProof(key, "tool-a", "send", {
		to: "sibling",
		body: "hello",
	});
	expect([
		scopes.consume("tool-b", signed, "send"),
		scopes.consume("tool-a", signed, "inbox"),
		scopes.consume(
			"tool-a",
			acpToolProof("other", "tool-a", "send", args),
			"send",
		),
		scopes.consume(
			"tool-a",
			acpToolProof(key, "tool-a", "send", { ...args, to: "root" }),
			"send",
		),
		scopes.consume("tool-b", acpToolProof(key, "tool-b", "send", args), "send"),
		scopes.consume("tool-c", acpToolProof(key, "tool-c", "send", args), "send"),
		scopes.consume(undefined, undefined, "send"),
		scopes.consume("tool-a", signed, "send"),
		scopes.consume("tool-a", signed, "send"),
	]).toEqual([
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		"child",
		undefined,
	]);

	const [root, child, other] = [
			crypto.randomUUID(),
			crypto.randomUUID(),
			crypto.randomUUID(),
		],
		meta = {
			"antigravity.google/conversation_id": child,
			"antigravity.google/root_conversation_id": root,
		},
		sc2 = new AcpToolScopes("key"),
		claim = antigravityToolClaim("key", root, meta, "send")!,
		expired = `${child}_${(Date.now() - 60_000).toString(36)}_${crypto.randomUUID()}`;
	expect([
		antigravityToolClaim("key", root, {}, "send"),
		antigravityToolClaim("key", other, meta, "send"),
		new AcpToolScopes("another").consumeHostClaim(
			root,
			claim.callId,
			claim.proof,
			"send",
		),
		sc2.consumeHostClaim(other, claim.callId, claim.proof, "send"),
		sc2.consumeHostClaim(
			root,
			claim.callId.replace(child, other),
			claim.proof,
			"send",
		),
		sc2.consumeHostClaim(root, claim.callId, claim.proof, "inbox"),
		sc2.consumeHostClaim(
			root,
			expired,
			acpToolProof("key", expired, "send", { root }),
			"send",
		),
		sc2.consumeHostClaim(root, claim.callId, claim.proof, "send"),
		sc2.consumeHostClaim(root, claim.callId, claim.proof, "send"),
	]).toEqual([
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		child,
		undefined,
	]);
});

test("owning ACP connection binds child inbox & isolates sibling/root/disconnect", async () => {
	const isolated = await startDaemon(),
		clients: DaemonClient[] = [];
	try {
		const reg = registration({
				harness: "claude",
				sessionId: "scope-root",
				pid: process.pid,
				meta: { acp: "1", acpToolScope: "1" },
			}),
			host = await agentClient(reg),
			scopes = new AcpToolScopes("transport-key");
		clients.push(host.client);
		host.client.on("control", (raw) => {
			const r = raw as {
					requestId: string;
					callId: string;
					proof: string;
					tool: string;
				},
				sessionId = scopes.consume(r.callId, r.proof, r.tool);
			void host.client.call("control_result", {
				requestId: r.requestId,
				result: sessionId ? "ok" : "unsupported",
				sessionId,
			});
		});
		const children = new AcpChildren("claude", reg.sessionId!, () => {});
		await mkdir(dirname(acpTranscriptPath("claude", reg.sessionId!)), {
			recursive: true,
		});
		for (const sessionId of ["first", "second"])
			children.update(
				reg.sessionId!,
				{
					sessionUpdate: "subagent_update",
					sessionId,
					title: sessionId,
					state: { state: "running" },
				},
				() => {},
			);
		await children.flush();
		await isolated.daemon.service.subagents.refresh(host.agent.id);
		const rows = async () =>
				(await isolated.daemon.service.subagents.list(host.agent.id)).items,
			before = await rows(),
			[first, second] = [
				before.find((r) => r.name === "first")!,
				before.find((r) => r.name === "second")!,
			],
			caller = async () => {
				const { client } = await agentClient({ ...reg, role: "cli" });
				clients.push(client);
				return client;
			},
			issue = (session: string, callId: string, tool: string, args: object) => {
				scopes.observe(session, {
					sessionUpdate: "tool_call",
					name: `mcp__pulsar__${tool}`,
					title: tool,
					rawInput: args,
					toolCallId: callId,
					status: "pending",
				});
				return {
					callId,
					tool,
					proof: acpToolProof("transport-key", callId, tool, args),
				};
			},
			bind = async (
				session: string,
				id: string,
				tool: string,
				args: object,
			) => {
				const client = await caller(),
					res = await client.call<{
						agent: { capabilities?: { inbox?: boolean } };
					}>("acp.tool.bind", issue(session, id, tool, args));
				expect(
					(session !== reg.sessionId
						? res.agent.capabilities
						: isolated.daemon.service.registry.view(
								isolated.daemon.service.registry.get(host.agent.id)!,
							).capabilities
					)?.inbox,
				).toBeTrue();
				return client;
			};

		const readFirst = await bind("first", "initial", "inbox", {});
		expect(await readFirst.call("inbox")).toMatchObject({ messages: [] });
		await rejectionOf(
			readFirst.call("send", { to: `agent:${second.id}`, body: "denied" }),
		);
		await until(
			async () =>
				(await rows()).find((r) => r.id === first.id)?.messaging.mode ===
				"direct",
		);
		expect((await rows()).find((r) => r.id === second.id)?.messaging.mode).toBe(
			"parent",
		);

		const payload = { to: `agent:${first.id}`, body: "private message" },
			send = await bind("second", "send-1", "send", payload),
			{ message } = await send.call<{ message: Message }>("send", payload);
		expect([message.fromId, message.to]).toEqual([
			second.id,
			`agent:${first.id}`,
		]);
		await rejectionOf(send.call("send", payload));
		const inspect = await bind("first", "inbox-1", "inbox", {});
		expect(await inspect.call("inbox")).toMatchObject({
			messages: [{ body: "private message" }],
		});
		expect(
			await (await bind(reg.sessionId!, "root-1", "inbox", {})).call("inbox"),
		).toMatchObject({ messages: [] });

		const invalid = await caller();
		await rejectionOf(
			invalid.call(
				"acp.tool.bind",
				issue("undeclared", "foreign-id", "inbox", {}),
			),
		);
		await rejectionOf(
			invalid.call("acp.tool.bind", {
				proof: acpToolProof("transport-key", "send-1", "send", payload),
				tool: "send",
				callId: "send-1",
			}),
		);
		host.client.close();
		await until(
			() => !isolated.daemon.service.sessions.extensionFor(host.agent.id),
		);
		await rejectionOf(inspect.call("inbox"));
	} finally {
		for (const c of clients) c.close();
		await isolated.daemon.stop();
		isolated.cleanup();
	}
});

test("managed Antigravity lists native children and binds direct inbox on verified tool", async () => {
	const isolated = await startDaemon(),
		previousHome = process.env.HOME;
	process.env.HOME = isolated.home;
	const { DatabaseSync } = await import("node:sqlite"),
		{ antigravityConversations } = await import(
			"../src/harnesses/antigravity-ident.ts"
		),
		dir = dirname(antigravityConversations());
	await mkdir(dir, { recursive: true });
	const db = new DatabaseSync(`${dir}/conversation_summaries.db`),
		clients: DaemonClient[] = [];
	try {
		const [root, child, other] = [
			crypto.randomUUID(),
			crypto.randomUUID(),
			crypto.randomUUID(),
		];
		db.exec(
			"CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY,parent_conversation_id TEXT,title TEXT,last_modified_time TEXT,status TEXT,killed INTEGER)",
		);
		const insert = db.prepare(
			"INSERT INTO conversation_summaries VALUES (?,?,'Worker',?,'CASCADE_RUN_STATUS_BUSY',0)",
		);
		insert.run(other, crypto.randomUUID(), new Date().toISOString());
		const reg = registration({
				harness: "antigravity",
				sessionId: root,
				pid: process.pid,
				meta: { acp: "1", acpToolScope: "1" },
			}),
			host = await agentClient(reg),
			scopes = new AcpToolScopes("test-transport");
		clients.push(host.client);
		host.client.on("control", (data) => {
			const r = data as {
					requestId: string;
					callId: string;
					proof: string;
					tool: string;
				},
				sessionId = scopes.consumeHostClaim(root, r.callId, r.proof, r.tool);
			void host.client.call("control_result", {
				requestId: r.requestId,
				result: sessionId ? "ok" : "unsupported",
				sessionId,
			});
		});
		const bind = async (session: string) => {
			const { client } = await agentClient({ ...reg, role: "cli" });
			clients.push(client);
			const claim = antigravityToolClaim(
				"test-transport",
				root,
				{
					"antigravity.google/conversation_id": session,
					"antigravity.google/root_conversation_id": root,
				},
				"inbox",
			)!;
			return (
				await client.call<{ agent: { id: string } }>("acp.tool.bind", {
					...claim,
					tool: "inbox",
				})
			).agent.id;
		};
		const id = `${host.agent.id}/sub:${child}`,
			pending = bind(child),
			timer = setTimeout(
				() => insert.run(child, root, new Date().toISOString()),
				100,
			);
		try {
			expect(await pending).toBe(id);
		} finally {
			clearTimeout(timer);
		}
		await until(async () =>
			(await isolated.daemon.service.subagents.list(host.agent.id)).items.some(
				(r) => r.id === id && r.messaging.mode === "direct",
			),
		);
		expect(await bind(root)).toBe(host.agent.id);
		expect((await rejectionOf(bind(other))).message).toContain(
			"did not verify",
		);
	} finally {
		db.close();
		for (const c of clients) c.close();
		await isolated.daemon.stop();
		if (previousHome === undefined) delete process.env.HOME;
		else process.env.HOME = previousHome;
		isolated.cleanup();
	}
});
