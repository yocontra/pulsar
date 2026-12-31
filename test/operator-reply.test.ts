import { describe, expect, test } from "bun:test";
import { schema as $, McpStdioServer } from "../src/mcp-server.ts";
import type { Principal } from "../src/service/caller.ts";
import type { Message, Receipt } from "../src/types.ts";
import type { registration } from "./helpers.ts";
import { createServiceRig } from "./http-harness.ts";

const USER: Principal = {
	kind: "human",
	login: "ada@example.com",
	node: "iphone-13-mini",
	verified: true,
	name: "Ada Lovelace",
};
type Sent = { message: Message; receipts: Receipt[] };

function withRig(
	fn: (ctx: {
		rig: ReturnType<typeof createServiceRig>;
		connect: (
			o?: Parameters<typeof registration>[0],
		) => ReturnType<ReturnType<typeof createServiceRig>["attachExtension"]>;
		sendOp: (id: string, body: string) => Promise<Message>;
	}) => unknown,
) {
	const rig = createServiceRig();
	return Promise.resolve(
		fn({
			rig,
			connect: (o = {}) => rig.attachExtension(o),
			sendOp: async (id, body) => {
				const s = await rig.service.app.send(USER, { ids: [id], body });
				if (s.dryRun) throw new Error("expected send");
				return s.message;
			},
		}),
	).finally(() => rig.close());
}

describe("inbox, canonical operator replies, and MCP positionals", () => {
	test("inbox finds pushed operator message and isolates history", () =>
		withRig(async ({ rig, connect, sendOp }) => {
			const a = connect({ sessionId: "omp-1", harness: "omp" });
			const b = connect({ sessionId: "b1" });
			const m = await sendOp(a.agent.id, "status?");
			expect(a.pushes[0]?.text).toContain(`reply: respond ${m.id}`);
			await rig.service.handle(a.caller, "ack", { messageId: m.id });
			expect(rig.store.receipt(m.id, a.agent.id)?.state).toBe("delivered");
			expect(
				(
					(await rig.service.handle(a.caller, "inbox", {})) as {
						messages: Message[];
					}
				).messages,
			).toEqual([]);
			for (const q of [
				{ query: ` ${m.id} ` },
				{ messageId: m.id },
				{ query: "status" },
			])
				expect(
					(
						(await rig.service.handle(a.caller, "history", q)) as {
							messages: Message[];
						}
					).messages.map((x) => x.id),
				).toContain(m.id);
			await expect(
				rig.service.handle(b.caller, "history", { query: m.id }),
			).rejects.toMatchObject({ code: "not_found" });
		}));

	test("history by message id keeps an old message of a long thread", () =>
		withRig(async ({ rig, connect, sendOp }) => {
			const a = connect({ sessionId: "omp-1", harness: "omp" });
			const first = await sendOp(a.agent.id, "first");
			for (let i = 0; i < 4; i++)
				rig.store.addMessage({
					...rig.store.getMessage(first.id)!,
					id: `later${i}`,
					fromId: a.agent.id,
					createdAt: first.createdAt + i + 1,
				});
			const { messages } = (await rig.service.handle(a.caller, "history", {
				messageId: first.id,
				limit: 3,
			})) as { messages: Message[] };
			expect(messages[0]?.id).toBe(first.id);
			expect(messages).toHaveLength(3);
		}));

	test("canonical operator addressing replies to latest and rejects aliases", () =>
		withRig(async ({ rig, connect, sendOp }) => {
			const noOp = connect({ sessionId: "n1" });
			await expect(
				rig.service.handle(noOp.caller, "send", { to: "operator", body: "hi" }),
			).rejects.toMatchObject({
				code: "no_recipients",
				message: expect.stringContaining("respond <message id> state=reply"),
			});

			for (const to of ["operator", "operator:ada@example.com"]) {
				const a = connect({ sessionId: `s-${to}` });
				await sendOp(a.agent.id, "first");
				const latest = await sendOp(a.agent.id, "second");
				const r = (await rig.service.handle(a.caller, "send", {
					to,
					body: "green",
				})) as Sent;
				expect(r.message).toMatchObject({
					to: "operator:ada@example.com",
					replyTo: latest.id,
					fromId: a.agent.id,
				});
				expect(r.receipts).toMatchObject([
					{ agentId: "user:ada@example.com", state: "queued" },
				]);
				expect(
					rig.service.app
						.receipts(USER, latest.id, {})
						.replies.map((m) => m.body),
				).toEqual(["green"]);
			}

			const s = connect({ sessionId: "strict-op" });
			await sendOp(s.agent.id, "ping");
			for (const to of ["human", "Operator", "ada@example.com"])
				await expect(
					rig.service.handle(s.caller, "send", { to, body: "hi" }),
				).rejects.toMatchObject({ code: "bad_request" });
			await expect(
				rig.service.handle(s.caller, "send", { to: "agent:nobody", body: "x" }),
			).rejects.toThrow('no live agent matches "agent:nobody"');

			const live = connect({ sessionId: "w2", name: "iphone-13-mini" });
			const toAgent = (await rig.service.handle(s.caller, "send", {
				to: `agent:${live.agent.name}`,
				body: "x",
			})) as Sent;
			expect(toAgent.receipts.map((x) => x.agentId)).toEqual([live.agent.id]);
			expect(
				connect({ sessionId: "r1", name: "operator" }).agent.name,
			).not.toBe("operator");
		}));

	test("positionals for omp vs optional arguments for other clients", async () => {
		const mk = (cliArgs: boolean) => {
			const s = new McpStdioServer({ name: "t", version: "0" }, "");
			s.cliArgs = cliArgs;
			s.tool({
				name: "list_agents",
				title: "",
				description: "",
				inputSchema: $.object({ selector: $.str(), include_gone: $.bool() }),
				positional: ["selector"],
				handler: async (a: never) => ({
					content: [{ type: "text", text: JSON.stringify(a) }],
				}),
			});
			s.tool({
				name: "respond",
				title: "",
				description: "",
				inputSchema: $.object(
					{
						message_id: $.str({ min: 1 }),
						state: $.oneOf(["working", "reply"]),
						text: $.str(),
					},
					["message_id", "state"],
				),
				positional: ["message_id", "state", "text"],
				handler: async (a: never) => ({
					content: [{ type: "text", text: JSON.stringify(a) }],
				}),
			});
			return s as unknown as {
				handle(m: string, p: Record<string, unknown>): Promise<unknown>;
				cliArgs: boolean;
			};
		};
		type Listed = {
			tools: Array<{ name: string; inputSchema: { required?: string[] } }>;
		};
		const reqOf = (l: Listed, name: string) =>
			l.tools.find((t) => t.name === name)?.inputSchema.required;

		const omp = mk(true);
		const l1 = (await omp.handle("tools/list", {})) as Listed;
		expect([reqOf(l1, "list_agents"), reqOf(l1, "respond")]).toEqual([
			["selector"],
			["message_id", "state", "text"],
		]);
		expect(
			(
				(await omp.handle("tools/call", {
					name: "list_agents",
					arguments: {},
				})) as { isError?: boolean }
			).isError,
		).toBeUndefined();

		const plain = mk(false);
		const l2 = (await plain.handle("tools/list", {})) as Listed;
		expect([reqOf(l2, "list_agents"), reqOf(l2, "respond")]).toEqual([
			undefined,
			["message_id", "state"],
		]);
		await plain.handle("initialize", {
			protocolVersion: "2025-06-18",
			clientInfo: { name: "omp-coding-agent", version: "1.0.0" },
		});
		expect(plain.cliArgs).toBe(true);
		const claude = mk(false);
		await claude.handle("initialize", {
			clientInfo: { name: "claude-code", version: "1" },
		});
		expect(claude.cliArgs).toBe(false);
	});
});
